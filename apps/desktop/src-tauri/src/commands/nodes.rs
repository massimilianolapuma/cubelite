//! Tauri commands for node maintenance (#664 §6.2): cordon and uncordon. The
//! write takes the `context` it goes to, as every command bound to a cluster
//! does (#685); the write guard classifies it by name (#662).

use cubelite_core::nodes::NodeWriteError;
use cubelite_core::{KubeClient, KubeconfigError};
use serde::Serialize;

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
