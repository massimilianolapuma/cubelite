//! Tauri commands for node maintenance (#664 §6.2): cordon and uncordon, and
//! the drain: its review, its start and its stop. Each command bound to a
//! cluster takes the `context` it goes to (#685); the write guard classifies
//! them by name (#662).
//!
//! A drain runs as a task with an id, as a shell session does: its progress
//! is emitted whole as `drain-progress:{id}` on every change, and
//! `stop_drain(id)` stops it. Closing the window does not; quitting the app
//! does, and the node stays cordoned. A cluster that becomes read-only stops
//! its drains, before their next eviction.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use cubelite_core::nodes::{
    DrainPlan, DrainPlanError, DrainProgress, DrainStop, DrainTarget, DrainTiming, NodeWriteError,
};
use cubelite_core::{ExpectedCluster, KubeClient, KubeconfigError};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::cluster_access::{ClusterAccessState, ClusterKey};
use super::write_guard::Refusal;

/// Why a cordon or an uncordon was not written, as the webview receives it:
/// it matches `kind`, never the text. `not_allowed`: the sentence names the
/// cluster already.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NodeWriteFailure {
    /// RBAC refused the write.
    NotAllowed { message: String },
    /// Refused here or by the cluster, in its words.
    Failed { message: String },
    /// The context means another cluster by now.
    #[serde(untagged)]
    Refused(Refusal),
}

impl NodeWriteFailure {
    /// Why no client could be made for a write.
    fn no_client(error: KubeconfigError) -> Self {
        match Refusal::another_server(error) {
            Ok(refusal) => NodeWriteFailure::Refused(refusal),
            Err(e) => NodeWriteFailure::Failed { message: reason(e) },
        }
    }

    /// `error` of the write to `context`: a refusal of RBAC names the cluster.
    fn of(error: NodeWriteError, context: Option<&str>) -> Self {
        match (error, context) {
            (NodeWriteError::NotAllowed, Some(context)) => NodeWriteFailure::NotAllowed {
                message: format!("You are not allowed to change nodes on {context}."),
            },
            (e @ NodeWriteError::NotAllowed, None) => NodeWriteFailure::NotAllowed {
                message: e.to_string(),
            },
            (NodeWriteError::Failed(message), _) => NodeWriteFailure::Failed { message },
        }
    }
}

impl NodeWriteFailure {
    /// `error` of the drain's review on `context`: a refusal of RBAC names
    /// the cluster.
    fn of_plan(error: DrainPlanError, context: Option<&str>) -> Self {
        match (error, context) {
            (DrainPlanError::NotAllowed, Some(context)) => NodeWriteFailure::NotAllowed {
                message: format!(
                    "You are not allowed to list pods in every namespace on {context}, so the drain cannot show what it would evict."
                ),
            },
            (e @ DrainPlanError::NotAllowed, None) => NodeWriteFailure::NotAllowed {
                message: e.to_string(),
            },
            (DrainPlanError::Failed(message), _) => NodeWriteFailure::Failed { message },
        }
    }
}

/// The sentence to show: a client error's reason alone, without the
/// error-kind prefix.
fn reason(e: KubeconfigError) -> String {
    match e {
        KubeconfigError::ClientError { reason } => reason,
        other => other.to_string(),
    }
}

/// Cordon the node `name` (`schedulable` false) or uncordon it (true).
#[tauri::command]
pub async fn set_node_schedulable(
    kubeconfig_path: String,
    name: String,
    schedulable: bool,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), NodeWriteFailure> {
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected)
        .await
        .map_err(NodeWriteFailure::no_client)?;
    client
        .set_node_schedulable(&name, schedulable)
        .await
        .map_err(|e| NodeWriteFailure::of(e, Some(&context)))
}

/// What a drain of `name` would do: every pod on it, all namespaces, in its
/// group; the budgets, the room and the pool. A read.
#[tauri::command]
pub async fn drain_plan(
    kubeconfig_path: String,
    name: String,
    context: Option<String>,
) -> Result<DrainPlan, NodeWriteFailure> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| NodeWriteFailure::Failed { message: reason(e) })?;
    client
        .drain_plan(&name)
        .await
        .map_err(|e| NodeWriteFailure::of_plan(e, context.as_deref()))
}

/// The drains running, by id, and those ended a moment ago: a webview that
/// reloads finds them with [`list_drains`] (§5.4).
#[derive(Default)]
pub struct DrainState(Mutex<HashMap<String, RunningDrain>>);

/// How long an ended drain stays listed: long enough for a webview that
/// listed it running to read its end, not so long that an old end shows
/// again after a reload.
const ENDED_KEPT: Duration = Duration::from_secs(60);

