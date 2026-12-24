//! The write guard (#662): one place that decides, for every invoked
//! command, whether it may run on a read-only cluster.
//!
//! [`guarded`] wraps the handler built by `generate_handler!`. For each
//! invoke it reads the command name, classifies it from [`COMMANDS`], and for
//! a write reads its `context` argument (for `exec_send`, the context its
//! shell session was started on) and asks [`ClusterAccessState::write_allowed`],
//! which reads the settings file again when another instance changed it and
//! records a context it has never seen. A refused write never reaches the
//! command: the promise is rejected with a [`Refusal`] object whose `kind`
//! the webview matches.
//!
//! It also decides which window may ask: a log pop-out is refused every command
//! but the few its page uses ([`POPOUT_COMMANDS`]), and a window with any other
//! label but the main one is refused all of them.
//!
//! A context's name does not say which cluster it is: the kubeconfig may have
//! been edited since the user looked at it. So a write also carries `expected`,
//! the server and the files the webview read the context from, and is refused
//! without it; the command makes its client with
//! [`cubelite_core::KubeClient::new_expecting`], which compares it with what the
//! files say on the very read the client is made from (#808). So does a read
//! that gives a Secret's value out ([`Kind::SecretRead`]). An `exec_send` goes
//! down the connection its session was started on, which was checked then.
//! `every_command_bound_to_a_server_refuses_another_one` runs them all: a new
//! one that forgets the comparison fails there.
//!
//! A command missing from [`COMMANDS`] is refused as a write with no context,
//! and a test fails while one is registered without being classified.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use cubelite_core::{ExpectedCluster, KubeconfigError, Moved, CA_UNREADABLE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::{Invoke, InvokeBody};
use tauri::{Manager, Runtime};

use super::cluster_access::{ClusterAccessState, ClusterKey};
use super::{is_log_popout, is_main_window};

/// What a command does to the cluster.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Changes nothing in the cluster: always runs.
    Read,
    /// Changes the cluster named by its `context` argument, as long as that is
    /// the one its `expected` argument says.
    Write,
    /// Changes nothing, so a read-only cluster allows it, but gives a Secret's
    /// value out: it must come from the cluster the user looks at. Names its
    /// cluster as a write does.
    SecretRead,
    /// Writes to the shell session named by its `sessionId` argument, so to
    /// the cluster that session was started on.
    WriteBySession,
}

/// Every command registered in `generate_handler!` (`src/lib.rs`), and what
/// it does. The writes are the list of the spec (§4.1).
pub const COMMANDS: &[(&str, Kind)] = &[
    // Integrations: detection, queries, tunnels, credentials kept locally.
    ("elastic_detect", Kind::Read),
    ("integrations_detect", Kind::Read),
    ("kibana_port_forward", Kind::Read),
    ("prometheus_detect", Kind::Read),
    ("prometheus_test", Kind::Read),
    ("prometheus_metrics", Kind::Read),
    ("prometheus_sparklines", Kind::Read),
    ("prometheus_cluster_usage", Kind::Read),
    ("prometheus_node_metrics", Kind::Read),
    ("prometheus_alerts", Kind::Read),
    ("prometheus_alert_expr", Kind::Read),
    ("prometheus_save_auth", Kind::Read),
    ("prometheus_auth_method", Kind::Read),
    ("prometheus_disconnect", Kind::Read),
    ("grafana_port_forward", Kind::Read),
    ("open_grafana_explore", Kind::Read),
    ("open_grafana_workload", Kind::Read),
    ("open_grafana_home", Kind::Read),
    ("elastic_test", Kind::Read),
    ("elastic_search", Kind::Read),
    ("elastic_close_cursor", Kind::Read),
    ("elastic_save_auth", Kind::Read),
    ("elastic_auth_method", Kind::Read),
    ("elastic_use_eck_credentials", Kind::SecretRead),
    ("elastic_disconnect", Kind::Read),
    ("kibana_discover_url", Kind::Read),
    ("open_kibana_discover", Kind::Read),
    ("open_kibana_workload", Kind::Read),
    ("open_kibana_home", Kind::Read),
    // Lists, reads, reveal and copy of values.
    ("list_pods", Kind::Read),
    ("list_namespaces", Kind::Read),
    ("list_deployments", Kind::Read),
    ("list_services", Kind::Read),
    ("list_ingresses", Kind::Read),
    ("list_configmaps", Kind::Read),
    ("read_configmap_value", Kind::Read),
    ("copy_configmap_value", Kind::Read),
    ("list_secrets", Kind::Read),
    ("reveal_secret_value", Kind::SecretRead),
    ("copy_secret_value", Kind::SecretRead),
    ("export_secret_env", Kind::SecretRead),
    ("list_events", Kind::Read),
    ("list_helm_releases", Kind::Read),
    ("list_pod_metrics", Kind::Read),
    ("cluster_capacity", Kind::Read),
    ("probe_cluster", Kind::Read),
    ("list_jobs", Kind::Read),
    ("list_cronjobs", Kind::Read),
    ("list_statefulsets", Kind::Read),
    ("list_daemonsets", Kind::Read),
    ("list_nodes", Kind::Read),
    ("list_pvcs", Kind::Read),
    ("get_resource_yaml", Kind::Read),
    ("discover_resource_kinds", Kind::Read),
    ("list_resource_table", Kind::Read),
    ("get_dynamic_resource_yaml", Kind::Read),
    // A deployment's rollout history (#663): its revisions, two compared.
    ("deployment_history", Kind::Read),
    ("compare_revisions", Kind::Read),
    // The rollback to one of them, its dry run included, as apply_resources.
    ("rollback_deployment", Kind::Write),
    // Cordon and uncordon a node (#664).
    ("set_node_schedulable", Kind::Write),
    // A node's drain (#664 §5): its review reads, its start cordons and
    // evicts, and asks for this access again before each eviction. Its stop
    // writes nothing: it is never refused.
    ("drain_plan", Kind::Read),
    ("start_drain", Kind::Write),
    ("stop_drain", Kind::Read),
    // The drains running, for a webview that reloads.
    ("list_drains", Kind::Read),
    // Changes to the cluster.
    ("apply_resource_yaml", Kind::Write),
    ("resource_facts", Kind::Read),
    ("evaluate_resources", Kind::Read),
    // A dry run included: it only serves an edit that cannot be applied.
    ("apply_resources", Kind::Write),
    ("clear_resources_override", Kind::Write),
    // A shell can change anything in a container; closing one never asks.
    ("start_exec", Kind::Write),
    ("exec_send", Kind::WriteBySession),
    ("stop_exec", Kind::Read),
    // Watches, logs, contexts.
    ("watch_resources", Kind::Read),
    ("unwatch_resources", Kind::Read),
    ("watch_kubeconfig", Kind::Read),
    ("unwatch_kubeconfig", Kind::Read),
    ("stream_logs", Kind::Read),
    ("stream_pod_log", Kind::Read),
    ("get_pod_containers", Kind::Read),
    ("stop_logs", Kind::Read),
    ("delete_pod", Kind::Write),
    ("restart_deployment", Kind::Write),
    ("scale_deployment", Kind::Write),
    ("list_contexts", Kind::Read),
    ("kubeconfig_sources", Kind::Read),
    ("get_current_context", Kind::Read),
    // Writes the local kubeconfig file, not the cluster.
    ("set_context", Kind::Read),
    // A port-forward changes nothing in the cluster.
    ("start_port_forward", Kind::Read),
    ("stop_port_forward", Kind::Read),
    ("export_log", Kind::Read),
    // Closes the log pop-out that asks.
    ("close_log_window", Kind::Read),
    // The cluster settings themselves.
    ("cluster_settings", Kind::Read),
    ("set_cluster_environment", Kind::Read),
    ("set_environment_variants", Kind::Read),
    ("make_cluster_writable", Kind::Read),
    ("make_cluster_read_only", Kind::Read),
    ("set_cluster_access_preferences", Kind::Read),
];

