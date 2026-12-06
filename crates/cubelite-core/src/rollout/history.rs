//! Reading a Deployment's revisions (spec §4, §7.1): one GET of the
//! Deployment, one LIST of the ReplicaSets its selector matches, kept when the
//! Deployment's UID controls them.

use k8s_openapi::api::apps::v1::{Deployment, ReplicaSet};
use k8s_openapi::api::core::v1::PodSpec;
use kube::api::{GetParams, ListParams};
use kube::core::{Request, Selector};
use kube::Resource;
use serde::Deserialize;
use serde_yaml::Value;

use super::compare::{compare_templates, strip_template_hash};
use super::mark::override_change;
use super::{ContainerImage, DeploymentHistory, RevisionComparison, RevisionInfo, RevisionSummary};
use crate::limits::facts::{api_message, api_status_is, rollout_facts};
use crate::limits::OVERRIDE_ANNOTATION;
use crate::resources::TemplateContainerInfo;
use crate::watcher::{creation_timestamp, template_containers};
use crate::{KubeClient, KubeconfigError};

/// A ReplicaSet's revision number, and the Deployment's current one.
pub const REVISION: &str = "deployment.kubernetes.io/revision";
/// The numbers a revision had before a rollback brought it back, comma-separated.
pub const REVISION_HISTORY: &str = "deployment.kubernetes.io/revision-history";
/// Why a revision was made, when whoever made it said so.
pub const CHANGE_CAUSE: &str = "kubernetes.io/change-cause";

/// `spec.revisionHistoryLimit` when the Deployment does not set it.
const DEFAULT_HISTORY_LIMIT: i32 = 10;

/// What a 403 on the ReplicaSets list reads as.
const NOT_ALLOWED: &str = "Not allowed to list ReplicaSets in this namespace.";

/// One revision as read: the ReplicaSet, and its pod template as YAML in the
/// API's key order without `pod-template-hash`.
pub(super) struct Revision {
    pub(super) number: u64,
    pub(super) replica_set: ReplicaSet,
    pub(super) template: Value,
}

impl Revision {
    /// Its containers with their requests and limits, as the override mark reads them.
    fn containers(&self) -> Vec<TemplateContainerInfo> {
        self.replica_set
            .spec
            .as_ref()
            .and_then(|s| s.template.as_ref())
            .and_then(|t| t.spec.as_ref())
            .map(template_containers)
            .unwrap_or_default()
    }
}

/// The Deployment and its revisions, newest first.
pub(super) struct Read {
    pub(super) deployment: Deployment,
    /// The Deployment's pod template as YAML in the API's key order.
    pub(super) template: Value,
    pub(super) revisions: Vec<Revision>,
    pub(super) without_number: u32,
}

/// The items of a list answer, whatever they are.
#[derive(Deserialize)]
struct Items<T> {
    #[serde(default = "Vec::new")]
    items: Vec<T>,
}

pub(super) fn client_error(reason: String) -> KubeconfigError {
    KubeconfigError::ClientError { reason }
}

/// The annotation `key` of an object's metadata.
pub(super) fn annotation<'a>(
    meta: &'a k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta,
    key: &str,
) -> Option<&'a str> {
    meta.annotations
        .as_ref()
        .and_then(|a| a.get(key))
        .map(String::as_str)
}

/// A revision number as Kubernetes writes it.
pub(super) fn number(text: &str) -> Option<u64> {
    text.trim().parse().ok()
}

