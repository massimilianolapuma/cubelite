//! What a drain would do (spec §5.2, §6.1): every pod on the node, across
//! all namespaces, in kubectl's groups; the disruption budgets that cover
//! the evicted ones; whether the other nodes have room for what is
//! recreated; and the node pool of a managed cluster.
//!
//! The grouping, the budget matching and the room sum are pure functions.
//! [`KubeClient::drain_plan`] is the only part with I/O.

use std::collections::{BTreeMap, BTreeSet};

use k8s_openapi::api::core::v1::{Node, Pod};
use k8s_openapi::api::policy::v1::PodDisruptionBudget;
use k8s_openapi::apimachinery::pkg::util::intstr::IntOrString;
use kube::api::{Api, ListParams};
use kube::core::{Selector, SelectorExt};
use serde::{Deserialize, Serialize};

use crate::limits::facts::{
    api_message, api_status_is, finished, node_facts, optional_reason, spec_figures,
};
use crate::limits::types::{Amounts, NodeFacts};
use crate::KubeClient;

/// The annotation the kubelet puts on the API's copy of a static pod.
pub const MIRROR_ANNOTATION: &str = "kubernetes.io/config.mirror";

/// The node-pool labels of the managed clusters (spec §5.2): label, provider.
pub const POOL_LABELS: [(&str, &str); 3] = [
    ("kubernetes.azure.com/agentpool", "AKS"),
    ("eks.amazonaws.com/nodegroup", "EKS"),
    ("cloud.google.com/gke-nodepool", "GKE"),
];

/// What becomes of a pod in a drain, decided as kubectl decides it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrainGroup {
    /// Evicted; a controller (other than a DaemonSet) recreates it.
    Recreated,
    /// Evicted, and no controller recreates it: deleted for good.
    Deleted,
    /// Succeeded or Failed: evicted, nothing is lost.
    Finished,
    /// Left in place: a DaemonSet's pod.
    DaemonSet,
    /// Left in place: a static pod, managed by the kubelet.
    Static,
}

impl DrainGroup {
    /// The drain asks the API to evict the pods of this group.
    pub fn evicted(self) -> bool {
        matches!(
            self,
            DrainGroup::Recreated | DrainGroup::Deleted | DrainGroup::Finished
        )
    }
}

/// The controller that owns a pod.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodOwner {
    /// Its kind: ReplicaSet, StatefulSet, Job, …
    pub kind: String,
    /// Its name.
    pub name: String,
}

/// One pod on the node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DrainPod {
    /// Its namespace.
    pub namespace: String,
    /// Its name.
    pub name: String,
    /// Its UID: the eviction's precondition, so a namesake is not evicted.
    pub uid: String,
    /// What the drain does with it.
    pub group: DrainGroup,
    /// Its controller, when it has one.
    pub controller: Option<PodOwner>,
    /// The emptyDir volumes it loses (only for a pod that is evicted and not finished).
    pub empty_dir: Vec<String>,
    /// What it requests, its overhead included: the room it needs elsewhere.
    pub requests: Amounts,
}

/// A PodDisruptionBudget that covers at least one evicted pod.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetInfo {
    /// Its namespace.
    pub namespace: String,
    /// Its name.
    pub name: String,
    /// `status.disruptionsAllowed`: how many evictions it allows now.
    pub disruptions_allowed: i32,
    /// `status.currentHealthy`.
    pub current_healthy: i32,
    /// `status.desiredHealthy`.
    pub desired_healthy: i32,
    /// `status.expectedPods`.
    pub expected_pods: i32,
    /// `spec.minAvailable`, as written (a count or a percentage).
    pub min_available: Option<String>,
    /// `spec.maxUnavailable`, as written.
    pub max_unavailable: Option<String>,
    /// The evicted pods it covers, by name (same namespace), sorted.
    pub pods: Vec<String>,
}

/// The sum of what the recreated pods request against the free room of the
/// other Ready, schedulable nodes. A sum by requests, not a scheduling
/// simulation: affinity, taints and topology are not checked.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Room {
    /// What the recreated pods request.
    pub requested: Amounts,
    /// Allocatable minus the requests of the pods already there, summed over the other nodes.
    pub free: Amounts,
    /// How many other Ready, schedulable nodes there are.
    pub other_nodes: usize,
    /// How much is missing, per resource; zero where there is enough.
    pub short: Amounts,
}

/// A managed cluster's node pool the node belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodePool {
    /// AKS, EKS or GKE.
    pub provider: String,
    /// The pool's name.
    pub name: String,
}

/// A part of the review that could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanPart {
    /// The disruption budgets.
    Budgets,
    /// The room on the other nodes (the node facts).
    Room,
}

/// What could not be read, and why, in the user's terms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanGap {
    /// Which part.
    pub part: PlanPart,
    /// Why.
    pub reason: String,
}

