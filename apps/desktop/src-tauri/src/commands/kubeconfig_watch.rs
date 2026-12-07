//! Live reload of kubeconfig files (spec §3.1).
//!
//! Watches the parent directories of the listed files (editors and
//! `aws eks update-kubeconfig` replace files atomically, which a per-file
//! watch would miss), keeps only events for listed files, debounces them and
//! emits one `kubeconfig-changed` event with the changed paths.
//!
//! What is watched follows the origin of the list, not what loaded (#740): the
//! custom list, the `KUBECONFIG` files, or by default the whole `~/.kube`
//! directory, so a first `~/.kube/config` or a new kubeconfig there is seen.
//! A directory that does not exist yet (no `~/.kube` at all) is polled for and
//! watched once it appears; the watch then reports a change, since the files
//! may have been written before it was armed. Polling, not a watch on the
//! nearest existing parent: on macOS a watch on the home directory receives
//! every file event under it.

use notify::{Event, EventKind, RecursiveMode, Watcher};
use serde::Serialize;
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
    /// A directory whose non-hidden direct entries all count, as default
    /// resolution merges them (`discover_kubeconfig_files`).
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

/// Split `dirs` into (existing, missing) using `Path::is_dir`.
pub fn partition_existing_dirs(dirs: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    dirs.iter().cloned().partition(|d| d.is_dir())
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

/// Start watching `plan`: `emit` receives each debounced batch of changed
/// paths outside a self-write window. Directories missing now are polled for
/// and watched when they appear. The returned task owns the watcher; aborting
/// it stops the watch.
pub fn start_watch(
    plan: WatchPlan,
    suppress_until: Arc<Mutex<Option<Instant>>>,
    emit: impl Fn(Vec<PathBuf>) + Send + 'static,
) -> Result<JoinHandle<()>, String> {
    if plan.files.is_empty() && plan.discover.is_none() {
        return Err("no kubeconfig paths to watch".to_string());
    }

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Vec<PathBuf>>();
    let callback_plan = plan.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
        let matched = paths_for_event(&result, &callback_plan);
        if !matched.is_empty() {
            // Ignore send errors: the debounce task is gone, so is the watch.
            let _ = tx.send(matched);
        }
    })
    .map_err(|e| e.to_string())?;

    let (existing, pending) = partition_existing_dirs(&plan.dirs());
    let mut failures: Vec<String> = Vec::new();
    let mut armed: Vec<PathBuf> = Vec::new();
    for dir in existing {
        match watcher.watch(&dir, RecursiveMode::NonRecursive) {
            Ok(()) => armed.push(dir),
            Err(e) => failures.push(format!("{}: {e}", dir.display())),
        }
    }
    if armed.is_empty() && pending.is_empty() {
        return Err(format!(
            "cannot watch any kubeconfig directory: {}",
            failures.join("; ")
        ));
    }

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

/// The watch task: debounce file events, arm directories as they appear.
async fn run_watch<W: Watcher>(
    mut watcher: W,
    mut rx: tokio::sync::mpsc::UnboundedReceiver<Vec<PathBuf>>,
    plan: WatchPlan,
    mut armed: Vec<PathBuf>,
    mut pending: Vec<PathBuf>,
    suppress_until: Arc<Mutex<Option<Instant>>>,
    emit: impl Fn(Vec<PathBuf>),
) {
    let mut poll = tokio::time::interval(POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let mut changed: Vec<PathBuf> = tokio::select! {
            first = rx.recv() => match first {
                Some(first) => first,
                None => return,
            },
            _ = poll.tick() => {
                let (appeared, vanished) = poll_dirs(&armed, &pending);
                for dir in vanished {
                    // The watch may already be gone with the directory.
                    let _ = watcher.unwatch(&dir);
                    armed.retain(|d| *d != dir);
                    pending.push(dir);
                }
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
                // Files may have been written before the watch was armed.
                plan.files.clone()
            }
        };
        // Debounce: swallow everything that arrives within the quiet period.
        loop {
            match tokio::time::timeout(DEBOUNCE, rx.recv()).await {
                Ok(Some(more)) => changed.extend(more),
                Ok(None) => return,
                Err(_) => break,
            }
        }
        changed.sort();
        changed.dedup();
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
    fn partition_existing_dirs_splits() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let present = tmp.path().to_path_buf();
        let missing = tmp.path().join("nope");
        let (e, m) = partition_existing_dirs(&[present.clone(), missing.clone()]);
        assert_eq!(e, vec![present]);
        assert_eq!(m, vec![missing]);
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
    fn the_default_plan_counts_every_visible_file_in_the_kube_dir() {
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

    /// A real watch on a temporary home: `emit` sends each batch on a channel.
    fn watch_home(plan: WatchPlan) -> (JoinHandle<()>, std::sync::mpsc::Receiver<Vec<PathBuf>>) {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = start_watch(plan, Arc::default(), move |changed| {
            let _ = tx.send(changed);
        })
        .expect("watch starts");
        (handle, rx)
    }

    /// Wait (off the runtime's thread) for a batch holding `path`.
    async fn changed(rx: std::sync::mpsc::Receiver<Vec<PathBuf>>, path: PathBuf) -> bool {
        tokio::task::spawn_blocking(move || {
            let until = Instant::now() + Duration::from_secs(15);
            while let Some(left) = until.checked_duration_since(Instant::now()) {
                match rx.recv_timeout(left) {
                    Ok(batch) if batch.contains(&path) => return true,
                    Ok(_) => continue,
                    Err(_) => return false,
                }
            }
            false
        })
        .await
        .expect("join")
    }

    /// Canonical, so event paths (macOS reports /private/var for /var) match.
    fn temp_home() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().expect("tempdir");
        let home = tmp.path().canonicalize().expect("canonical");
        (tmp, home)
    }

    const KUBECONFIG: &str = "apiVersion: v1\nkind: Config\ncontexts: []\n";

    /// #740: with no `~/.kube` at start, creating it and a config is seen.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_kube_dir_created_after_the_start_is_watched() {
        let (_tmp, home) = temp_home();
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        std::fs::write(kube.join("config"), KUBECONFIG).expect("write");
        assert!(changed(rx, kube.join("config")).await);
        handle.abort();
    }

    /// #740: a new kubeconfig file in an existing `~/.kube` is seen.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_new_file_in_the_kube_dir_is_seen() {
        let (_tmp, home) = temp_home();
        let kube = home.join(".kube");
        std::fs::create_dir(&kube).expect("mkdir");
        let (handle, rx) = watch_home(plan_watch(Vec::new(), None, Some(&home)));
        // Let the watch settle before the write (FSEvents starts asynchronously).
        tokio::time::sleep(Duration::from_millis(300)).await;
        std::fs::write(kube.join("team.yaml"), KUBECONFIG).expect("write");
        assert!(changed(rx, kube.join("team.yaml")).await);
        handle.abort();
    }

    /// A listed file whose directory is created later is seen too.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_listed_file_in_a_later_directory_is_seen() {
        let (_tmp, home) = temp_home();
        let file = home.join("later").join("kubeconfig");
        let (handle, rx) = watch_home(files(std::slice::from_ref(&file)));
        std::fs::create_dir(home.join("later")).expect("mkdir");
        std::fs::write(&file, KUBECONFIG).expect("write");
        assert!(changed(rx, file).await);
        handle.abort();
    }
}