/// One drain: where, its stop, and its last progress.
struct RunningDrain {
    kubeconfig_path: String,
    context: String,
    /// What the context meant when it started: its evictions go there.
    expected: ExpectedCluster,
    /// What its access is kept under.
    cluster: ClusterKey,
    node: String,
    stop: DrainStop,
    progress: Option<DrainProgress>,
    /// When its last progress, the one with its end, arrived.
    ended_at: Option<Instant>,
}

/// A drain as `list_drains` gives it to the webview.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct DrainInfo {
    pub id: String,
    pub kubeconfig_path: String,
    pub context: String,
    /// What its context meant when it started. What the webview does about
    /// this drain later, such as Uncordon, is meant for that cluster.
    pub expected: ExpectedCluster,
    pub node: String,
    /// Its last progress; null before the first one.
    pub progress: Option<DrainProgress>,
}

impl DrainState {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, RunningDrain>> {
        // A panic while holding the lock leaves plain data behind: keep it.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Forget the drains that ended more than [`ENDED_KEPT`] before `now`.
    fn prune(drains: &mut HashMap<String, RunningDrain>, now: Instant) {
        drains.retain(|_, d| {
            d.ended_at
                .is_none_or(|at| now.saturating_duration_since(at) < ENDED_KEPT)
        });
    }

    /// Record the drain `id` of `node` on `context`, and give its stop. At
    /// most one drain runs per node of a cluster (§5.4); one that ended makes room. An id
    /// is never used twice.
    fn begin(
        &self,
        id: &str,
        kubeconfig_path: &str,
        context: &str,
        expected: &ExpectedCluster,
        node: &str,
        now: Instant,
    ) -> Result<DrainStop, String> {
        let mut drains = self.lock();
        Self::prune(&mut drains, now);
        let cluster = ClusterKey::expected(context, expected);
        let same_node = |d: &RunningDrain| d.node == node && d.cluster == cluster;
        if drains
            .values()
            .any(|d| same_node(d) && d.ended_at.is_none())
        {
            return Err(format!("{node} is being drained already."));
        }
        if drains.contains_key(id) {
            return Err("This drain was started already.".to_string());
        }
        drains.retain(|_, d| !same_node(d));
        let stop = DrainStop::new();
        drains.insert(
            id.to_string(),
            RunningDrain {
                kubeconfig_path: kubeconfig_path.to_string(),
                context: context.to_string(),
                expected: expected.clone(),
                cluster,
                node: node.to_string(),
                stop: stop.clone(),
                progress: None,
                ended_at: None,
            },
        );
        Ok(stop)
    }

    /// Keep `progress` as the last of the drain `id`.
    fn record(&self, id: &str, progress: &DrainProgress, now: Instant) {
        if let Some(drain) = self.lock().get_mut(id) {
            if progress.end.is_some() {
                drain.ended_at = Some(now);
            }
            drain.progress = Some(progress.clone());
        }
    }

    /// Stop the drain `id`; true when it was running.
    fn stop(&self, id: &str) -> bool {
        match self.lock().get(id) {
            Some(drain) if drain.ended_at.is_none() => {
                drain.stop.stop();
                true
            }
            _ => false,
        }
    }

    /// Stop the running drains of every cluster that may not be written now,
    /// as `may_write` answers for it.
    fn stop_locked(&self, may_write: impl Fn(&ClusterKey) -> bool) {
        // Copied out first: a drain that reports its progress does not wait
        // for the answers.
        let running: Vec<(ClusterKey, DrainStop)> = self
            .lock()
            .values()
            .filter(|d| d.ended_at.is_none())
            .map(|d| (d.cluster.clone(), d.stop.clone()))
            .collect();
        for (cluster, stop) in running {
            if !may_write(&cluster) {
                stop.stop_read_only();
            }
        }
    }

    /// The task of the drain `id` is over, however it ended. One that
    /// reported its end stays listed for a while; one that did not (its
    /// client could not be built, or it panicked) is forgotten.
    fn finish(&self, id: &str) {
        let mut drains = self.lock();
        if drains.get(id).is_some_and(|d| d.ended_at.is_none()) {
            drains.remove(id);
        }
    }