/// What a drain of one node would do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DrainPlan {
    /// The node.
    pub node: String,
    /// It is cordoned already: the drain does not cordon it again.
    pub cordoned: bool,
    /// Every pod on it, all namespaces: by group, then namespace and name.
    pub pods: Vec<DrainPod>,
    /// The budgets that cover the evicted pods, by namespace and name.
    pub budgets: Vec<BudgetInfo>,
    /// The room on the other nodes; `None` when it could not be read (see `missing`).
    pub room: Option<Room>,
    /// The node pool, on AKS, EKS or GKE.
    pub pool: Option<NodePool>,
    /// What could not be read.
    pub missing: Vec<PlanGap>,
}

/// Why there is no plan.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DrainPlanError {
    /// RBAC refused the list of the node's pods across namespaces: without
    /// the whole list there is no review, so no drain. The caller names the
    /// cluster when it knows it.
    #[error("You are not allowed to list pods in every namespace, so the drain cannot show what it would evict.")]
    NotAllowed,
    /// Anything else, in the cluster's words.
    #[error("{0}")]
    Failed(String),
}

/// The pod's controller owner reference, when there is one.
pub(crate) fn controller_of(pod: &Pod) -> Option<PodOwner> {
    pod.metadata
        .owner_references
        .as_ref()?
        .iter()
        .find(|o| o.controller == Some(true))
        .map(|o| PodOwner {
            kind: o.kind.clone(),
            name: o.name.clone(),
        })
}

/// The group of `pod`, as kubectl decides it: a mirror pod is left alone
/// first, then a finished pod goes (a finished DaemonSet pod too), then a
/// DaemonSet's pod stays, then a pod with a controller is recreated, and one
/// without is deleted for good.
pub fn drain_group(pod: &Pod) -> DrainGroup {
    let mirror = pod
        .metadata
        .annotations
        .as_ref()
        .is_some_and(|a| a.contains_key(MIRROR_ANNOTATION));
    if mirror {
        return DrainGroup::Static;
    }
    if finished(pod) {
        return DrainGroup::Finished;
    }
    match controller_of(pod) {
        Some(owner) if owner.kind == "DaemonSet" => DrainGroup::DaemonSet,
        Some(_) => DrainGroup::Recreated,
        None => DrainGroup::Deleted,
    }
}

