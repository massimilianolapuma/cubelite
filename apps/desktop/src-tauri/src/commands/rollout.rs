//! Tauri commands for a Deployment's rollout history (#663 §7.2): its
//! revisions, two of them compared (both read only), and the rollback to one
//! of them (a write, its dry run included). Each takes the `context` it goes
//! to, as every command bound to a cluster does (#685); the write guard
//! classifies them by name (#662).

use cubelite_core::rollout::{
    DeploymentHistory, RevisionComparison, RollbackError, RollbackOutcome,
};
use cubelite_core::{ExpectedCluster, KubeClient, KubeconfigError};
use serde::Serialize;

use super::write_guard::Refusal;

/// Why a rollback was not written, as the webview receives it: it matches
/// `kind`, never the text. `changed`: build the review again.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RollbackFailure {
    /// The deployment changed since the review was built.
    Changed { message: String },
    /// Refused here or by the cluster.
    Failed { message: String },
    /// The context means another cluster by now.
    #[serde(untagged)]
    Refused(Refusal),
}

impl From<RollbackError> for RollbackFailure {
    fn from(e: RollbackError) -> Self {
        let message = e.to_string();
        match e {
            RollbackError::Changed => RollbackFailure::Changed { message },
            RollbackError::Failed(_) => RollbackFailure::Failed { message },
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

async fn client(kubeconfig_path: &str, context: Option<&str>) -> Result<KubeClient, String> {
    KubeClient::new(kubeconfig_path, context)
        .await
        .map_err(reason)
}

/// The revisions of `namespace/name`, newest first.
#[tauri::command]
pub async fn deployment_history(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    context: Option<String>,
) -> Result<DeploymentHistory, String> {
    client(&kubeconfig_path, context.as_deref())
        .await?
        .deployment_history(&namespace, &name)
        .await
        .map_err(reason)
}

/// Revision `from` of `namespace/name` compared with revision `to`.
#[tauri::command]
pub async fn compare_revisions(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    from: u64,
    to: u64,
    context: Option<String>,
) -> Result<RevisionComparison, String> {
    client(&kubeconfig_path, context.as_deref())
        .await?
        .compare_revisions(&namespace, &name, from, to)
        .await
        .map_err(reason)
}

/// Roll `namespace/name` back to `revision`, if its spec is still at
/// `generation` (the review's); with `dry_run` the cluster only checks it.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the names the webview sends
pub async fn rollback_deployment(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    revision: u64,
    generation: i64,
    dry_run: bool,
    context: String,
    expected: ExpectedCluster,
) -> Result<RollbackOutcome, RollbackFailure> {
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected)
        .await
        .map_err(|e| match Refusal::another_server(e) {
            Ok(refusal) => RollbackFailure::Refused(refusal),
            Err(e) => RollbackFailure::Failed { message: reason(e) },
        })?;
    client
        .rollback_deployment(&namespace, &name, revision, generation, dry_run)
        .await
        .map_err(RollbackFailure::from)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use cubelite_core::rollout::{
        ChangeKind, ContainerImage, ContainerRef, DiffHunk, DiffLine, DiffOp, FieldChange,
        OverrideChange, OverrideEdit, OverrideField, RevisionInfo, RevisionSummary,
        RollbackOutcome,
    };
    use cubelite_core::DeploymentInfo;
    use cubelite_core::{ResourceField, ResourceName};

    use super::*;
    use crate::commands::ts_parity::{keys, names, ts_fields, ts_union};

    fn change() -> FieldChange {
        FieldChange {
            container: "api".into(),
            init: false,
            kind: ChangeKind::Image,
            label: "Image".into(),
            before: None,
            after: None,
        }
    }

    #[test]
    fn the_typescript_types_have_the_serde_fields() {
        let line = DiffLine {
            op: DiffOp::Added,
            text: "a".into(),
        };
        let hunk = DiffHunk {
            path: "p".into(),
            lines: vec![line.clone()],
        };
        let summary = RevisionSummary::default();
        let field = OverrideField {
            container: "api".into(),
            resource: ResourceName::Memory,
            field: ResourceField::Limit,
            value: None,
            edit: OverrideEdit::Raised,
        };
        let mark = OverrideChange {
            applies: false,
            fields: vec![field.clone()],
        };
        let changed = RollbackFailure::Changed {
            message: "m".into(),
        };
        let cases: [(&str, BTreeSet<String>); 15] = [
            ("DeploymentHistory", keys(&DeploymentHistory::default())),
            ("RevisionInfo", keys(&RevisionInfo::default())),
            ("RevisionSummary", keys(&summary)),
            ("ContainerImage", keys(&ContainerImage::default())),
            ("ContainerRef", keys(&ContainerRef::default())),
            ("FieldChange", keys(&change())),
            ("DiffHunk", keys(&hunk)),
            ("DiffLine", keys(&line)),
            ("RevisionComparison", keys(&RevisionComparison::default())),
            ("DeploymentInfo", keys(&DeploymentInfo::default())),
            ("OverrideField", keys(&field)),
            ("OverrideChange", keys(&mark)),
            ("RollbackOutcome", keys(&RollbackOutcome::default())),
            ("RollbackFailure", keys(&changed)),
            (
                "RollbackFailure",
                keys(&RollbackFailure::Failed {
                    message: "m".into(),
                }),
            ),
        ];
        for (name, serde) in cases {
            assert_eq!(ts_fields(name), serde, "{name}");
        }
    }

    #[test]
    fn the_typescript_enums_are_the_serde_names() {
        use ChangeKind::*;
        let kinds = [Container, Image, Env, Resources, Ports, Command, Args];
        for kind in kinds {
            match kind {
                Container | Image | Env | Resources | Ports | Command | Args => {}
            }
        }
        assert_eq!(ts_union("ChangeKind"), names(&kinds));
        for op in [DiffOp::Context, DiffOp::Removed, DiffOp::Added] {
            match op {
                DiffOp::Context | DiffOp::Removed | DiffOp::Added => {}
            }
        }
        assert_eq!(
            ts_union("DiffOp"),
            names(&[DiffOp::Context, DiffOp::Removed, DiffOp::Added])
        );
        use OverrideEdit::*;
        let edits = [Raised, Lowered, Set, Removed, Changed];
        for edit in edits {
            match edit {
                Raised | Lowered | Set | Removed | Changed => {}
            }
        }
        assert_eq!(ts_union("OverrideEdit"), names(&edits));
    }

    #[test]
    fn a_rollback_failure_is_matched_on_its_kind() {
        assert_eq!(
            serde_json::to_value(RollbackFailure::from(RollbackError::Changed)).expect("json"),
            serde_json::json!({
                "kind": "changed",
                "message": "The deployment changed while you were reviewing. Check the changes again."
            })
        );
        assert_eq!(
            serde_json::to_value(RollbackFailure::from(RollbackError::Failed("no".into())))
                .expect("json"),
            serde_json::json!({ "kind": "failed", "message": "no" })
        );
        let kinds: BTreeSet<String> = ["changed", "failed"].map(String::from).into();
        assert_eq!(ts_union("RollbackFailureKind"), kinds);
    }
}