/// What a log pop-out (`logs-…`) may call: the commands its own page uses, and
/// nothing else. `popout-commands.test.ts` reads this list and follows the
/// pop-out's code: a command it starts to use, or stops using, fails there.
pub const POPOUT_COMMANDS: &[&str] = &[
    // The live log of its pod.
    "get_pod_containers",
    "stream_pod_log",
    "stop_logs",
    "export_log",
    // Its history in Elasticsearch, and the link to Kibana.
    "elastic_search",
    "elastic_close_cursor",
    "kibana_port_forward",
    "open_kibana_discover",
    // Its own end.
    "close_log_window",
];

/// Whether the window labelled `label` may call `command`: the main window
/// every command, a log pop-out those of [`POPOUT_COMMANDS`], any other label
/// none.
pub fn window_may(label: &str, command: &str) -> bool {
    is_main_window(label) || (is_log_popout(label) && POPOUT_COMMANDS.contains(&command))
}

/// What `command` does; `None` for a command not in [`COMMANDS`].
pub fn kind_of(command: &str) -> Option<Kind> {
    COMMANDS
        .iter()
        .find(|(name, _)| *name == command)
        .map(|(_, kind)| *kind)
}

/// The cluster of each live shell session, by session id. Kept apart from
/// `ExecState` (behind a tokio mutex) so the synchronous guard can read it.
#[derive(Default)]
pub struct ExecContexts(Mutex<HashMap<String, ClusterKey>>);

impl ExecContexts {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, ClusterKey>> {
        // A panic while holding the lock leaves plain data behind: keep it.
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Record the cluster session `id` was started on.
    pub fn insert(&self, id: String, cluster: ClusterKey) {
        self.lock().insert(id, cluster);
    }

    /// Forget session `id`.
    pub fn remove(&self, id: &str) {
        self.lock().remove(id);
    }

    /// The cluster session `id` was started on, while it lives.
    pub fn get(&self, id: &str) -> Option<ClusterKey> {
        self.lock().get(id).cloned()
    }
}

/// Why a write was refused, as the webview receives it: it matches `kind`,
/// never the text.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Refusal {
    /// The context is read-only.
    ReadOnly { context: String, message: String },
    /// The write named no context (or not as a string).
    NoContext { message: String },
    /// The command did not say which server it is meant for.
    NoServer { message: String },
    /// The context means another cluster than the one the command is meant
    /// for: the kubeconfig was edited. Not decided here but by the command,
    /// when it makes its client.
    AnotherServer { message: String },
    /// The window that asked may not call this command.
    WrongWindow { message: String },
}

impl Refusal {
    fn read_only(context: &str) -> Self {
        Refusal::ReadOnly {
            context: context.to_string(),
            message: format!("{context} is read-only. Make it writable from the cluster menu."),
        }
    }

    fn no_context() -> Self {
        Refusal::NoContext {
            message: "No cluster was named for this change.".to_string(),
        }
    }

    fn no_server() -> Self {
        Refusal::NoServer {
            message: "The server this is meant for was not named. Nothing was done.".to_string(),
        }
    }