    /// Every drain running, and those ended within [`ENDED_KEPT`], by id.
    fn list(&self, now: Instant) -> Vec<DrainInfo> {
        let mut drains = self.lock();
        Self::prune(&mut drains, now);
        let mut list: Vec<DrainInfo> = drains
            .iter()
            .map(|(id, d)| DrainInfo {
                id: id.clone(),
                kubeconfig_path: d.kubeconfig_path.clone(),
                context: d.context.clone(),
                expected: d.expected.clone(),
                node: d.node.clone(),
                progress: d.progress.clone(),
            })
            .collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }
}

/// Stop the drains of every cluster that is read-only now: called after each
/// change of the cluster settings and once a second, so a drain that only
/// waits ends too. The drain itself asks before each eviction.
pub(crate) fn stop_locked_drains<R: Runtime>(app: &AppHandle<R>) {
    let (Some(drains), Some(access)) = (
        app.try_state::<DrainState>(),
        app.try_state::<ClusterAccessState>(),
    ) else {
        return;
    };
    drains.stop_locked(|cluster| access.write_allowed(cluster));
}

/// Whether `cluster` may be written now, for a drain about to write: not
/// before the settings are loaded.
fn may_write<R: Runtime>(app: &AppHandle<R>, cluster: &ClusterKey) -> bool {
    app.try_state::<ClusterAccessState>()
        .is_some_and(|access| access.write_allowed(cluster))
}

/// Runs its closure when dropped: at the end of a task, whether it returned
/// or panicked.
struct OnDrop<F: FnMut()>(F);

impl<F: FnMut()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

/// Start the drain of `name` reviewed by the user: cordon it first unless
/// it is cordoned now, then evict `pods` (each with its reviewed UID).
/// `drain_id` is chosen by the webview, so it listens to
/// `drain-progress:{drain_id}` before the first progress is sent; it is
/// returned. The id is recorded before anything else, so a Stop sent while
/// the client is built is not lost. A write: refused on a read-only cluster
/// (#662), and stopped when the cluster becomes read-only while it runs.
#[tauri::command]
pub async fn start_drain<R: Runtime>(
    app: AppHandle<R>,
    kubeconfig_path: String,
    drain_id: String,
    name: String,
    pods: Vec<DrainTarget>,
    context: String,
    expected: ExpectedCluster,
) -> Result<String, NodeWriteFailure> {
    let stop = app
        .state::<DrainState>()
        .begin(
            &drain_id,
            &kubeconfig_path,
            &context,
            &expected,
            &name,
            Instant::now(),
        )
        .map_err(|message| NodeWriteFailure::Failed { message })?;
    // Every eviction goes through this client: to the server it is made for,
    // whatever the kubeconfig says by then.
    let client = match KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await {
        Ok(client) => client,
        Err(e) => {
            app.state::<DrainState>().finish(&drain_id);
            return Err(NodeWriteFailure::no_client(e));
        }
    };
    let cluster = ClusterKey::expected(&context, &expected);
    let id = drain_id.clone();
    tauri::async_runtime::spawn(async move {
        let event = format!("drain-progress:{id}");
        let ended = app.clone();
        let ended_id = id.clone();
        let _finish = OnDrop(move || ended.state::<DrainState>().finish(&ended_id));
        let drains = app.state::<DrainState>();
        client
            .drain(
                &name,
                pods,
                DrainTiming::default(),
                &stop,
                || may_write(&app, &cluster),
                |progress| {
                    drains.record(&id, progress, Instant::now());
                    // Ignore emit errors: the window may have been closed.
                    let _ = app.emit(&event, progress);
                },
            )
            .await;
    });
    Ok(drain_id)
}

/// Stop the drain `drain_id`: no new eviction is asked; pods already evicted
/// finish terminating. Succeeds when it already ended. Writes nothing, so it
/// runs on a read-only cluster too.
#[tauri::command]
pub async fn stop_drain<R: Runtime>(app: AppHandle<R>, drain_id: String) -> Result<(), String> {
    app.state::<DrainState>().stop(&drain_id);
    Ok(())
}

/// The drains running, and those ended within a minute, with their last
/// progress: a webview that reloads listens to them again. A read.
#[tauri::command]
pub async fn list_drains<R: Runtime>(app: AppHandle<R>) -> Result<Vec<DrainInfo>, String> {
    Ok(app.state::<DrainState>().list(Instant::now()))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

    use cubelite_core::nodes::{CordonStep, DrainEnd};

    use tauri::test::MockRuntime;

    use super::*;
    use crate::commands::cluster_access::{
        make_cluster_read_only, tick_once, TestClock, UnlockFor, FILE_NAME,
    };
    use crate::commands::test_cluster::expected_in;
    use crate::commands::ts_parity::{keys, ts_fields, ts_union};

    #[test]
    fn a_refusal_of_rbac_names_the_cluster() {
        assert_eq!(
            serde_json::to_value(NodeWriteFailure::of(
                NodeWriteError::NotAllowed,
                Some("prod-aks")
            ))
            .expect("json"),
            json!({
                "kind": "not_allowed",
                "message": "You are not allowed to change nodes on prod-aks."
            })
        );
        assert_eq!(
            NodeWriteFailure::of(NodeWriteError::NotAllowed, None),
            NodeWriteFailure::NotAllowed {
                message: "You are not allowed to change nodes.".into()
            }
        );
    }

    #[test]
    fn any_other_refusal_keeps_the_cluster_s_words() {
        let words = "admission webhook \"policy.example\" denied the request";
        assert_eq!(
            serde_json::to_value(NodeWriteFailure::of(
                NodeWriteError::Failed(words.into()),
                Some("prod-aks")
            ))
            .expect("json"),
            json!({ "kind": "failed", "message": words })
        );
    }

    #[tokio::test]
    async fn a_kubeconfig_that_cannot_be_loaded_is_a_failure_in_its_words() {
        // No cluster is reached: the client is never built.
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("missing.yaml");
        let path = missing.to_str().expect("utf-8 path").to_string();
        let failure = set_node_schedulable(
            path.clone(),
            "aks-pool1-1".into(),
            false,
            "prod-aks".into(),
            ExpectedCluster::default(),
        )
        .await
        .expect_err("no kubeconfig");
        assert_eq!(
            failure,
            NodeWriteFailure::Failed {
                message: format!("kubeconfig file not found: {path}")
            }
        );
    }

    #[test]
    fn a_client_error_is_its_reason_alone() {
        let reason_alone = reason(KubeconfigError::ClientError {
            reason: "no such context: prod-aks".into(),
        });
        assert_eq!(reason_alone, "no such context: prod-aks");
    }

    #[test]
    fn a_refused_list_of_the_node_s_pods_names_the_cluster() {
        assert_eq!(
            NodeWriteFailure::of_plan(DrainPlanError::NotAllowed, Some("prod-aks")),
            NodeWriteFailure::NotAllowed {
                message: "You are not allowed to list pods in every namespace on prod-aks, so the drain cannot show what it would evict.".into()
            }
        );
        assert_eq!(
            NodeWriteFailure::of_plan(
                DrainPlanError::Failed("etcd is down".into()),
                Some("prod-aks")
            ),
            NodeWriteFailure::Failed {
                message: "etcd is down".into()
            }
        );
    }

    const KC: &str = "/home/u/.kube/config";

    fn progress(end: Option<DrainEnd>) -> DrainProgress {
        DrainProgress {
            node: "aks-pool1-1".into(),
            cordon: CordonStep::Done,
            pods: vec![],
            arrived: vec![],
            end,
        }
    }

    /// What the contexts of these drains mean.
    fn there() -> ExpectedCluster {
        ExpectedCluster {
            cluster_server: Some("https://a:6443".to_string()),
            ..ExpectedCluster::default()
        }
    }

    #[test]
    fn one_drain_per_node_and_cluster() {
        let drains = DrainState::default();
        let t = Instant::now();
        let stop = drains
            .begin("d1", KC, "prod-aks", &there(), "aks-pool1-1", t)
            .expect("first");
        assert_eq!(
            drains
                .begin("d2", KC, "prod-aks", &there(), "aks-pool1-1", t)
                .err(),
            Some("aks-pool1-1 is being drained already.".to_string())
        );
        // The same name on another cluster is another node.
        assert!(drains
            .begin("d3", KC, "dev-aks", &there(), "aks-pool1-1", t)
            .is_ok());
        assert_eq!(
            drains
                .begin("d1", KC, "prod-aks", &there(), "aks-pool1-2", t)
                .err(),
            Some("This drain was started already.".to_string())
        );

        assert!(!stop.is_stopped());
        assert!(drains.stop("d1"));
        assert!(stop.is_stopped());
        drains.record("d1", &progress(Some(DrainEnd::Stopped)), t);
        drains.finish("d1");
        assert!(!drains.stop("d1"), "an ended drain has nothing to stop");
        // An ended drain makes room for the next one, which replaces it.
        assert!(drains
            .begin("d4", KC, "prod-aks", &there(), "aks-pool1-1", t)
            .is_ok());
        let ids: Vec<String> = drains.list(t).into_iter().map(|d| d.id).collect();
        assert_eq!(ids, ["d3", "d4"]);
    }

    #[test]
    fn the_list_gives_each_drain_with_its_last_progress_and_an_end_for_a_minute() {
        let drains = DrainState::default();
        let t = Instant::now();
        drains
            .begin("d1", KC, "prod-aks", &there(), "aks-pool1-1", t)
            .expect("begin");
        assert_eq!(
            drains.list(t),
            [DrainInfo {
                id: "d1".into(),
                kubeconfig_path: KC.into(),
                context: "prod-aks".into(),
                expected: there(),
                node: "aks-pool1-1".into(),
                progress: None,
            }]
        );
        drains.record("d1", &progress(None), t);
        assert_eq!(drains.list(t)[0].progress, Some(progress(None)));
        drains.record("d1", &progress(Some(DrainEnd::Drained)), t);
        drains.finish("d1");
        let later = t + Duration::from_secs(59);
        assert_eq!(
            drains.list(later)[0].progress,
            Some(progress(Some(DrainEnd::Drained)))
        );
        assert!(drains.list(t + Duration::from_secs(60)).is_empty());
        assert_eq!(
            serde_json::to_value(DrainInfo {
                id: "d1".into(),
                kubeconfig_path: KC.into(),
                context: "c".into(),
                expected: there(),
                node: "n".into(),
                progress: None,
            })
            .expect("json")
            .as_object()
            .expect("object")
            .keys()
            .cloned()
            .collect::<BTreeSet<String>>(),
            ts_fields("DrainInfo")
        );
    }

    #[test]
    fn a_task_that_panics_is_forgotten() {
        let drains = DrainState::default();
        drains
            .begin(
                "d1",
                KC,
                "prod-aks",
                &there(),
                "aks-pool1-1",
                Instant::now(),
            )
            .expect("begin");
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _finish = OnDrop(|| drains.finish("d1"));
            panic!("the drain task panicked");
        }));
        assert!(panicked.is_err());
        assert!(drains.list(Instant::now()).is_empty());
        // The node can be drained again.
        assert!(drains
            .begin(
                "d2",
                KC,
                "prod-aks",
                &there(),
                "aks-pool1-1",
                Instant::now()
            )
            .is_ok());
    }

    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(DrainState::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("app")
    }

    #[tokio::test]
    async fn the_id_is_recorded_before_the_client_is_built_and_forgotten_when_it_fails() {
        let app = mock_app();
        let dir = tempfile::tempdir().expect("tempdir");
        let missing = dir.path().join("missing.yaml");
        let path = missing.to_str().expect("utf-8 path").to_string();

        // A drain of the node runs: a second start is refused before any
        // kubeconfig is read, so the id is recorded first.
        app.state::<DrainState>()
            .begin(
                "d1",
                KC,
                "prod-aks",
                &there(),
                "aks-pool1-1",
                Instant::now(),
            )
            .expect("begin");
        let refused = start_drain(
            app.handle().clone(),
            path.clone(),
            "d2".into(),
            "aks-pool1-1".into(),
            vec![],
            "prod-aks".into(),
            there(),
        )
        .await;
        assert_eq!(
            refused,
            Err(NodeWriteFailure::Failed {
                message: "aks-pool1-1 is being drained already.".into()
            })
        );

        // A client that cannot be built leaves nothing behind.
        let failed = start_drain(
            app.handle().clone(),
            path.clone(),
            "d3".into(),
            "aks-pool1-2".into(),
            vec![],
            "prod-aks".into(),
            ExpectedCluster::default(),
        )
        .await;
        assert_eq!(
            failed,
            Err(NodeWriteFailure::Failed {
                message: format!("kubeconfig file not found: {path}")
            })
        );
        let ids: Vec<String> = list_drains(app.handle().clone())
            .await
            .expect("list")
            .into_iter()
            .map(|d| d.id)
            .collect();
        assert_eq!(ids, ["d1"]);
        stop_drain(app.handle().clone(), "d1".into())
            .await
            .expect("stop");
    }

    const PROD: &str = "aks-prod-01-emm";

    /// `context` where these drains run.
    fn on(context: &str) -> ClusterKey {
        ClusterKey::expected(context, &there())
    }

    /// A mock app with its cluster settings in `dir`, at a time set by hand.
    fn app_with_access(dir: &tempfile::TempDir) -> (tauri::App<MockRuntime>, TestClock) {
        let clock = TestClock::at(1_800_000_000);
        let (access, _) = ClusterAccessState::load(dir.path().join(FILE_NAME));
        let app = mock_app();
        app.manage(access.with_clock(clock.reader()));
        (app, clock)
    }

    fn begin(app: &tauri::App<MockRuntime>, id: &str, context: &str) -> DrainStop {
        app.state::<DrainState>()
            .begin(id, KC, context, &there(), "aks-pool1-1", Instant::now())
            .expect("begin")
    }

    #[test]
    fn the_end_of_a_timed_unlock_stops_the_drains_of_its_cluster_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (app, clock) = app_with_access(&dir);
        app.state::<ClusterAccessState>()
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("unlock");
        let prod = begin(&app, "d1", PROD);
        let other = begin(&app, "d2", "minikube");
        let start = clock.now();

        clock.set(start + Duration::from_secs(299));
        tick_once(app.handle());
        assert!(!prod.is_stopped());

        clock.set(start + Duration::from_secs(301));
        tick_once(app.handle());
        assert!(prod.is_stopped());
        assert!(!other.is_stopped());
    }

    #[tokio::test]
    async fn make_read_only_has_stopped_the_drains_when_it_answers() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (app, _) = app_with_access(&dir);
        let minikube = begin(&app, "d1", "minikube");
        let other = begin(&app, "d2", "kind-dev");
        make_cluster_read_only(
            app.handle().clone(),
            app.state(),
            "minikube".into(),
            there().cluster_server,
            None,
        )
        .await
        .expect("read-only");
        assert!(minikube.is_stopped());
        assert!(!other.is_stopped());
    }

    #[test]
    fn a_lock_made_by_another_instance_stops_the_drains_at_the_next_tick() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (app, _) = app_with_access(&dir);
        app.state::<ClusterAccessState>()
            .make_writable(&on(PROD), UnlockFor::Always)
            .expect("writable");
        let prod = begin(&app, "d1", PROD);
        let (other, _) = ClusterAccessState::load(dir.path().join(FILE_NAME));
        other.make_read_only(&on(PROD)).expect("locked elsewhere");
        // A write check has read the change already: the tick still acts on it.
        assert!(!app.state::<ClusterAccessState>().write_allowed(&on(PROD)));
        tick_once(app.handle());
        assert!(prod.is_stopped());
    }

    #[test]
    fn a_name_that_goes_to_another_server_leaves_the_drains_of_the_first_without_its_unlock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (app, _) = app_with_access(&dir);
        let access = app.state::<ClusterAccessState>();
        for context in [PROD, "eu-prod"] {
            access
                .make_writable(&on(context), UnlockFor::Minutes(60))
                .expect("unlock");
        }
        let prod = begin(&app, "d1", PROD);
        let other = begin(&app, "d2", "eu-prod");
        access.settings(&[
            ClusterKey::new(PROD, Some("https://b:6443"), None),
            on("eu-prod"),
        ]);
        tick_once(app.handle());
        assert!(prod.is_stopped());
        assert!(!other.is_stopped());
    }

    #[test]
    fn a_node_of_the_same_name_on_another_server_is_another_node() {
        let drains = DrainState::default();
        let elsewhere = ExpectedCluster {
            cluster_server: Some("https://b:6443".to_string()),
            ..there()
        };
        let mut begin = |id: &str, on: &ExpectedCluster| {
            drains.begin(id, KC, PROD, on, "aks-pool1-1", Instant::now())
        };
        assert!(begin("d1", &there()).is_ok());
        assert!(begin("d2", &elsewhere).is_ok());
        assert!(begin("d3", &elsewhere).is_err());
    }

    /// An API server on this machine for a node cordoned already: every
    /// eviction is accepted, after `on_eviction`, and no pod ever goes.
    async fn api_server(on_eviction: impl Fn() + Send + Sync + 'static) -> (String, Evictions) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let evictions = Evictions::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("address"));
        let (seen, on_eviction) = (evictions.clone(), std::sync::Arc::new(on_eviction));
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (seen, on_eviction) = (seen.clone(), on_eviction.clone());
                tokio::spawn(async move {
                    let mut buffer = Vec::new();
                    loop {
                        // One request: its head, then its body.
                        let head = loop {
                            if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                                break at + 4;
                            }
                            if socket.read_buf(&mut buffer).await.unwrap_or(0) == 0 {
                                return;
                            }
                        };
                        let text = String::from_utf8_lossy(&buffer[..head]).to_lowercase();
                        let length: usize = text
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .map_or(0, |l| l.trim().parse().expect("length"));
                        while buffer.len() < head + length {
                            if socket.read_buf(&mut buffer).await.unwrap_or(0) == 0 {
                                return;
                            }
                        }
                        buffer.drain(..head + length);
                        let path = text.split_whitespace().nth(1).unwrap_or_default();
                        let pod = path.split(['/', '?']).nth(6).unwrap_or_default();
                        let body = if path.contains("/eviction") {
                            seen.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            on_eviction();
                            json!({ "kind": "Status", "apiVersion": "v1", "status": "Success", "code": 201 })
                        } else if path.starts_with("/api/v1/nodes/") {
                            json!({ "metadata": { "name": "aks-pool1-1" }, "spec": { "unschedulable": true } })
                        } else if path.starts_with("/api/v1/pods") {
                            json!({ "kind": "PodList", "apiVersion": "v1", "metadata": {}, "items": [] })
                        } else {
                            json!({ "metadata": { "name": pod, "namespace": "default", "uid": format!("uid-{pod}") } })
                        }
                        .to_string();
                        let answer = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        if socket.write_all(answer.as_bytes()).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        (url, evictions)
    }

    /// How many evictions were asked for.
    #[derive(Clone, Default)]
    struct Evictions(std::sync::Arc<std::sync::atomic::AtomicUsize>);

    #[tokio::test(flavor = "multi_thread")]
    async fn a_drain_asks_for_nothing_more_once_another_instance_locks_its_cluster() {
        // Nobody presses the stop: no ticker runs here. The lock lands while
        // the first evictions are being answered; each eviction asks first.
        let dir = tempfile::tempdir().expect("tempdir");
        let (app, _) = app_with_access(&dir);
        // The server below, once it has its port.
        let here = std::sync::Arc::new(std::sync::OnceLock::new());
        let locked = here.clone();
        let settings = dir.path().join(FILE_NAME);
        let (url, evictions) = api_server(move || {
            let (other, _) = ClusterAccessState::load(settings.clone());
            let here = locked.get().expect("known by the first eviction");
            other.make_read_only(here).expect("locked elsewhere");
        })
        .await;
        let cluster = here.get_or_init(|| ClusterKey::new("minikube", Some(&url), None));
        assert!(app.state::<ClusterAccessState>().write_allowed(cluster));
        let kubeconfig = dir.path().join("config");
        std::fs::write(
            &kubeconfig,
            json!({
                "apiVersion": "v1", "kind": "Config", "current-context": "minikube",
                "clusters": [{ "name": "c", "cluster": { "server": url } }],
                "users": [{ "name": "u", "user": {} }],
                "contexts": [{ "name": "minikube", "context": { "cluster": "c", "user": "u" } }],
            })
            .to_string(),
        )
        .expect("kubeconfig");
        let pods = (0..30)
            .map(|i| DrainTarget {
                namespace: "default".into(),
                name: format!("p{i}"),
                uid: format!("uid-p{i}"),
            })
            .collect();
        start_drain(
            app.handle().clone(),
            kubeconfig.to_str().expect("utf-8").to_string(),
            "d1".into(),
            "aks-pool1-1".into(),
            pods,
            "minikube".into(),
            expected_in(&kubeconfig, "minikube"),
        )
        .await
        .expect("started");
        let progress = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let last = app.state::<DrainState>().list(Instant::now());
                match last.into_iter().next().and_then(|d| d.progress) {
                    Some(p) if p.end.is_some() => break p,
                    _ => tokio::time::sleep(Duration::from_millis(20)).await,
                }
            }
        })
        .await
        .expect("it ends");
        assert_eq!(progress.end, Some(DrainEnd::ReadOnly));
        let asked = evictions.0.load(std::sync::atomic::Ordering::SeqCst);
        // The ones in flight when the lock landed, and no other.
        assert!((1..=5).contains(&asked), "{asked} evictions");
        assert_eq!(progress.cordon, CordonStep::Already);
    }

    #[test]
    fn the_drain_types_have_the_serde_fields() {
        use crate::commands::ts_parity::names;
        use cubelite_core::limits::Amounts;
        use cubelite_core::nodes::{
            BudgetInfo, DrainGroup, DrainPod, NodePool, PlanGap, PlanPart, PodDrainState, PodOwner,
            PodProgress, PodRef, Room,
        };

        let pod = DrainPod {
            namespace: "n".into(),
            name: "p".into(),
            uid: "u".into(),
            group: DrainGroup::Recreated,
            controller: Some(PodOwner {
                kind: "ReplicaSet".into(),
                name: "r".into(),
            }),
            empty_dir: vec![],
            requests: Amounts::default(),
        };
        let budget = BudgetInfo {
            namespace: "n".into(),
            name: "b".into(),
            disruptions_allowed: 0,
            current_healthy: 1,
            desired_healthy: 1,
            expected_pods: 1,
            min_available: None,
            max_unavailable: None,
            pods: vec![],
        };
        let plan = DrainPlan {
            node: "x".into(),
            cordoned: false,
            pods: vec![pod.clone()],
            budgets: vec![budget.clone()],
            room: Some(Room::default()),
            pool: Some(NodePool {
                provider: "AKS".into(),
                name: "p".into(),
            }),
            missing: vec![PlanGap {
                part: PlanPart::Room,
                reason: "r".into(),
            }],
        };
        assert_eq!(ts_fields("DrainPlan"), keys(&plan));
        assert_eq!(ts_fields("DrainPod"), keys(&pod));
        assert_eq!(
            ts_fields("PodOwner"),
            keys(&PodOwner {
                kind: "k".into(),
                name: "n".into()
            })
        );
        assert_eq!(ts_fields("BudgetInfo"), keys(&budget));
        assert_eq!(ts_fields("DrainRoom"), keys(&Room::default()));
        assert_eq!(
            ts_fields("NodePool"),
            keys(&NodePool {
                provider: "AKS".into(),
                name: "p".into()
            })
        );
        assert_eq!(
            ts_fields("PlanGap"),
            keys(&PlanGap {
                part: PlanPart::Budgets,
                reason: "r".into()
            })
        );
        assert_eq!(
            ts_union("DrainGroup"),
            names(&[
                DrainGroup::Recreated,
                DrainGroup::Deleted,
                DrainGroup::Finished,
                DrainGroup::DaemonSet,
                DrainGroup::Static,
            ])
        );
        assert_eq!(
            ts_union("PlanPart"),
            names(&[PlanPart::Budgets, PlanPart::Room])
        );

        let progress = DrainProgress {
            node: "x".into(),
            cordon: CordonStep::Done,
            pods: vec![PodProgress {
                namespace: "n".into(),
                name: "p".into(),
                state: PodDrainState::Gone,
            }],
            arrived: vec![PodRef {
                namespace: "n".into(),
                name: "q".into(),
            }],
            end: Some(DrainEnd::Drained),
        };
        assert_eq!(ts_fields("DrainProgress"), keys(&progress));
        assert_eq!(
            ts_fields("PodRef"),
            keys(&PodRef {
                namespace: "n".into(),
                name: "q".into()
            })
        );
        assert_eq!(
            ts_union("DrainEnd"),
            names(&[
                DrainEnd::Drained,
                DrainEnd::Arrived,
                DrainEnd::Stopped,
                DrainEnd::ReadOnly,
                DrainEnd::TimedOut,
                DrainEnd::Refused
            ])
        );
        // Each state's fields, beside its name and the pod's.
        let states = [
            PodDrainState::Waiting,
            PodDrainState::Evicting,
            PodDrainState::WaitingForBudget {
                refusals: 1,
                seconds_left: 2,
                message: "m".into(),
            },
            PodDrainState::Terminating,
            PodDrainState::Gone,
            PodDrainState::Refused {
                message: "m".into(),
            },
        ];
        let mut state_names = BTreeSet::new();
        for state in states {
            let value = serde_json::to_value(PodProgress {
                namespace: "n".into(),
                name: "p".into(),
                state,
            })
            .expect("json");
            state_names.insert(value["state"].as_str().expect("state").to_string());
            let fields: BTreeSet<String> =
                value.as_object().expect("object").keys().cloned().collect();
            assert!(fields.is_subset(&ts_fields("PodProgress")), "{fields:?}");
        }
        assert_eq!(ts_union("PodDrainStateKind"), state_names);
        let steps = [
            CordonStep::Already,
            CordonStep::Pending,
            CordonStep::Done,
            CordonStep::NotAllowed,
            CordonStep::Failed {
                message: "m".into(),
            },
        ];
        let mut step_names = BTreeSet::new();
        for step in steps {
            let value = serde_json::to_value(&step).expect("json");
            step_names.insert(value["state"].as_str().expect("state").to_string());
            let fields: BTreeSet<String> =
                value.as_object().expect("object").keys().cloned().collect();
            assert!(fields.is_subset(&ts_fields("CordonStep")), "{fields:?}");
        }
        assert_eq!(ts_union("CordonStepKind"), step_names);
    }

    #[test]
    fn the_typescript_type_has_the_serde_fields() {
        for failure in [
            NodeWriteFailure::NotAllowed {
                message: "m".into(),
            },
            NodeWriteFailure::Failed {
                message: "m".into(),
            },
        ] {
            assert_eq!(ts_fields("NodeWriteFailure"), keys(&failure));
        }
        let kinds: BTreeSet<String> = ["not_allowed", "failed"].map(String::from).into();
        assert_eq!(ts_union("NodeWriteFailureKind"), kinds);
    }
}
