use cubelite_core::{
    client::KubeClient,
    helm::HelmReleaseInfo,
    logs::{stream_pod_logs, stream_pod_logs_opts, LogStreamOptions},
    metrics::{NodeCapacityInfo, PodMetricsInfo},
    portforward::forward_pod_port,
    resources::{
        ConfigMapInfo, ContainerDetail, CronJobInfo, DeploymentInfo, EventInfo, IngressInfo,
        JobInfo, NamespaceInfo, NodeInfo, PodInfo, PvcInfo, SecretInfo, ServiceInfo,
        StatefulSetInfo, WorkloadRef,
    },
    ExpectedCluster, KubeconfigError, NamespaceScope, ResourceKindInfo, ResourceRef, ResourceType,
    ResourceWatcher, ScopedList, ScopedTable, WatchEvent,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

use super::cluster_access::ClusterKey;
use super::write_guard::{ExecContexts, WriteError};

/// The sentence to show: a client error's reason alone, without the error-kind
/// prefix.
fn reason(e: KubeconfigError) -> String {
    match e {
        KubeconfigError::ClientError { reason } => reason,
        other => other.to_string(),
    }
}

/// Monotonically increasing counter for generating unique watch IDs.
static WATCH_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Monotonically increasing counter for generating unique log stream IDs.
static LOG_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Maximum number of pods aggregated into one log stream.
const MAX_LOG_PODS: usize = 20;

/// Tauri managed state holding all active log stream task handles.
///
/// Keyed by the stream ID string returned from [`stream_logs`]; each stream
/// aggregates one task per followed pod.
#[derive(Default)]
pub struct LogState {
    handles: Mutex<HashMap<String, Vec<JoinHandle<()>>>>,
}

/// A pod to follow in an aggregated log stream.
#[derive(Debug, Deserialize)]
pub struct PodRef {
    /// Namespace of the pod.
    pub namespace: String,
    /// Pod name.
    pub name: String,
}

/// Monotonically increasing counter for generating unique forward IDs.
static FORWARD_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Tauri managed state holding all active port-forward accept loops.
///
/// Keyed by the session ID returned from [`start_port_forward`].
#[derive(Default)]
pub struct PortForwardState {
    handles: Mutex<HashMap<String, JoinHandle<()>>>,
}

/// Result of starting a port-forward session.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardStartResult {
    /// Session ID for [`stop_port_forward`].
    pub id: String,
    /// The actually-bound local port (relevant when 0 = auto was requested).
    pub local_port: u16,
}

/// Starts forwarding `127.0.0.1:<local_port>` → `<pod>:<remote_port>`.
///
/// `local_port == 0` auto-assigns a free port; the bound port is returned.
/// Errors (kubeconfig, port in use) are returned as strings for the UI.
#[tauri::command]
pub async fn start_port_forward(
    app: AppHandle,
    kubeconfig_path: String,
    context: Option<String>,
    namespace: String,
    pod: String,
    local_port: u16,
    remote_port: u16,
) -> Result<ForwardStartResult, String> {
    let kube_client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    let (bound, handle) = forward_pod_port(
        kube_client.client(),
        namespace,
        pod,
        local_port,
        remote_port,
    )
    .await
    .map_err(|e| e.to_string())?;

    let id = FORWARD_COUNTER.fetch_add(1, Ordering::SeqCst).to_string();
    app.state::<PortForwardState>()
        .handles
        .lock()
        .await
        .insert(id.clone(), handle);

    Ok(ForwardStartResult {
        id,
        local_port: bound,
    })
}

/// Stops a port-forward session: aborts the accept loop and drops the
/// local listener. Connections already established keep relaying until
/// either side closes.
#[tauri::command]
pub async fn stop_port_forward(app: AppHandle, id: String) -> Result<(), String> {
    if let Some(handle) = app
        .state::<PortForwardState>()
        .handles
        .lock()
        .await
        .remove(&id)
    {
        handle.abort();
    }
    Ok(())
}

/// Tauri managed state holding the active pod shell sessions (#488):
/// stdin sender and the tasks to abort on stop, keyed by the frontend's id.
#[derive(Default)]
pub struct ExecState {
    sessions: Mutex<HashMap<String, ExecEntry>>,
}

/// One live shell session.
struct ExecEntry {
    input: tokio::sync::mpsc::Sender<String>,
    /// Event-forwarding task.
    forward: JoinHandle<()>,
    /// The session task; aborting it drops the exec connection.
    session: tokio::task::AbortHandle,
}

/// Starts a line-based shell (`/bin/sh`, no TTY) in the pod's first
/// container, or `container` when set.
///
/// `session_id` is chosen by the frontend so it can listen before starting:
/// output lines are emitted as `exec-output:{session_id}` (an `ExecLine`
/// each) and `exec-end:{session_id}` fires once when the shell ends.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_exec<R: Runtime>(
    app: AppHandle<R>,
    kubeconfig_path: String,
    session_id: String,
    namespace: String,
    pod: String,
    container: Option<String>,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), WriteError> {
    let kube_client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;
    let session = cubelite_core::exec::start_exec(
        kube_client.client(),
        &namespace,
        &pod,
        container,
        vec!["/bin/sh".to_string()],
    )
    .await
    .map_err(|e| WriteError::of(e, reason))?;

    let cubelite_core::exec::ExecSession {
        input,
        mut output,
        handle,
    } = session;
    let session_abort = handle.abort_handle();
    // Hold the map lock until the entry is in, so a session that ends at
    // once cannot remove itself before it was inserted.
    let state = app.state::<ExecState>();
    let mut sessions = state.sessions.lock().await;
    let app_clone = app.clone();
    let id = session_id.clone();
    let forward = tokio::spawn(async move {
        while let Some(line) = output.recv().await {
            // Ignore emit errors — the window may have been closed.
            let _ = app_clone.emit(&format!("exec-output:{id}"), line);
        }
        let _ = app_clone.emit(&format!("exec-end:{id}"), ());
        handle.abort();
        forget_session(
            &app_clone.state::<ExecState>(),
            &app_clone.state::<ExecContexts>(),
            &id,
        )
        .await;
    });

    // The write guard checks `exec_send` against this cluster (#662). The
    // cluster goes in before the session, under the same lock: no input can
    // reach a session the guard has no context for.
    let cluster = ClusterKey::new(&context, expected.cluster_server.as_deref());
    app.state::<ExecContexts>()
        .insert(session_id.clone(), cluster);
    sessions.insert(
        session_id,
        ExecEntry {
            input,
            forward,
            session: session_abort,
        },
    );
    Ok(())
}

/// Writes `data` to a shell session's stdin (send `"ls\n"` for a line).
#[tauri::command]
pub async fn exec_send(app: AppHandle, session_id: String, data: String) -> Result<(), String> {
    let input = app
        .state::<ExecState>()
        .sessions
        .lock()
        .await
        .get(&session_id)
        .map(|entry| entry.input.clone())
        .ok_or_else(|| "The shell session has ended.".to_string())?;
    input
        .send(data)
        .await
        .map_err(|_| "The shell session has ended.".to_string())
}

