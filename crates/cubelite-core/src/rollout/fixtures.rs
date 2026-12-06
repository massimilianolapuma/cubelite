//! The cluster the rollout tests read: a Deployment `default/api` and the
//! ReplicaSets around it, as the API server answers them.

use serde_json::{json, Value};

use super::{CHANGE_CAUSE, REVISION, REVISION_HISTORY};

pub(crate) const UID: &str = "uid-api-2";
pub(crate) const DEPLOYMENT: &str = "/apis/apps/v1/namespaces/default/deployments/api";
pub(crate) const REPLICA_SETS: &str = "/apis/apps/v1/namespaces/default/replicasets";

pub(crate) fn deployment(revision: Option<&str>, spec: Value) -> Value {
    let mut annotations = serde_json::Map::new();
    if let Some(r) = revision {
        annotations.insert(REVISION.into(), json!(r));
    }
    let mut spec_full = json!({
        "replicas": 3,
        "selector": { "matchLabels": { "app": "api" } },
        "template": { "metadata": { "labels": { "app": "api" } }, "spec": { "containers": [] } }
    });
    if let (Some(base), Some(extra)) = (spec_full.as_object_mut(), spec.as_object()) {
        for (k, v) in extra {
            base.insert(k.clone(), v.clone());
        }
    }
    json!({
        "metadata": {
            "name": "api", "namespace": "default", "uid": UID,
            "resourceVersion": "812", "generation": 3, "annotations": annotations
        },
        "spec": spec_full
    })
}

/// A ReplicaSet of `owner` with these annotations and containers.
pub(crate) fn replica_set(
    name: &str,
    owner: &str,
    annotations: Value,
    containers: Value,
    replicas: i32,
) -> Value {
    let hash = name.rsplit('-').next().unwrap_or("h");
    json!({
        "metadata": {
            "name": name, "namespace": "default",
            "creationTimestamp": "2026-12-01T10:00:00Z",
            "annotations": annotations,
            "labels": { "app": "api", "pod-template-hash": hash },
            "ownerReferences": [{
                "apiVersion": "apps/v1", "kind": "Deployment", "name": "api",
                "uid": owner, "controller": true
            }]
        },
        "spec": {
            "replicas": replicas,
            "selector": { "matchLabels": { "app": "api", "pod-template-hash": hash } },
            "template": {
                "metadata": { "labels": { "app": "api", "pod-template-hash": hash } },
                "spec": { "containers": containers }
            }
        },
        "status": { "replicas": replicas, "readyReplicas": replicas }
    })
}

pub(crate) fn api(image: &str) -> Value {
    json!([{ "name": "api", "image": image }])
}

pub(crate) fn revision(number: &str) -> Value {
    json!({ REVISION: number })
}

/// Revisions 2 to 4 of api, 4 current; revision 1 of a deleted namesake;
/// a ReplicaSet whose controller is someone else; one without a number.
pub(crate) fn cluster() -> Vec<Value> {
    vec![
        replica_set("api-a2", UID, revision("2"), api("ghcr.io/x/api:2.1.3"), 0),
        replica_set(
            "api-a4",
            UID,
            json!({ REVISION: "4", CHANGE_CAUSE: "bump api", REVISION_HISTORY: "1,3" }),
            api("ghcr.io/x/api:2.1.5"),
            3,
        ),
        replica_set("api-a3", UID, revision("3"), api("ghcr.io/x/api:2.1.4"), 1),
        replica_set("api-old", "uid-api-1", revision("9"), api("old"), 0),
        replica_set("api-nonum", UID, json!({ REVISION: "x" }), api("n"), 0),
    ]
}

pub(crate) fn not_controller(mut rs: Value) -> Value {
    rs["metadata"]["ownerReferences"][0]["controller"] = json!(false);
    rs
}