    /// The CA could not be read when the webview read the kubeconfig. Told as
    /// the command would tell it, so the webview reads it again: no watch tells
    /// that a CA's file is there by now.
    fn ca_unreadable(context: &str) -> Self {
        let error = KubeconfigError::AnotherServer {
            context: context.to_string(),
            moved: Moved::CaUnreadable,
        };
        Refusal::AnotherServer {
            message: error.to_string(),
        }
    }

    /// `error` as the refusal it is, when the context no longer means what the
    /// command expected; else `error` back.
    pub(crate) fn another_server(error: KubeconfigError) -> Result<Self, KubeconfigError> {
        match error {
            KubeconfigError::AnotherServer { .. } => Ok(Refusal::AnotherServer {
                message: error.to_string(),
            }),
            other => Err(other),
        }
    }

    fn wrong_window() -> Self {
        Refusal::WrongWindow {
            message: "This window cannot do that. Do it in the main window.".to_string(),
        }
    }
}

/// The error of a command that changes a cluster: text to show, or the
/// refusal the webview acts on.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(untagged)]
pub enum WriteError {
    /// The context means another cluster by now.
    Refused(Refusal),
    /// Anything else, in words.
    Text(String),
}

impl WriteError {
    /// `error`, told by `text` unless it is a refusal.
    pub(crate) fn of(error: KubeconfigError, text: impl Fn(KubeconfigError) -> String) -> Self {
        match Refusal::another_server(error) {
            Ok(refusal) => WriteError::Refused(refusal),
            Err(error) => WriteError::Text(text(error)),
        }
    }
}

impl From<KubeconfigError> for WriteError {
    fn from(error: KubeconfigError) -> Self {
        Self::of(error, |e| e.to_string())
    }
}

/// The cluster `args` say the command is meant for: with a server, or none.
fn expected_cluster(args: Option<&Value>) -> Option<ExpectedCluster> {
    let expected = args?.get("expected")?;
    ExpectedCluster::deserialize(expected)
        .ok()
        .filter(|e| e.cluster_server.as_deref().is_some_and(|s| !s.is_empty()))
}

/// The string argument `key` of an invoke, if there is one.
fn string_arg<'a>(args: Option<&'a Value>, key: &str) -> Option<&'a str> {
    args.and_then(|a| a.get(key)).and_then(Value::as_str)
}

/// Whether `command`, invoked with `args` (`None`: a body that is not JSON),
/// may run. A write needs a string `context` that is writable now and an
/// `expected` server, a [`Kind::SecretRead`] the same but writable; an
/// `exec_send` follows its session's cluster, and passes for a session that
/// is not live (the command then answers that it has ended). A command not
/// in [`COMMANDS`] is refused as a write with no context, whatever it names.
pub fn check(
    command: &str,
    args: Option<&Value>,
    access: &ClusterAccessState,
    exec: &ExecContexts,
) -> Result<(), Refusal> {
    let cluster = match kind_of(command) {
        // Not classified: refused whatever it names, so it fails closed.
        None => return Err(Refusal::no_context()),
        Some(Kind::Read) => return Ok(()),
        Some(kind @ (Kind::Write | Kind::SecretRead)) => {
            let context = string_arg(args, "context").ok_or_else(Refusal::no_context)?;
            let expected = expected_cluster(args).ok_or_else(Refusal::no_server)?;
            if expected.cluster_ca.as_deref() == Some(CA_UNREADABLE) {
                return Err(Refusal::ca_unreadable(context));
            }
            if kind == Kind::SecretRead {
                return Ok(());
            }
            ClusterKey::expected(context, &expected)
        }
        Some(Kind::WriteBySession) => {
            let id = string_arg(args, "sessionId").ok_or_else(Refusal::no_context)?;
            match exec.get(id) {
                Some(cluster) => cluster,
                None => return Ok(()),
            }
        }
    };
    if access.write_allowed(&cluster) {
        Ok(())
    } else {
        Err(Refusal::read_only(&cluster.name))
    }
}

/// What a write is refused with before the cluster settings are loaded.
const NOT_LOADED: &str = "The cluster settings are not loaded yet.";