/// Ends a shell session. Silently succeeds when it already ended.
#[tauri::command]
pub async fn stop_exec(app: AppHandle, session_id: String) -> Result<(), String> {
    if let Some(entry) = forget_session(
        &app.state::<ExecState>(),
        &app.state::<ExecContexts>(),
        &session_id,
    )
    .await
    {
        entry.session.abort();
        entry.forward.abort();
    }
    Ok(())
}

/// Forget shell session `id`, stopped or ended by itself (exit, pod gone):
/// its entry, returned for the caller to abort, and the context the write
/// guard kept for it. The session goes first: while the context is still
/// kept, an input cannot pass the guard as one for an unknown session and
/// still find the session live.
async fn forget_session(
    sessions: &ExecState,
    contexts: &ExecContexts,
    id: &str,
) -> Option<ExecEntry> {
    let entry = sessions.sessions.lock().await.remove(id);
    contexts.remove(id);
    entry
}

/// Tauri managed state holding all active watch task handles.
///
/// Keyed by the watch ID string returned from [`watch_resources`].
#[derive(Default)]
pub struct WatchState {
    handles: Mutex<HashMap<String, JoinHandle<()>>>,
}

/// The one client a list or a watch uses, whatever the size of the set, and
/// the scope it is asked for: `namespaces` as the window sends them, `None` for
/// all namespaces. A set that is not valid is refused before anything is read.
///
/// A list over the scope answers `Ok` for a set even when every namespace
/// failed (`failed`); a failure of all namespaces is the command's error.
async fn scoped(
    kubeconfig_path: &str,
    namespaces: Option<Vec<String>>,
    context: Option<&str>,
) -> Result<(KubeClient, NamespaceScope), String> {
    let scope = NamespaceScope::new(namespaces).map_err(|e| e.to_string())?;
    let client = KubeClient::new(kubeconfig_path, context)
        .await
        .map_err(|e| e.to_string())?;
    Ok((client, scope))
}

/// List the pods of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_pods(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<PodInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client.list_pods_in(&scope).await.map_err(|e| e.to_string())
}

/// List all namespaces accessible from the specified kubeconfig context.
#[tauri::command]
pub async fn list_namespaces(
    kubeconfig_path: String,
    context: Option<String>,
) -> Result<Vec<NamespaceInfo>, String> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    client.list_namespaces().await.map_err(|e| e.to_string())
}