impl KubeClient {
    /// The Deployment and the ReplicaSets its UID controls, numbered.
    pub(super) async fn read_revisions(
        &self,
        namespace: &str,
        name: &str,
    ) -> Result<Read, KubeconfigError> {
        crate::names::check_object(namespace, name)?;
        let client = self.client();
        // As text too: the template keeps the API's key order in the YAML.
        let request = Request::new(Deployment::url_path(&(), Some(namespace)))
            .get(name, &GetParams::default())
            .map_err(|e| client_error(e.to_string()))?;
        let text = client
            .request_text(request)
            .await
            .map_err(|e| client_error(api_message(&e)))?;
        let deployment: Deployment = serde_json::from_str(&text)
            .map_err(|e| client_error(format!("The deployment cannot be read: {e}")))?;
        let raw: Value = serde_json::from_str(&text)
            .map_err(|e| client_error(format!("The deployment cannot be read: {e}")))?;
        let template = raw
            .get("spec")
            .and_then(|s| s.get("template"))
            .cloned()
            .unwrap_or(Value::Null);
        let selector = deployment
            .spec
            .as_ref()
            .map(|s| s.selector.clone())
            .unwrap_or_default();
        let selector = Selector::try_from(selector)
            .map_err(|e| client_error(format!("The deployment's selector cannot be read: {e}")))?;
        // The list as text: the templates keep the API's key order in the YAML.
        let request = Request::new(ReplicaSet::url_path(&(), Some(namespace)))
            .list(&ListParams::default().labels_from(&selector))
            .map_err(|e| client_error(e.to_string()))?;
        let text = client.request_text(request).await.map_err(|e| {
            if api_status_is(&e, 403, "Forbidden") {
                client_error(NOT_ALLOWED.to_string())
            } else {
                client_error(api_message(&e))
            }
        })?;
        let typed: Items<ReplicaSet> = serde_json::from_str(&text)
            .map_err(|e| client_error(format!("The ReplicaSets cannot be read: {e}")))?;
        let raw: Items<Value> = serde_json::from_str(&text)
            .map_err(|e| client_error(format!("The ReplicaSets cannot be read: {e}")))?;

        let uid = deployment.metadata.uid.clone();
        let mut revisions = Vec::new();
        let mut without_number = 0;
        for (replica_set, raw) in typed.items.into_iter().zip(raw.items) {
            // Controlled by this Deployment, not a deleted namesake: by UID.
            let owned = uid.is_some()
                && replica_set
                    .metadata
                    .owner_references
                    .iter()
                    .flatten()
                    .any(|o| o.controller == Some(true) && Some(&o.uid) == uid.as_ref());
            if !owned {
                continue;
            }
            let Some(n) = annotation(&replica_set.metadata, REVISION).and_then(number) else {
                without_number += 1;
                continue;
            };
            let mut template = raw
                .get("spec")
                .and_then(|s| s.get("template"))
                .cloned()
                .unwrap_or(Value::Null);
            strip_template_hash(&mut template);
            revisions.push(Revision {
                number: n,
                replica_set,
                template,
            });
        }
        revisions.sort_by_key(|r| std::cmp::Reverse(r.number));
        Ok(Read {
            deployment,
            template,
            revisions,
            without_number,
        })
    }

    /// The revisions of the Deployment `namespace/name`, newest first, each
    /// with what it changed from the one before.
    ///
    /// # Errors
    ///
    /// Returns [`KubeconfigError::ClientError`] with the API's message when
    /// the Deployment or its ReplicaSets cannot be read.
    pub async fn deployment_history(
        &self,
        namespace: &str,
        name: &str,
    ) -> Result<DeploymentHistory, KubeconfigError> {
        let read = self.read_revisions(namespace, name).await?;
        let current = annotation(&read.deployment.metadata, REVISION).and_then(number);
        let spec = read.deployment.spec.as_ref();
        // The API defaults an unset replica count to 1.
        let replicas = spec.and_then(|s| s.replicas).unwrap_or(1);
        let revisions = read
            .revisions
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let summary = read.revisions.get(i + 1).map(|before| {
                    let compared = compare_templates(&before.template, &r.template);
                    RevisionSummary {
                        changes: compared.changes,
                        probes: compared.probes,
                        other_fields: compared.other_fields,
                    }
                });
                revision_info(r, current, summary)
            })
            .collect();
        Ok(DeploymentHistory {
            revisions,
            history_limit: spec
                .and_then(|s| s.revision_history_limit)
                .unwrap_or(DEFAULT_HISTORY_LIMIT),
            paused: spec.and_then(|s| s.paused).unwrap_or(false),
            resource_version: read
                .deployment
                .metadata
                .resource_version
                .clone()
                .unwrap_or_default(),
            without_number: read.without_number,
            generation: read.deployment.metadata.generation.unwrap_or(0),
            replicas,
            rollout: rollout_facts(spec.and_then(|s| s.strategy.as_ref()), replicas),
        })
    }

    /// Revision `from` of the Deployment `namespace/name` compared with
    /// revision `to`: `from` on the left of each arrow.
    ///
    /// # Errors
    ///
    /// Returns [`KubeconfigError::ClientError`] when the Deployment or its
    /// ReplicaSets cannot be read, or when either revision is not kept.
    pub async fn compare_revisions(
        &self,
        namespace: &str,
        name: &str,
        from: u64,
        to: u64,
    ) -> Result<RevisionComparison, KubeconfigError> {
        let read = self.read_revisions(namespace, name).await?;
        let find = |n: u64| {
            read.revisions
                .iter()
                .find(|r| r.number == n)
                .ok_or_else(|| {
                    client_error(format!(
                        "Revision {n} is no longer kept: Kubernetes deleted its ReplicaSet."
                    ))
                })
        };
        let (before, after) = (find(from)?, find(to)?);
        let compared = compare_templates(&before.template, &after.template);
        Ok(RevisionComparison {
            from,
            to,
            containers: compared.containers,
            changes: compared.changes,
            other: compared.hunks,
            other_fields: compared.other_fields
                + u32::try_from(compared.probes.len()).unwrap_or(u32::MAX),
            override_change: override_change(
                annotation(&read.deployment.metadata, OVERRIDE_ANNOTATION),
                &before.containers(),
                &after.containers(),
            ),
        })
    }
}

