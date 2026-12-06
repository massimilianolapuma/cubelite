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

use cubelite_core::nodes::{
    DrainPlan, DrainPlanError, DrainStop, DrainTarget, DrainTiming, NodeWriteError,
};
use cubelite_core::{KubeClient, KubeconfigError};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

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

/// The drains running, by id.
#[derive(Default)]
pub struct DrainState(Mutex<HashMap<String, RunningDrain>>);

/// One drain running: where, and its stop.
struct RunningDrain {
    context: Option<String>,
    node: String,
    stop: DrainStop,
}

impl DrainState {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, RunningDrain>> {
        // A panic while holding the lock leaves plain data behind: keep it.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Record the drain `id` of `node` on `context`, and give its stop. At
    /// most one drain per node (§5.4); an id is never used twice.
    fn begin(&self, id: &str, context: Option<&str>, node: &str) -> Result<DrainStop, String> {
        let mut drains = self.lock();
        if drains
            .values()
            .any(|d| d.node == node && d.context.as_deref() == context)
        {
            return Err(format!("{node} is being drained already."));
        }
        if drains.contains_key(id) {
            return Err("This drain was started already.".to_string());
        }
        let stop = DrainStop::new();
        drains.insert(
            id.to_string(),
            RunningDrain {
                context: context.map(str::to_string),
                node: node.to_string(),
                stop: stop.clone(),
            },
        );
        Ok(stop)
    }

    /// Stop the drain `id`; true when it was running.
    fn stop(&self, id: &str) -> bool {
        match self.lock().get(id) {
            Some(drain) => {
                drain.stop.stop();
                true
            }
            None => false,
        }
    }

    /// Forget the drain `id`, ended.
    fn end(&self, id: &str) {
        self.lock().remove(id);
    }
}

/// Start the drain of `name` reviewed by the user: cordon it first unless
/// it is cordoned now, then evict `pods` (each with its reviewed UID). `drain_id`
/// is chosen by the webview, so it listens to `drain-progress:{drain_id}`
/// before the first progress is sent; it is returned. A write: refused on a
/// read-only cluster (#662).
#[tauri::command]
pub async fn start_drain(
    app: AppHandle,
    kubeconfig_path: String,
    drain_id: String,
    name: String,
    pods: Vec<DrainTarget>,
    context: Option<String>,
) -> Result<String, NodeWriteFailure> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| NodeWriteFailure::Failed { message: reason(e) })?;
    let stop = app
        .state::<DrainState>()
        .begin(&drain_id, context.as_deref(), &name)
        .map_err(|message| NodeWriteFailure::Failed { message })?;
    let id = drain_id.clone();
    tauri::async_runtime::spawn(async move {
        let event = format!("drain-progress:{id}");
        client
            .drain(&name, pods, DrainTiming::default(), &stop, |progress| {
                // Ignore emit errors: the window may have been closed.
                let _ = app.emit(&event, progress);
            })
            .await;
        app.state::<DrainState>().end(&id);
    });
    Ok(drain_id)
}

/// Stop the drain `drain_id`: no new eviction is asked; pods already evicted
/// finish terminating. Succeeds when it already ended. Writes nothing, so it
/// runs on a read-only cluster too.
#[tauri::command]
pub async fn stop_drain(app: AppHandle, drain_id: String) -> Result<(), String> {
    app.state::<DrainState>().stop(&drain_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::json;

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

    #[test]
    fn one_drain_per_node_and_cluster() {
        let drains = DrainState::default();
        let stop = drains
            .begin("d1", Some("prod-aks"), "aks-pool1-1")
            .expect("first");
        assert_eq!(
            drains.begin("d2", Some("prod-aks"), "aks-pool1-1").err(),
            Some("aks-pool1-1 is being drained already.".to_string())
        );
        // The same name on another cluster is another node.
        assert!(drains.begin("d3", Some("dev-aks"), "aks-pool1-1").is_ok());
        assert_eq!(
            drains.begin("d1", Some("prod-aks"), "aks-pool1-2").err(),
            Some("This drain was started already.".to_string())
        );

        assert!(!stop.is_stopped());
        assert!(drains.stop("d1"));
        assert!(stop.is_stopped());
        drains.end("d1");
        assert!(!drains.stop("d1"), "an ended drain has nothing to stop");
        assert!(drains.begin("d4", Some("prod-aks"), "aks-pool1-1").is_ok());
    }

    #[test]
    fn the_drain_types_have_the_serde_fields() {
        use crate::commands::ts_parity::names;
        use cubelite_core::limits::Amounts;
        use cubelite_core::nodes::{
            BudgetInfo, CordonStep, DrainEnd, DrainGroup, DrainPod, DrainProgress, NodePool,
            PlanGap, PlanPart, PodDrainState, PodOwner, PodProgress, PodRef, Room,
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
