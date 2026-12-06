//! Cordon and uncordon (spec §4, §6.1): one merge patch of
//! `spec.unschedulable`, as the field manager of the app. Running pods are
//! untouched, so neither asks for a confirmation.

use k8s_openapi::api::core::v1::Node;
use kube::api::{Api, Patch, PatchParams};
use serde_json::{json, Value};

use crate::limits::apply::{refused_by_rbac, FIELD_MANAGER};
use crate::limits::facts::api_message;
use crate::KubeClient;

/// Why a cordon or an uncordon was not written.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NodeWriteError {
    /// RBAC refused the patch. The caller names the cluster when it knows it.
    #[error("You are not allowed to change nodes.")]
    NotAllowed,
    /// Refused here or by the cluster: the sentence to show, in its words.
    #[error("{0}")]
    Failed(String),
}

/// The merge patch of a cordon (`schedulable` false) or an uncordon. Pure.
pub fn schedulable_patch(schedulable: bool) -> Value {
    json!({ "spec": { "unschedulable": !schedulable } })
}

/// A write the API refused, as `write_error` of #650 words it: a refusal of
/// RBAC is the sentence (here about nodes), anything else the cluster's own
/// words. A merge patch carries no resource version, so a 409 is the API's.
fn node_write_error(error: &kube::Error) -> NodeWriteError {
    if refused_by_rbac(error) {
        NodeWriteError::NotAllowed
    } else {
        NodeWriteError::Failed(api_message(error))
    }
}

impl KubeClient {
    /// Cordon the node `name` (`schedulable` false: it takes no new pods) or
    /// uncordon it (true). The pods it runs are untouched.
    ///
    /// # Errors
    ///
    /// [`NodeWriteError::NotAllowed`] when RBAC refuses the patch;
    /// [`NodeWriteError::Failed`] with the sentence to show otherwise: an
    /// invalid name (no request is sent) or what the API answered.
    pub async fn set_node_schedulable(
        &self,
        name: &str,
        schedulable: bool,
    ) -> Result<(), NodeWriteError> {
        crate::names::check_name(name).map_err(|e| NodeWriteError::Failed(e.to_string()))?;
        let params = PatchParams {
            field_manager: Some(FIELD_MANAGER.to_string()),
            ..PatchParams::default()
        };
        let api: Api<Node> = Api::all(self.client());
        api.patch(
            name,
            &params,
            &Patch::Merge(&schedulable_patch(schedulable)),
        )
        .await
        .map(|_| ())
        .map_err(|e| node_write_error(&e))
    }
}

#[cfg(test)]
mod tests {
    use http::{Method, StatusCode};
    use serde_json::{json, Value};

    use super::*;
    use crate::test_support::{mock_client, requests, Seen};

    const NODE: &str = "/api/v1/nodes/aks-pool1-1";

    fn status(code: u16, reason: &str, message: &str) -> Value {
        json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "message": message, "reason": reason, "code": code })
    }

    fn node(unschedulable: bool) -> Value {
        json!({ "apiVersion": "v1", "kind": "Node",
                "metadata": { "name": "aks-pool1-1", "resourceVersion": "9" },
                "spec": { "unschedulable": unschedulable } })
    }

    /// Sets `aks-pool1-1` schedulable or not against an apiserver that answers
    /// every request with `answer`.
    async fn write(
        name: &str,
        schedulable: bool,
        answer: (u16, Value),
    ) -> (Result<(), NodeWriteError>, Vec<Seen>) {
        let (client, server) = mock_client(move |_, _| {
            (
                StatusCode::from_u16(answer.0).expect("status"),
                answer.1.clone(),
            )
        });
        let result = client.set_node_schedulable(name, schedulable).await;
        (result, requests(client, server).await)
    }

    #[tokio::test]
    async fn a_cordon_is_one_merge_patch_of_unschedulable_as_cubelite() {
        let (result, seen) = write("aks-pool1-1", false, (200, node(true))).await;
        assert_eq!(result, Ok(()));
        assert_eq!(seen.len(), 1);
        let patch = &seen[0];
        assert_eq!(patch.method, Method::PATCH);
        assert!(patch.uri.starts_with(NODE), "{}", patch.uri);
        assert!(patch.uri.contains("fieldManager=cubelite"), "{}", patch.uri);
        assert_eq!(
            patch.content_type.as_deref(),
            Some("application/merge-patch+json")
        );
        assert_eq!(patch.body, json!({ "spec": { "unschedulable": true } }));
    }

    #[tokio::test]
    async fn an_uncordon_writes_false() {
        let (result, seen) = write("aks-pool1-1", true, (200, node(false))).await;
        assert_eq!(result, Ok(()));
        assert_eq!(seen.len(), 1);
        assert!(seen[0].uri.starts_with(NODE), "{}", seen[0].uri);
        assert_eq!(seen[0].body, json!({ "spec": { "unschedulable": false } }));
    }

    #[tokio::test]
    async fn a_refusal_of_rbac_is_not_allowed() {
        let rbac = status(
            403,
            "Forbidden",
            "nodes \"aks-pool1-1\" is forbidden: User \"dev\" cannot patch resource \"nodes\" in API group \"\" at the cluster scope",
        );
        let (result, _) = write("aks-pool1-1", false, (403, rbac)).await;
        assert_eq!(result, Err(NodeWriteError::NotAllowed));
        assert_eq!(
            NodeWriteError::NotAllowed.to_string(),
            "You are not allowed to change nodes."
        );
    }

    #[tokio::test]
    async fn any_other_refusal_comes_back_in_the_cluster_s_words() {
        // A policy built on controller-runtime denies with a 403 of its own words.
        let policy = "admission webhook \"policy.example\" denied the request: nodes are managed";
        let (result, _) = write(
            "aks-pool1-1",
            false,
            (403, status(403, "Forbidden", policy)),
        )
        .await;
        assert_eq!(result, Err(NodeWriteError::Failed(policy.into())));

        let gone = "nodes \"aks-pool1-1\" not found";
        let (result, _) = write("aks-pool1-1", true, (404, status(404, "NotFound", gone))).await;
        assert_eq!(result, Err(NodeWriteError::Failed(gone.into())));
    }

    #[tokio::test]
    async fn a_crafted_name_is_refused_without_a_request() {
        for name in ["../namespaces/default", "a%2Fb", ""] {
            let (result, seen) = write(name, false, (200, node(true))).await;
            assert!(
                matches!(&result, Err(NodeWriteError::Failed(m)) if m.starts_with("Invalid name")),
                "{name}: {result:?}"
            );
            assert!(seen.is_empty(), "{name}: a request was sent");
        }
    }
}
