//! Live reload of kubeconfig files (spec §3.1).
//!
//! Watches the parent directories of the listed files (editors and
//! `aws eks update-kubeconfig` replace files atomically, which a per-file
//! watch would miss), keeps only events for listed files, debounces them and
//! emits one `kubeconfig-changed` event with the changed paths.
//!
//! What is watched follows the origin of the list, not what loaded (#740): the
//! custom list, the `KUBECONFIG` files, or by default `~/.kube/config` and the
//! other kubeconfig files in `~/.kube`, so a first `~/.kube/config` or a new
//! kubeconfig there is seen, and the files other tools keep there are not
//! (see [`KubeDirFilter`]). A directory that does not exist yet (no `~/.kube`
//! at all), cannot be watched yet or was removed is polled for and watched
//! once it can be; the watch then reports a change, since the files may have
//! been written before it was armed. Polling, not a watch on the nearest
//! existing parent: on macOS a watch on the home directory receives every
//! file event under it.
//!
//! A path may go through symlinks, as in a dotfiles setup (#751): `~/.kube`
//! a link to a folder elsewhere, `~/.kube/config` a link to a file in another
//! folder. The plan is resolved through them ([`ResolvedPlan`]): the folder
//! of each link's target is watched too, every event path (macOS reports the
//! real one) is taken back to the plan path it stands for, and the plan is
//! resolved again on each poll and after each batch, so a link pointed
//! elsewhere is followed.

use notify::{Event, EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

/// Event name delivered to the webview.
pub const KUBECONFIG_CHANGED: &str = "kubeconfig-changed";
/// Quiet period after the last file event before emitting.
const DEBOUNCE: Duration = Duration::from_millis(500);
/// How often watched directories are checked for appearing or vanishing.
const POLL: Duration = Duration::from_secs(1);

static KUBECONFIG_WATCH_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Tauri managed state: a single live watch. Aborting its task drops the
/// `notify` watcher it owns.
#[derive(Default)]
pub struct KubeconfigWatchState {
    /// The one live watch (id, task). `watch_kubeconfig` replaces and aborts it.
    current: Mutex<Option<(String, JoinHandle<()>)>>,
    /// Events emitted before this instant are the app's own kubeconfig write.
    suppress_until: Arc<Mutex<Option<Instant>>>,
}

/// Window after an app-driven kubeconfig write during which change events are the app's own.
pub const SELF_WRITE_WINDOW: Duration = Duration::from_millis(1500);

/// Record that the app is about to rewrite a kubeconfig file (context switch).
pub async fn mark_self_write(state: &KubeconfigWatchState) {
    *state.suppress_until.lock().await = Some(Instant::now() + SELF_WRITE_WINDOW);
}

/// True when `now` falls inside a recorded self-write window.
pub fn is_suppressed(now: Instant, suppress_until: Option<Instant>) -> bool {
    suppress_until.is_some_and(|until| now < until)
}

/// Payload of [`KUBECONFIG_CHANGED`].
#[derive(Debug, Clone, Serialize)]
pub struct KubeconfigChanged {
    pub paths: Vec<String>,
}

/// What a kubeconfig watch looks at: the listed files and, for the default
/// origin, every kubeconfig candidate in `discover` (`~/.kube`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchPlan {
    /// Files whose changes count.
    pub files: Vec<PathBuf>,
    /// A directory whose non-hidden direct entries are candidates, as default
    /// resolution merges the kubeconfigs among them
    /// (`discover_kubeconfig_files`); [`KubeDirFilter`] keeps the kubeconfigs.
    pub discover: Option<PathBuf>,
}

impl WatchPlan {
    /// The directories to watch: the files' parents, then `discover`.
    pub fn dirs(&self) -> Vec<PathBuf> {
        let mut dirs = watched_dirs(&self.files);
        if let Some(dir) = &self.discover {
            if !dirs.contains(dir) {
                dirs.push(dir.clone());
            }
        }
        dirs
    }

    /// True when a change to `path` may change what loads.
    pub fn matches(&self, path: &Path) -> bool {
        is_listed_change(path, &self.files)
            || self.discover.as_deref().is_some_and(|dir| {
                path.parent() == Some(dir)
                    && path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| !n.starts_with('.'))
            })
    }
}

/// The watch for a kubeconfig list, by the precedence `kubeconfig_sources`
/// resolves it with: a non-empty custom list, else the `KUBECONFIG` files,
/// else `~/.kube/config` and the rest of `~/.kube`. Empty with no home.
pub fn plan_watch(
    custom: Vec<PathBuf>,
    kubeconfig_env: Option<&str>,
    home: Option<&Path>,
) -> WatchPlan {
    if !custom.is_empty() {
        return WatchPlan {
            files: custom,
            discover: None,
        };
    }
    let env_files = kubeconfig_env
        .map(cubelite_core::kubeconfig::split_kubeconfig_spec)
        .unwrap_or_default();
    if !env_files.is_empty() {
        return WatchPlan {
            files: env_files,
            discover: None,
        };
    }
    match home {
        Some(home) => {
            let kube = home.join(".kube");
            WatchPlan {
                files: vec![kube.join("config")],
                discover: Some(kube),
            }
        }
        None => WatchPlan::default(),
    }
}

/// Parent directories of `paths`, deduplicated, in first-seen order.
pub fn watched_dirs(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    for path in paths {
        if let Some(parent) = path.parent() {
            if !dirs.iter().any(|d| d == parent) {
                dirs.push(parent.to_path_buf());
            }
        }
    }
    dirs
}

/// True when `event_path` is one of the listed files (exact match).
pub fn is_listed_change(event_path: &Path, listed: &[PathBuf]) -> bool {
    listed.iter().any(|p| p == event_path)
}

/// Most links followed from one file, as the kernel's own limit (ELOOP).
const MAX_LINKS: usize = 40;

/// A folder the watch arms: the path it is watched by, and the path it
/// really is at, links resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchedDir {
    pub path: PathBuf,
    pub real: PathBuf,
}

/// A [`WatchPlan`] resolved through symlinks (#751). Watching a folder
/// follows a link to it, and the events come back under the real path on
/// macOS (FSEvents), under the watched path on Linux (inotify) and Windows;
/// a file that is a link changes where its target lives, a folder no plan
/// path names. So the watch also arms the real folder of each link target,
/// and every event path is taken back to the plan path it stands for.
/// Links can be pointed elsewhere at any time: the watch resolves again on
/// each poll and after each batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPlan {
    pub plan: WatchPlan,
    /// The folders to watch, one per real folder: the plan's, then those of
    /// the link targets.
    pub dirs: Vec<WatchedDir>,
    /// Every real path a file of the plan is reached through (the entry,
    /// then each link it goes through to the target), with that file.
    aliases: Vec<(PathBuf, PathBuf)>,
    /// The real path of `plan.discover`.
    discover_real: Option<PathBuf>,
}