/// List the deployments of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_deployments(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<DeploymentInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_deployments_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the services of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_services(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<ServiceInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_services_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the ingresses of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_ingresses(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<IngressInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_ingresses_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the config maps of `namespaces` (all namespaces when `None`): key
/// names and sizes, not the values (#668). One value is read only when the
/// user asks for it (`read_configmap_value`).
#[tauri::command]
pub async fn list_configmaps(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<ConfigMapInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_configmaps_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the secrets of `namespaces` (all namespaces when `None`): key
/// names, sizes and marks, never the values (#661). One value is read only
/// when the user asks for it (`reveal_secret_value`).
#[tauri::command]
pub async fn list_secrets(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<SecretInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_secrets_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the events of `namespaces` (all namespaces when `None`),
/// sorted most-recent first.
#[tauri::command]
pub async fn list_events(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<EventInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_events_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// Start watching a Kubernetes resource type and emit Tauri events for each change.
///
/// `resource_type` must be one of `"pod"`, `"namespace"`, `"deployment"`,
/// `"service"`, `"ingress"`, `"configmap"`, or `"secret"`.
/// Returns a unique watch ID that can be passed to [`unwatch_resources`] to stop
/// the stream.
///
/// `namespaces` is all of them when `None`. A set is watched one namespace at
/// a time under the one ID: an error of one names it and stops no other.
///
/// Emitted events:
/// - `"resource-updated"` — resource created or updated
/// - `"resource-deleted"` — resource deleted
/// - `"watch-error"`     — watcher encountered an error
#[tauri::command]
pub async fn watch_resources<R: Runtime>(
    app: AppHandle<R>,
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    resource_type: String,
    context: Option<String>,
) -> Result<String, String> {
    let rt: ResourceType = serde_json::from_value(serde_json::Value::String(resource_type))
        .map_err(|e| format!("invalid resource_type: {e}"))?;

    let (kube_client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    let watcher = ResourceWatcher::new(kube_client.client());
    let mut stream = watcher.watch_scope(&scope, rt);

    let watch_id = WATCH_COUNTER.fetch_add(1, Ordering::SeqCst).to_string();

    let app_clone = app.clone();
    let handle = tokio::spawn(async move {
        while let Some(event) = stream.next().await {
            let event_name = match &event {
                WatchEvent::Applied(_) => "resource-updated",
                WatchEvent::Deleted(_) => "resource-deleted",
                WatchEvent::Error(_) => "watch-error",
            };
            // Ignore emit errors — the frontend window may have been closed.
            let _ = app_clone.emit(event_name, event);
        }
    });

    app.state::<WatchState>()
        .handles
        .lock()
        .await
        .insert(watch_id.clone(), handle);

    Ok(watch_id)
}

/// List the Helm v3 releases of `namespaces` (all namespaces when `None`),
/// latest revision per release.
#[tauri::command]
pub async fn list_helm_releases(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<HelmReleaseInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_helm_releases_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// Pod CPU/memory usage of `namespaces` (all namespaces when `None`) from
/// metrics-server. Without it, a 404: the command's error for all namespaces,
/// a failure of each namespace for a set.
#[tauri::command]
pub async fn list_pod_metrics(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<PodMetricsInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_pod_metrics_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// Per-node usage + allocatable capacity (node inventory for the UI).
#[tauri::command]
pub async fn cluster_capacity(
    kubeconfig_path: String,
    context: Option<String>,
) -> Result<Vec<NodeCapacityInfo>, String> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    client.cluster_capacity().await.map_err(|e| e.to_string())
}

/// Cluster-wide CPU/memory totals summed over all nodes.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct CapacityTotals {
    /// CPU usage in millicores (metrics-server).
    pub cpu_used_millis: f64,
    /// Allocatable CPU in millicores.
    pub cpu_allocatable_millis: f64,
    /// Memory usage in bytes (metrics-server).
    pub memory_used_bytes: u64,
    /// Allocatable memory in bytes.
    pub memory_allocatable_bytes: u64,
}

/// Result of a cluster reachability probe.
#[derive(Debug, Serialize)]
pub struct ClusterHealthInfo {
    /// Context name that was probed.
    pub context: String,
    /// `true` when the API server answered /version.
    pub reachable: bool,
    /// Kubernetes server version, when reachable.
    pub version: Option<String>,
    /// Node count, when the caller may list nodes.
    pub node_count: Option<usize>,
    /// Pod count across all namespaces, when the caller may list pods.
    pub pod_count: Option<usize>,
    /// Pods needing attention (same rule as the desktop `issuePods`).
    pub issue_pod_count: Option<usize>,
    /// CPU/memory totals, when metrics-server is available.
    pub capacity: Option<CapacityTotals>,
    /// Failure reason, when unreachable.
    pub error: Option<String>,
}

impl ClusterHealthInfo {
    fn unreachable(context: String, error: String) -> Self {
        Self {
            context,
            reachable: false,
            version: None,
            node_count: None,
            pod_count: None,
            issue_pod_count: None,
            capacity: None,
            error: Some(error),
        }
    }
}

/// A pod needs attention when it is not ready (and not completed) or has
/// restarted more than three times. Mirrors `resources.issuePods` on the
/// frontend so the All Clusters dashboard counts the same way.
fn is_issue_pod(pod: &PodInfo) -> bool {
    (!pod.ready && pod.phase.as_deref() != Some("Succeeded")) || pod.restarts > 3
}

/// Sum per-node capacity; `None` when there are no nodes to sum.
fn capacity_totals(nodes: &[NodeCapacityInfo]) -> Option<CapacityTotals> {
    if nodes.is_empty() {
        return None;
    }
    Some(nodes.iter().fold(
        CapacityTotals {
            cpu_used_millis: 0.0,
            cpu_allocatable_millis: 0.0,
            memory_used_bytes: 0,
            memory_allocatable_bytes: 0,
        },
        |acc, n| CapacityTotals {
            cpu_used_millis: acc.cpu_used_millis + n.cpu_used_millis,
            cpu_allocatable_millis: acc.cpu_allocatable_millis + n.cpu_allocatable_millis,
            memory_used_bytes: acc.memory_used_bytes + n.memory_used_bytes,
            memory_allocatable_bytes: acc.memory_allocatable_bytes + n.memory_allocatable_bytes,
        },
    ))
}

/// Probe one context with short timeouts: /version plus a best-effort node
/// count. With `include_summary` it also fetches pod and capacity summaries
/// for the All Clusters dashboard; the cluster switch leaves it off so the
/// fail-fast reachability check stays cheap.
#[tauri::command]
pub async fn probe_cluster(
    kubeconfig_path: String,
    context: String,
    include_summary: Option<bool>,
) -> Result<ClusterHealthInfo, String> {
    let client = match KubeClient::new_probe(&kubeconfig_path, Some(&context)).await {
        Ok(c) => c,
        Err(e) => return Ok(ClusterHealthInfo::unreachable(context, e.to_string())),
    };

    let version = match client.server_version().await {
        Ok(v) => v,
        Err(e) => return Ok(ClusterHealthInfo::unreachable(context, e.to_string())),
    };

    // Each summary is best-effort: RBAC may forbid a list, metrics-server may
    // be missing, or a large cluster may exceed the probe timeout. Any of
    // those leaves the field `None`; the cluster still counts as reachable.
    let (nodes, pods, capacity) = if include_summary.unwrap_or(false) {
        let (nodes, pods, capacity) = tokio::join!(
            client.node_count(),
            client.list_pods(None),
            client.cluster_capacity(),
        );
        (nodes.ok(), pods.ok(), capacity.ok())
    } else {
        (client.node_count().await.ok(), None, None)
    };

    Ok(ClusterHealthInfo {
        context,
        reachable: true,
        version: Some(version),
        node_count: nodes,
        pod_count: pods.as_ref().map(Vec::len),
        issue_pod_count: pods
            .as_ref()
            .map(|p| p.iter().filter(|pod| is_issue_pod(pod)).count()),
        capacity: capacity.as_deref().and_then(capacity_totals),
        error: None,
    })
}

#[cfg(test)]
mod probe_tests {
    use super::*;

    fn pod(ready: bool, phase: &str, restarts: i32) -> PodInfo {
        serde_json::from_value(serde_json::json!({
            "name": "p",
            "namespace": "default",
            "phase": phase,
            "ready": ready,
            "restarts": restarts,
        }))
        .expect("valid PodInfo fixture")
    }

    #[test]
    fn issue_pod_rule_matches_frontend() {
        assert!(!is_issue_pod(&pod(true, "Running", 0)));
        assert!(is_issue_pod(&pod(false, "Pending", 0)));
        assert!(is_issue_pod(&pod(true, "Running", 4)));
        // Completed pods are not ready but are not an issue.
        assert!(!is_issue_pod(&pod(false, "Succeeded", 0)));
        assert!(!is_issue_pod(&pod(true, "Running", 3)));
    }

    fn node(cpu_used: f64, cpu_alloc: f64, mem_used: u64, mem_alloc: u64) -> NodeCapacityInfo {
        NodeCapacityInfo {
            name: "n".to_string(),
            cpu_used_millis: cpu_used,
            cpu_allocatable_millis: cpu_alloc,
            memory_used_bytes: mem_used,
            memory_allocatable_bytes: mem_alloc,
        }
    }

    #[test]
    fn capacity_totals_sums_nodes() {
        let totals = capacity_totals(&[node(250.0, 2000.0, 1, 10), node(750.0, 2000.0, 2, 20)]);
        assert_eq!(
            totals,
            Some(CapacityTotals {
                cpu_used_millis: 1000.0,
                cpu_allocatable_millis: 4000.0,
                memory_used_bytes: 3,
                memory_allocatable_bytes: 30,
            })
        );
    }

    #[test]
    fn capacity_totals_empty_is_none() {
        assert_eq!(capacity_totals(&[]), None);
    }

    #[test]
    fn the_node_typescript_types_have_the_serde_fields() {
        use crate::commands::ts_parity::{keys, ts_fields};
        use cubelite_core::TaintInfo;
        assert_eq!(ts_fields("NodeInfo"), keys(&NodeInfo::default()));
        assert_eq!(ts_fields("PodInfo"), keys(&PodInfo::default()));
        assert_eq!(ts_fields("TaintInfo"), keys(&TaintInfo::default()));
    }
}

/// List the jobs of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_jobs(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<JobInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client.list_jobs_in(&scope).await.map_err(|e| e.to_string())
}

/// List the cron jobs of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_cronjobs(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<CronJobInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_cronjobs_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the stateful sets of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_statefulsets(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<StatefulSetInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_statefulsets_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// The DaemonSets of `namespaces` by name (all namespaces when `None`),
/// for the Logs view's workload picker (#529).
#[tauri::command]
pub async fn list_daemonsets(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<WorkloadRef>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_daemonsets_in(&scope)
        .await
        .map_err(|e| e.to_string())
}

/// List the persistent volume claims of `namespaces` (all namespaces when `None`).
#[tauri::command]
pub async fn list_pvcs(
    kubeconfig_path: String,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedList<PvcInfo>, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client.list_pvcs_in(&scope).await.map_err(|e| e.to_string())
}

/// List cluster nodes (read-only inventory).
#[tauri::command]
pub async fn list_nodes(
    kubeconfig_path: String,
    context: Option<String>,
) -> Result<Vec<NodeInfo>, String> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    client.list_nodes().await.map_err(|e| e.to_string())
}

/// Render one resource as cleaned YAML (managedFields stripped).
///
/// `resource_type` accepts the same lowercase names as `watch_resources`.
#[tauri::command]
pub async fn get_resource_yaml(
    kubeconfig_path: String,
    resource_type: String,
    namespace: String,
    name: String,
    context: Option<String>,
) -> Result<String, String> {
    let rt: ResourceType = serde_json::from_value(serde_json::Value::String(resource_type))
        .map_err(|e| format!("invalid resource_type: {e}"))?;

    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;

    client
        .get_resource_yaml(rt, &namespace, &name)
        .await
        .map_err(|e| e.to_string())
}

/// Every listable resource kind the cluster serves (API discovery).
#[tauri::command]
pub async fn discover_resource_kinds(
    kubeconfig_path: String,
    context: Option<String>,
) -> Result<Vec<ResourceKindInfo>, String> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    client.discover_kinds().await.map_err(|e| e.to_string())
}

/// Any resource kind of `namespaces` as the API server's Table (the
/// `kubectl get` columns); cluster-scoped kinds ignore them.
#[tauri::command]
pub async fn list_resource_table(
    kubeconfig_path: String,
    resource: ResourceRef,
    namespaces: Option<Vec<String>>,
    context: Option<String>,
) -> Result<ScopedTable, String> {
    let (client, scope) = scoped(&kubeconfig_path, namespaces, context.as_deref()).await?;
    client
        .list_table_in(&resource, &scope)
        .await
        .map_err(|e| e.to_string())
}

/// One object of any resource kind as clean YAML (read-only view).
#[tauri::command]
pub async fn get_dynamic_resource_yaml(
    kubeconfig_path: String,
    resource: ResourceRef,
    namespace: Option<String>,
    name: String,
    context: Option<String>,
) -> Result<String, String> {
    let client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    client
        .get_dynamic_yaml(&resource, namespace.as_deref(), &name)
        .await
        .map_err(|e| e.to_string())
}

/// Replace one resource with an edited YAML manifest (PUT, `kubectl replace`
/// semantics). `resource_type` accepts the same names as `get_resource_yaml`.
#[tauri::command]
pub async fn apply_resource_yaml(
    kubeconfig_path: String,
    resource_type: String,
    namespace: String,
    name: String,
    yaml: String,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), WriteError> {
    let rt: ResourceType = serde_json::from_value(serde_json::Value::String(resource_type))
        .map_err(|e| WriteError::Text(format!("invalid resource_type: {e}")))?;

    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;

    client
        .apply_resource_yaml(rt, &namespace, &name, &yaml)
        .await
        // The editor shows the reason as is, without the error-kind prefix.
        .map_err(|e| WriteError::of(e, reason))
}

/// Delete a pod (the owning controller will recreate it).
#[tauri::command]
pub async fn delete_pod(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), WriteError> {
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;

    client
        .delete_pod(&namespace, &name)
        .await
        .map_err(WriteError::from)
}

/// Trigger a rolling restart of a deployment (kubectl rollout restart).
#[tauri::command]
pub async fn restart_deployment(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), WriteError> {
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;

    client
        .restart_deployment(&namespace, &name)
        .await
        .map_err(WriteError::from)
}

/// Scale a deployment to the given number of replicas.
#[tauri::command]
pub async fn scale_deployment(
    kubeconfig_path: String,
    namespace: String,
    name: String,
    replicas: i32,
    context: String,
    expected: ExpectedCluster,
) -> Result<(), WriteError> {
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;

    client
        .scale_deployment(&namespace, &name, replicas)
        .await
        .map_err(WriteError::from)
}

/// Start an aggregated log stream over the given pods (capped at 20).
///
/// Each line is parsed (timestamp + severity) and emitted as a `"log-line"`
/// Tauri event with a `LogLine` payload. Returns a stream ID for
/// [`stop_logs`].
#[tauri::command]
pub async fn stream_logs(
    app: AppHandle,
    kubeconfig_path: String,
    pods: Vec<PodRef>,
    context: Option<String>,
) -> Result<String, String> {
    let kube_client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    let client = kube_client.client();

    let stream_id = LOG_COUNTER.fetch_add(1, Ordering::SeqCst).to_string();
    let mut handles = Vec::new();

    for pod in pods.into_iter().take(MAX_LOG_PODS) {
        let app_clone = app.clone();
        let mut stream = stream_pod_logs(client.clone(), pod.namespace, pod.name, 50);
        handles.push(tokio::spawn(async move {
            while let Some(line) = stream.next().await {
                // Ignore emit errors — the frontend window may have been closed.
                let _ = app_clone.emit("log-line", line);
            }
        }));
    }

    app.state::<LogState>()
        .handles
        .lock()
        .await
        .insert(stream_id.clone(), handles);

    Ok(stream_id)
}

/// Start a single-container log stream for the log panel.
///
/// Lines are emitted as `pod-log-line:{stream_id}` events (a `LogLine`
/// payload each); when the stream ends — server drop, previous-instance
/// fetch completed — a final `pod-log-end:{stream_id}` event fires so the
/// frontend session store can reconnect with backoff. Returns the stream ID
/// for [`stop_logs`].
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn stream_pod_log(
    app: AppHandle,
    kubeconfig_path: String,
    namespace: String,
    pod: String,
    container: Option<String>,
    previous: bool,
    tail_lines: Option<i64>,
    since_time: Option<String>,
    context: Option<String>,
) -> Result<String, String> {
    let kube_client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    let client = kube_client.client();

    let stream_id = LOG_COUNTER.fetch_add(1, Ordering::SeqCst).to_string();
    let opts = LogStreamOptions {
        container,
        previous,
        follow: !previous,
        tail_lines: tail_lines.unwrap_or(500),
        since_time,
    };

    let app_clone = app.clone();
    let id_clone = stream_id.clone();
    let mut stream = stream_pod_logs_opts(client, namespace, pod, opts);
    let handle = tokio::spawn(async move {
        while let Some(line) = stream.next().await {
            // Ignore emit errors — the frontend window may have been closed.
            let _ = app_clone.emit(&format!("pod-log-line:{id_clone}"), line);
        }
        let _ = app_clone.emit(&format!("pod-log-end:{id_clone}"), ());
    });

    app.state::<LogState>()
        .handles
        .lock()
        .await
        .insert(stream_id.clone(), vec![handle]);

    Ok(stream_id)
}

/// Fetch one pod's containers (app, sidecar, init) with live status.
#[tauri::command]
pub async fn get_pod_containers(
    kubeconfig_path: String,
    namespace: String,
    pod: String,
    context: Option<String>,
) -> Result<Vec<ContainerDetail>, String> {
    let kube_client = KubeClient::new(&kubeconfig_path, context.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    kube_client
        .get_pod_containers(&namespace, &pod)
        .await
        .map_err(|e| e.to_string())
}

/// Stop an aggregated log stream by its stream ID.
///
/// All per-pod tasks are aborted. Silently succeeds if `stream_id` is not
/// found.
#[tauri::command]
pub async fn stop_logs(app: AppHandle, stream_id: String) -> Result<(), String> {
    if let Some(handles) = app
        .state::<LogState>()
        .handles
        .lock()
        .await
        .remove(&stream_id)
    {
        for handle in handles {
            handle.abort();
        }
    }
    Ok(())
}

/// Stop a running watch stream by its watch ID.
///
/// The spawned task is aborted and the handle is removed from managed state.
/// Silently succeeds if `watch_id` is not found.
#[tauri::command]
pub async fn unwatch_resources<R: Runtime>(
    app: AppHandle<R>,
    watch_id: String,
) -> Result<(), String> {
    if let Some(handle) = app
        .state::<WatchState>()
        .handles
        .lock()
        .await
        .remove(&watch_id)
    {
        handle.abort();
    }
    Ok(())
}

/// Where the kubeconfig list came from (spec §1.1 precedence).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KubeconfigOrigin {
    /// The user's custom list from Preferences.
    Custom,
    /// `KUBECONFIG` from the environment (or imported from the login shell).
    Env,
    /// `~/.kube/config` plus discovered `~/.kube/*` files.
    Default,
}

/// Precedence: custom list → `KUBECONFIG` → default resolution.
pub fn select_kubeconfig_origin(custom_non_empty: bool, env_set: bool) -> KubeconfigOrigin {
    if custom_non_empty {
        KubeconfigOrigin::Custom
    } else if env_set {
        KubeconfigOrigin::Env
    } else {
        KubeconfigOrigin::Default
    }
}

/// True when `KUBECONFIG` is set to a non-blank value.
pub fn kubeconfig_env_is_set() -> bool {
    std::env::var("KUBECONFIG")
        .map(|v| !cubelite_core::kubeconfig::split_kubeconfig_spec(&v).is_empty())
        .unwrap_or(false)
}

/// Trim custom kubeconfig paths and drop blank entries, keeping order.
pub fn clean_custom_paths(paths: Vec<String>) -> Vec<std::path::PathBuf> {
    paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .map(std::path::PathBuf::from)
        .collect()
}

/// First custom path that exists but is not a kubeconfig document. Missing
/// files are skipped, as `kubectl` does with `KUBECONFIG`; present files must
/// carry `kind: Config` or, without `kind`, kubeconfig entries (#481),
/// otherwise any YAML or JSON mapping would load as an empty kubeconfig (#448).
pub fn first_non_kubeconfig(paths: &[std::path::PathBuf]) -> Option<&std::path::Path> {
    paths
        .iter()
        .map(std::path::PathBuf::as_path)
        .find(|p| p.exists() && !cubelite_core::is_kubeconfig_file(p))
}

/// Resolved kubeconfig file list for the UI: `spec` is the loaded files
/// joined like `KUBECONFIG` (what every other command takes as
/// `kubeconfig_path`); `sources` describes each listed file in merge order;
/// `origin` says which precedence level produced the list.
#[derive(Debug, Serialize)]
pub struct KubeconfigSources {
    pub spec: String,
    pub sources: Vec<cubelite_core::KubeconfigSource>,
    pub origin: KubeconfigOrigin,
    /// `~/.kube/config` when `origin` is the default resolution, whether it
    /// exists or not: the one file of that list the user chose. The others were
    /// found beside it.
    pub primary: Option<String>,
}

/// Why the kubeconfig could not be loaded (#740): no listed file exists, or
/// one exists and cannot be read as a kubeconfig. The webview reads this, not
/// the message text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KubeconfigLoadErrorKind {
    Missing,
    Unreadable,
}

