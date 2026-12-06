//! A Deployment's rollout history: its revisions (the ReplicaSets it
//! controls), what each changed from the one before, and the comparison of
//! two revisions' pod templates (spec `2026-12-05-deployment-rollout-history-design`).
//!
//! | Module | Purpose |
//! |---|---|
//! | `compare` | Pure: two pod templates as field changes and YAML hunks |
//! | `history` | `KubeClient::deployment_history`, `KubeClient::compare_revisions`: the reads |
//! | `mark` | Pure: what moving to another template does to the override mark of #650 |
//! | `rollback` | `KubeClient::rollback_deployment`: the write back to an earlier revision |

mod compare;
#[cfg(test)]
pub(crate) mod fixtures;
mod history;
mod mark;
mod rollback;

use serde::{Deserialize, Serialize};

use crate::limits::{ResourceField, ResourceName, RolloutFacts};

pub use compare::{compare_templates, strip_template_hash, Compared, TEMPLATE_HASH_LABEL};
pub use history::{CHANGE_CAUSE, REVISION, REVISION_HISTORY};
pub use mark::override_change;
pub use rollback::{rollback_patch, RollbackError};

/// One image of a revision's pod template.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerImage {
    /// The container's name.
    pub container: String,
    /// An init container (native sidecars included).
    pub init: bool,
    /// The image reference as written; empty when the template has none.
    pub image: String,
}

/// A container of the templates compared: regular containers first, then
/// init containers, each in template order (the newer template's order,
/// then the ones only the older has).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerRef {
    pub name: String,
    pub init: bool,
}

/// What kind of field a [`FieldChange`] is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    /// The container is in one template only: `before` / `after` is its image.
    Container,
    Image,
    /// One environment variable, named in the label.
    Env,
    /// One request or limit, named in the label.
    Resources,
    Ports,
    Command,
    Args,
}

/// One field of one container that differs between two templates, as the
/// rows of the comparison show it: `before` is the older side (the revision
/// opened), `after` the newer (the one it is compared with). `None` is not
/// set. An environment variable read from elsewhere (`valueFrom`) is its
/// reference (`secret api-credentials · API_KEY`), never a value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldChange {
    pub container: String,
    pub init: bool,
    pub kind: ChangeKind,
    /// The row's label: `Image`, `Env LOG_LEVEL`, `Memory limit`, `Ports`, `Command`, `Args`, `Container`.
    pub label: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// A line of a YAML diff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffOp {
    Context,
    Removed,
    Added,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub op: DiffOp,
    /// The line without its newline.
    pub text: String,
}

/// One group of differences of the pod template outside the field changes,
/// as a unified YAML diff of the value at `path` with three lines of context.
/// A path whose differences are far apart gives more than one hunk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    /// From the Deployment: `spec.template.metadata.annotations`,
    /// `spec.template.spec.containers[api]`.
    pub path: String,
    pub lines: Vec<DiffLine>,
}

/// What a revision changed from the one before it (spec §3.1).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionSummary {
    /// The field changes, as the comparison rows.
    pub changes: Vec<FieldChange>,
    /// Containers whose probes changed, in container order.
    pub probes: Vec<String>,
    /// Other fields of the template that changed: one per label or
    /// annotation, per key of the pod spec, per other key of a container.
    pub other_fields: u32,
}

/// One revision of a Deployment: a ReplicaSet it controls.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionInfo {
    pub revision: u64,
    pub replica_set: String,
    /// RFC 3339 creation time of the ReplicaSet; empty when not reported.
    pub created: String,
    /// `kubernetes.io/change-cause`, when set.
    pub change_cause: Option<String>,
    /// The numbers it had before a rollback brought it back
    /// (`deployment.kubernetes.io/revision-history`), in the annotation's order.
    pub earlier_numbers: Vec<u64>,
    /// Regular containers, then init containers, template order.
    pub images: Vec<ContainerImage>,
    /// Pods it runs now (`status.replicas`).
    pub replicas: i32,
    pub ready_replicas: i32,
    /// The Deployment's own revision.
    pub current: bool,
    /// The difference from the revision before it; `None` for the oldest kept.
    pub summary: Option<RevisionSummary>,
}

/// A Deployment's revisions and what the history section needs around them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeploymentHistory {
    /// Newest first.
    pub revisions: Vec<RevisionInfo>,
    /// `spec.revisionHistoryLimit`, 10 when unset.
    pub history_limit: i32,
    pub paused: bool,
    /// The Deployment's `metadata.resourceVersion` as read.
    pub resource_version: String,
    /// The Deployment's `metadata.generation` as read: what a rollback's review
    /// is built on. It moves with the spec, not with the status a rollout
    /// updates every few seconds.
    pub generation: i64,
    /// ReplicaSets it controls without a readable revision number: not listed.
    pub without_number: u32,
    /// `spec.replicas`, 1 when unset: the pods a rollback replaces.
    pub replicas: i32,
    /// How the Deployment rolls out, its counts resolved against `replicas`.
    pub rollout: RolloutFacts,
}

/// What the override mark of the resources editor (#650) records CubeLite
/// did to one request or limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverrideEdit {
    Raised,
    Lowered,
    /// The value was not set before.
    Set,
    /// CubeLite removed the value.
    Removed,
    /// Neither amount reads: another text.
    Changed,
}

/// One request or limit the mark lists as changed by CubeLite, whose value
/// differs between the two templates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverrideField {
    pub container: String,
    pub resource: ResourceName,
    pub field: ResourceField,
    /// Its value with the `to` template; `None` is not set.
    pub value: Option<String>,
    /// What CubeLite did to it.
    pub edit: OverrideEdit,
}

/// What moving the Deployment from the `from` template to the `to` one does
/// to its override mark (spec §6): it stops applying, or applies again.
/// Nothing when the mark applies with both, or with neither.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverrideChange {
    /// The mark applies with the `to` template (again); false: it no longer applies.
    pub applies: bool,
    /// The values CubeLite changed that move, in the mark's order; empty when
    /// only a value CubeLite left alone moves.
    pub fields: Vec<OverrideField>,
}

/// A rollback written, or checked by a dry run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RollbackOutcome {
    /// The revision rolled back to.
    pub revision: u64,
    /// The number it takes once the controller picks it up: one above the
    /// highest kept.
    pub new_revision: u64,
    pub dry_run: bool,
}

/// Two revisions compared, `from` (left of the arrow) to `to`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionComparison {
    pub from: u64,
    pub to: u64,
    /// Every container of either template, so the unchanged ones can be named.
    pub containers: Vec<ContainerRef>,
    pub changes: Vec<FieldChange>,
    /// Every other difference of the pod template, `pod-template-hash` and
    /// the fields of `changes` left out.
    pub other: Vec<DiffHunk>,
    /// The fields `other` covers, counted as the history's summary counts them:
    /// one per label or annotation, per key of the pod spec, per other key of a
    /// container, one per container whose probes changed.
    pub other_fields: u32,
    /// What going from `from` to `to` does to the Deployment's override mark.
    pub override_change: Option<OverrideChange>,
}