/// `dir` with its links resolved, or as given while it cannot be (missing).
fn real_dir(dir: &Path) -> PathBuf {
    dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf())
}

/// Folders resolved during one [`WatchPlan::resolve`]: the links of a
/// folder share it, so it is resolved once, not once per link.
type RealFolders = HashMap<PathBuf, Option<PathBuf>>;

/// The real path of the entry `path` names, its own last link not followed:
/// its folder resolved, its name kept. None when the folder cannot be.
fn real_entry(path: &Path, folders: &mut RealFolders) -> Option<PathBuf> {
    let name = path.file_name()?;
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let real = folders
        .entry(parent.to_path_buf())
        .or_insert_with(|| parent.canonicalize().ok())
        .clone()?;
    Some(real.join(name))
}

/// The real paths `path` goes through: its entry, then each link's target,
/// up to a file, a missing target (a dangling link, an editor's save
/// between its remove and its rename) or a folder that cannot be resolved.
/// A loop ends at the first path seen twice.
fn link_chain(path: &Path, folders: &mut RealFolders) -> Vec<PathBuf> {
    let mut chain: Vec<PathBuf> = Vec::new();
    let mut next = real_entry(path, folders).unwrap_or_else(|| path.to_path_buf());
    while !chain.contains(&next) && chain.len() < MAX_LINKS {
        chain.push(next.clone());
        let Ok(target) = std::fs::read_link(&next) else {
            break;
        };
        // A relative target is read from the link's folder.
        let target = match next.parent() {
            Some(folder) => folder.join(target),
            None => target,
        };
        match real_entry(&target, folders) {
            Some(real) => next = real,
            None => break,
        }
    }
    chain
}

/// The visible entries of `dir` that are links, other than links to folders:
/// default resolution merges a kubeconfig there through its link.
fn linked_entries(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut linked: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_symlink()))
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| !n.starts_with('.'))
        })
        .filter(|path| !std::fs::metadata(path).is_ok_and(|m| m.is_dir()))
        .collect();
    linked.sort();
    linked
}

impl WatchPlan {
    /// Resolve the plan's folders and files through their links, as they
    /// are now.
    pub fn resolve(&self) -> ResolvedPlan {
        // Run on every poll: sets and resolved folders, so a folder of many
        // links costs a few system calls per link.
        let mut dirs: Vec<WatchedDir> = Vec::new();
        // Two paths to one folder are one watch: inotify gives both the same
        // descriptor, and unwatching one would drop the other.
        let mut reals: HashSet<PathBuf> = HashSet::new();
        for dir in self.dirs() {
            let real = real_dir(&dir);
            if reals.insert(real.clone()) {
                dirs.push(WatchedDir { path: dir, real });
            }
        }
        let mut sources = self.files.clone();
        if let Some(dir) = &self.discover {
            let mut seen: HashSet<PathBuf> = sources.iter().cloned().collect();
            for entry in linked_entries(dir) {
                if seen.insert(entry.clone()) {
                    sources.push(entry);
                }
            }
        }
        let mut folders = RealFolders::new();
        let mut aliases = Vec::new();
        for file in sources {
            for hop in link_chain(&file, &mut folders) {
                // A target's folder, watched by its real path. A missing one
                // is not polled for: resolving again finds it once it exists.
                if let Some(folder) = hop.parent() {
                    if !reals.contains(folder) && folder.is_dir() {
                        reals.insert(folder.to_path_buf());
                        dirs.push(WatchedDir {
                            path: folder.to_path_buf(),
                            real: folder.to_path_buf(),
                        });
                    }
                }
                aliases.push((hop, file.clone()));
            }
        }
        ResolvedPlan {
            plan: self.clone(),
            dirs,
            aliases,
            discover_real: self.discover.as_deref().map(real_dir),
        }
    }
}

impl ResolvedPlan {
    /// The paths of the folders to watch.
    pub fn dir_paths(&self) -> Vec<PathBuf> {
        self.dirs.iter().map(|d| d.path.clone()).collect()
    }

    /// The real path of an event path: one under a folder's watched path
    /// (inotify, Windows) moves to the folder's real path; one reported
    /// under the real path already (FSEvents) stays.
    fn real_of(&self, path: &Path) -> PathBuf {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
            if let Some(dir) = self.dirs.iter().find(|d| d.path == parent) {
                return dir.real.join(name);
            }
        }
        path.to_path_buf()
    }

    /// The plan paths whose change a change of `path` is.
    pub fn plan_paths(&self, path: &Path) -> Vec<PathBuf> {
        let real = self.real_of(path);
        let mut found = vec![path.to_path_buf()];
        for (alias, file) in &self.aliases {
            if *alias == real {
                found.push(file.clone());
            }
        }
        if let (Some(dir), Some(real_dir), Some(name)) =
            (&self.plan.discover, &self.discover_real, real.file_name())
        {
            if real.parent() == Some(real_dir.as_path()) {
                found.push(dir.join(name));
            }
        }
        let mut paths: Vec<PathBuf> = Vec::new();
        for p in found {
            if self.plan.matches(&p) && !paths.contains(&p) {
                paths.push(p);
            }
        }
        paths
    }
}

/// The `pending` directories that now exist and the `armed` ones that no
/// longer do, in that order.
pub fn poll_dirs(armed: &[PathBuf], pending: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let appeared = pending.iter().filter(|d| d.is_dir()).cloned().collect();
    let vanished = armed.iter().filter(|d| !d.is_dir()).cloned().collect();
    (appeared, vanished)
}

/// Paths of the plan affected by a `notify` result, as the plan names them.
/// Errors and unclassified events mean "anything may have changed" and
/// yield the listed files.
pub fn paths_for_event(result: &notify::Result<Event>, resolved: &ResolvedPlan) -> Vec<PathBuf> {
    match result {
        Err(_) => resolved.plan.files.clone(),
        Ok(event) => match event.kind {
            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => {
                let mut paths: Vec<PathBuf> = Vec::new();
                for path in event.paths.iter().flat_map(|p| resolved.plan_paths(p)) {
                    if !paths.contains(&path) {
                        paths.push(path);
                    }
                }
                paths
            }
            EventKind::Other | EventKind::Any => resolved.plan.files.clone(),
            EventKind::Access(_) => Vec::new(),
        },
    }
}