/// The emptyDir volumes of a pod.
fn empty_dir_volumes(pod: &Pod) -> Vec<String> {
    pod.spec
        .as_ref()
        .and_then(|s| s.volumes.as_ref())
        .map(|volumes| {
            volumes
                .iter()
                .filter(|v| v.empty_dir.is_some())
                .map(|v| v.name.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// One pod of the node, in its group.
pub fn drain_pod(pod: &Pod) -> DrainPod {
    let group = drain_group(pod);
    // A finished pod's data is not in use, and kubectl drains it without
    // --delete-emptydir-data; a pod left in place loses nothing.
    let loses_data = matches!(group, DrainGroup::Recreated | DrainGroup::Deleted);
    DrainPod {
        namespace: pod.metadata.namespace.clone().unwrap_or_default(),
        name: pod.metadata.name.clone().unwrap_or_default(),
        uid: pod.metadata.uid.clone().unwrap_or_default(),
        group,
        controller: controller_of(pod),
        empty_dir: if loses_data {
            empty_dir_volumes(pod)
        } else {
            Vec::new()
        },
        requests: pod
            .spec
            .as_ref()
            .map(|s| spec_figures(s).request)
            .unwrap_or_default(),
    }
}

/// A count or a percentage, as written.
fn int_or_string(value: Option<&IntOrString>) -> Option<String> {
    value.map(|v| match v {
        IntOrString::Int(n) => n.to_string(),
        IntOrString::String(s) => s.clone(),
    })
}

/// The budgets of `pdbs` that cover at least one of `pods` that a budget
/// counts (evicted and not finished), each with the names of those pods. A
/// budget without a selector covers nothing; an empty one covers every pod
/// of its namespace (policy/v1).
pub fn matching_budgets(
    pdbs: &[PodDisruptionBudget],
    pods: &[(&Pod, &DrainPod)],
) -> Vec<BudgetInfo> {
    let empty = BTreeMap::new();
    let mut budgets: Vec<BudgetInfo> = pdbs
        .iter()
        .filter_map(|pdb| {
            let namespace = pdb.metadata.namespace.clone().unwrap_or_default();
            let spec = pdb.spec.as_ref()?;
            // No selector selects nothing; a selector that cannot be read either.
            let selector = Selector::try_from(spec.selector.clone()?).ok()?;
            let covered: BTreeSet<String> = pods
                .iter()
                .filter(|(_, d)| matches!(d.group, DrainGroup::Recreated | DrainGroup::Deleted))
                .filter(|(_, d)| d.namespace == namespace)
                .filter(|(p, _)| selector.matches(p.metadata.labels.as_ref().unwrap_or(&empty)))
                .map(|(_, d)| d.name.clone())
                .collect();
            if covered.is_empty() {
                return None;
            }
            let status = pdb.status.as_ref();
            Some(BudgetInfo {
                name: pdb.metadata.name.clone().unwrap_or_default(),
                namespace,
                disruptions_allowed: status.map_or(0, |s| s.disruptions_allowed),
                current_healthy: status.map_or(0, |s| s.current_healthy),
                desired_healthy: status.map_or(0, |s| s.desired_healthy),
                expected_pods: status.map_or(0, |s| s.expected_pods),
                min_available: int_or_string(spec.min_available.as_ref()),
                max_unavailable: int_or_string(spec.max_unavailable.as_ref()),
                pods: covered.into_iter().collect(),
            })
        })
        .collect();
    budgets.sort_by(|a, b| (&a.namespace, &a.name).cmp(&(&b.namespace, &b.name)));
    budgets
}

/// The room sum: the recreated pods' requests against the free room of the
/// other Ready, schedulable nodes (spec §5.2). A node over-committed counts
/// as no room, never as negative room.
pub fn room(node: &str, pods: &[DrainPod], nodes: &[NodeFacts]) -> Room {
    let mut r = Room::default();
    for p in pods.iter().filter(|p| p.group == DrainGroup::Recreated) {
        r.requested.cpu_millis += p.requests.cpu_millis;
        r.requested.memory_bytes += p.requests.memory_bytes;
    }
    for n in nodes.iter().filter(|n| n.schedulable && n.name != node) {
        r.other_nodes += 1;
        r.free.cpu_millis += (n.allocatable.cpu_millis - n.others_requests.cpu_millis).max(0.0);
        r.free.memory_bytes +=
            (n.allocatable.memory_bytes - n.others_requests.memory_bytes).max(0.0);
    }
    r.short = Amounts {
        cpu_millis: (r.requested.cpu_millis - r.free.cpu_millis).max(0.0),
        memory_bytes: (r.requested.memory_bytes - r.free.memory_bytes).max(0.0),
    };
    r
}

/// The managed node pool, from the node's labels.
pub fn node_pool(labels: Option<&BTreeMap<String, String>>) -> Option<NodePool> {
    let labels = labels?;
    POOL_LABELS.iter().find_map(|(label, provider)| {
        labels.get(*label).map(|name| NodePool {
            provider: (*provider).to_string(),
            name: name.clone(),
        })
    })
}

/// A failure of a read the plan cannot do without. A read never reaches an
/// admission webhook, so any 403 is a refusal of RBAC (`refused_by_rbac`
/// tells a webhook's 403 of a write apart).
fn plan_error(error: &kube::Error) -> DrainPlanError {
    if api_status_is(error, 403, "Forbidden") {
        DrainPlanError::NotAllowed
    } else {
        DrainPlanError::Failed(api_message(error))
    }
}

impl KubeClient {
    /// What a drain of the node `node` would do.
    ///
    /// # Errors
    ///
    /// [`DrainPlanError::NotAllowed`] when RBAC refuses the list of the
    /// node's pods across namespaces; [`DrainPlanError::Failed`] with the
    /// cluster's words when that list or the node cannot be read, or the
    /// name is invalid (no request is sent). The budgets and the room are
    /// optional: a failed read is a [`PlanGap`].
    pub async fn drain_plan(&self, node: &str) -> Result<DrainPlan, DrainPlanError> {
        crate::names::check_name(node).map_err(|e| DrainPlanError::Failed(e.to_string()))?;
        let client = self.client();
        let nodes_api = Api::<Node>::all(client.clone());
        let pods_api = Api::<Pod>::all(client.clone());
        let on_node = ListParams::default().fields(&format!("spec.nodeName={node}"));
        let not_finished =
            ListParams::default().fields("status.phase!=Succeeded,status.phase!=Failed");
        let all = ListParams::default();
        // The node facts of #650 are read beside what the plan needs.
        let (the_node, on_node, nodes, all_pods) = tokio::join!(
            nodes_api.get(node),
            pods_api.list(&on_node),
            nodes_api.list(&all),
            pods_api.list(&not_finished),
        );
        let on_node = on_node.map_err(|e| plan_error(&e))?;
        // The node: its own words, whatever refused it.
        let the_node = the_node.map_err(|e| DrainPlanError::Failed(api_message(&e)))?;

        let mut entries: Vec<(&Pod, DrainPod)> =
            on_node.items.iter().map(|p| (p, drain_pod(p))).collect();
        entries.sort_by(|(_, a), (_, b)| {
            (a.group, &a.namespace, &a.name).cmp(&(b.group, &b.namespace, &b.name))
        });
        let pods: Vec<DrainPod> = entries.iter().map(|(_, d)| d.clone()).collect();
        let pairs: Vec<(&Pod, &DrainPod)> = entries.iter().map(|(p, d)| (*p, d)).collect();

        let mut missing = Vec::new();
        // The budgets of the namespaces of the pods a budget counts.
        let namespaces: BTreeSet<&str> = pods
            .iter()
            .filter(|p| matches!(p.group, DrainGroup::Recreated | DrainGroup::Deleted))
            .map(|p| p.namespace.as_str())
            .collect();
        let reads = namespaces.iter().map(|ns| {
            let api = Api::<PodDisruptionBudget>::namespaced(client.clone(), ns);
            async move { (*ns, api.list(&ListParams::default()).await) }
        });
        let mut pdbs = Vec::new();
        for (ns, result) in futures::future::join_all(reads).await {
            match result {
                Ok(list) => pdbs.extend(list.items),
                Err(e) => {
                    // One namespace unread leaves the section unchecked.
                    missing.push(PlanGap {
                        part: PlanPart::Budgets,
                        reason: optional_reason(
                            &e,
                            &format!("not allowed to list PodDisruptionBudgets in {ns}"),
                        ),
                    });
                    pdbs.clear();
                    break;
                }
            }
        }
        let budgets = if missing.is_empty() {
            matching_budgets(&pdbs, &pairs)
        } else {
            Vec::new()
        };

        let room = match (nodes, all_pods) {
            (Err(e), _) => {
                missing.push(PlanGap {
                    part: PlanPart::Room,
                    reason: optional_reason(&e, "not allowed to list nodes"),
                });
                None
            }
            (Ok(_), Err(e)) => {
                missing.push(PlanGap {
                    part: PlanPart::Room,
                    reason: optional_reason(&e, "not allowed to list pods in every namespace"),
                });
                None
            }
            (Ok(nodes), Ok(all_pods)) => {
                let others: Vec<&Pod> = all_pods.items.iter().filter(|p| !finished(p)).collect();
                let facts: Vec<NodeFacts> = nodes
                    .items
                    .iter()
                    .filter_map(|n| node_facts(n, &others, None))
                    .collect();
                Some(room(node, &pods, &facts))
            }
        };

        Ok(DrainPlan {
            node: node.to_string(),
            cordoned: the_node
                .spec
                .as_ref()
                .and_then(|s| s.unschedulable)
                .unwrap_or(false),
            pool: node_pool(the_node.metadata.labels.as_ref()),
            pods,
            budgets,
            room,
            missing,
        })
    }
}

#[cfg(test)]
mod tests {
    use http::{Method, StatusCode};
    use serde_json::{json, Value};

    use super::*;
    use crate::test_support::{mock_client, requests};

    fn pod(value: Value) -> Pod {
        serde_json::from_value(value).expect("pod")
    }

    fn owned(kind: &str, name: &str, controller: bool) -> Value {
        json!({ "apiVersion": "apps/v1", "kind": kind, "name": name, "uid": "o1", "controller": controller })
    }

    fn a_pod(name: &str, owners: Value, phase: &str) -> Value {
        json!({
            "metadata": { "name": name, "namespace": "default", "uid": format!("uid-{name}"),
                          "ownerReferences": owners },
            "spec": { "nodeName": "aks-pool1-1", "containers": [{ "name": "c" }] },
            "status": { "phase": phase },
        })
    }

    #[test]
    fn pods_are_grouped_as_kubectl_groups_them() {
        let cases = [
            (
                a_pod(
                    "api",
                    json!([owned("ReplicaSet", "api-7c9f", true)]),
                    "Running",
                ),
                DrainGroup::Recreated,
            ),
            (
                a_pod(
                    "web-0",
                    json!([owned("StatefulSet", "web", true)]),
                    "Running",
                ),
                DrainGroup::Recreated,
            ),
            (
                a_pod("job", json!([owned("Job", "nightly", true)]), "Running"),
                DrainGroup::Recreated,
            ),
            (
                a_pod("crd", json!([owned("Rollout", "argo", true)]), "Running"),
                DrainGroup::Recreated,
            ),
            // An owner that is not the controller does not recreate it.
            (
                a_pod(
                    "adopted",
                    json!([owned("ReplicaSet", "old", false)]),
                    "Running",
                ),
                DrainGroup::Deleted,
            ),
            (
                a_pod("debug-shell", json!([]), "Running"),
                DrainGroup::Deleted,
            ),
            (
                a_pod("done", json!([owned("Job", "once", true)]), "Succeeded"),
                DrainGroup::Finished,
            ),
            (a_pod("crashed", json!([]), "Failed"), DrainGroup::Finished),
            (
                a_pod(
                    "agent",
                    json!([owned("DaemonSet", "node-agent", true)]),
                    "Running",
                ),
                DrainGroup::DaemonSet,
            ),
            // A finished DaemonSet pod can go, as kubectl lets it.
            (
                a_pod(
                    "agent-old",
                    json!([owned("DaemonSet", "node-agent", true)]),
                    "Failed",
                ),
                DrainGroup::Finished,
            ),
        ];
        for (value, group) in cases {
            let p = pod(value);
            assert_eq!(drain_group(&p), group, "{:?}", p.metadata.name);
        }
        // A mirror pod is owned by its Node, as a controller: it stays, finished or not.
        let mut mirror = a_pod(
            "kube-proxy-aks-pool1-1",
            json!([owned("Node", "aks-pool1-1", true)]),
            "Running",
        );
        mirror["metadata"]["annotations"] = json!({ MIRROR_ANNOTATION: "abc" });
        assert_eq!(drain_group(&pod(mirror.clone())), DrainGroup::Static);
        mirror["status"]["phase"] = json!("Succeeded");
        assert_eq!(drain_group(&pod(mirror)), DrainGroup::Static);
    }

    #[test]
    fn a_pod_names_its_controller_its_empty_dirs_and_its_requests() {
        let mut value = a_pod(
            "web-0",
            json!([owned("StatefulSet", "web", true)]),
            "Running",
        );
        value["spec"]["volumes"] = json!([
            { "name": "cache", "emptyDir": {} },
            { "name": "data", "persistentVolumeClaim": { "claimName": "data-web-0" } },
            { "name": "scratch", "emptyDir": { "medium": "Memory" } },
        ]);
        value["spec"]["containers"] = json!([
            { "name": "a", "resources": { "requests": { "cpu": "250m", "memory": "256Mi" } } },
            { "name": "b", "resources": { "requests": { "cpu": "1" } } },
        ]);
        let p = drain_pod(&pod(value));
        assert_eq!(p.namespace, "default");
        assert_eq!(p.name, "web-0");
        assert_eq!(p.uid, "uid-web-0");
        assert_eq!(p.group, DrainGroup::Recreated);
        assert_eq!(
            p.controller,
            Some(PodOwner {
                kind: "StatefulSet".into(),
                name: "web".into()
            })
        );
        assert_eq!(p.empty_dir, ["cache", "scratch"]);
        assert_eq!(p.requests.cpu_millis, 1250.0);
        assert_eq!(p.requests.memory_bytes, 256.0 * 1024.0 * 1024.0);
    }

    #[test]
    fn empty_dir_is_a_loss_only_for_a_pod_evicted_while_it_runs() {
        let with_cache = |group_owner: Value, phase: &str| {
            let mut v = a_pod("p", group_owner, phase);
            v["spec"]["volumes"] = json!([{ "name": "cache", "emptyDir": {} }]);
            drain_pod(&pod(v)).empty_dir
        };
        assert_eq!(with_cache(json!([]), "Running"), ["cache"]);
        // Finished: its data is not in use. A DaemonSet's pod is not evicted.
        assert!(with_cache(json!([]), "Succeeded").is_empty());
        assert!(with_cache(json!([owned("DaemonSet", "d", true)]), "Running").is_empty());
    }

    fn pdb(name: &str, selector: Value, allowed: i32) -> PodDisruptionBudget {
        serde_json::from_value(json!({
            "metadata": { "name": name, "namespace": "default" },
            "spec": { "selector": selector, "minAvailable": 2 },
            "status": { "disruptionsAllowed": allowed, "currentHealthy": 2, "desiredHealthy": 2,
                        "expectedPods": 2, "observedGeneration": 1 },
        }))
        .expect("pdb")
    }

    fn labelled(name: &str, labels: Value, phase: &str) -> Pod {
        let mut v = a_pod(name, json!([owned("ReplicaSet", "rs", true)]), phase);
        v["metadata"]["labels"] = labels;
        pod(v)
    }

    #[test]
    fn a_budget_covers_the_evicted_running_pods_its_selector_matches() {
        let api = labelled("api-1", json!({ "app": "api" }), "Running");
        let api_done = labelled("api-0", json!({ "app": "api" }), "Succeeded");
        let web = labelled("web-1", json!({ "app": "web", "tier": "front" }), "Running");
        let mut agent_value = a_pod("agent", json!([owned("DaemonSet", "d", true)]), "Running");
        agent_value["metadata"]["labels"] = json!({ "app": "api" });
        let agent = pod(agent_value);
        let pods: Vec<Pod> = vec![api, api_done, web, agent];
        let drained: Vec<DrainPod> = pods.iter().map(drain_pod).collect();
        let pairs: Vec<(&Pod, &DrainPod)> = pods.iter().zip(drained.iter()).collect();

        let mut with_max = pdb(
            "web-pdb",
            json!({ "matchExpressions": [
            { "key": "tier", "operator": "In", "values": ["front"] }] }),
            1,
        );
        if let Some(spec) = with_max.spec.as_mut() {
            spec.min_available = None;
            spec.max_unavailable = Some(IntOrString::String("25%".into()));
        }
        let budgets = matching_budgets(
            &[
                pdb("api-pdb", json!({ "matchLabels": { "app": "api" } }), 0),
                with_max,
                pdb("nothing", json!({ "matchLabels": { "app": "db" } }), 1),
                pdb("everything", json!({}), 3),
            ],
            &pairs,
        );
        let names: Vec<(&str, i32, &[String])> = budgets
            .iter()
            .map(|b| (b.name.as_str(), b.disruptions_allowed, b.pods.as_slice()))
            .collect();
        assert_eq!(
            names,
            [
                // The finished pod and the DaemonSet's are not counted.
                ("api-pdb", 0, &["api-1".to_string()][..]),
                (
                    "everything",
                    3,
                    &["api-1".to_string(), "web-1".to_string()][..]
                ),
                ("web-pdb", 1, &["web-1".to_string()][..]),
            ]
        );
        assert_eq!(budgets[0].min_available.as_deref(), Some("2"));
        assert_eq!(budgets[0].max_unavailable, None);
        assert_eq!(
            (
                budgets[0].current_healthy,
                budgets[0].desired_healthy,
                budgets[0].expected_pods
            ),
            (2, 2, 2)
        );
        assert_eq!(budgets[2].max_unavailable.as_deref(), Some("25%"));
        assert_eq!(budgets[2].min_available, None);

        // No selector at all covers nothing (policy/v1).
        let mut none = pdb("none", json!({}), 1);
        if let Some(spec) = none.spec.as_mut() {
            spec.selector = None;
        }
        assert!(matching_budgets(&[none], &pairs).is_empty());
    }

    fn facts(name: &str, schedulable: bool, alloc: (f64, f64), used: (f64, f64)) -> NodeFacts {
        NodeFacts {
            name: name.into(),
            schedulable,
            allocatable: Amounts {
                cpu_millis: alloc.0,
                memory_bytes: alloc.1,
            },
            others_requests: Amounts {
                cpu_millis: used.0,
                memory_bytes: used.1,
            },
            ..NodeFacts::default()
        }
    }

    fn requesting(group: DrainGroup, cpu: f64, memory: f64) -> DrainPod {
        DrainPod {
            namespace: "default".into(),
            name: "p".into(),
            uid: "u".into(),
            group,
            controller: None,
            empty_dir: vec![],
            requests: Amounts {
                cpu_millis: cpu,
                memory_bytes: memory,
            },
        }
    }

    #[test]
    fn room_sums_the_recreated_requests_against_the_free_room_of_the_other_nodes() {
        let pods = [
            requesting(DrainGroup::Recreated, 2000.0, 4000.0),
            requesting(DrainGroup::Recreated, 1200.0, 2500.0),
            // Not recreated: they need no room elsewhere.
            requesting(DrainGroup::Deleted, 9000.0, 9000.0),
            requesting(DrainGroup::Finished, 9000.0, 9000.0),
            requesting(DrainGroup::DaemonSet, 9000.0, 9000.0),
        ];
        let nodes = [
            facts("aks-pool1-1", true, (4000.0, 16000.0), (0.0, 0.0)),
            facts("aks-pool1-0", true, (4000.0, 16000.0), (1000.0, 6000.0)),
            facts("aks-pool1-2", true, (4000.0, 16000.0), (2000.0, 5000.0)),
            // Over-committed: no room, never negative.
            facts("aks-pool1-3", true, (1000.0, 1000.0), (1500.0, 2000.0)),
            // NotReady or cordoned: not counted.
            facts("aks-pool1-4", false, (4000.0, 16000.0), (0.0, 0.0)),
        ];
        let r = room("aks-pool1-1", &pods, &nodes);
        assert_eq!(
            r.requested,
            Amounts {
                cpu_millis: 3200.0,
                memory_bytes: 6500.0
            }
        );
        assert_eq!(
            r.free,
            Amounts {
                cpu_millis: 5000.0,
                memory_bytes: 21000.0
            }
        );
        assert_eq!(r.other_nodes, 3);
        assert_eq!(r.short, Amounts::default());

        let tight = [facts("aks-pool1-0", true, (2000.0, 16000.0), (200.0, 0.0))];
        let r = room("aks-pool1-1", &pods, &tight);
        assert_eq!(r.other_nodes, 1);
        assert_eq!(
            r.short,
            Amounts {
                cpu_millis: 1400.0,
                memory_bytes: 0.0
            }
        );

        let r = room("aks-pool1-1", &pods, &[]);
        assert_eq!(r.other_nodes, 0);
        assert_eq!(r.short, r.requested);
    }

    #[test]
    fn a_known_pool_label_names_the_provider_and_the_pool() {
        let labels = |k: &str, v: &str| {
            BTreeMap::from([(k.to_string(), v.to_string()), ("x".into(), "y".into())])
        };
        assert_eq!(
            node_pool(Some(&labels("kubernetes.azure.com/agentpool", "pool1"))),
            Some(NodePool {
                provider: "AKS".into(),
                name: "pool1".into()
            })
        );
        assert_eq!(
            node_pool(Some(&labels("eks.amazonaws.com/nodegroup", "ng-1"))),
            Some(NodePool {
                provider: "EKS".into(),
                name: "ng-1".into()
            })
        );
        assert_eq!(
            node_pool(Some(&labels(
                "cloud.google.com/gke-nodepool",
                "default-pool"
            ))),
            Some(NodePool {
                provider: "GKE".into(),
                name: "default-pool".into()
            })
        );
        assert_eq!(
            node_pool(Some(&labels("node.kubernetes.io/instance-type", "m5"))),
            None
        );
        assert_eq!(node_pool(None), None);
    }

    // ── drain_plan against the mock API server ────────────────────────────

    fn status(code: u16, reason: &str, message: &str) -> Value {
        json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "message": message, "reason": reason, "code": code })
    }

    fn list(kind: &str, items: Value) -> Value {
        json!({ "kind": kind, "apiVersion": "v1", "metadata": {}, "items": items })
    }

    const RBAC_PODS: &str = "pods is forbidden: User \"dev\" cannot list resource \"pods\" in API group \"\" at the cluster scope";

    fn the_node(cordoned: bool) -> Value {
        json!({
            "metadata": { "name": "aks-pool1-1", "labels": { "kubernetes.azure.com/agentpool": "pool1" } },
            "spec": { "unschedulable": cordoned },
            "status": { "conditions": [{ "type": "Ready", "status": "True" }],
                        "allocatable": { "cpu": "4", "memory": "16Gi" } },
        })
    }

    fn other_node() -> Value {
        json!({
            "metadata": { "name": "aks-pool1-0" },
            "status": { "conditions": [{ "type": "Ready", "status": "True" }],
                        "allocatable": { "cpu": "4", "memory": "16Gi" } },
        })
    }

    fn on_node() -> Value {
        let mut api = a_pod(
            "api-7c9f-x2k",
            json!([owned("ReplicaSet", "api-7c9f", true)]),
            "Running",
        );
        api["metadata"]["namespace"] = json!("payments");
        api["metadata"]["labels"] = json!({ "app": "api" });
        api["spec"]["containers"] = json!([{ "name": "c", "resources": { "requests": { "cpu": "500m", "memory": "1Gi" } } }]);
        let debug = a_pod("debug-shell", json!([]), "Running");
        let agent = a_pod(
            "agent",
            json!([owned("DaemonSet", "node-agent", true)]),
            "Running",
        );
        json!([agent, debug, api])
    }

    /// Answers as a cluster with `aks-pool1-1` (cordoned or not) and its pods,
    /// one other node with a pod requesting 1 CPU, and one PDB in payments;
    /// `refuse` lists the paths answered with `answer` instead.
    fn cluster(
        cordoned: bool,
        refuse: &'static [&'static str],
        answer: (u16, Value),
    ) -> impl Fn(&Method, &str) -> (StatusCode, Value) + Send + 'static {
        move |_, uri| {
            if refuse.iter().any(|p| uri.starts_with(*p)) {
                return (
                    StatusCode::from_u16(answer.0).expect("code"),
                    answer.1.clone(),
                );
            }
            if uri.starts_with("/api/v1/nodes/aks-pool1-1") {
                (StatusCode::OK, the_node(cordoned))
            } else if uri.starts_with("/api/v1/nodes") {
                (
                    StatusCode::OK,
                    list("NodeList", json!([the_node(cordoned), other_node()])),
                )
            } else if uri.starts_with("/api/v1/pods") && uri.contains("fieldSelector=spec.nodeName")
            {
                (StatusCode::OK, list("PodList", on_node()))
            } else if uri.starts_with("/api/v1/pods") {
                let mut elsewhere = a_pod("busy", json!([]), "Running");
                elsewhere["spec"]["nodeName"] = json!("aks-pool1-0");
                elsewhere["spec"]["containers"] = json!([{ "name": "c", "resources": { "requests": { "cpu": "1", "memory": "2Gi" } } }]);
                let mut all = on_node();
                all.as_array_mut().expect("array").push(elsewhere);
                (StatusCode::OK, list("PodList", all))
            } else if uri.starts_with("/apis/policy/v1/namespaces/payments/poddisruptionbudgets") {
                let pdb = json!({
                    "metadata": { "name": "api-pdb", "namespace": "payments" },
                    "spec": { "selector": { "matchLabels": { "app": "api" } }, "minAvailable": 2 },
                    "status": { "disruptionsAllowed": 0, "currentHealthy": 2, "desiredHealthy": 2,
                                "expectedPods": 2, "observedGeneration": 1 },
                });
                (
                    StatusCode::OK,
                    list("PodDisruptionBudgetList", json!([pdb])),
                )
            } else if uri.starts_with("/apis/policy/v1/namespaces/") {
                (StatusCode::OK, list("PodDisruptionBudgetList", json!([])))
            } else {
                (StatusCode::NOT_FOUND, status(404, "NotFound", "unexpected"))
            }
        }
    }

    const NO_REFUSAL: (u16, Value) = (200, Value::Null);

    #[tokio::test]
    async fn the_plan_lists_the_node_s_pods_in_every_namespace_with_budgets_room_and_pool() {
        let (client, server) = mock_client(cluster(false, &[], NO_REFUSAL));
        let plan = client.drain_plan("aks-pool1-1").await.expect("plan");
        let seen = requests(client, server).await;

        assert_eq!(plan.node, "aks-pool1-1");
        assert!(!plan.cordoned);
        let groups: Vec<(&str, &str, DrainGroup)> = plan
            .pods
            .iter()
            .map(|p| (p.namespace.as_str(), p.name.as_str(), p.group))
            .collect();
        assert_eq!(
            groups,
            [
                ("payments", "api-7c9f-x2k", DrainGroup::Recreated),
                ("default", "debug-shell", DrainGroup::Deleted),
                ("default", "agent", DrainGroup::DaemonSet),
            ]
        );
        assert_eq!(plan.budgets.len(), 1);
        assert_eq!(plan.budgets[0].name, "api-pdb");
        assert_eq!(plan.budgets[0].pods, ["api-7c9f-x2k"]);
        let room = plan.room.expect("room");
        assert_eq!(
            room.requested,
            Amounts {
                cpu_millis: 500.0,
                memory_bytes: 1024.0 * 1024.0 * 1024.0
            }
        );
        assert_eq!(room.other_nodes, 1);
        assert_eq!(room.free.cpu_millis, 3000.0);
        assert_eq!(
            plan.pool,
            Some(NodePool {
                provider: "AKS".into(),
                name: "pool1".into()
            })
        );
        assert!(plan.missing.is_empty());

        // The node's pods: one list across namespaces, by field selector.
        let pods_on_node: Vec<&str> = seen
            .iter()
            .filter(|s| s.uri.contains("fieldSelector=spec.nodeName%3Daks-pool1-1"))
            .map(|s| s.uri.as_str())
            .collect();
        assert_eq!(pods_on_node.len(), 1);
        assert!(
            pods_on_node[0].starts_with("/api/v1/pods?"),
            "{}",
            pods_on_node[0]
        );
        // Budgets of the evicted pods' namespaces only.
        let pdb_reads: BTreeSet<&str> = seen
            .iter()
            .filter(|s| s.uri.contains("poddisruptionbudgets"))
            .map(|s| s.uri.split('?').next().unwrap_or_default())
            .collect();
        assert_eq!(
            pdb_reads,
            BTreeSet::from([
                "/apis/policy/v1/namespaces/default/poddisruptionbudgets",
                "/apis/policy/v1/namespaces/payments/poddisruptionbudgets",
            ])
        );
        assert!(seen.iter().all(|s| s.method == Method::GET), "only reads");
    }

    #[tokio::test]
    async fn a_cordoned_node_is_said_so() {
        let (client, server) = mock_client(cluster(true, &[], NO_REFUSAL));
        let plan = client.drain_plan("aks-pool1-1").await.expect("plan");
        requests(client, server).await;
        assert!(plan.cordoned);
    }

    #[tokio::test]
    async fn a_refused_list_of_the_node_s_pods_is_no_plan() {
        let (client, server) = mock_client(cluster(
            false,
            &["/api/v1/pods"],
            (403, status(403, "Forbidden", RBAC_PODS)),
        ));
        let result = client.drain_plan("aks-pool1-1").await;
        requests(client, server).await;
        assert_eq!(result, Err(DrainPlanError::NotAllowed));
        assert_eq!(
            DrainPlanError::NotAllowed.to_string(),
            "You are not allowed to list pods in every namespace, so the drain cannot show what it would evict."
        );

        let (client, server) = mock_client(cluster(
            false,
            &["/api/v1/pods"],
            (500, status(500, "InternalError", "etcd is down")),
        ));
        let result = client.drain_plan("aks-pool1-1").await;
        requests(client, server).await;
        assert_eq!(result, Err(DrainPlanError::Failed("etcd is down".into())));

        let (client, server) = mock_client(cluster(
            false,
            &["/api/v1/nodes/aks-pool1-1"],
            (
                404,
                status(404, "NotFound", "nodes \"aks-pool1-1\" not found"),
            ),
        ));
        let result = client.drain_plan("aks-pool1-1").await;
        requests(client, server).await;
        assert_eq!(
            result,
            Err(DrainPlanError::Failed(
                "nodes \"aks-pool1-1\" not found".into()
            ))
        );
    }

    #[tokio::test]
    async fn a_refused_budget_list_is_a_gap_and_the_plan_stands() {
        let (client, server) = mock_client(cluster(
            false,
            &["/apis/policy/v1/namespaces/payments"],
            (
                403,
                status(
                    403,
                    "Forbidden",
                    "poddisruptionbudgets.policy is forbidden: User \"dev\" cannot list resource",
                ),
            ),
        ));
        let plan = client.drain_plan("aks-pool1-1").await.expect("plan");
        requests(client, server).await;
        assert!(plan.budgets.is_empty());
        assert_eq!(
            plan.missing,
            [PlanGap {
                part: PlanPart::Budgets,
                reason: "not allowed to list PodDisruptionBudgets in payments".into()
            }]
        );
        assert!(plan.room.is_some());
    }

    #[tokio::test]
    async fn unreadable_node_facts_are_a_gap_and_no_room() {
        let (client, server) = mock_client(cluster(
            false,
            &["/api/v1/nodes?"],
            (
                403,
                status(
                    403,
                    "Forbidden",
                    "nodes is forbidden: User \"dev\" cannot list resource",
                ),
            ),
        ));
        let plan = client.drain_plan("aks-pool1-1").await.expect("plan");
        requests(client, server).await;
        assert_eq!(plan.room, None);
        assert_eq!(
            plan.missing,
            [PlanGap {
                part: PlanPart::Room,
                reason: "not allowed to list nodes".into()
            }]
        );
        assert_eq!(plan.pods.len(), 3);
    }

    #[tokio::test]
    async fn a_crafted_node_name_is_refused_without_a_request() {
        let (client, server) = mock_client(cluster(false, &[], NO_REFUSAL));
        let result = client.drain_plan("../pods").await;
        let seen = requests(client, server).await;
        assert!(
            matches!(&result, Err(DrainPlanError::Failed(m)) if m.starts_with("Invalid name")),
            "{result:?}"
        );
        assert!(seen.is_empty());
    }
}
