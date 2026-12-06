//! Rolling a Deployment back to an earlier revision (spec §7.1): one JSON
//! patch that tests the generation the review was built on, replaces
//! the pod template with the revision's (without `pod-template-hash`) and sets
//! the revision's change cause, or removes it when the revision has none.
//! Nothing else of the Deployment is touched: not its other annotations, not
//! the override mark of #650 (§6).

use std::collections::BTreeMap;

use k8s_openapi::api::apps::v1::Deployment;
use kube::Resource;
use serde_json::{json, Value};

use super::compare::compare_templates;
use super::history::{annotation, number, Read};
use super::{RollbackOutcome, CHANGE_CAUSE, REVISION};
use crate::limits::apply::{write_error, FIELD_MANAGER};
use crate::limits::facts::api_status_is;
use crate::{KubeClient, KubeconfigError};

/// Why a rollback was not written.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RollbackError {
    /// The Deployment is no longer the one the review was built on: build it again.
    #[error("The deployment changed while you were reviewing. Check the changes again.")]
    Changed,
    /// Refused here or by the cluster: the sentence to show.
    #[error("{0}")]
    Failed(String),
}

impl From<KubeconfigError> for RollbackError {
    fn from(e: KubeconfigError) -> Self {
        match e {
            KubeconfigError::ClientError { reason } => RollbackError::Failed(reason),
            other => RollbackError::Failed(other.to_string()),
        }
    }
}

const PAUSED: &str = "The deployment is paused. Resume it before rolling back.";

