//! # cubelite-core
//!
//! Core Kubernetes context management library for CubeLite.
//!
//! ## Modules
//!
//! | Module | Purpose |
//! |---|---|
//! | [`kubeconfig`] | Load and manipulate kubeconfig files |
//! | [`context`]    | List and switch Kubernetes contexts |
//! | [`client`]     | Async `kube-rs` client wrapper |
//! | [`configmaps`] | Read one ConfigMap value on request |
//! | [`environment`] | A context's environment, read from its name |
//! | [`resources`]  | Lightweight resource info types |
//! | [`types`]      | Domain types mirroring the kubeconfig spec |
//! | [`error`]      | Error types: [`KubeconfigError`], [`ContextError`] |
//! | [`watcher`]    | Watch streaming for Kubernetes resources |
//! | [`limits`]     | Check and apply a change of a Deployment's requests and limits |
//! | [`scope`]      | The namespaces a list or a watch is asked for |
//! | [`rollout`]    | A Deployment's revisions and the comparison of two of them |
//! | [`nodes`]      | Node maintenance: cordon, uncordon and drain |
//!
//! ## Quick Start
//!
//! ```no_run
//! use cubelite_core::{context, KubeconfigError};
//!
//! // List all available contexts.
//! let names = context::list_contexts()?;
//! println!("{names:?}");
//!
//! // Switch to a specific context (persists to disk).
//! context::set_active_context("my-cluster")?;
//! # Ok::<(), cubelite_core::error::ContextError>(())
//! ```

pub mod client;
mod cluster_identity;
pub mod configmaps;
pub mod context;
pub mod dynamic;
pub mod elastic;
pub mod environment;
pub mod error;
pub mod exec;
mod expected;
pub mod helm;
pub mod integration;
pub mod kubeconfig;
pub mod limits;
mod lines;
pub mod logs;
pub mod metrics;
mod names;
pub mod nodes;
pub mod portforward;
pub mod prometheus;
mod proxy;
pub mod resources;
pub mod rollout;
pub mod scope;
pub mod secret_env;
pub mod secrets;
pub mod types;
pub mod watcher;

#[cfg(test)]
mod test_support;

// Re-export the most commonly used items at the crate root.
pub use client::KubeClient;
pub use cluster_identity::{
    server_key, Cluster, ClusterIdentity, NoUid, Reached, SameCluster, CA_UNREADABLE,
};
pub use configmaps::{ConfigMapRead, ConfigMapValue};
pub use dynamic::{ResourceKindInfo, ResourceRef, ResourceTable, TableColumn, TableRow};
pub use error::{ContextError, KubeconfigError};
pub use expected::{ExpectedCluster, Moved};
pub use helm::HelmReleaseInfo;
pub use kubeconfig::{discover_kubeconfig_files, is_kubeconfig_file, KubeConfig};
pub use limits::{
    Evaluation, ManagerInfo, ManagerKind, OverrideContainer, OverrideInfo, PairText, Proposal,
    ResourceFacts, ResourceField, ResourceName, ResourceTexts, SeenState,
};
pub use logs::{LogLevel, LogLine};
pub use metrics::{ContainerUsageInfo, NodeCapacityInfo, PodMetricsInfo};
pub use resources::{
    ConfigMapInfo, ConfigMapKeyInfo, ContainerDetail, CronJobInfo, DeploymentInfo, EventInfo,
    IngressInfo, JobInfo, NamespaceInfo, NodeInfo, PodInfo, PvcInfo, SecretInfo, SecretKeyInfo,
    ServiceInfo, StatefulSetInfo, TaintInfo, WorkloadRef,
};
pub use scope::{NamespaceFailure, NamespaceScope, ScopedList, ScopedTable, MAX_NAMESPACES};
pub use secret_env::{EnvFile, LeftOut, LeftOutKey};
pub use secrets::{NotOffered, RevealedSecret, SecretValue, MAX_SHOWN_BYTES};
pub use types::{
    ClusterDetails, ContextDetails, ContextInfo, KubeConfigFile, KubeconfigSource, NamedCluster,
    NamedContext, NamedUser, UserDetails,
};
pub use watcher::{ResourceInfo, ResourceType, ResourceWatcher, WatchEvent};