/// `inner` (the handler of `generate_handler!`) behind the write guard: the
/// window that asks may call the command ([`window_may`]), then [`check`]. A
/// refused invoke is rejected with its [`Refusal`] and never reaches the
/// command.
pub fn guarded<R: Runtime>(
    inner: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke: Invoke<R>| {
        let verdict = {
            let message = &invoke.message;
            let command = message.command();
            if !window_may(message.webview_ref().label(), command) {
                Err(Some(Refusal::wrong_window()))
            } else if kind_of(command) == Some(Kind::Read) {
                Ok(())
            } else {
                let args = match message.payload() {
                    InvokeBody::Json(value) => Some(value),
                    InvokeBody::Raw(_) => None,
                };
                let webview = message.webview_ref();
                match (
                    webview.try_state::<ClusterAccessState>(),
                    webview.try_state::<ExecContexts>(),
                ) {
                    (Some(access), Some(exec)) => {
                        check(command, args, &access, &exec).map_err(Some)
                    }
                    // Fails closed: no write before the settings are there.
                    _ => Err(None),
                }
            }
        };
        match verdict {
            Ok(()) => inner(invoke),
            Err(Some(refusal)) => {
                invoke.resolver.reject(refusal);
                true
            }
            Err(None) => {
                invoke.resolver.reject(NOT_LOADED);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::cluster_access::{TestClock, UnlockFor, FILE_NAME};
    use serde_json::json;
    use std::collections::BTreeSet;
    use std::fs;
    use std::path::PathBuf;
    use std::time::Duration;

    const PROD: &str = "aks-prod-01-emm";

    const WRITES: [&str; 10] = [
        "apply_resource_yaml",
        "delete_pod",
        "restart_deployment",
        "scale_deployment",
        "apply_resources",
        "clear_resources_override",
        "rollback_deployment",
        "set_node_schedulable",
        "start_drain",
        "start_exec",
    ];

    const SECRET_READS: [&str; 4] = [
        "elastic_use_eck_credentials",
        "reveal_secret_value",
        "copy_secret_value",
        "export_secret_env",
    ];

    struct Fixture {
        _dir: tempfile::TempDir,
        path: PathBuf,
        clock: TestClock,
        access: ClusterAccessState,
        exec: ExecContexts,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(FILE_NAME);
        let clock = TestClock::at(1_800_000_000);
        let (access, _) = ClusterAccessState::load(path.clone());
        let access = access.with_clock(clock.reader());
        Fixture {
            _dir: dir,
            path,
            clock,
            access,
            exec: ExecContexts::default(),
        }
    }

    impl Fixture {
        fn check(&self, command: &str, args: Option<&Value>) -> Result<(), Refusal> {
            check(command, args, &self.access, &self.exec)
        }
    }

    fn read_only(context: &str) -> Refusal {
        Refusal::ReadOnly {
            context: context.to_string(),
            message: format!("{context} is read-only. Make it writable from the cluster menu."),
        }
    }

    /// What the webview says `minikube`, or any other context, means.
    fn server() -> Value {
        json!({
            "cluster_server": "https://api.example",
            "source": "/k/config",
            "cluster_source": "/k/config",
            "user_source": "/k/config"
        })
    }

    /// `context` there.
    fn on(context: &str) -> ClusterKey {
        ClusterKey::new(context, Some("https://api.example"), None)
    }

    fn no_server() -> Refusal {
        Refusal::NoServer {
            message: "The server this is meant for was not named. Nothing was done.".to_string(),
        }
    }

    fn no_context() -> Refusal {
        Refusal::NoContext {
            message: "No cluster was named for this change.".to_string(),
        }
    }

    #[test]
    fn each_write_refused_when_read_only() {
        let f = fixture();
        for command in WRITES {
            let refused = f
                .check(
                    command,
                    Some(&json!({ "context": PROD, "expected": server() })),
                )
                .expect_err(command);
            assert_eq!(refused, read_only(PROD), "{command}");
            assert_eq!(
                serde_json::to_value(&refused).expect("json"),
                json!({
                    "kind": "read_only",
                    "context": "aks-prod-01-emm",
                    "message": "aks-prod-01-emm is read-only. Make it writable from the cluster menu."
                }),
                "{command}"
            );
        }
        assert_eq!(
            serde_json::to_value(no_context()).expect("json"),
            json!({ "kind": "no_context", "message": "No cluster was named for this change." })
        );
    }

    #[test]
    fn each_write_allowed_when_writable() {
        let f = fixture();
        for command in WRITES {
            assert_eq!(
                f.check(
                    command,
                    Some(&json!({ "context": "minikube", "expected": server() }))
                ),
                Ok(()),
                "{command}"
            );
        }
    }

    #[test]
    fn reads_and_forwards_pass_on_read_only() {
        let f = fixture();
        for command in [
            "list_pods",
            "start_port_forward",
            "kibana_port_forward",
            "grafana_port_forward",
            "stop_exec",
            "set_context",
            "make_cluster_writable",
            "cluster_settings",
            "deployment_history",
            "compare_revisions",
            "drain_plan",
            "stop_drain",
            "list_drains",
        ] {
            assert_eq!(
                f.check(
                    command,
                    Some(&json!({ "context": PROD, "sessionId": "s1" }))
                ),
                Ok(()),
                "{command}"
            );
        }
        assert_eq!(
            f.check("list_pods", None),
            Ok(()),
            "a read needs no context"
        );
    }

    #[test]
    fn bad_context_refused() {
        // Review Focus 1.
        let f = fixture();
        for args in [
            json!({}),
            json!({ "context": null }),
            json!({ "context": 5 }),
            json!({ "context": {} }),
            json!({ "context": ["minikube"] }),
            json!("minikube"),
            json!(null),
        ] {
            assert_eq!(
                f.check("scale_deployment", Some(&args)),
                Err(no_context()),
                "{args}"
            );
        }
        assert_eq!(
            f.check("scale_deployment", None),
            Err(no_context()),
            "raw body"
        );
    }

    #[test]
    fn a_ca_that_cannot_be_read_is_what_the_refusal_says() {
        let f = fixture();
        let expected =
            json!({ "cluster_server": "https://api.example", "cluster_ca": "unreadable" });
        for command in WRITES.into_iter().chain(SECRET_READS) {
            // As one for another server: the app then reads the kubeconfig again.
            assert_eq!(
                f.check(command, Some(&json!({ "context": "minikube", "expected": expected }))),
                Err(Refusal::AnotherServer {
                    message: "minikube has a certificate authority that cannot be read, in its file or in the kubeconfig. Nothing was done.".to_string()
                }),
                "{command}"
            );
        }
    }

    #[test]
    fn a_command_that_does_not_say_its_server_is_refused() {
        let f = fixture();
        for command in WRITES.into_iter().chain(SECRET_READS) {
            for expected in [
                json!(null),
                json!({}),
                json!("https://api.example"),
                json!({ "cluster_server": null, "source": "/k/config" }),
                json!({ "cluster_server": "" }),
                json!({ "cluster_server": 5 }),
            ] {
                assert_eq!(
                    f.check(
                        command,
                        Some(&json!({ "context": "minikube", "expected": expected }))
                    ),
                    Err(no_server()),
                    "{command}: {expected}"
                );
            }
            assert_eq!(
                f.check(command, Some(&json!({ "context": "minikube" }))),
                Err(no_server()),
                "{command}"
            );
        }
        assert_eq!(
            serde_json::to_value(no_server()).expect("json"),
            json!({
                "kind": "no_server",
                "message": "The server this is meant for was not named. Nothing was done."
            })
        );
    }

    #[test]
    fn a_secret_s_value_is_read_on_a_read_only_cluster_that_is_named() {
        let f = fixture();
        for command in SECRET_READS {
            let named = json!({ "context": PROD, "expected": server() });
            assert_eq!(f.check(command, Some(&named)), Ok(()), "{command}");
            assert_eq!(
                f.check(command, Some(&json!({ "expected": server() }))),
                Err(no_context()),
                "{command}"
            );
        }
        let reads: Vec<&str> = COMMANDS
            .iter()
            .filter(|(_, kind)| *kind == Kind::SecretRead)
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(reads, SECRET_READS);
    }

    #[test]
    fn unseen_context_goes_through_first_sight() {
        let f = fixture();
        assert_eq!(
            f.check(
                "delete_pod",
                Some(&json!({ "context": "aks-prod-02", "expected": server() }))
            ),
            Err(read_only("aks-prod-02"))
        );
        let on_disk: Value =
            serde_json::from_slice(&fs::read(&f.path).expect("recorded")).expect("json");
        assert_eq!(
            on_disk["contexts"]["aks-prod-02"]["access"],
            json!("read_only")
        );
    }

    #[test]
    fn timed_unlock_allows_until_its_end() {
        let f = fixture();
        let t = f.clock.now();
        let args = json!({ "context": PROD, "expected": server() });
        f.access
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("unlock");
        f.clock.set(t + Duration::from_secs(5 * 60 - 1));
        assert_eq!(f.check("scale_deployment", Some(&args)), Ok(()));
        f.clock.set(t + Duration::from_secs(5 * 60));
        assert_eq!(
            f.check("scale_deployment", Some(&args)),
            Err(read_only(PROD))
        );
    }

    #[test]
    fn exec_send_follows_its_session() {
        let f = fixture();
        f.exec.insert("s1".to_string(), on("minikube"));
        let send = json!({ "sessionId": "s1", "data": "ls\n" });
        assert_eq!(f.check("exec_send", Some(&send)), Ok(()));
        f.access.make_read_only(&on("minikube")).expect("lock");
        assert_eq!(
            f.check("exec_send", Some(&send)),
            Err(read_only("minikube"))
        );
        assert_eq!(
            f.check("stop_exec", Some(&json!({ "sessionId": "s1" }))),
            Ok(())
        );
    }

    #[test]
    fn a_write_follows_the_access_of_the_server_it_names_not_of_the_name() {
        let f = fixture();
        f.access
            .make_writable(&on(PROD), UnlockFor::Always)
            .expect("by hand");
        f.access.make_read_only(&on("minikube")).expect("by hand");
        let write = |context: &str, url: &str| {
            f.check(
                "delete_pod",
                Some(&json!({ "context": context, "expected": { "cluster_server": url } })),
            )
        };
        assert_eq!(write(PROD, "https://API.example:443/"), Ok(()));
        assert_eq!(write(PROD, "https://other.example"), Err(read_only(PROD)));
        assert_eq!(
            write("minikube", "https://api.example"),
            Err(read_only("minikube"))
        );
        // It may be the same cluster at a new address.
        let elsewhere = write("minikube", "https://other.example");
        assert_eq!(elsewhere, Err(read_only("minikube")));
        assert_eq!(write("lab", "https://other.example"), Ok(()));
        // The same address with another CA is another cluster.
        let expected = json!({ "cluster_server": "https://api.example", "cluster_ca": "b" });
        let other_ca = json!({ "context": PROD, "expected": expected });
        assert_eq!(f.check("delete_pod", Some(&other_ca)), Err(read_only(PROD)));
        // An open shell types on the server it was started on.
        let send = json!({ "sessionId": "s1", "data": "ls\n" });
        f.exec.insert("s1".to_string(), on("minikube"));
        assert_eq!(
            f.check("exec_send", Some(&send)),
            Err(read_only("minikube"))
        );
        // What is not the URL of a server has no access to follow.
        assert_eq!(write("minikube", "not a url"), Err(read_only("minikube")));
    }

    #[test]
    fn exec_send_unknown_session_passes() {
        // Review Focus 5: the command answers "The shell session has ended."
        let f = fixture();
        f.access.make_read_only(&on("minikube")).expect("lock");
        assert_eq!(
            f.check(
                "exec_send",
                Some(&json!({ "sessionId": "gone", "data": "ls\n" }))
            ),
            Ok(())
        );
    }

    #[test]
    fn exec_send_without_a_session_id_refused() {
        let f = fixture();
        for args in [json!({}), json!({ "sessionId": 3 }), json!(null)] {
            assert_eq!(
                f.check("exec_send", Some(&args)),
                Err(no_context()),
                "{args}"
            );
        }
        assert_eq!(f.check("exec_send", None), Err(no_context()));
    }

    #[test]
    fn exec_contexts_insert_get_remove() {
        let exec = ExecContexts::default();
        assert_eq!(exec.get("s1"), None);
        exec.insert("s1".to_string(), on("minikube"));
        assert_eq!(exec.get("s1"), Some(on("minikube")));
        exec.remove("s1");
        assert_eq!(exec.get("s1"), None);
    }

    #[test]
    fn file_removed_or_broken_keeps_read_only() {
        // Review Focus 2. `minikube` is read-only by hand: defaults would
        // make it writable, so only memory kept can refuse it.
        let f = fixture();
        f.access
            .make_read_only(&on("minikube"))
            .expect("lock by hand");
        let refused = |why: &str| {
            for context in [PROD, "minikube"] {
                assert_eq!(
                    f.check(
                        "restart_deployment",
                        Some(&json!({ "context": context, "expected": server() }))
                    ),
                    Err(read_only(context)),
                    "{context}, {why}"
                );
            }
        };
        refused("file in place");
        assert!(f.path.exists());
        fs::remove_file(&f.path).expect("remove");
        refused("file removed");
        fs::write(&f.path, b"{ not json").expect("garbage");
        refused("file broken");
        fs::write(&f.path, b"[]").expect("not an object");
        refused("file not an object");
    }

    #[test]
    fn unclassified_command_fails_closed() {
        let f = fixture();
        assert_eq!(
            f.check(
                "no_such_command",
                Some(&json!({ "context": "minikube", "expected": server() }))
            ),
            Err(no_context())
        );
    }

    /// The identifiers inside `generate_handler![…]` in `src/lib.rs`.
    fn registered_commands() -> BTreeSet<String> {
        let source = include_str!("../lib.rs");
        let start = source
            .find("generate_handler![")
            .expect("generate_handler! in lib.rs")
            + "generate_handler![".len();
        let len = source[start..].find(']').expect("closing bracket");
        source[start..start + len]
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| name.rsplit("::").next().unwrap_or(name).to_string())
            .collect()
    }

    #[test]
    fn table_matches_generate_handler() {
        let registered = registered_commands();
        assert!(registered.len() > 80, "parsed {registered:?}");
        let table: BTreeSet<String> = COMMANDS.iter().map(|(n, _)| (*n).to_string()).collect();
        assert_eq!(table.len(), COMMANDS.len(), "a command twice in COMMANDS");
        for name in &registered {
            assert!(
                table.contains(name),
                "{name} is registered in generate_handler! but not classified in write_guard::COMMANDS"
            );
        }
        for name in &table {
            assert!(
                registered.contains(name),
                "{name} is in write_guard::COMMANDS but not registered in generate_handler!"
            );
        }
    }

    #[test]
    fn the_main_window_may_call_every_command_and_a_pop_out_only_its_own() {
        for (command, _) in COMMANDS {
            assert!(window_may("main", command), "{command}");
            assert_eq!(
                window_may("logs-shop/api-0", command),
                POPOUT_COMMANDS.contains(command),
                "{command}"
            );
        }
        for command in ["start_exec", "make_cluster_writable", "delete_pod"] {
            assert!(!window_may("logs-shop/api-0", command), "{command}");
        }
    }

    #[test]
    fn an_unknown_window_may_call_nothing() {
        for label in ["", "logs", "Main", "main-2", "main/child", "settings"] {
            for (command, _) in COMMANDS {
                assert!(!window_may(label, command), "{label}: {command}");
            }
        }
    }

    #[test]
    fn a_pop_out_s_commands_are_registered_and_none_of_them_writes() {
        for command in POPOUT_COMMANDS {
            assert_eq!(kind_of(command), Some(Kind::Read), "{command}");
        }
    }

    #[test]
    fn table_writes_are_the_spec_list() {
        let writes: BTreeSet<&str> = COMMANDS
            .iter()
            .filter(|(_, kind)| *kind == Kind::Write)
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(writes, WRITES.into_iter().collect());
        let by_session: Vec<&str> = COMMANDS
            .iter()
            .filter(|(_, kind)| *kind == Kind::WriteBySession)
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(by_session, ["exec_send"]);
    }
}

/// The guard around a real handler, through the mock runtime: what the
/// webview receives.
#[cfg(test)]
mod invoke_tests {
    use super::*;
    use crate::commands::cluster_access::FILE_NAME;
    use serde_json::json;
    use tauri::ipc::{CallbackFn, InvokeResponseBody};
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::WebviewWindowBuilder;

    #[tauri::command]
    fn scale_deployment(context: Option<String>) -> String {
        format!("scaled {}", context.unwrap_or_default())
    }

    #[tauri::command]
    fn list_pods() -> String {
        "listed".to_string()
    }

    #[tauri::command]
    fn stop_logs() -> String {
        "stopped".to_string()
    }

    fn request(cmd: &str, body: InvokeBody) -> InvokeRequest {
        InvokeRequest {
            cmd: cmd.to_string(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("url"),
            body,
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        }
    }

    fn answer(response: Result<InvokeResponseBody, Value>) -> Result<Value, Value> {
        response.map(|body| match body {
            InvokeResponseBody::Json(text) => serde_json::from_str(&text).expect("json"),
            InvokeResponseBody::Raw(bytes) => json!(bytes),
        })
    }

    #[test]
    fn guarded_handler_refuses_before_the_command_runs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (access, _) = ClusterAccessState::load(dir.path().join(FILE_NAME));
        let app = mock_builder()
            .manage(access)
            .manage(ExecContexts::default())
            .invoke_handler(guarded(tauri::generate_handler![
                scale_deployment,
                list_pods
            ]))
            .build(mock_context(noop_assets()))
            .expect("app");
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        let call =
            |cmd: &str, body: InvokeBody| answer(get_ipc_response(&webview, request(cmd, body)));

        assert_eq!(
            call(
                "scale_deployment",
                json!({ "context": "aks-prod-01-emm", "expected": { "cluster_server": "https://a" } })
                    .into()
            ),
            Err(json!({
                "kind": "read_only",
                "context": "aks-prod-01-emm",
                "message": "aks-prod-01-emm is read-only. Make it writable from the cluster menu."
            }))
        );
        assert_eq!(
            call(
                "scale_deployment",
                json!({ "context": "minikube", "expected": { "cluster_server": "https://a" } })
                    .into()
            ),
            Ok(json!("scaled minikube"))
        );
        assert_eq!(
            call("scale_deployment", json!({}).into()),
            Err(
                json!({ "kind": "no_context", "message": "No cluster was named for this change." })
            )
        );
        assert_eq!(
            call(
                "scale_deployment",
                InvokeBody::Raw(b"{\"context\":\"minikube\"}".to_vec())
            ),
            Err(
                json!({ "kind": "no_context", "message": "No cluster was named for this change." })
            ),
            "a body that is not JSON"
        );
        assert_eq!(
            call("list_pods", json!({ "context": "aks-prod-01-emm" }).into()),
            Ok(json!("listed"))
        );
    }

    #[test]
    fn guarded_handler_refuses_writes_before_the_settings_are_loaded() {
        let app = mock_builder()
            .manage(ExecContexts::default())
            .invoke_handler(guarded(tauri::generate_handler![
                scale_deployment,
                list_pods
            ]))
            .build(mock_context(noop_assets()))
            .expect("app");
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        let call =
            |cmd: &str, body: InvokeBody| answer(get_ipc_response(&webview, request(cmd, body)));
        assert_eq!(
            call("scale_deployment", json!({ "context": "minikube" }).into()),
            Err(json!(NOT_LOADED))
        );
        assert_eq!(call("list_pods", json!({}).into()), Ok(json!("listed")));
    }
    #[test]
    fn guarded_handler_refuses_another_window_before_the_command_runs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (access, _) = ClusterAccessState::load(dir.path().join(FILE_NAME));
        let app = mock_builder()
            .manage(access)
            .manage(ExecContexts::default())
            .invoke_handler(guarded(tauri::generate_handler![
                scale_deployment,
                list_pods,
                stop_logs
            ]))
            .build(mock_context(noop_assets()))
            .expect("app");
        let call = |label: &str, cmd: &str| {
            let webview = WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .expect("webview");
            let body = json!({ "context": "minikube" }).into();
            answer(get_ipc_response(&webview, request(cmd, body)))
        };
        let refused = Err(json!({
            "kind": "wrong_window",
            "message": "This window cannot do that. Do it in the main window."
        }));
        assert_eq!(
            call("logs-shop/api-0", "stop_logs"),
            Ok(json!("stopped")),
            "a pop-out's own command"
        );
        assert_eq!(call("logs-shop/api-1", "list_pods"), refused, "a read");
        assert_eq!(
            call("logs-shop/api-2", "scale_deployment"),
            refused,
            "a write, on a writable cluster"
        );
        assert_eq!(call("other", "stop_logs"), refused, "an unknown window");
    }
}

/// Every command that is bound to a server, run for real against a context
/// that has come to mean another one (#808).
#[cfg(test)]
mod another_server_tests {
    use super::*;
    use crate::commands;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use crate::commands::cluster_access::FILE_NAME;
    use crate::commands::elastic::ElasticState;
    use crate::commands::kubernetes::ExecState;
    use crate::commands::nodes::DrainState;
    use crate::commands::test_cluster::{expected_in, ApiServer};
    use serde_json::json;
    use tauri::ipc::CallbackFn;
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::WebviewWindowBuilder;

    /// What each command takes besides the kubeconfig, the context and
    /// `expected`. A command that is not here has no test: add it.
    /// `call` is another one each time: the first drain may still run.
    fn arguments(command: &str, call: usize) -> Value {
        let object = json!({ "namespace": "logging", "name": format!("web-{call}") });
        let own = match command {
            "scale_deployment" => json!({ "replicas": 0 }),
            "restart_deployment" | "delete_pod" | "clear_resources_override" => json!({}),
            "export_secret_env" => json!({}),
            "elastic_use_eck_credentials" => json!({ "endpoint": {
                "target": { "kind": "in-cluster", "namespace": "logging", "service": "es-es-http",
                            "port": 9200, "https": true },
                "indexPattern": "logs-*",
            } }),
            "reveal_secret_value" => json!({ "key": "password" }),
            "copy_secret_value" => json!({ "key": "password", "clearAfterSecs": 0 }),
            "apply_resource_yaml" => json!({
                "resourceType": "deployment",
                "yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web-N}\n"
                    .replace('N', &call.to_string()),
            }),
            "apply_resources" => json!({
                "proposal": { "kind": "adjust", "containers": [] },
                "seen": { "generation": 1, "resources": {}, "override_annotation": null },
                "dryRun": true,
            }),
            "rollback_deployment" => json!({ "revision": 1, "generation": 1, "dryRun": true }),
            "set_node_schedulable" => json!({ "schedulable": false }),
            "start_drain" => json!({ "drainId": format!("d{call}"), "pods": [] }),
            "start_exec" => {
                json!({ "sessionId": format!("s{call}"), "pod": "web-0", "container": null })
            }
            _ => panic!("{command} is bound to a server: add its arguments here"),
        };
        let mut all = object;
        let more = own.as_object().expect("object").clone();
        all.as_object_mut().expect("object").extend(more);
        all
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn every_command_bound_to_a_server_refuses_another_one() {
        let (seen, now) = (ApiServer::start().await, ApiServer::start().await);
        let dir = tempfile::tempdir().expect("tempdir");
        let kubeconfig = dir.path().join("config");
        let points_to = |server: &ApiServer| {
            let url = &server.url;
            let text = format!(
                "contexts: [{{name: dev, context: {{cluster: c, user: u}}}}]\n\
                 clusters: [{{name: c, cluster: {{server: '{url}'}}}}]\n\
                 users: [{{name: u, user: {{token: t}}}}]\n"
            );
            std::fs::write(&kubeconfig, text).expect("kubeconfig");
        };
        let (access, _) = ClusterAccessState::load(dir.path().join(FILE_NAME));
        let app = mock_builder()
            .manage(access)
            .manage(ExecContexts::default())
            .manage(ExecState::default())
            .manage(DrainState::default())
            .manage(ElasticState::default())
            .manage(crate::clipboard::ClipboardState::default())
            .invoke_handler(guarded(tauri::generate_handler![
                commands::elastic::elastic_use_eck_credentials,
                commands::kubernetes::apply_resource_yaml,
                commands::kubernetes::delete_pod,
                commands::kubernetes::restart_deployment,
                commands::kubernetes::scale_deployment,
                commands::kubernetes::start_exec,
                commands::limits::apply_resources,
                commands::limits::clear_resources_override,
                commands::nodes::set_node_schedulable,
                commands::nodes::start_drain,
                commands::rollout::rollback_deployment,
                commands::secrets::copy_secret_value,
                commands::secrets::export_secret_env,
                commands::secrets::reveal_secret_value,
            ]))
            .build(mock_context(noop_assets()))
            .expect("app");
        let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        points_to(&seen);
        let expected = expected_in(&kubeconfig, "dev");
        let calls = AtomicUsize::new(0);
        let call = |command: &str| {
            let mut body = arguments(command, calls.fetch_add(1, Ordering::SeqCst));
            body["kubeconfigPath"] = json!(kubeconfig.to_str().expect("utf-8"));
            body["context"] = json!("dev");
            body["expected"] = serde_json::to_value(&expected).expect("json");
            let request = InvokeRequest {
                cmd: command.to_string(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().expect("url"),
                body: body.into(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            };
            tokio::task::block_in_place(|| get_ipc_response(&webview, request))
        };
        let refusal = json!({
            "kind": "another_server",
            "message": "dev now means another server in the kubeconfig. Nothing was done."
        });
        let bound = |kind| matches!(kind, Kind::Write | Kind::SecretRead);
        for (command, _) in COMMANDS.iter().filter(|(_, kind)| bound(*kind)) {
            // The one the user looked at: asked.
            points_to(&seen);
            // The system's save dialog comes before its first request.
            if *command != "export_secret_env" {
                if let Err(error) = call(command) {
                    assert_ne!(error["kind"], refusal["kind"], "{command}: {error}");
                }
                let asked = async {
                    while seen.requests().is_empty() {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                };
                tokio::time::timeout(Duration::from_secs(20), asked)
                    .await
                    .unwrap_or_else(|_| panic!("{command} asked its server for nothing"));
            }
            // The kubeconfig is edited, and the webview has not heard of it.
            points_to(&now);
            assert_eq!(call(command).err(), Some(refusal.clone()), "{command}");
            assert_eq!(now.requests(), Vec::<String>::new(), "{command}");
        }
    }

    /// #808: what is typed in a shell goes to the server it was started on, so
    /// that server's access counts, whatever the name means by then.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shell_follows_the_access_of_the_server_it_was_started_on() {
        let server = ApiServer::start().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let kubeconfig = dir.path().join("config");
        let text = format!(
            "contexts: [{{name: dev, context: {{cluster: c, user: u}}}}]\n\
             clusters: [{{name: c, cluster: {{server: '{}'}}}}]\n\
             users: [{{name: u, user: {{token: t}}}}]\n",
            server.url
        );
        std::fs::write(&kubeconfig, text).expect("kubeconfig");
        let app = mock_builder()
            .manage(ExecContexts::default())
            .manage(ExecState::default())
            .build(mock_context(noop_assets()))
            .expect("app");
        let expected = expected_in(&kubeconfig, "dev");
        commands::kubernetes::start_exec(
            app.handle().clone(),
            kubeconfig.to_string_lossy().into_owned(),
            "s1".to_string(),
            "logging".to_string(),
            "web-0".to_string(),
            None,
            "dev".to_string(),
            expected.clone(),
        )
        .await
        .expect("a shell");

        let exec = app.state::<ExecContexts>();
        let send = json!({ "sessionId": "s1", "data": "ls\n" });
        let access = ClusterAccessState::in_memory();
        let elsewhere = ClusterKey::new("dev", Some("https://other.example"), None);
        access.settings(std::slice::from_ref(&elsewhere));
        let send = || check("exec_send", Some(&send), &access, &exec);
        assert_eq!(send(), Ok(()));
        access.make_read_only(&elsewhere).expect("by hand");
        assert_eq!(send(), Ok(()), "not where the shell is");
        access
            .make_read_only(&ClusterKey::expected("dev", &expected))
            .expect("by hand");
        assert_eq!(send(), Err(Refusal::read_only("dev")));
    }
}
