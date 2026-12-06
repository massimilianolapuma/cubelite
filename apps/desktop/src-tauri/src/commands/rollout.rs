//! Tauri commands for a Deployment's rollout history (#663 §7.2): its
//! revisions, and two of them compared. Both read only; each takes the
//! `context` it reads from, as every command bound to a cluster does (#685).

use cubelite_core::rollout::{DeploymentHistory, RevisionComparison};
use cubelite_core::{KubeClient, KubeconfigError};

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

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use cubelite_core::rollout::{
        ChangeKind, ContainerImage, ContainerRef, DiffHunk, DiffLine, DiffOp, FieldChange,
        RevisionInfo, RevisionSummary,
    };
    use cubelite_core::DeploymentInfo;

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
        let cases: [(&str, BTreeSet<String>); 10] = [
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
    }
}