/// One row of the history.
fn revision_info(
    r: &Revision,
    current: Option<u64>,
    summary: Option<RevisionSummary>,
) -> RevisionInfo {
    let meta = &r.replica_set.metadata;
    let status = r.replica_set.status.as_ref();
    RevisionInfo {
        revision: r.number,
        replica_set: meta.name.clone().unwrap_or_default(),
        created: creation_timestamp(meta).unwrap_or_default(),
        change_cause: annotation(meta, CHANGE_CAUSE)
            .filter(|c| !c.trim().is_empty())
            .map(str::to_string),
        earlier_numbers: annotation(meta, REVISION_HISTORY)
            .map(|h| h.split(',').filter_map(number).collect())
            .unwrap_or_default(),
        images: r
            .replica_set
            .spec
            .as_ref()
            .and_then(|s| s.template.as_ref())
            .and_then(|t| t.spec.as_ref())
            .map(images)
            .unwrap_or_default(),
        replicas: status.map(|s| s.replicas).unwrap_or(0),
        ready_replicas: status.and_then(|s| s.ready_replicas).unwrap_or(0),
        current: current == Some(r.number),
        summary,
    }
}

/// The images of a pod spec: regular containers, then init containers.
fn images(spec: &PodSpec) -> Vec<ContainerImage> {
    let image = |c: &k8s_openapi::api::core::v1::Container, init: bool| ContainerImage {
        container: c.name.clone(),
        init,
        image: c.image.clone().unwrap_or_default(),
    };
    spec.containers
        .iter()
        .map(|c| image(c, false))
        .chain(
            spec.init_containers
                .iter()
                .flatten()
                .map(|c| image(c, true)),
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use http::{Method, StatusCode};
    use serde_json::{json, Value};

    use super::*;
    use crate::rollout::fixtures::{
        api, cluster, deployment, not_controller, replica_set, revision, DEPLOYMENT, REPLICA_SETS,
        UID,
    };
    use crate::rollout::{ChangeKind, ContainerImage, DiffOp, FieldChange};
    use crate::test_support::{mock_client, requests, Seen};

    fn client_with(
        deployment: Value,
        replica_sets: Vec<Value>,
        list_status: u16,
    ) -> (KubeClient, tokio::task::JoinHandle<Vec<Seen>>) {
        mock_client(move |method, uri| {
            assert_eq!(method, Method::GET, "{uri}");
            if uri.starts_with(DEPLOYMENT) {
                (StatusCode::OK, deployment.clone())
            } else if uri.starts_with(REPLICA_SETS) {
                if list_status == 200 {
                    (
                        StatusCode::OK,
                        json!({ "apiVersion": "v1", "kind": "List", "metadata": {}, "items": replica_sets.clone() }),
                    )
                } else {
                    let status = StatusCode::from_u16(list_status).expect("status");
                    (
                        status,
                        json!({
                            "kind": "Status", "apiVersion": "v1", "status": "Failure",
                            "message": "replicasets.apps is forbidden: User \"dev\" cannot list resource",
                            "reason": "Forbidden", "code": list_status
                        }),
                    )
                }
            } else {
                (StatusCode::NOT_FOUND, json!({}))
            }
        })
    }

    async fn history(deployment: Value, replica_sets: Vec<Value>) -> DeploymentHistory {
        let (client, server) = client_with(deployment, replica_sets, 200);
        let history = client
            .deployment_history("default", "api")
            .await
            .expect("history");
        requests(client, server).await;
        history
    }

    #[tokio::test]
    async fn revisions_are_the_replica_sets_the_deployment_uid_controls_newest_first() {
        let mut sets = cluster();
        sets.push(not_controller(replica_set(
            "api-b5",
            UID,
            revision("5"),
            api("b"),
            0,
        )));
        let h = history(deployment(Some("4"), json!({})), sets).await;
        let numbers: Vec<(u64, &str, bool)> = h
            .revisions
            .iter()
            .map(|r| (r.revision, r.replica_set.as_str(), r.current))
            .collect();
        assert_eq!(
            numbers,
            [
                (4, "api-a4", true),
                (3, "api-a3", false),
                (2, "api-a2", false)
            ]
        );
        assert_eq!(h.without_number, 1);
        assert_eq!(h.history_limit, 10);
        assert!(!h.paused);
        assert_eq!(h.resource_version, "812");
        assert_eq!(h.generation, 3);
    }

    #[tokio::test]
    async fn the_list_asks_for_the_deployment_selector() {
        let (client, server) = client_with(deployment(Some("4"), json!({})), cluster(), 200);
        client
            .deployment_history("default", "api")
            .await
            .expect("history");
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), 2);
        assert!(seen[0].uri.starts_with(DEPLOYMENT));
        assert!(
            seen[1].uri.starts_with(REPLICA_SETS)
                && seen[1].uri.contains("labelSelector=app%3Dapi"),
            "{}",
            seen[1].uri
        );
    }

    #[tokio::test]
    async fn a_revision_carries_its_cause_earlier_numbers_images_and_pods() {
        let h = history(
            deployment(
                Some("4"),
                json!({ "revisionHistoryLimit": 3, "paused": true }),
            ),
            cluster(),
        )
        .await;
        assert_eq!(h.history_limit, 3);
        assert!(h.paused);
        let newest = &h.revisions[0];
        assert_eq!(newest.change_cause.as_deref(), Some("bump api"));
        assert_eq!(newest.earlier_numbers, vec![1, 3]);
        assert_eq!(newest.created, "2026-12-01T10:00:00Z");
        assert_eq!(
            newest.images,
            vec![ContainerImage {
                container: "api".into(),
                init: false,
                image: "ghcr.io/x/api:2.1.5".into()
            }]
        );
        assert_eq!((newest.replicas, newest.ready_replicas), (3, 3));
        assert_eq!(h.revisions[1].change_cause, None);
        assert_eq!(h.revisions[1].earlier_numbers, Vec::<u64>::new());
        assert_eq!(h.revisions[1].replicas, 1);
    }

    #[tokio::test]
    async fn the_history_says_how_many_pods_a_rollout_replaces_and_how() {
        let h = history(
            deployment(
                Some("4"),
                json!({
                    "replicas": 6,
                    "strategy": { "type": "RollingUpdate", "rollingUpdate": { "maxSurge": "50%", "maxUnavailable": 1 } }
                }),
            ),
            cluster(),
        )
        .await;
        assert_eq!(h.replicas, 6);
        assert_eq!(
            h.rollout,
            crate::limits::RolloutFacts {
                recreate: false,
                max_surge: 3,
                max_unavailable: 1
            }
        );
        let recreate = history(
            deployment(
                Some("4"),
                json!({ "replicas": null, "strategy": { "type": "Recreate" } }),
            ),
            cluster(),
        )
        .await;
        // The API defaults an unset count to 1.
        assert_eq!(recreate.replicas, 1);
        assert!(recreate.rollout.recreate);
    }

    #[tokio::test]
    async fn compare_says_what_going_to_the_revision_does_to_the_override_mark() {
        let resources = |memory: &str| json!([{ "name": "api", "image": "a", "resources": { "limits": { "memory": memory } } }]);
        let texts = |memory: &str| json!({ "cpu": { "request": null, "limit": null }, "memory": { "request": null, "limit": memory } });
        let mark = json!({ "v": 1, "at": "2026-12-01T10:00:00Z", "containers": {
            "api": { "original": texts("512Mi"), "applied": texts("768Mi") }
        } })
        .to_string();
        let mut d = deployment(Some("4"), json!({}));
        d["metadata"]["annotations"]["cubelite.app/resources-override"] = json!(mark);
        let sets = vec![
            replica_set("api-a3", UID, revision("3"), resources("512Mi"), 0),
            replica_set("api-a4", UID, revision("4"), resources("768Mi"), 3),
        ];
        let (client, server) = client_with(d, sets, 200);
        let back = client
            .compare_revisions("default", "api", 4, 3)
            .await
            .expect("compared");
        let forth = client
            .compare_revisions("default", "api", 3, 4)
            .await
            .expect("compared");
        let same = client
            .compare_revisions("default", "api", 4, 4)
            .await
            .expect("compared");
        requests(client, server).await;
        let change = back.override_change.expect("the mark stops applying");
        assert!(!change.applies);
        assert_eq!(change.fields.len(), 1);
        assert_eq!(change.fields[0].value.as_deref(), Some("512Mi"));
        assert!(forth.override_change.expect("it applies again").applies);
        assert_eq!(same.override_change, None);
    }

    #[tokio::test]
    async fn each_summary_is_the_change_from_the_revision_before_the_oldest_has_none() {
        let h = history(deployment(Some("4"), json!({})), cluster()).await;
        let summary = h.revisions[0].summary.as_ref().expect("a summary");
        assert_eq!(
            summary.changes,
            vec![FieldChange {
                container: "api".into(),
                init: false,
                kind: ChangeKind::Image,
                label: "Image".into(),
                before: Some("ghcr.io/x/api:2.1.4".into()),
                after: Some("ghcr.io/x/api:2.1.5".into()),
            }]
        );
        // The hash label differs from one ReplicaSet to the next: never a difference.
        assert_eq!(summary.other_fields, 0);
        assert!(h.revisions[1].summary.is_some());
        assert_eq!(h.revisions[2].summary, None);
    }

    #[tokio::test]
    async fn no_current_revision_before_the_controller_numbers_the_deployment() {
        let h = history(deployment(None, json!({})), cluster()).await;
        assert!(h.revisions.iter().all(|r| !r.current));
    }

    #[tokio::test]
    async fn not_allowed_to_list_replica_sets_says_so() {
        let (client, server) = client_with(deployment(Some("4"), json!({})), vec![], 403);
        let err = client
            .deployment_history("default", "api")
            .await
            .expect_err("refused");
        requests(client, server).await;
        assert!(
            err.to_string()
                .contains("Not allowed to list ReplicaSets in this namespace"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn compare_reads_both_revisions_strips_the_hash_and_never_shows_a_secret_value() {
        let mut sets = cluster();
        sets.push(replica_set(
            "api-a5",
            UID,
            json!({ REVISION: "5", "deployment.kubernetes.io/desired-replicas": "3" }),
            json!([{
                "name": "api", "image": "ghcr.io/x/api:2.1.5",
                "env": [{ "name": "API_KEY", "valueFrom": { "secretKeyRef": { "name": "api-credentials", "key": "API_KEY" } } }],
                "readinessProbe": { "httpGet": { "path": "/ready", "port": 8080 } }
            }]),
            3,
        ));
        let (client, server) = client_with(deployment(Some("5"), json!({})), sets, 200);
        let compared = client
            .compare_revisions("default", "api", 2, 5)
            .await
            .expect("compared");
        requests(client, server).await;
        assert_eq!((compared.from, compared.to), (2, 5));
        assert_eq!(
            compared
                .changes
                .iter()
                .map(|c| (c.label.as_str(), c.before.as_deref(), c.after.as_deref()))
                .collect::<Vec<_>>(),
            [
                (
                    "Image",
                    Some("ghcr.io/x/api:2.1.3"),
                    Some("ghcr.io/x/api:2.1.5")
                ),
                (
                    "Env API_KEY",
                    None,
                    Some("secret api-credentials · API_KEY")
                ),
            ]
        );
        // Only the probe is left for the YAML: the hash label is gone.
        assert_eq!(compared.other.len(), 1);
        // Counted as the history's summary counts: the probes of a container are one.
        assert_eq!(compared.other_fields, 1);
        assert_eq!(compared.other[0].path, "spec.template.spec.containers[api]");
        assert!(compared.other[0]
            .lines
            .iter()
            .any(|l| l.op == DiffOp::Added && l.text.contains("readinessProbe")));
        assert!(!serde_json::to_string(&compared)
            .expect("json")
            .contains("pod-template-hash"));
    }

    #[tokio::test]
    async fn compare_with_a_revision_no_longer_kept_says_so() {
        let (client, server) = client_with(deployment(Some("4"), json!({})), cluster(), 200);
        let err = client
            .compare_revisions("default", "api", 1, 4)
            .await
            .expect_err("not kept");
        requests(client, server).await;
        assert!(
            err.to_string().contains("Revision 1 is no longer kept"),
            "{err}"
        );
    }
}