/// `kubernetes.io/change-cause` as a JSON pointer token (`/` is `~1`).
fn pointer_token(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

/// The JSON patch of a rollback (spec §7.1). Pure. `generation` is the one
/// the review was built on: it moves with the spec, not with the status, so a
/// rollout in progress does not refuse the write. `template` is the
/// revision's pod template without `pod-template-hash`; `cause` its change
/// cause; `annotations` the Deployment's, as read.
pub fn rollback_patch(
    generation: i64,
    template: &Value,
    cause: Option<&str>,
    annotations: Option<&BTreeMap<String, String>>,
) -> Value {
    let mut ops = vec![
        json!({ "op": "test", "path": "/metadata/generation", "value": generation }),
        json!({ "op": "replace", "path": "/spec/template", "value": template }),
    ];
    let path = format!("/metadata/annotations/{}", pointer_token(CHANGE_CAUSE));
    match (cause, annotations) {
        // `add` sets a key whether it is there or not, but needs the map.
        (Some(cause), Some(_)) => ops.push(json!({ "op": "add", "path": path, "value": cause })),
        (Some(cause), None) => ops.push(json!({
            "op": "add", "path": "/metadata/annotations", "value": { CHANGE_CAUSE: cause }
        })),
        (None, Some(a)) if a.contains_key(CHANGE_CAUSE) => {
            ops.push(json!({ "op": "remove", "path": path }));
        }
        (None, _) => {}
    }
    Value::Array(ops)
}

/// The revision `revision` of `read`, refused as `kubectl rollout undo`
/// refuses it: a paused deployment, the current revision, a template equal
/// to the current one. Its template as JSON, its change cause.
fn target(read: &Read, revision: u64) -> Result<(Value, Option<String>), RollbackError> {
    let deployment = &read.deployment;
    if deployment
        .spec
        .as_ref()
        .and_then(|s| s.paused)
        .unwrap_or(false)
    {
        return Err(RollbackError::Failed(PAUSED.to_string()));
    }
    if annotation(&deployment.metadata, REVISION).and_then(number) == Some(revision) {
        return Err(RollbackError::Failed(format!(
            "Revision {revision} is the current revision."
        )));
    }
    let found = read
        .revisions
        .iter()
        .find(|r| r.number == revision)
        .ok_or_else(|| {
            RollbackError::Failed(format!(
                "Revision {revision} is no longer kept: Kubernetes deleted its ReplicaSet."
            ))
        })?;
    let same = compare_templates(&read.template, &found.template);
    if same.changes.is_empty() && same.hunks.is_empty() {
        return Err(RollbackError::Failed(format!(
            "Revision {revision} has the same pod template as the current one."
        )));
    }
    let template = serde_json::to_value(&found.template).map_err(|e| {
        RollbackError::Failed(format!("The revision's template cannot be read: {e}"))
    })?;
    let cause = annotation(&found.replica_set.metadata, CHANGE_CAUSE)
        .filter(|c| !c.trim().is_empty())
        .map(str::to_string);
    Ok((template, cause))
}

/// What the patch rests on: the generation it tests, and the annotations it
/// writes the change cause into (whether there are any, and the cause).
fn touched(d: &Deployment) -> (Option<i64>, bool, Option<&str>) {
    (
        d.metadata.generation,
        d.metadata.annotations.is_some(),
        annotation(&d.metadata, CHANGE_CAUSE),
    )
}

/// The number the revision takes: one above the highest the Deployment has had.
fn next_revision(read: &Read) -> u64 {
    let own = annotation(&read.deployment.metadata, REVISION).and_then(number);
    read.revisions
        .iter()
        .map(|r| r.number)
        .chain(own)
        .max()
        .unwrap_or(0)
        + 1
}

impl KubeClient {
    /// Roll the Deployment `namespace/name` back to `revision`, if its spec is
    /// still at `generation` (the one its review was built on). With `dry_run`
    /// the cluster checks the write and keeps nothing.
    ///
    /// # Errors
    ///
    /// [`RollbackError::Changed`] when the Deployment changed since the review:
    /// read at another generation, a 409, or a 422 after which the generation
    /// or the change cause the patch touches is no longer as read;
    /// [`RollbackError::Failed`] with the sentence to show otherwise: a paused
    /// deployment, the current revision, a template equal to the current one,
    /// a revision no longer kept, or what the API answered.
    pub async fn rollback_deployment(
        &self,
        namespace: &str,
        name: &str,
        revision: u64,
        generation: i64,
        dry_run: bool,
    ) -> Result<RollbackOutcome, RollbackError> {
        let read = self.read_revisions(namespace, name).await?;
        if read.deployment.metadata.generation != Some(generation) {
            return Err(RollbackError::Changed);
        }
        let (template, cause) = target(&read, revision)?;
        let body = rollback_patch(
            generation,
            &template,
            cause.as_deref(),
            read.deployment.metadata.annotations.as_ref(),
        );
        match self.send_json_patch(namespace, name, &body, dry_run).await {
            Ok(()) => Ok(RollbackOutcome {
                revision,
                new_revision: next_revision(&read),
                dry_run,
            }),
            Err(e) if api_status_is(&e, 409, "Conflict") => Err(RollbackError::Changed),
            // A failed `test`, or a `remove` of a cause gone meanwhile, is a 422
            // whose words are in its causes; a policy can refuse with a 422 too.
            // The deployment read again tells them apart.
            Err(e) if api_status_is(&e, 422, "Invalid") => {
                let now = self.read_revisions(namespace, name).await?;
                if touched(&now.deployment) != touched(&read.deployment) {
                    Err(RollbackError::Changed)
                } else {
                    Err(write_error(&e).into())
                }
            }
            Err(e) => Err(write_error(&e).into()),
        }
    }

    /// PATCH the Deployment with a JSON patch, as the field manager of the app.
    async fn send_json_patch(
        &self,
        namespace: &str,
        name: &str,
        body: &Value,
        dry_run: bool,
    ) -> Result<(), kube::Error> {
        // The names are checked by the read before; the query is ours.
        let mut uri = format!(
            "{}/{name}?fieldManager={FIELD_MANAGER}",
            Deployment::url_path(&(), Some(namespace))
        );
        if dry_run {
            uri.push_str("&dryRun=All");
        }
        let bytes = serde_json::to_vec(body).map_err(kube::Error::SerdeError)?;
        let request = http::Request::patch(uri)
            .header(http::header::CONTENT_TYPE, "application/json-patch+json")
            .body(bytes)
            .map_err(kube::Error::HttpError)?;
        self.client().request_text(request).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use http::{Method, StatusCode};
    use serde_json::{json, Value};

    use super::*;
    use crate::rollout::fixtures::{
        api, cluster, deployment, replica_set, revision, DEPLOYMENT, REPLICA_SETS, UID,
    };
    use crate::test_support::{mock_client, requests, Seen};

    /// Deployment api at revision 4 (image 2.1.5, cause "bump api"), as read.
    fn at_four() -> Value {
        let mut d = deployment(Some("4"), json!({}));
        d["spec"]["template"]["spec"]["containers"] = api("ghcr.io/x/api:2.1.5");
        d["metadata"]["annotations"][CHANGE_CAUSE] = json!("bump api");
        d
    }

    fn status(code: u16, reason: &str, message: &str) -> Value {
        json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "message": message, "reason": reason, "code": code })
    }

    /// The cluster of `fixtures::cluster` with `deployment`; the PATCH answers
    /// `patch`. Once a PATCH was answered, the Deployment reads as `after_patch`.
    fn client_on(
        deployment: Value,
        sets: Vec<Value>,
        patch: (u16, Value),
        after_patch: Value,
    ) -> (KubeClient, tokio::task::JoinHandle<Vec<Seen>>) {
        let patched = Arc::new(AtomicUsize::new(0));
        mock_client(move |method, uri| {
            if *method == Method::PATCH {
                patched.fetch_add(1, Ordering::SeqCst);
                let code = StatusCode::from_u16(patch.0).expect("status");
                return (code, patch.1.clone());
            }
            if uri.starts_with(DEPLOYMENT) {
                let d = if patched.load(Ordering::SeqCst) > 0 {
                    after_patch.clone()
                } else {
                    deployment.clone()
                };
                (StatusCode::OK, d)
            } else if uri.starts_with(REPLICA_SETS) {
                (
                    StatusCode::OK,
                    json!({ "apiVersion": "v1", "kind": "List", "metadata": {}, "items": sets.clone() }),
                )
            } else {
                (StatusCode::NOT_FOUND, json!({}))
            }
        })
    }

    /// The deployment with its generation moved on (someone changed its spec).
    fn moved(mut d: Value) -> Value {
        d["metadata"]["generation"] = json!(4);
        d["metadata"]["resourceVersion"] = json!("813");
        d
    }

    /// The deployment with only its status moved: a new resource version, the same generation.
    fn status_only(mut d: Value) -> Value {
        d["metadata"]["resourceVersion"] = json!("813");
        d
    }

    async fn roll_back(
        deployment: Value,
        sets: Vec<Value>,
        patch: (u16, Value),
        to: u64,
        dry_run: bool,
    ) -> (Result<RollbackOutcome, RollbackError>, Vec<Seen>) {
        let after = moved(deployment.clone());
        let (client, server) = client_on(deployment, sets, patch, after);
        let result = client
            .rollback_deployment("default", "api", to, 3, dry_run)
            .await;
        (result, requests(client, server).await)
    }

    fn ok() -> (u16, Value) {
        (200, json!({}))
    }

    fn patches(seen: &[Seen]) -> Vec<&Seen> {
        seen.iter().filter(|s| s.method == Method::PATCH).collect()
    }

    #[tokio::test]
    async fn one_json_patch_tests_the_version_replaces_the_template_and_removes_the_cause() {
        let (result, seen) = roll_back(at_four(), cluster(), ok(), 2, false).await;
        assert_eq!(
            result,
            Ok(RollbackOutcome {
                revision: 2,
                new_revision: 5,
                dry_run: false
            })
        );
        let sent = patches(&seen);
        assert_eq!(sent.len(), 1);
        let patch = sent[0];
        assert!(patch.uri.starts_with(DEPLOYMENT), "{}", patch.uri);
        assert!(patch.uri.contains("fieldManager=cubelite"), "{}", patch.uri);
        assert!(!patch.uri.contains("dryRun"), "{}", patch.uri);
        assert_eq!(
            patch.content_type.as_deref(),
            Some("application/json-patch+json")
        );
        assert_eq!(
            patch.body,
            json!([
                { "op": "test", "path": "/metadata/generation", "value": 3 },
                { "op": "replace", "path": "/spec/template", "value": {
                    // pod-template-hash is the ReplicaSet's, never the Deployment's.
                    "metadata": { "labels": { "app": "api" } },
                    "spec": { "containers": [{ "name": "api", "image": "ghcr.io/x/api:2.1.3" }] }
                } },
                { "op": "remove", "path": "/metadata/annotations/kubernetes.io~1change-cause" },
            ])
        );
    }

    #[tokio::test]
    async fn the_revision_s_cause_is_set_and_no_cause_on_either_side_writes_none() {
        let mut sets = cluster();
        sets[0]["metadata"]["annotations"][CHANGE_CAUSE] = json!("first deploy");
        let (_, seen) = roll_back(at_four(), sets, ok(), 2, false).await;
        assert_eq!(
            patches(&seen)[0].body[2],
            json!({ "op": "add", "path": "/metadata/annotations/kubernetes.io~1change-cause", "value": "first deploy" })
        );

        let mut quiet = at_four();
        quiet["metadata"]["annotations"] = json!({ REVISION: "4" });
        let (_, seen) = roll_back(quiet, cluster(), ok(), 2, false).await;
        assert_eq!(patches(&seen)[0].body.as_array().map(Vec::len), Some(2));
    }

    #[test]
    fn a_deployment_without_annotations_gets_the_map_with_the_cause() {
        let patch = rollback_patch(9, &json!({}), Some("why"), None);
        assert_eq!(
            patch[2],
            json!({ "op": "add", "path": "/metadata/annotations", "value": { CHANGE_CAUSE: "why" } })
        );
    }

    #[tokio::test]
    async fn a_dry_run_sends_the_same_patch_with_dry_run_all() {
        let (result, seen) = roll_back(at_four(), cluster(), ok(), 3, true).await;
        assert_eq!(result.map(|o| o.dry_run), Ok(true));
        let sent = patches(&seen);
        assert!(sent[0].uri.contains("dryRun=All"), "{}", sent[0].uri);
        assert!(
            sent[0].uri.contains("fieldManager=cubelite"),
            "{}",
            sent[0].uri
        );
    }

    #[tokio::test]
    async fn refused_as_kubectl_refuses_without_a_write() {
        let mut paused = at_four();
        paused["spec"]["paused"] = json!(true);
        // Revision 3 has the template that runs now.
        let mut same = at_four();
        same["spec"]["template"]["spec"]["containers"] = api("ghcr.io/x/api:2.1.4");
        let cases = [
            (
                paused,
                3,
                "The deployment is paused. Resume it before rolling back.",
            ),
            (at_four(), 4, "Revision 4 is the current revision."),
            (
                same,
                3,
                "Revision 3 has the same pod template as the current one.",
            ),
            (
                at_four(),
                1,
                "Revision 1 is no longer kept: Kubernetes deleted its ReplicaSet.",
            ),
        ];
        for (d, to, why) in cases {
            let (result, seen) = roll_back(d, cluster(), ok(), to, true).await;
            assert_eq!(result, Err(RollbackError::Failed(why.into())), "{why}");
            assert!(patches(&seen).is_empty(), "{why}");
        }
    }

    #[tokio::test]
    async fn a_deployment_whose_spec_moved_is_changed_without_a_write() {
        let (result, seen) = roll_back(moved(at_four()), cluster(), ok(), 2, false).await;
        assert_eq!(result, Err(RollbackError::Changed));
        assert!(patches(&seen).is_empty());
    }

    #[tokio::test]
    async fn a_status_that_moved_is_no_change_to_the_review() {
        // A rollout in progress moves the resource version every few seconds.
        let (result, seen) = roll_back(status_only(at_four()), cluster(), ok(), 2, false).await;
        assert_eq!(result.map(|o| o.revision), Ok(2));
        assert_eq!(patches(&seen).len(), 1);
    }

    #[tokio::test]
    async fn without_annotations_the_patch_adds_the_map_with_the_cause() {
        let mut bare = at_four();
        bare["metadata"]
            .as_object_mut()
            .expect("metadata")
            .remove("annotations");
        let mut sets = cluster();
        sets[0]["metadata"]["annotations"][CHANGE_CAUSE] = json!("first deploy");
        let (result, seen) = roll_back(bare, sets, ok(), 2, false).await;
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(
            patches(&seen)[0].body[2],
            json!({ "op": "add", "path": "/metadata/annotations", "value": { CHANGE_CAUSE: "first deploy" } })
        );
    }

    #[tokio::test]
    async fn a_conflict_or_a_failed_test_is_changed() {
        let conflict = (409, status(409, "Conflict", "the object has been modified"));
        let (result, _) = roll_back(at_four(), cluster(), conflict, 2, false).await;
        assert_eq!(result, Err(RollbackError::Changed));

        // The API server words a failed test in the causes; the deployment read
        // again after it says what moved.
        let failed_test = || {
            (
                422,
                status(
                    422,
                    "Invalid",
                    "the server rejected our request due to an error in our request",
                ),
            )
        };
        let (result, seen) = roll_back(at_four(), cluster(), failed_test(), 2, false).await;
        assert_eq!(result, Err(RollbackError::Changed));
        assert_eq!(patches(&seen).len(), 1);

        // The change cause the patch touches went: its remove fails, a change.
        let mut uncaused = at_four();
        uncaused["metadata"]["annotations"]
            .as_object_mut()
            .expect("annotations")
            .remove(CHANGE_CAUSE);
        let (client, server) = client_on(at_four(), cluster(), failed_test(), uncaused);
        let result = client
            .rollback_deployment("default", "api", 2, 3, false)
            .await;
        requests(client, server).await;
        assert_eq!(result, Err(RollbackError::Changed));

        // Only the status moved meanwhile: the 422 is the cluster's refusal.
        let (client, server) =
            client_on(at_four(), cluster(), failed_test(), status_only(at_four()));
        let result = client
            .rollback_deployment("default", "api", 2, 3, false)
            .await;
        requests(client, server).await;
        assert_eq!(
            result,
            Err(RollbackError::Failed(
                "the server rejected our request due to an error in our request".into()
            ))
        );
    }

    #[tokio::test]
    async fn a_refusal_of_the_cluster_comes_back_in_its_own_words() {
        let policy =
            "admission webhook \"policy.example\" denied the request: images must be signed";
        let (client, server) = client_on(
            at_four(),
            cluster(),
            (422, status(422, "Invalid", policy)),
            // Still the spec the review was built on: not a change underneath.
            status_only(at_four()),
        );
        let result = client
            .rollback_deployment("default", "api", 2, 3, true)
            .await;
        requests(client, server).await;
        assert_eq!(result, Err(RollbackError::Failed(policy.into())));

        let webhook = (403, status(403, "Forbidden", policy));
        let (result, _) = roll_back(at_four(), cluster(), webhook, 2, true).await;
        assert_eq!(result, Err(RollbackError::Failed(policy.into())));

        let rbac = (
            403,
            status(
                403,
                "Forbidden",
                "deployments.apps \"api\" is forbidden: User \"dev\" cannot patch resource",
            ),
        );
        let (result, _) = roll_back(at_four(), cluster(), rbac, 2, true).await;
        assert_eq!(
            result,
            Err(RollbackError::Failed(
                "You are not allowed to change this deployment.".into()
            ))
        );
    }

    #[tokio::test]
    async fn a_replica_set_of_a_deleted_namesake_is_no_revision_to_go_back_to() {
        let sets = vec![
            replica_set("api-a4", UID, revision("4"), api("ghcr.io/x/api:2.1.5"), 3),
            replica_set("api-old", "uid-api-1", revision("2"), api("old"), 0),
        ];
        let (result, seen) = roll_back(at_four(), sets, ok(), 2, true).await;
        assert_eq!(
            result,
            Err(RollbackError::Failed(
                "Revision 2 is no longer kept: Kubernetes deleted its ReplicaSet.".into()
            ))
        );
        assert!(patches(&seen).is_empty());
    }
}
