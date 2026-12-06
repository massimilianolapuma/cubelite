//! Tauri commands for node maintenance (#664 §6.2): cordon and uncordon, and
//! the drain: its review, its start and its stop. Each command bound to a
//! cluster takes the `context` it goes to (#685); the write guard classifies
//! them by name (#662).
//!
//! A drain runs as a task with an id, as a shell session does: its progress
//! is emitted whole as `drain-progress:{id}` on every change, and
//! `stop_drain(id)` stops it. Closing the window does not; quitting the app
//! does, and the node stays cordoned.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use cubelite_core::nodes::{
    DrainPlan, DrainPlanError, DrainProgress, DrainStop, DrainTarget, DrainTiming, NodeWriteError,
};
use cubelite_core::{KubeClient, KubeconfigError};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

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
}

impl NodeWriteFailure {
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
    context: Option<String>,
) -> Result<(), NodeWriteFailure> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| NodeWriteFailure::Failed { message: reason(e) })?;
    client
        .set_node_schedulable(&name, schedulable)
        .await
        .map_err(|e| NodeWriteFailure::of(e, context.as_deref()))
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
    context: Option<String>,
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
    pub context: Option<String>,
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
    /// most one drain runs per node (§5.4); one that ended makes room. An id
    /// is never used twice.
    fn begin(
        &self,
        id: &str,
        kubeconfig_path: &str,
        context: Option<&str>,
        node: &str,
        now: Instant,
    ) -> Result<DrainStop, String> {
        let mut drains = self.lock();
        Self::prune(&mut drains, now);
        let same_node = |d: &RunningDrain| d.node == node && d.context.as_deref() == context;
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
                context: context.map(str::to_string),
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
                node: d.node.clone(),
                progress: d.progress.clone(),
            })
            .collect();
        list.sort_by(|a, b| a.id.cmp(&b.id));
        list
    }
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
/// (#662).
#[tauri::command]
pub async fn start_drain<R: Runtime>(
    app: AppHandle<R>,
    kubeconfig_path: String,
    drain_id: String,
    name: String,
    pods: Vec<DrainTarget>,
    context: Option<String>,
) -> Result<String, NodeWriteFailure> {
    let stop = app
        .state::<DrainState>()
        .begin(
            &drain_id,
            &kubeconfig_path,
            context.as_deref(),
            &name,
            Instant::now(),
        )
        .map_err(|message| NodeWriteFailure::Failed { message })?;
    let client = match KubeClient::new(&kubeconfig_path, context.as_deref()).await {
        Ok(client) => client,
        Err(e) => {
            app.state::<DrainState>().finish(&drain_id);
            return Err(NodeWriteFailure::Failed { message: reason(e) });
        }
    };
    let id = drain_id.clone();
    tauri::async_runtime::spawn(async move {
        let event = format!("drain-progress:{id}");
        let ended = app.clone();
        let ended_id = id.clone();
        let _finish = OnDrop(move || ended.state::<DrainState>().finish(&ended_id));
        let drains = app.state::<DrainState>();
        client
            .drain(&name, pods, DrainTiming::default(), &stop, |progress| {
                drains.record(&id, progress, Instant::now());
                // Ignore emit errors: the window may have been closed.
                let _ = app.emit(&event, progress);
            })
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

    use super::*;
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
            Some("prod-aks".into()),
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

    #[test]
    fn one_drain_per_node_and_cluster() {
        let drains = DrainState::default();
        let t = Instant::now();
        let stop = drains
            .begin("d1", KC, Some("prod-aks"), "aks-pool1-1", t)
            .expect("first");
        assert_eq!(
            drains
                .begin("d2", KC, Some("prod-aks"), "aks-pool1-1", t)
                .err(),
            Some("aks-pool1-1 is being drained already.".to_string())
        );
        // The same name on another cluster is another node.
        assert!(drains
            .begin("d3", KC, Some("dev-aks"), "aks-pool1-1", t)
            .is_ok());
        assert_eq!(
            drains
                .begin("d1", KC, Some("prod-aks"), "aks-pool1-2", t)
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
            .begin("d4", KC, Some("prod-aks"), "aks-pool1-1", t)
            .is_ok());
        let ids: Vec<String> = drains.list(t).into_iter().map(|d| d.id).collect();
        assert_eq!(ids, ["d3", "d4"]);
    }

    #[test]
    fn the_list_gives_each_drain_with_its_last_progress_and_an_end_for_a_minute() {
        let drains = DrainState::default();
        let t = Instant::now();
        drains
            .begin("d1", KC, Some("prod-aks"), "aks-pool1-1", t)
            .expect("begin");
        assert_eq!(
            drains.list(t),
            [DrainInfo {
                id: "d1".into(),
                kubeconfig_path: KC.into(),
                context: Some("prod-aks".into()),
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
                context: None,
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
            .begin("d1", KC, Some("prod-aks"), "aks-pool1-1", Instant::now())
            .expect("begin");
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _finish = OnDrop(|| drains.finish("d1"));
            panic!("the drain task panicked");
        }));
        assert!(panicked.is_err());
        assert!(drains.list(Instant::now()).is_empty());
        // The node can be drained again.
        assert!(drains
            .begin("d2", KC, Some("prod-aks"), "aks-pool1-1", Instant::now())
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
            .begin("d1", KC, Some("prod-aks"), "aks-pool1-1", Instant::now())
            .expect("begin");
        let refused = start_drain(
            app.handle().clone(),
            path.clone(),
            "d2".into(),
            "aks-pool1-1".into(),
            vec![],
            Some("prod-aks".into()),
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
            Some("prod-aks".into()),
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