/// [`kubeconfig_sources`]'s error: the kind, the precedence level that chose
/// the files, those files joined like `KUBECONFIG`, and the message.
#[derive(Debug, Serialize)]
pub struct KubeconfigLoadError {
    pub kind: KubeconfigLoadErrorKind,
    pub origin: KubeconfigOrigin,
    pub spec: String,
    pub message: String,
}

impl KubeconfigLoadErrorKind {
    /// No file to read is `Missing`; anything else (invalid YAML, no access) is `Unreadable`.
    pub fn of(error: &cubelite_core::KubeconfigError) -> Self {
        match error {
            cubelite_core::KubeconfigError::FileNotFound { .. } => Self::Missing,
            cubelite_core::KubeconfigError::Io { source }
                if source.kind() == std::io::ErrorKind::NotFound =>
            {
                Self::Missing
            }
            _ => Self::Unreadable,
        }
    }
}

/// `paths` joined with the platform separator, like `KUBECONFIG`.
fn join_spec(paths: &[std::path::PathBuf]) -> String {
    std::env::join_paths(paths)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|_| {
            paths
                .first()
                .map(|p| p.display().to_string())
                .unwrap_or_default()
        })
}

/// Resolve and load the kubeconfig list from a custom list, the value of
/// `KUBECONFIG` and the home directory (spec §1.1 precedence). On failure the
/// error keeps the origin and the files asked for, so the webview says where
/// it looked and why nothing loaded (#740).
pub fn resolve_kubeconfig_sources(
    custom: Vec<std::path::PathBuf>,
    kubeconfig_env: Option<String>,
    home: Option<std::path::PathBuf>,
) -> Result<KubeconfigSources, KubeconfigLoadError> {
    let env_set = kubeconfig_env
        .as_deref()
        .is_some_and(|v| !cubelite_core::kubeconfig::split_kubeconfig_spec(v).is_empty());
    let origin = select_kubeconfig_origin(!custom.is_empty(), env_set);
    let primary = home
        .as_deref()
        .filter(|_| origin == KubeconfigOrigin::Default)
        .map(|home| {
            cubelite_core::kubeconfig::default_kubeconfig(home)
                .display()
                .to_string()
        });
    let requested = if custom.is_empty() {
        cubelite_core::kubeconfig::kubeconfig_paths(kubeconfig_env.as_deref(), home.as_deref())
            .map_err(|e| KubeconfigLoadError {
                kind: KubeconfigLoadErrorKind::of(&e),
                origin,
                spec: String::new(),
                message: e.to_string(),
            })?
    } else {
        custom
    };
    let fail = |kind, message| KubeconfigLoadError {
        kind,
        origin,
        spec: join_spec(&requested),
        message,
    };
    if origin == KubeconfigOrigin::Custom {
        if let Some(bad) = first_non_kubeconfig(&requested) {
            return Err(fail(
                KubeconfigLoadErrorKind::Unreadable,
                format!(
                    "{} is not a kubeconfig file (expected a YAML document with `kind: Config` or kubeconfig clusters, contexts or users)",
                    bad.display()
                ),
            ));
        }
    }
    let cfg = cubelite_core::KubeConfig::load_from_paths(&requested)
        .map_err(|e| fail(KubeconfigLoadErrorKind::of(&e), e.to_string()))?;
    Ok(KubeconfigSources {
        spec: cfg.resolved_spec(),
        sources: cfg.sources(),
        origin,
        primary,
    })
}