/// Which changed paths count, decided after the debounce (#740 review). In
/// the default folder only kubeconfigs do, as default resolution merges only
/// those (`discover_kubeconfig_files`): `~/.kube/config`, a file that is a
/// kubeconfig now, or one that was (so a removed or broken one counts).
/// Tools keep their own files there (gke-gcloud-auth-plugin's token cache,
/// kubectl's `config.lock`): writing them is no kubeconfig change.
pub struct KubeDirFilter {
    files: Vec<PathBuf>,
    dir: Option<PathBuf>,
    known: HashSet<PathBuf>,
}

impl KubeDirFilter {
    pub fn new(plan: &WatchPlan) -> Self {
        let mut filter = Self {
            files: plan.files.clone(),
            dir: plan.discover.clone(),
            known: HashSet::new(),
        };
        filter.learn();
        filter
    }

    /// Learn the kubeconfigs the folder holds now (at start, and when it appears).
    pub fn learn(&mut self) {
        if let Some(dir) = &self.dir {
            self.known.extend(cubelite_core::discover_kubeconfig_files(
                dir,
                &dir.join("config"),
            ));
        }
    }

    /// True when the change of `path`, which the plan matched, may change
    /// what loads.
    pub fn keep(&mut self, path: &Path) -> bool {
        let Some(dir) = &self.dir else {
            return true;
        };
        if path.parent() != Some(dir.as_path()) || is_listed_change(path, &self.files) {
            return true;
        }
        let is_kubeconfig = std::fs::metadata(path).is_ok_and(|m| m.is_file())
            && cubelite_core::is_kubeconfig_file(path);
        if is_kubeconfig {
            self.known.insert(path.to_path_buf());
            true
        } else {
            self.known.remove(path)
        }
    }
}

/// Watched directories a `notify` result reports removed. Their watch goes
/// with them (inotify watches the folder's inode, not its path), so they are
/// polled for and watched again, even when created again between two polls.
/// A folder is reported by the path it is watched by or by its real path.
pub fn dirs_gone(result: &notify::Result<Event>, resolved: &ResolvedPlan) -> Vec<PathBuf> {
    let Ok(event) = result else {
        return Vec::new();
    };
    if !matches!(event.kind, EventKind::Remove(_)) {
        return Vec::new();
    }
    resolved
        .dirs
        .iter()
        .filter(|d| event.paths.iter().any(|p| *p == d.path || *p == d.real))
        .map(|d| d.path.clone())
        .collect()
}

/// Watch every existing directory of `dirs` with `watch`; returns (armed,
/// pending). A directory missing now, or one that cannot be watched yet (no
/// permission), is pending: polled for and watched once it can be.
pub fn arm_dirs(
    dirs: &[PathBuf],
    mut watch: impl FnMut(&Path) -> Result<(), String>,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut armed = Vec::new();
    let mut pending = Vec::new();
    for dir in dirs {
        if dir.is_dir() && watch(dir).is_ok() {
            armed.push(dir.clone());
        } else {
            pending.push(dir.clone());
        }
    }
    (armed, pending)
}

/// Start watching `plan`: `emit` receives each debounced batch of changed
/// paths outside a self-write window. Directories missing now (or that cannot
/// be watched yet) are polled for and watched when they can be. The returned
/// task owns the watcher; aborting it stops the watch.
pub fn start_watch(
    plan: WatchPlan,
    suppress_until: Arc<Mutex<Option<Instant>>>,
    emit: impl Fn(Vec<PathBuf>) + Send + 'static,
) -> Result<JoinHandle<()>, String> {
    if plan.dirs().is_empty() {
        return Err("no kubeconfig paths to watch".to_string());
    }
    let resolved = plan.resolve();

    // Every result goes to the task, which matches it against the plan as
    // resolved now (links may have been pointed elsewhere since the start).
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<notify::Result<Event>>();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        // Ignore send errors: the debounce task is gone, so is the watch.
        let _ = tx.send(result);
    })
    .map_err(|e| e.to_string())?;

    let (armed, pending) = arm_dirs(&resolved.dir_paths(), |dir| {
        watcher
            .watch(dir, RecursiveMode::NonRecursive)
            .map_err(|e| e.to_string())
    });

    Ok(tokio::spawn(run_watch(
        Watch {
            watcher,
            resolved,
            armed,
            pending,
        },
        rx,
        suppress_until,
        emit,
    )))
}

/// The watcher and what it watches.
struct Watch<W: Watcher> {
    watcher: W,
    resolved: ResolvedPlan,
    /// Paths of the folders watched now.
    armed: Vec<PathBuf>,
    /// Paths of the folders polled for.
    pending: Vec<PathBuf>,
}

impl<W: Watcher> Watch<W> {
    /// The plan paths a `notify` result changed, once the watched folders it
    /// removed are polled for again.
    fn take(&mut self, result: &notify::Result<Event>) -> Vec<PathBuf> {
        let gone = dirs_gone(result, &self.resolved);
        self.forget(gone);
        paths_for_event(result, &self.resolved)
    }

    /// Stop watching the `gone` folders and poll for them again.
    fn forget(&mut self, gone: Vec<PathBuf>) {
        for dir in gone {
            if self.armed.contains(&dir) {
                // The watch may already be gone with the directory.
                let _ = self.watcher.unwatch(&dir);
                self.armed.retain(|d| *d != dir);
                self.pending.push(dir);
            }
        }
    }

    /// Watch the polled-for folders that now exist, poll for the watched ones
    /// that no longer do. True when a folder was armed.
    fn poll(&mut self) -> bool {
        let (appeared, vanished) = poll_dirs(&self.armed, &self.pending);
        self.forget(vanished);
        let mut newly_armed = false;
        for dir in appeared {
            if self
                .watcher
                .watch(&dir, RecursiveMode::NonRecursive)
                .is_ok()
            {
                self.pending.retain(|d| *d != dir);
                self.armed.push(dir);
                newly_armed = true;
            }
        }
        newly_armed
    }

    /// Resolve the plan again. A folder that is no longer wanted, or whose
    /// path leads somewhere else now (its watch follows the old target), is
    /// unwatched; a new one is polled for, so [`Self::poll`] arms it. True
    /// when the resolution changed: what the files are may have too.
    fn refresh(&mut self) -> bool {
        let next = self.resolved.plan.resolve();
        if next == self.resolved {
            return false;
        }
        for dir in &self.resolved.dirs {
            if !next.dirs.contains(dir) {
                if self.armed.contains(&dir.path) {
                    let _ = self.watcher.unwatch(&dir.path);
                }
                self.armed.retain(|d| *d != dir.path);
                self.pending.retain(|d| *d != dir.path);
            }
        }
        for dir in &next.dirs {
            if !self.armed.contains(&dir.path) && !self.pending.contains(&dir.path) {
                self.pending.push(dir.path.clone());
            }
        }
        self.resolved = next;
        true
    }
}

