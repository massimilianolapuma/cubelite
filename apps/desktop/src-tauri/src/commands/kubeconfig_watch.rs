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

use notify::{Event, EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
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

/// The `pending` directories that now exist and the `armed` ones that no
/// longer do, in that order.
pub fn poll_dirs(armed: &[PathBuf], pending: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let appeared = pending.iter().filter(|d| d.is_dir()).cloned().collect();
    let vanished = armed.iter().filter(|d| !d.is_dir()).cloned().collect();
    (appeared, vanished)
}

/// Paths of `plan` affected by a `notify` result. Errors and unclassified
/// events mean "anything may have changed" and yield the listed files.
pub fn paths_for_event(result: &notify::Result<Event>, plan: &WatchPlan) -> Vec<PathBuf> {
    match result {
        Err(_) => plan.files.clone(),
        Ok(event) => match event.kind {
            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => event
                .paths
                .iter()
                .filter(|p| plan.matches(p))
                .cloned()
                .collect(),
            EventKind::Other | EventKind::Any => plan.files.clone(),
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
pub fn dirs_gone(result: &notify::Result<Event>, plan: &WatchPlan) -> Vec<PathBuf> {
    let Ok(event) = result else {
        return Vec::new();
    };
    if !matches!(event.kind, EventKind::Remove(_)) {
        return Vec::new();
    }
    let dirs = plan.dirs();
    event
        .paths
        .iter()
        .filter(|p| dirs.contains(p))
        .cloned()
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

/// What the `notify` callback hands the watch task.
enum Signal {
    /// Paths the plan matched.
    Changed(Vec<PathBuf>),
    /// Watched directories that were removed.
    DirsGone(Vec<PathBuf>),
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
    let dirs = plan.dirs();
    if dirs.is_empty() {
        return Err("no kubeconfig paths to watch".to_string());
    }

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Signal>();
    let callback_plan = plan.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        // Ignore send errors: the debounce task is gone, so is the watch.
        let gone = dirs_gone(&result, &callback_plan);
        if !gone.is_empty() {
            let _ = tx.send(Signal::DirsGone(gone));
        }
        let matched = paths_for_event(&result, &callback_plan);
        if !matched.is_empty() {
            let _ = tx.send(Signal::Changed(matched));
        }
    })
    .map_err(|e| e.to_string())?;

    let (armed, pending) = arm_dirs(&dirs, |dir| {
        watcher
            .watch(dir, RecursiveMode::NonRecursive)
            .map_err(|e| e.to_string())
    });

    Ok(tokio::spawn(run_watch(
        watcher,
        rx,
        plan,
        armed,
        pending,
        suppress_until,
        emit,
    )))
}

/// Stop watching the `gone` directories and poll for them again.
fn forget_dirs<W: Watcher>(
    watcher: &mut W,
    armed: &mut Vec<PathBuf>,
    pending: &mut Vec<PathBuf>,
    gone: Vec<PathBuf>,
) {
    for dir in gone {
        if armed.contains(&dir) {
            // The watch may already be gone with the directory.
            let _ = watcher.unwatch(&dir);
            armed.retain(|d| *d != dir);
            pending.push(dir);
        }
    }
}

/// The watch task: debounce file events, arm directories as they appear.
async fn run_watch<W: Watcher>(
    mut watcher: W,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<Signal>,
    plan: WatchPlan,
    mut armed: Vec<PathBuf>,
    mut pending: Vec<PathBuf>,
    suppress_until: Arc<Mutex<Option<Instant>>>,
    emit: impl Fn(Vec<PathBuf>),
) {
    let mut filter = KubeDirFilter::new(&plan);
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let mut changed: Vec<PathBuf> = tokio::select! {
            signal = rx.recv() => match signal {
                Some(Signal::Changed(first)) => first,
                Some(Signal::DirsGone(gone)) => {
                    forget_dirs(&mut watcher, &mut armed, &mut pending, gone);
                    continue;
                }
                None => return,
            },
            _ = poll.tick() => {
                let (appeared, vanished) = poll_dirs(&armed, &pending);
                forget_dirs(&mut watcher, &mut armed, &mut pending, vanished);
                let mut newly_armed = false;
                for dir in appeared {
                    if watcher.watch(&dir, RecursiveMode::NonRecursive).is_ok() {
                        pending.retain(|d| *d != dir);
                        armed.push(dir);
                        newly_armed = true;
                    }
                }
                if !newly_armed {
                    continue;
                }
                filter.learn();
                // Files may have been written before the watch was armed.
                plan.files.clone()
            }
        };
        // Debounce: swallow everything that arrives within the quiet period.
        loop {
            match tokio::time::timeout(DEBOUNCE, rx.recv()).await {
                Ok(Some(Signal::Changed(more))) => changed.extend(more),
                Ok(Some(Signal::DirsGone(gone))) => {
                    forget_dirs(&mut watcher, &mut armed, &mut pending, gone)
                }
                Ok(None) => return,
                Err(_) => break,
            }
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
            paths_for_event(&r, &files(&listed)),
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
        assert!(paths_for_event(&r, &files(&listed)).is_empty());
    }

    #[test]
    fn paths_for_event_error_and_other_return_all() {
        let listed = [PathBuf::from("/k/a"), PathBuf::from("/k/b")];
        let err: notify::Result<Event> = Err(notify::Error::generic("boom"));
        assert_eq!(paths_for_event(&err, &files(&listed)), listed.to_vec());
        let other = ev(EventKind::Other, "/k/zzz");
        assert_eq!(paths_for_event(&other, &files(&listed)), listed.to_vec());
    }

    #[test]
    fn paths_for_event_access_is_empty() {
        let listed = [PathBuf::from("/k/config")];
        let r = ev(
            EventKind::Access(notify::event::AccessKind::Any),
            "/k/config",
        );
        assert!(paths_for_event(&r, &files(&listed)).is_empty());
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
        assert_eq!(dirs_gone(&removed, &plan), vec![kube]);
        let file = ev(
            EventKind::Remove(notify::event::RemoveKind::File),
            "/home/u/.kube/config",
        );
        assert!(dirs_gone(&file, &plan).is_empty());
        let modified = ev(
            EventKind::Modify(notify::event::ModifyKind::Any),
            "/home/u/.kube",
        );
        assert!(dirs_gone(&modified, &plan).is_empty());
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
}