/// Describe the kubeconfig files in use. A non-empty `custom_paths` replaces
/// `KUBECONFIG` / `~/.kube` resolution entirely (spec §1.1).
#[tauri::command]
pub async fn kubeconfig_sources(
    custom_paths: Option<Vec<String>>,
) -> Result<KubeconfigSources, KubeconfigLoadError> {
    let custom = clean_custom_paths(custom_paths.unwrap_or_default());
    let custom_non_empty = !custom.is_empty();
    tokio::task::spawn_blocking(move || {
        resolve_kubeconfig_sources(custom, std::env::var("KUBECONFIG").ok(), dirs::home_dir())
    })
    .await
    .unwrap_or_else(|e| {
        Err(KubeconfigLoadError {
            kind: KubeconfigLoadErrorKind::Unreadable,
            origin: select_kubeconfig_origin(custom_non_empty, kubeconfig_env_is_set()),
            spec: String::new(),
            message: e.to_string(),
        })
    })
}

/// List all contexts from the kubeconfig (`kubeconfig_path` = the resolved
/// spec from [`kubeconfig_sources`]; `None` = default resolution).
#[tauri::command]
pub async fn list_contexts(
    kubeconfig_path: Option<String>,
) -> Result<Vec<cubelite_core::ContextInfo>, String> {
    tokio::task::spawn_blocking(move || {
        cubelite_core::context::list_context_infos_in(kubeconfig_path.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Get the name of the currently active context.
#[tauri::command]
pub async fn get_current_context(
    kubeconfig_path: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        cubelite_core::context::current_context_in(kubeconfig_path.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Switch to a different kubeconfig context (persists to the first file of
/// the spec, like `kubectl config use-context`).
#[tauri::command]
pub async fn set_context(
    app: AppHandle,
    context_name: String,
    kubeconfig_path: Option<String>,
) -> Result<(), String> {
    // Mark before the write so the watcher ignores our own change events.
    crate::commands::kubeconfig_watch::mark_self_write(
        &app.state::<crate::commands::kubeconfig_watch::KubeconfigWatchState>(),
    )
    .await;
    tokio::task::spawn_blocking(move || {
        cubelite_core::context::set_active_context_in(kubeconfig_path.as_deref(), &context_name)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `<pod>_<container>[_full].log` (spec: export filenames).
pub fn log_export_filename(pod: &str, container: &str, full: bool) -> String {
    format!("{pod}_{container}{}.log", if full { "_full" } else { "" })
}

/// Extract the filename component of a path, rejecting dot-segments and invalid filenames.
///
/// Returns `None` if the input is empty, contains only separators, ends with a separator,
/// or is a dot-segment. This ensures the result cannot escape the Downloads directory or
/// create special entries.
pub fn sanitize_filename(name: &str) -> Option<String> {
    // Reject if name ends with a separator
    if name.ends_with('/') || name.ends_with('\\') {
        return None;
    }

    std::path::Path::new(name)
        .file_name()
        .and_then(|os_str| os_str.to_str())
        .map(|s| s.to_string())
}

/// Write exported log contents into ~/Downloads; returns the written path.
#[tauri::command]
pub async fn export_log(filename: String, contents: String) -> Result<String, String> {
    let sanitized = sanitize_filename(&filename).ok_or("Invalid export filename")?;
    let dir = dirs::download_dir().ok_or("No Downloads directory available")?;
    let path = dir.join(sanitized);
    tokio::fs::write(&path, contents)
        .await
        .map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod export_tests {
    use super::*;

    #[test]
    fn filename_shapes() {
        assert_eq!(
            log_export_filename("api-0", "worker", false),
            "api-0_worker.log"
        );
        assert_eq!(
            log_export_filename("api-0", "worker", true),
            "api-0_worker_full.log"
        );
    }

    #[test]
    fn sanitize_strips_separators() {
        assert_eq!(
            sanitize_filename("../../etc/passwd"),
            Some("passwd".to_string())
        );
        assert_eq!(
            sanitize_filename("api_worker.log"),
            Some("api_worker.log".to_string())
        );
    }

    #[test]
    fn sanitize_rejects_invalid_filenames() {
        // Dot-segments must be rejected
        assert_eq!(sanitize_filename(".."), None);
        assert_eq!(sanitize_filename("."), None);
        // Empty string must be rejected
        assert_eq!(sanitize_filename(""), None);
        // Paths ending with forward slash must be rejected
        assert_eq!(sanitize_filename("foo/"), None);
        // Absolute paths are sanitized to their basename
        assert_eq!(sanitize_filename("/etc/passwd"), Some("passwd".to_string()));
        // On Unix, backslashes are literal filename chars, not separators
        #[cfg(unix)]
        assert_eq!(
            sanitize_filename("\\etc\\passwd"),
            Some("\\etc\\passwd".to_string())
        );
        // On Windows, backslash is a path separator
        #[cfg(windows)]
        {
            assert_eq!(sanitize_filename("foo\\"), None);
            assert_eq!(
                sanitize_filename("\\etc\\passwd"),
                Some("passwd".to_string())
            );
        }
    }
}

#[cfg(test)]
mod kubeconfig_origin_tests {
    use super::*;

    #[test]
    fn custom_list_wins_over_env_and_default() {
        assert!(matches!(
            select_kubeconfig_origin(true, true),
            KubeconfigOrigin::Custom
        ));
        assert!(matches!(
            select_kubeconfig_origin(true, false),
            KubeconfigOrigin::Custom
        ));
        assert!(matches!(
            select_kubeconfig_origin(false, true),
            KubeconfigOrigin::Env
        ));
        assert!(matches!(
            select_kubeconfig_origin(false, false),
            KubeconfigOrigin::Default
        ));
    }

    #[test]
    fn clean_custom_paths_drops_blanks_and_keeps_order() {
        let cleaned = clean_custom_paths(vec![
            " /a ".to_string(),
            "".to_string(),
            "   ".to_string(),
            "/b".to_string(),
        ]);
        assert_eq!(
            cleaned,
            vec![
                std::path::PathBuf::from("/a"),
                std::path::PathBuf::from("/b")
            ]
        );
    }

    #[test]
    fn first_non_kubeconfig_flags_present_non_config_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good.yaml");
        let blob = dir.path().join("blob.json");
        let missing = dir.path().join("missing.yaml");
        std::fs::write(&good, "apiVersion: v1\nkind: Config\ncontexts: []\n").unwrap();
        std::fs::write(&blob, "{\"name\": \"x\"}\n").unwrap();

        assert_eq!(first_non_kubeconfig(&[]), None);
        assert_eq!(first_non_kubeconfig(&[good.clone(), missing.clone()]), None);
        assert_eq!(
            first_non_kubeconfig(&[good, missing, blob.clone()]),
            Some(blob.as_path())
        );
    }

    const VALID: &str = "apiVersion: v1\nkind: Config\ncontexts:\n  - name: a\n    context: {}\n";

    /// #740: KUBECONFIG names a malformed file and ~/.kube/config does not
    /// exist. The parse error and the env origin come back, not a missing
    /// default file.
    #[test]
    fn a_malformed_kubeconfig_env_file_keeps_its_error_and_origin() {
        let home = tempfile::tempdir().unwrap();
        let bad = home.path().join("bad.yaml");
        std::fs::write(&bad, "contexts: [\n").unwrap();
        let err = resolve_kubeconfig_sources(
            Vec::new(),
            Some(bad.display().to_string()),
            Some(home.path().to_path_buf()),
        )
        .unwrap_err();
        assert_eq!(err.kind, KubeconfigLoadErrorKind::Unreadable);
        assert_eq!(err.origin, KubeconfigOrigin::Env);
        assert_eq!(err.spec, bad.display().to_string());
        assert!(
            err.message.starts_with("failed to parse kubeconfig"),
            "{}",
            err.message
        );
    }

    #[test]
    fn no_kubeconfig_at_all_is_missing_from_the_default_origin() {
        let home = tempfile::tempdir().unwrap();
        let err = resolve_kubeconfig_sources(Vec::new(), None, Some(home.path().to_path_buf()))
            .unwrap_err();
        assert_eq!(err.kind, KubeconfigLoadErrorKind::Missing);
        assert_eq!(err.origin, KubeconfigOrigin::Default);
        assert_eq!(
            err.spec,
            home.path()
                .join(".kube")
                .join("config")
                .display()
                .to_string()
        );
    }

    #[test]
    fn a_kubeconfig_env_naming_no_existing_file_is_missing_from_env() {
        let home = tempfile::tempdir().unwrap();
        let gone = home.path().join("gone.yaml");
        let err = resolve_kubeconfig_sources(
            Vec::new(),
            Some(gone.display().to_string()),
            Some(home.path().to_path_buf()),
        )
        .unwrap_err();
        assert_eq!(err.kind, KubeconfigLoadErrorKind::Missing);
        assert_eq!(err.origin, KubeconfigOrigin::Env);
    }

    #[test]
    fn a_custom_file_that_is_no_kubeconfig_is_unreadable_from_custom() {
        let home = tempfile::tempdir().unwrap();
        let blob = home.path().join("blob.json");
        std::fs::write(&blob, "{\"name\": \"x\"}\n").unwrap();
        let err =
            resolve_kubeconfig_sources(vec![blob.clone()], None, Some(home.path().to_path_buf()))
                .unwrap_err();
        assert_eq!(err.kind, KubeconfigLoadErrorKind::Unreadable);
        assert_eq!(err.origin, KubeconfigOrigin::Custom);
        assert_eq!(err.spec, blob.display().to_string());
        assert!(
            err.message.contains("is not a kubeconfig file"),
            "{}",
            err.message
        );
    }

    #[test]
    fn the_default_kubeconfig_loads_with_the_default_origin() {
        let home = tempfile::tempdir().unwrap();
        let kube = home.path().join(".kube");
        std::fs::create_dir(&kube).unwrap();
        std::fs::write(kube.join("config"), VALID).unwrap();
        let ok =
            resolve_kubeconfig_sources(Vec::new(), None, Some(home.path().to_path_buf())).unwrap();
        assert_eq!(ok.origin, KubeconfigOrigin::Default);
        assert_eq!(ok.spec, kube.join("config").display().to_string());
        assert_eq!(ok.sources.len(), 1);
    }

    /// The file the user keeps is named, not guessed from the list: the
    /// contexts of a file found beside it are not opened by themselves.
    #[test]
    fn the_primary_file_is_kube_config_whether_it_exists_or_not() {
        let home = tempfile::tempdir().unwrap();
        let kube = home.path().join(".kube");
        std::fs::create_dir(&kube).unwrap();
        std::fs::write(kube.join("found.yaml"), VALID).unwrap();
        let resolve = |custom, env| {
            resolve_kubeconfig_sources(custom, env, Some(home.path().to_path_buf())).unwrap()
        };
        let config = Some(kube.join("config").display().to_string());
        let found = kube.join("found.yaml");
        assert_eq!(resolve(Vec::new(), None).primary, config);
        std::fs::write(kube.join("config"), VALID).unwrap();
        assert_eq!(resolve(Vec::new(), None).primary, config);
        // Every file of a list the user wrote is theirs: none stands out.
        assert_eq!(resolve(vec![found.clone()], None).primary, None);
        let env = Some(found.display().to_string());
        assert_eq!(resolve(Vec::new(), env).primary, None);
    }

    #[test]
    fn the_kubeconfig_list_and_its_contexts_match_their_typescript_types() {
        use crate::commands::ts_parity::{keys, ts_fields};
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join("a.yaml");
        std::fs::write(&file, VALID).unwrap();
        let list = resolve_kubeconfig_sources(vec![file], None, None).unwrap();
        assert_eq!(keys(&list), ts_fields("KubeconfigSources"));
        assert_eq!(keys(&list.sources[0]), ts_fields("KubeconfigSource"));
        let cfg = cubelite_core::KubeConfig::load_from_spec(&list.spec).unwrap();
        assert_eq!(keys(&cfg.list_contexts()[0]), ts_fields("ContextInfo"));
    }

    /// #740: the webview reads the error's kind, never its text.
    #[test]
    fn the_load_error_matches_its_typescript_type() {
        use crate::commands::ts_parity::{keys, names, ts_fields, ts_union};
        let err = KubeconfigLoadError {
            kind: KubeconfigLoadErrorKind::Missing,
            origin: KubeconfigOrigin::Default,
            spec: String::new(),
            message: String::new(),
        };
        assert_eq!(keys(&err), ts_fields("KubeconfigLoadError"));
        assert_eq!(
            names(&[
                KubeconfigLoadErrorKind::Missing,
                KubeconfigLoadErrorKind::Unreadable
            ]),
            ts_union("KubeconfigLoadErrorKind")
        );
    }

    #[test]
    fn origin_serialises_lowercase() {
        assert_eq!(
            serde_json::to_string(&KubeconfigOrigin::Env).unwrap(),
            "\"env\""
        );
    }
}

#[cfg(test)]
mod exec_session_tests {
    use super::*;

    #[tokio::test]
    async fn exec_context_removed_when_session_ends() {
        // Review Focus 5: a shell that ends by itself (exit, pod gone) or is
        // stopped leaves no context behind for the write guard.
        let sessions = ExecState::default();
        let contexts = ExecContexts::default();
        contexts.insert(
            "s1".to_string(),
            ClusterKey::new("minikube", Some("https://a:6443")),
        );
        assert!(forget_session(&sessions, &contexts, "s1").await.is_none());
        assert_eq!(contexts.get("s1"), None);
        // A session never started: nothing to forget, no error.
        assert!(forget_session(&sessions, &contexts, "s2").await.is_none());
    }
}

#[cfg(test)]
mod scoped_command_tests {
    use std::sync::{Arc, Mutex};

    use serde_json::{json, Value};
    use tauri::ipc::{CallbackFn, InvokeResponseBody};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{Listener, WebviewWindowBuilder};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::commands::prometheus::{self, PrometheusState};
    use crate::commands::ts_parity::{keys, ts_fields};
    use crate::commands::write_guard::{Kind, COMMANDS};

    /// An API server that refuses `team-b` and has one empty list for any
    /// other request; the paths asked for, and the kubeconfig that leads to it.
    async fn api_server() -> (Arc<Mutex<Vec<String>>>, tempfile::NamedTempFile) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&asked);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen = Arc::clone(&seen);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buf = [0u8; 4096];
                    while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                        match socket.read(&mut buf).await {
                            Ok(n) if n > 0 => request.extend_from_slice(&buf[..n]),
                            _ => return,
                        }
                    }
                    let text = String::from_utf8_lossy(&request).into_owned();
                    let uri = text.split(' ').nth(1).unwrap_or_default();
                    let path = uri.split('?').next().unwrap_or_default().to_string();
                    let (status, body) = if path.contains("/namespaces/team-b/") {
                        (
                            403,
                            json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure", "message": "no", "reason": "Forbidden", "code": 403 }),
                        )
                    } else {
                        (
                            200,
                            json!({ "metadata": { "resourceVersion": "1" }, "items": [{ "metadata": { "name": "web", "namespace": "team-a" } }] }),
                        )
                    };
                    seen.lock().unwrap().push(path);
                    let body = body.to_string();
                    let head = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n", body.len());
                    let _ = socket.write_all((head + &body).as_bytes()).await;
                });
            }
        });
        let kubeconfig = tempfile::NamedTempFile::new().unwrap();
        let config = json!({
            "apiVersion": "v1", "kind": "Config", "current-context": "test",
            "clusters": [{ "name": "test", "cluster": { "server": format!("http://{address}") } }],
            "users": [{ "name": "test", "user": {} }],
            "contexts": [{ "name": "test", "context": { "cluster": "test", "user": "test" } }],
        });
        std::fs::write(kubeconfig.path(), config.to_string()).unwrap();
        (asked, kubeconfig)
    }

    fn path_of(kubeconfig: &tempfile::NamedTempFile) -> String {
        kubeconfig.path().display().to_string()
    }

    #[tokio::test]
    async fn a_set_gives_the_items_and_the_failures_and_all_namespaces_is_one_request() {
        let (asked, kubeconfig) = api_server().await;
        let set = Some(vec!["team-b".to_string(), "team-a".to_string()]);
        let pods = list_pods(path_of(&kubeconfig), set, None).await.unwrap();
        let wire = serde_json::to_value(&pods).unwrap();
        assert_eq!(wire["items"].as_array().unwrap().len(), 1);
        assert_eq!(wire["items"][0]["name"], "web");
        let failed = &wire["failed"];
        assert_eq!(failed.as_array().unwrap().len(), 1);
        assert_eq!(failed[0]["namespace"], "team-b");
        assert_eq!(failed[0]["forbidden"], true);
        assert!(failed[0]["message"]
            .as_str()
            .unwrap()
            .contains("ApiError: no"));

        asked.lock().unwrap().clear();
        let all = list_deployments(path_of(&kubeconfig), None, None)
            .await
            .unwrap();
        assert_eq!((all.items.len(), all.failed.len()), (1, 0));
        assert_eq!(*asked.lock().unwrap(), ["/apis/apps/v1/deployments"]);
    }

    /// Every command that takes `namespaces`. Each refuses an empty set, before
    /// it reads the kubeconfig: an argument of another name would be left out
    /// and read as all namespaces.
    const SCOPED: [&str; 17] = [
        "list_pods",
        "list_deployments",
        "list_services",
        "list_ingresses",
        "list_configmaps",
        "list_secrets",
        "list_events",
        "list_helm_releases",
        "list_pod_metrics",
        "list_jobs",
        "list_cronjobs",
        "list_statefulsets",
        "list_daemonsets",
        "list_pvcs",
        "list_resource_table",
        "watch_resources",
        "prometheus_sparklines",
    ];

    fn app() -> tauri::App<tauri::test::MockRuntime> {
        mock_builder()
            .manage(PrometheusState::default())
            .manage(WatchState::default())
            .invoke_handler(tauri::generate_handler![
                list_pods,
                list_deployments,
                list_services,
                list_ingresses,
                list_configmaps,
                list_secrets,
                list_events,
                list_helm_releases,
                list_pod_metrics,
                list_jobs,
                list_cronjobs,
                list_statefulsets,
                list_daemonsets,
                list_pvcs,
                list_resource_table,
                watch_resources,
                prometheus::prometheus_sparklines,
            ])
            .build(mock_context(noop_assets()))
            .expect("app")
    }

    #[test]
    fn the_scoped_commands_take_namespaces_and_only_read() {
        let app = app();
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        for cmd in SCOPED {
            let args = json!({
                "kubeconfigPath": "/nowhere", "context": "test", "namespaces": [],
                "resource": { "group": "", "version": "v1", "plural": "pods", "namespaced": true },
                "resourceType": "pod",
                "endpoint": { "target": { "kind": "external", "url": "http://127.0.0.1:1" } },
            });
            let request = InvokeRequest {
                cmd: cmd.to_string(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().expect("url"),
                body: args.into(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            };
            match get_ipc_response(&webview, request) {
                Err(Value::String(text)) => {
                    assert!(text.ends_with("No namespace was chosen"), "{cmd}: {text}")
                }
                Err(other) => panic!("{cmd}: {other}"),
                Ok(InvokeResponseBody::Json(text)) => panic!("{cmd} answered {text}"),
                Ok(_) => panic!("{cmd} answered"),
            }
            assert!(COMMANDS.contains(&(cmd, Kind::Read)), "{cmd}");
        }
    }

    /// One watch ID for the set; the error event names the namespace refused.
    #[tokio::test]
    async fn a_set_is_watched_under_one_id_and_unwatched_with_it() {
        let (_asked, kubeconfig) = api_server().await;
        let app = app();
        let (send, mut errors) = tokio::sync::mpsc::unbounded_channel();
        app.listen_any("watch-error", move |event| {
            let _ = send.send(event.payload().to_string());
        });
        let id = watch_resources(
            app.handle().clone(),
            path_of(&kubeconfig),
            Some(vec!["team-b".to_string(), "team-c".to_string()]),
            "pod".to_string(),
            None,
        )
        .await
        .unwrap();
        let mut refused = Value::Null;
        while !refused["payload"]
            .as_str()
            .is_some_and(|t| t.starts_with("Namespace team-b: "))
        {
            let text = tokio::time::timeout(std::time::Duration::from_secs(10), errors.recv())
                .await
                .expect("an error of team-b")
                .expect("the app listens");
            refused = serde_json::from_str(&text).unwrap();
        }
        assert_eq!(refused["event"], "Error");

        let state = app.state::<WatchState>();
        assert_eq!(state.handles.lock().await.keys().collect::<Vec<_>>(), [&id]);
        unwatch_resources(app.handle().clone(), id).await.unwrap();
        assert!(state.handles.lock().await.is_empty());
    }

    #[test]
    fn the_scoped_typescript_types_have_the_serde_fields() {
        use cubelite_core::NamespaceFailure;
        let list = ScopedList::<PodInfo> {
            items: Vec::new(),
            failed: Vec::new(),
        };
        assert_eq!(ts_fields("ScopedList"), keys(&list));
        assert_eq!(
            ts_fields("NamespaceFailure"),
            keys(&NamespaceFailure::default())
        );
    }
}