/// The watch task: debounce file events, arm directories as they appear,
/// follow links pointed elsewhere.
async fn run_watch<W: Watcher>(
    mut watch: Watch<W>,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<notify::Result<Event>>,
    suppress_until: Arc<Mutex<Option<Instant>>>,
    emit: impl Fn(Vec<PathBuf>),
) {
    let plan = watch.resolved.plan.clone();
    let mut filter = KubeDirFilter::new(&plan);
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let mut changed: Vec<PathBuf> = tokio::select! {
            result = rx.recv() => match result {
                Some(result) => {
                    let matched = watch.take(&result);
                    if matched.is_empty() {
                        continue;
                    }
                    matched
                }
                None => return,
            },
            _ = poll.tick() => {
                // Links can be pointed elsewhere with no event in a watched
                // folder (`~/.kube` lives in the home, which is not watched).
                let moved = watch.refresh();
                let newly_armed = watch.poll();
                if !moved && !newly_armed {
                    continue;
                }
                filter.learn();
                // Files may have been written before the watch was armed.
                plan.files.clone()
            }
        };
        // Debounce: swallow every match that arrives within the quiet period.
        let mut quiet_until = tokio::time::Instant::now() + DEBOUNCE;
        loop {
            match tokio::time::timeout_at(quiet_until, rx.recv()).await {
                Ok(Some(result)) => {
                    let matched = watch.take(&result);
                    if !matched.is_empty() {
                        changed.extend(matched);
                        quiet_until = tokio::time::Instant::now() + DEBOUNCE;
                    }
                }
                Ok(None) => return,
                Err(_) => break,
            }
        }
        // A link replaced (`ln -sf`) is followed now, not a poll later.
        if watch.refresh() {
            watch.poll();
            filter.learn();
            changed.extend(plan.files.iter().cloned());
        }
        changed.sort();
        changed.dedup();
        // After the debounce, so a file is judged once its writer is done.
        changed.retain(|p| filter.keep(p));
        if changed.is_empty() {
            continue;
        }
        if is_suppressed(Instant::now(), *suppress_until.lock().await) {
            continue;
        }
        emit(changed);
    }
}

/// Start watching the kubeconfig list `custom_paths` resolves to (the same
/// argument as `kubeconfig_sources`, so the watch follows the origin even
/// when nothing loads); returns a watch id. Replaces (and aborts) any
/// previous watch.
#[tauri::command]
pub async fn watch_kubeconfig(
    app: AppHandle,
    custom_paths: Option<Vec<String>>,
) -> Result<String, String> {
    let custom = crate::commands::kubernetes::clean_custom_paths(custom_paths.unwrap_or_default());
    let kubeconfig_env = std::env::var("KUBECONFIG").ok();
    let plan = plan_watch(
        custom,
        kubeconfig_env.as_deref(),
        dirs::home_dir().as_deref(),
    );

    let state = app.state::<KubeconfigWatchState>();
    let app_clone = app.clone();
    let handle = start_watch(plan, Arc::clone(&state.suppress_until), move |changed| {
        let payload = KubeconfigChanged {
            paths: changed.iter().map(|p| p.display().to_string()).collect(),
        };
        // Ignore emit errors — the window may have been closed.
        let _ = app_clone.emit(KUBECONFIG_CHANGED, payload);
    })?;
    let watch_id = KUBECONFIG_WATCH_COUNTER
        .fetch_add(1, Ordering::SeqCst)
        .to_string();
    let previous = state
        .current
        .lock()
        .await
        .replace((watch_id.clone(), handle));
    if let Some((_, old)) = previous {
        old.abort();
    }
    Ok(watch_id)
}

/// Stop a kubeconfig watch started by [`watch_kubeconfig`]; aborting the task
/// drops its watcher. No-op when `watch_id` is not the live watch.
#[tauri::command]
pub async fn unwatch_kubeconfig(app: AppHandle, watch_id: String) -> Result<(), String> {
    let state = app.state::<KubeconfigWatchState>();
    let mut current = state.current.lock().await;
    if current.as_ref().is_some_and(|(id, _)| *id == watch_id) {
        if let Some((_, handle)) = current.take() {
            handle.abort();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::mpsc::{Receiver, RecvTimeoutError};

    #[test]
    fn watched_dirs_dedupes_parents_in_order() {
        let dirs = watched_dirs(&[
            PathBuf::from("/home/u/.kube/config"),
            PathBuf::from("/home/u/.kube/team.yaml"),
            PathBuf::from("/opt/kube/other"),
        ]);
        assert_eq!(
            dirs,
            vec![PathBuf::from("/home/u/.kube"), PathBuf::from("/opt/kube")]
        );
    }

    #[test]
    fn is_listed_change_matches_exact_paths_only() {
        let listed = [PathBuf::from("/home/u/.kube/config")];
        assert!(is_listed_change(Path::new("/home/u/.kube/config"), &listed));
        assert!(!is_listed_change(
            Path::new("/home/u/.kube/config.swp"),
            &listed
        ));
        assert!(!is_listed_change(
            Path::new("/home/u/.kube/team.yaml"),
            &listed
        ));
    }

    fn files(listed: &[PathBuf]) -> WatchPlan {
        WatchPlan {
            files: listed.to_vec(),
            discover: None,
        }
    }

    fn ev(kind: EventKind, path: &str) -> notify::Result<Event> {
        Ok(Event::new(kind).add_path(PathBuf::from(path)))
    }

    #[test]
    fn paths_for_event_modify_listed() {
        let listed = [PathBuf::from("/k/config")];
        let r = ev(
            EventKind::Modify(notify::event::ModifyKind::Any),
            "/k/config",
        );
        assert_eq!(
            paths_for_event(&r, &files(&listed).resolve()),
            vec![PathBuf::from("/k/config")]
        );
    }

    #[test]
    fn paths_for_event_modify_unlisted_is_empty() {
        let listed = [PathBuf::from("/k/config")];
        let r = ev(
            EventKind::Modify(notify::event::ModifyKind::Any),
            "/k/other",
        );
        assert!(paths_for_event(&r, &files(&listed).resolve()).is_empty());
    }

    #[test]
    fn paths_for_event_error_and_other_return_all() {
        let listed = [PathBuf::from("/k/a"), PathBuf::from("/k/b")];
        let err: notify::Result<Event> = Err(notify::Error::generic("boom"));
        assert_eq!(
            paths_for_event(&err, &files(&listed).resolve()),
            listed.to_vec()
        );
        let other = ev(EventKind::Other, "/k/zzz");
        assert_eq!(
            paths_for_event(&other, &files(&listed).resolve()),
            listed.to_vec()
        );
    }

    #[test]
    fn paths_for_event_access_is_empty() {
        let listed = [PathBuf::from("/k/config")];
        let r = ev(
            EventKind::Access(notify::event::AccessKind::Any),
            "/k/config",
        );
        assert!(paths_for_event(&r, &files(&listed).resolve()).is_empty());
    }

    #[test]
    fn is_suppressed_windows() {
        let now = Instant::now();
        assert!(is_suppressed(now, Some(now + Duration::from_secs(1))));
        assert!(!is_suppressed(
            now + Duration::from_secs(2),
            Some(now + Duration::from_secs(1))
        ));
        assert!(!is_suppressed(now, None));
    }

    // -- Watch set by origin (#740) ------------------------------------------

    #[test]
    fn plan_follows_the_origin() {
        let home = Path::new("/home/u");
        let custom = plan_watch(vec![PathBuf::from("/c/a")], Some("/e/a"), Some(home));
        assert_eq!(custom, files(&[PathBuf::from("/c/a")]));

        let spec = std::env::join_paths(["/e/a", "/e/b"]).expect("join");
        let env = plan_watch(Vec::new(), spec.to_str(), Some(home));
        assert_eq!(env, files(&[PathBuf::from("/e/a"), PathBuf::from("/e/b")]));

        for blank in [None, Some(" ")] {
            let default = plan_watch(Vec::new(), blank, Some(home));
            assert_eq!(
                default,
                WatchPlan {
                    files: vec![home.join(".kube").join("config")],
                    discover: Some(home.join(".kube")),
                }
            );
            assert_eq!(default.dirs(), vec![home.join(".kube")]);
        }

        assert_eq!(plan_watch(Vec::new(), None, None), WatchPlan::default());
    }

    #[test]
    fn the_default_plan_matches_every_visible_file_in_the_kube_dir() {
        let plan = plan_watch(Vec::new(), None, Some(Path::new("/home/u")));
        assert!(plan.matches(Path::new("/home/u/.kube/config")));
        assert!(plan.matches(Path::new("/home/u/.kube/team.yaml")));
        assert!(!plan.matches(Path::new("/home/u/.kube/.config.swp")));
        assert!(!plan.matches(Path::new("/home/u/.kube/cache/discovery")));
        assert!(!plan.matches(Path::new("/home/u/.bashrc")));
        // A listed-files plan keeps to its files.
        let listed = files(&[PathBuf::from("/home/u/.kube/config")]);
        assert!(!listed.matches(Path::new("/home/u/.kube/team.yaml")));
    }

    #[test]
    fn poll_dirs_reports_appeared_and_vanished() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let here = tmp.path().join("here");
        let gone = tmp.path().join("gone");
        let later = tmp.path().join("later");
        std::fs::create_dir(&here).expect("mkdir");
        let (appeared, vanished) =
            poll_dirs(&[here.clone(), gone.clone()], std::slice::from_ref(&later));
        assert!(appeared.is_empty());
        assert_eq!(vanished, vec![gone]);
        std::fs::create_dir(&later).expect("mkdir");
        let (appeared, _) = poll_dirs(&[here], std::slice::from_ref(&later));
        assert_eq!(appeared, vec![later]);
    }

    // -- Only kubeconfigs count in ~/.kube (#740 review) ----------------------

    #[test]
    fn the_kube_dir_filter_keeps_kubeconfigs_and_forgotten_ones() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let team = kube.join("team.yaml");
        std::fs::write(&team, KUBECONFIG).expect("write");
        let plan = plan_watch(Vec::new(), None, Some(home));
        let mut filter = KubeDirFilter::new(&plan);

        // gke-gcloud-auth-plugin's cache and kubectl's lock are no kubeconfigs.
        let cache = kube.join("gke_gcloud_auth_plugin_cache");
        std::fs::write(&cache, "{\"current_context\": \"gke\"}\n").expect("write");
        assert!(!filter.keep(&cache));
        let lock = kube.join("config.lock");
        std::fs::write(&lock, "").expect("write");
        assert!(!filter.keep(&lock));
        // ~/.kube/config always counts, even when absent.
        assert!(filter.keep(&kube.join("config")));
        // A new kubeconfig counts, and is known from then on.
        let new = kube.join("new.yaml");
        std::fs::write(&new, KUBECONFIG).expect("write");
        assert!(filter.keep(&new));
        // A kubeconfig known before counts once more when removed, then no longer.
        std::fs::remove_file(&team).expect("rm");
        assert!(filter.keep(&team));
        assert!(!filter.keep(&team));
        std::fs::remove_file(&new).expect("rm");
        assert!(filter.keep(&new));
        // Outside the folder, what the plan matched counts.
        assert!(filter.keep(Path::new("/elsewhere/kubeconfig")));
        // A plan of listed files keeps everything it matched.
        let mut listed = KubeDirFilter::new(&files(std::slice::from_ref(&cache)));
        assert!(listed.keep(&cache));
    }

    #[test]
    fn a_removed_watched_dir_is_reported_gone() {
        let plan = plan_watch(Vec::new(), None, Some(Path::new("/home/u")));
        let kube = PathBuf::from("/home/u/.kube");
        let removed = ev(
            EventKind::Remove(notify::event::RemoveKind::Folder),
            "/home/u/.kube",
        );
        assert_eq!(dirs_gone(&removed, &plan.resolve()), vec![kube]);
        let file = ev(
            EventKind::Remove(notify::event::RemoveKind::File),
            "/home/u/.kube/config",
        );
        assert!(dirs_gone(&file, &plan.resolve()).is_empty());
        let modified = ev(
            EventKind::Modify(notify::event::ModifyKind::Any),
            "/home/u/.kube",
        );
        assert!(dirs_gone(&modified, &plan.resolve()).is_empty());
    }

    #[test]
    fn a_dir_that_cannot_be_watched_is_retried() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let open = tmp.path().join("open");
        let locked = tmp.path().join("locked");
        let missing = tmp.path().join("missing");
        std::fs::create_dir(&open).expect("mkdir");
        std::fs::create_dir(&locked).expect("mkdir");
        let (armed, pending) = arm_dirs(
            &[open.clone(), locked.clone(), missing.clone()],
            |dir: &Path| {
                if dir.ends_with("locked") {
                    Err("permission denied".to_string())
                } else {
                    Ok(())
                }
            },
        );
        assert_eq!(armed, vec![open]);
        assert_eq!(pending, vec![locked, missing]);
    }

    /// A real watch on a temporary home: `emit` sends each batch on a channel.
    fn watch_home(plan: WatchPlan) -> (JoinHandle<()>, Receiver<Vec<PathBuf>>) {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = start_watch(plan, Arc::default(), move |changed| {
            let _ = tx.send(changed);
        })
        .expect("watch starts");
        (handle, rx)
    }

    /// The batches up to the first that holds `path`, calling `touch` now
    /// and after every 2 s without a batch (a watch may still be starting, a
    /// lost event is written again); None after 15 s.
    fn wait_for(
        rx: &Receiver<Vec<PathBuf>>,
        path: &Path,
        mut touch: impl FnMut(),
    ) -> Option<Vec<Vec<PathBuf>>> {
        tokio::task::block_in_place(|| {
            let until = Instant::now() + Duration::from_secs(15);
            let mut seen = Vec::new();
            touch();
            while Instant::now() < until {
                match rx.recv_timeout(Duration::from_secs(2)) {
                    Ok(batch) => {
                        let hit = batch.iter().any(|p| p == path);
                        seen.push(batch);
                        if hit {
                            return Some(seen);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => touch(),
                    Err(RecvTimeoutError::Disconnected) => return None,
                }
            }
            None
        })
    }

    fn write(path: &Path) -> impl FnMut() + '_ {
        move || std::fs::write(path, KUBECONFIG).expect("write")
    }

    /// Canonical, so event paths (macOS reports /private/var for /var) match.
    fn temp_home() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path().canonicalize().expect("canonical");
        (tmp, home)
    }

    const KUBECONFIG: &str = "apiVersion: v1\nkind: Config\ncontexts: []\n";

    /// #740: with no `~/.kube` at start, creating it is seen, and so is a
    /// kubeconfig written in it afterwards.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_created_after_the_start_is_watched() {
        let (_tmp, home) = temp_home();
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        // Armed late: the change is reported for the files that may be there.
        assert!(wait_for(&rx, &kube.join("config"), || ()).is_some());
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }

    /// #740: a new kubeconfig file in an existing `~/.kube` is seen.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_file_in_the_kube_dir_is_seen() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }

    /// #740 review: a tool's own file in `~/.kube` (gke-gcloud-auth-plugin's
    /// cache, kubectl's lock) is no kubeconfig change.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_that_is_no_kubeconfig_in_the_kube_dir_emits_nothing() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let cache = kube.join("gke_gcloud_auth_plugin_cache");
        let lock = kube.join("config.lock");
        let team = kube.join("team.yaml");
        // The cache is rewritten as the plugin does: a temporary file renamed over it.
        let seen = wait_for(&rx, &team, || {
            let tmp = kube.join("gke_gcloud_auth_plugin_cache.tmp");
            std::fs::write(&tmp, "{\"current_context\": \"gke\"}\n").expect("write");
            std::fs::rename(&tmp, &cache).expect("rename");
            std::fs::write(&lock, "").expect("write");
            std::fs::write(&team, KUBECONFIG).expect("write");
        })
        .expect("the kubeconfig is seen");
        for batch in seen {
            assert!(
                batch.iter().all(|p| *p == team),
                "only the kubeconfig counts: {batch:?}"
            );
        }
        handle.abort();
    }

    /// #740 review: a kubeconfig removed from `~/.kube` is seen.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kubeconfig_removed_from_the_kube_dir_is_seen() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let team = kube.join("team.yaml");
        std::fs::write(&team, KUBECONFIG).expect("write");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let config = kube.join("config");
        assert!(wait_for(&rx, &config, write(&config)).is_some());
        std::fs::remove_file(&team).expect("rm");
        assert!(wait_for(&rx, &team, || ()).is_some());
        handle.abort();
    }

    /// #740 review: `~/.kube` removed and created again, faster than a poll,
    /// is watched again (inotify watched the old folder's inode).
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_removed_and_recreated_is_watched_again() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let config = kube.join("config");
        assert!(wait_for(&rx, &config, write(&config)).is_some());
        std::fs::remove_dir_all(&kube).expect("rm");
        std::fs::create_dir(&kube).expect("mkdir");
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }

    /// A listed file whose directory is created later is seen too.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_listed_file_in_a_later_directory_is_seen() {
        let (_tmp, home) = temp_home();
        let file = home.join("later").join("kubeconfig");
        let (handle, rx) = watch_home(files(std::slice::from_ref(&file)));
        std::fs::create_dir(home.join("later")).expect("mkdir");
        assert!(wait_for(&rx, &file, write(&file)).is_some());
        handle.abort();
    }

    // -- Symlinks (#751): real links in a home taken as given ------------------

    /// A temporary home reached through a link, never canonical: as on
    /// macOS, where the temporary folder is under `/var`, a link to
    /// `/private/var`, whatever `TMPDIR` says.
    #[cfg(unix)]
    fn raw_home() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let real = tmp.path().join("real-home");
        std::fs::create_dir(&real).expect("mkdir");
        let home = tmp.path().join("home");
        link(&real, &home);
        (tmp, home)
    }

    #[cfg(unix)]
    fn link(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).expect("symlink");
    }

    /// `ln -sf`: the link replaced at once, as one rename.
    #[cfg(unix)]
    fn relink(target: &Path, at: &Path) {
        let tmp = at.with_extension("relink");
        link(target, &tmp);
        std::fs::rename(&tmp, at).expect("rename");
    }

    /// Drain the batches until none comes for 3 s (one debounce and two
    /// polls), so what follows is judged on its own. Fails, never hangs,
    /// when the watch is still emitting after 20 s.
    fn settle(rx: &Receiver<Vec<PathBuf>>) {
        tokio::task::block_in_place(|| {
            let until = Instant::now() + Duration::from_secs(20);
            let mut drained = 0;
            while let Ok(batch) = rx.recv_timeout(Duration::from_secs(3)) {
                drained += 1;
                assert!(
                    Instant::now() < until,
                    "the watch never went quiet: {drained} batches in 20 s, the last {batch:?}"
                );
            }
        })
    }

    fn modified(path: &Path) -> notify::Result<Event> {
        Ok(Event::new(EventKind::Modify(notify::event::ModifyKind::Any)).add_path(path.into()))
    }

    fn real(path: &Path) -> PathBuf {
        path.canonicalize().expect("canonical")
    }

    /// #751: without links, a folder is watched once, by its given path, and
    /// an event under its real path or its given one is the plan's.
    #[test]
    fn a_plain_plan_resolves_to_its_own_folders() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let resolved = plan_watch(Vec::new(), None, Some(&home)).resolve();
        assert_eq!(
            resolved.dirs,
            vec![WatchedDir {
                path: kube.clone(),
                real: real(&kube),
            }]
        );
        let config = kube.join("config");
        assert_eq!(
            paths_for_event(&modified(&config), &resolved),
            vec![config.clone()]
        );
        assert_eq!(
            paths_for_event(&modified(&real(&kube).join("config")), &resolved),
            vec![config]
        );
        // Resolving again gives the same: the watch re-arms only on a change.
        assert_eq!(resolved.plan.resolve(), resolved);
    }

    /// #751: `~/.kube` a link: one watch, by its given path; an event under
    /// the target's path (FSEvents) or the given one (inotify) is the plan's.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_kube_dir_is_watched_once_and_mapped_back() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles").join("kube");
        std::fs::create_dir_all(&dotfiles).expect("mkdir");
        let kube = home.join(".kube");
        link(&dotfiles, &kube);
        let resolved = plan_watch(Vec::new(), None, Some(&home)).resolve();
        let target = real(&dotfiles);
        assert_eq!(
            resolved.dirs,
            vec![WatchedDir {
                path: kube.clone(),
                real: target.clone(),
            }]
        );
        let config = kube.join("config");
        for event in [target.join("config"), config.clone()] {
            assert_eq!(
                paths_for_event(&modified(&event), &resolved),
                vec![config.clone()]
            );
        }
        assert_eq!(
            paths_for_event(&modified(&target.join("team.yaml")), &resolved),
            vec![kube.join("team.yaml")]
        );
        assert!(paths_for_event(&modified(&target.join(".config.swp")), &resolved).is_empty());
        // The target folder removed is the watched folder gone.
        let removed = Ok(
            Event::new(EventKind::Remove(notify::event::RemoveKind::Folder))
                .add_path(target.clone()),
        );
        assert_eq!(dirs_gone(&removed, &resolved), vec![kube]);
    }

    /// #751: `~/.kube/config` a link to a file in another folder: that
    /// folder is watched, by its real path, and only the target counts there.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_config_watches_its_target_folder() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        let target = dotfiles.join("kubeconfig");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let config = kube.join("config");
        link(&target, &config);
        let resolved = plan_watch(Vec::new(), None, Some(&home)).resolve();
        assert_eq!(resolved.dir_paths(), vec![kube.clone(), real(&dotfiles)]);
        assert_eq!(
            paths_for_event(&modified(&real(&target)), &resolved),
            vec![config.clone()]
        );
        assert!(paths_for_event(&modified(&real(&dotfiles).join("other")), &resolved).is_empty());
        // The link itself replaced, reported under `~/.kube`'s real path.
        assert_eq!(
            paths_for_event(&modified(&real(&kube).join("config")), &resolved),
            vec![config]
        );
    }

    /// #751: a chain of links: every folder it goes through is watched, and
    /// a change at any step is the listed file's.
    #[cfg(unix)]
    #[test]
    fn a_chain_of_links_watches_every_folder_it_goes_through() {
        let (_tmp, home) = raw_home();
        let (a, b, work) = (home.join("a"), home.join("b"), home.join("work"));
        for dir in [&a, &b, &work] {
            std::fs::create_dir(dir).expect("mkdir");
        }
        std::fs::write(b.join("real.yaml"), KUBECONFIG).expect("write");
        link(&b.join("real.yaml"), &a.join("hop.yaml"));
        // A relative link, read from the link's folder.
        let listed = work.join("team.yaml");
        link(Path::new("../a/hop.yaml"), &listed);
        let resolved = files(std::slice::from_ref(&listed)).resolve();
        assert_eq!(resolved.dir_paths(), vec![work, real(&a), real(&b)]);
        for step in [real(&a).join("hop.yaml"), real(&b).join("real.yaml")] {
            assert_eq!(
                paths_for_event(&modified(&step), &resolved),
                vec![listed.clone()]
            );
        }
    }

    /// #751: a target in a folder already watched through a link is not
    /// watched twice (inotify would give both one descriptor), and an event
    /// under either path is the file's.
    #[cfg(unix)]
    #[test]
    fn a_target_in_a_folder_already_watched_is_not_watched_twice() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        std::fs::write(dotfiles.join("real.yaml"), KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        link(&dotfiles, &kube);
        let config = kube.join("config");
        link(Path::new("real.yaml"), &config);
        let resolved = plan_watch(Vec::new(), None, Some(&home)).resolve();
        assert_eq!(resolved.dir_paths(), vec![kube.clone()]);
        // inotify reports the watched path, FSEvents the real one.
        for event in [kube.join("real.yaml"), real(&dotfiles).join("real.yaml")] {
            let mut paths = paths_for_event(&modified(&event), &resolved);
            paths.sort();
            assert_eq!(paths, vec![config.clone(), kube.join("real.yaml")]);
        }
    }

    /// #751: a kubeconfig in `~/.kube` that is a link is followed; a link
    /// there to a folder is not.
    #[cfg(unix)]
    #[test]
    fn a_link_in_the_kube_dir_is_followed_to_a_file_only() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        let cache = home.join("elsewhere").join("cache");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        std::fs::create_dir_all(&cache).expect("mkdir");
        std::fs::write(dotfiles.join("team.yaml"), KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        link(&dotfiles.join("team.yaml"), &kube.join("team.yaml"));
        link(&cache, &kube.join("cache"));
        let resolved = plan_watch(Vec::new(), None, Some(&home)).resolve();
        assert_eq!(resolved.dir_paths(), vec![kube.clone(), real(&dotfiles)]);
        assert_eq!(
            paths_for_event(&modified(&real(&dotfiles).join("team.yaml")), &resolved),
            vec![kube.join("team.yaml")]
        );
    }

    /// #751: dangling links, a link loop and a link to itself resolve, and
    /// end; a dangling target's folder is watched, so its creation is seen.
    #[cfg(unix)]
    #[test]
    fn dangling_links_and_link_loops_resolve() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        let work = home.join("work");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        std::fs::create_dir(&work).expect("mkdir");
        let dangling = work.join("dangling.yaml");
        link(&dotfiles.join("later.yaml"), &dangling);
        let nowhere = work.join("nowhere.yaml");
        link(&home.join("missing").join("x.yaml"), &nowhere);
        let (a, b, me) = (
            work.join("a.yaml"),
            work.join("b.yaml"),
            work.join("me.yaml"),
        );
        link(&b, &a);
        link(&a, &b);
        link(&me, &me);
        let listed = [dangling.clone(), nowhere, a.clone(), me];
        let resolved = files(&listed).resolve();
        assert_eq!(resolved.dir_paths(), vec![work.clone(), real(&dotfiles)]);
        assert_eq!(
            paths_for_event(&modified(&real(&dotfiles).join("later.yaml")), &resolved),
            vec![dangling]
        );
        // b is a step of a's loop: its change is a's.
        let mut paths = paths_for_event(&modified(&real(&work).join("b.yaml")), &resolved);
        paths.sort();
        assert_eq!(paths, vec![a]);
        assert_eq!(resolved.plan.resolve(), resolved);
    }

    /// #751: a home given by a path that goes through a link is watched
    /// (macOS reports the events under the real path).
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_reached_through_a_link_is_seen() {
        let (_tmp, home) = raw_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let config = kube.join("config");
        assert!(wait_for(&rx, &config, write(&config)).is_some());
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }

    /// #751: with no `~/.kube` at start in a home reached through a link,
    /// the folder created later is watched under its real path.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_created_later_through_a_link_is_watched() {
        let (_tmp, home) = raw_home();
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        assert!(wait_for(&rx, &kube.join("config"), || ()).is_some());
        settle(&rx);
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }

    /// #751: `~/.kube` a link to a folder elsewhere (dotfiles).
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_symlinked_kube_dir_is_seen() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles").join("kube");
        std::fs::create_dir_all(&dotfiles).expect("mkdir");
        let kube = home.join(".kube");
        link(&dotfiles, &kube);
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let config = kube.join("config");
        assert!(wait_for(&rx, &config, write(&config)).is_some());
        // Written through the target's path, it is the same file.
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&dotfiles.join("team.yaml"))).is_some());
        handle.abort();
    }

    /// #751: `~/.kube/config` a link to a file in another folder: the
    /// target's folder is watched, and its changes are the config's.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_symlinked_config_is_seen() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        let target = dotfiles.join("kubeconfig");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let config = kube.join("config");
        link(&target, &config);
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        assert!(wait_for(&rx, &config, write(&target)).is_some());
        // An editor saving through a rename over the target.
        let saved = wait_for(&rx, &config, || {
            let tmp = dotfiles.join("kubeconfig.swp");
            std::fs::write(&tmp, KUBECONFIG).expect("write");
            std::fs::rename(&tmp, &target).expect("rename");
        });
        assert!(saved.is_some());
        // Another file of the dotfiles folder is no change.
        settle(&rx);
        let other = dotfiles.join("other.yaml");
        let seen = wait_for(&rx, &config, || {
            std::fs::write(&other, KUBECONFIG).expect("write");
            std::fs::write(&target, KUBECONFIG).expect("write");
        })
        .expect("the config is seen");
        for batch in seen {
            assert_eq!(batch, vec![config.clone()], "only the config counts");
        }
        handle.abort();
    }

    /// #751: a listed file (KUBECONFIG, custom list) that is a link.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_symlinked_listed_file_is_seen() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        let work = home.join("work");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        std::fs::create_dir(&work).expect("mkdir");
        let target = dotfiles.join("team.yaml");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let listed = work.join("team.yaml");
        link(&target, &listed);
        let (handle, rx) = watch_home(files(std::slice::from_ref(&listed)));
        assert!(wait_for(&rx, &listed, write(&target)).is_some());
        handle.abort();
    }

    /// #751: a kubeconfig in `~/.kube` that is a link to a file elsewhere.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_symlinked_kubeconfig_in_the_kube_dir_is_seen() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        let target = dotfiles.join("team.yaml");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let team = kube.join("team.yaml");
        link(&target, &team);
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        assert!(wait_for(&rx, &team, write(&target)).is_some());
        handle.abort();
    }

    /// #751: `ln -sf` points the config at a file in a folder not watched
    /// yet; that file's changes are then the config's.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_config_link_pointed_elsewhere_follows_the_new_target() {
        let (_tmp, home) = raw_home();
        let old = home.join("old");
        let new = home.join("new");
        std::fs::create_dir(&old).expect("mkdir");
        std::fs::create_dir(&new).expect("mkdir");
        std::fs::write(old.join("kubeconfig"), KUBECONFIG).expect("write");
        let target = new.join("kubeconfig");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let config = kube.join("config");
        link(&old.join("kubeconfig"), &config);
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        assert!(wait_for(&rx, &config, write(&old.join("kubeconfig"))).is_some());
        relink(&target, &config);
        assert!(wait_for(&rx, &config, || ()).is_some());
        settle(&rx);
        assert!(wait_for(&rx, &config, write(&target)).is_some());
        handle.abort();
    }

    /// #751: a symlinked setup left alone is quiet: resolving again on each
    /// poll finds the same links and arms nothing, emits nothing.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_symlinked_setup_left_alone_emits_nothing() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        let kube_target = dotfiles.join("kube");
        std::fs::create_dir_all(&kube_target).expect("mkdir");
        let target = dotfiles.join("kubeconfig");
        std::fs::write(&target, KUBECONFIG).expect("write");
        let kube = home.join(".kube");
        link(&kube_target, &kube);
        let config = kube.join("config");
        link(&target, &config);
        std::fs::write(dotfiles.join("team.yaml"), KUBECONFIG).expect("write");
        link(&dotfiles.join("team.yaml"), &kube.join("team.yaml"));
        link(&dotfiles.join("missing.yaml"), &kube.join("dangling.yaml"));
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        assert!(wait_for(&rx, &config, write(&target)).is_some());
        settle(&rx);
        let quiet = tokio::task::block_in_place(|| rx.recv_timeout(Duration::from_secs(4)));
        assert!(
            matches!(quiet, Err(RecvTimeoutError::Timeout)),
            "nothing changed, yet: {quiet:?}"
        );
        handle.abort();
    }

    /// #751: `~/.kube` pointed at another folder: no event comes from the
    /// link's folder (the home is not watched), the poll finds it.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_link_pointed_elsewhere_follows_the_new_target() {
        let (_tmp, home) = raw_home();
        let old = home.join("old");
        let new = home.join("new");
        std::fs::create_dir(&old).expect("mkdir");
        std::fs::create_dir(&new).expect("mkdir");
        let kube = home.join(".kube");
        link(&old, &kube);
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let config = kube.join("config");
        assert!(wait_for(&rx, &config, write(&old.join("config"))).is_some());
        relink(&new, &kube);
        // The files may differ now: the move is a change.
        assert!(wait_for(&rx, &config, || ()).is_some());
        settle(&rx);
        assert!(wait_for(&rx, &config, write(&new.join("config"))).is_some());
        handle.abort();
    }

    /// #751: a dangling config link whose target is created later, and a
    /// link loop next to it: no panic, and the folder is still watched.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_dangling_link_and_a_link_loop_are_survived() {
        let (_tmp, home) = raw_home();
        let dotfiles = home.join("dotfiles");
        std::fs::create_dir(&dotfiles).expect("mkdir");
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let config = kube.join("config");
        let target = dotfiles.join("kubeconfig");
        link(&target, &config);
        link(&kube.join("b.yaml"), &kube.join("a.yaml"));
        link(&kube.join("a.yaml"), &kube.join("b.yaml"));
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        assert!(wait_for(&rx, &config, write(&target)).is_some());
        let team = kube.join("team.yaml");
        assert!(wait_for(&rx, &team, write(&team)).is_some());
        handle.abort();
    }
}
