pub mod clipboard;
pub mod commands;
pub mod env;
mod navigation;

use tauri::Manager;

use clipboard::{ClearAtExit, ClipboardState, EXIT_WAIT};
use commands::cluster_access::{
    cluster_settings, create_config_dir, make_cluster_read_only, make_cluster_writable, run_ticker,
    set_cluster_access_preferences, set_cluster_environment, set_environment_variants,
    ClusterAccessState,
};
use commands::configmaps::{copy_configmap_value, read_configmap_value};
use commands::elastic::{
    elastic_auth_method, elastic_close_cursor, elastic_detect, elastic_disconnect,
    elastic_save_auth, elastic_search, elastic_test, elastic_use_eck_credentials,
    kibana_discover_url, kibana_port_forward, open_kibana_discover, open_kibana_home,
    open_kibana_workload, ElasticState,
};
use commands::integrations::integrations_detect;
use commands::kubeconfig_watch::{unwatch_kubeconfig, watch_kubeconfig, KubeconfigWatchState};
use commands::kubernetes::{
    apply_resource_yaml, cluster_capacity, delete_pod, discover_resource_kinds, exec_send,
    export_log, get_current_context, get_dynamic_resource_yaml, get_pod_containers,
    get_resource_yaml, kubeconfig_sources, list_configmaps, list_contexts, list_cronjobs,
    list_daemonsets, list_deployments, list_events, list_helm_releases, list_ingresses, list_jobs,
    list_namespaces, list_nodes, list_pod_metrics, list_pods, list_pvcs, list_resource_table,
    list_secrets, list_services, list_statefulsets, probe_cluster, restart_deployment,
    scale_deployment, set_context, start_exec, start_port_forward, stop_exec, stop_logs,
    stop_port_forward, stream_logs, stream_pod_log, unwatch_resources, watch_resources, ExecState,
    LogState, PortForwardState, WatchState,
};
use commands::limits::{
    apply_resources, clear_resources_override, evaluate_resources, resource_facts,
};
use commands::nodes::{
    drain_plan, list_drains, set_node_schedulable, start_drain, stop_drain, DrainState,
};
use commands::prometheus::{
    grafana_port_forward, open_grafana_explore, open_grafana_home, open_grafana_workload,
    prometheus_auth_method, prometheus_detect, prometheus_disconnect, prometheus_metrics,
    prometheus_save_auth, prometheus_sparklines, prometheus_test, PrometheusState,
};
use commands::prometheus_cluster::{
    prometheus_alert_expr, prometheus_alerts, prometheus_cluster_usage, prometheus_node_metrics,
};
use commands::rollout::{compare_revisions, deployment_history, rollback_deployment};
use commands::secrets::{copy_secret_value, export_secret_env, reveal_secret_value};
use commands::write_guard::{self, ExecContexts};

/// The cluster settings (#662), read from the app config directory. Without
/// one they are kept in memory only, never a reason not to start.
fn cluster_access_state(config_dir: tauri::Result<std::path::PathBuf>) -> ClusterAccessState {
    let dir = match config_dir {
        Ok(dir) => dir,
        Err(e) => {
            eprintln!("cluster settings: no app config directory ({e}); kept in memory");
            return ClusterAccessState::in_memory();
        }
    };
    if let Err(e) = create_config_dir(&dir) {
        eprintln!(
            "cluster settings: cannot create {} ({e}); kept in memory",
            dir.display()
        );
        return ClusterAccessState::in_memory();
    }
    // An unreadable file is set aside and logged by `load`; the webview is
    // told with its first answer.
    let (state, _) = ClusterAccessState::load(dir.join(commands::cluster_access::FILE_NAME));
    state
}

/// The app's configuration, its assets and what each window may do
/// (`capabilities/`), as built in.
fn context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

/// Entry point for the Tauri application.
pub fn run() {
    // Must run before anything can spawn kubeconfig exec plugins.
    env::fix_path();
    env::import_kubeconfig();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(navigation::stay_in_app())
        .manage(WatchState::default())
        .manage(KubeconfigWatchState::default())
        .manage(LogState::default())
        .manage(PortForwardState::default())
        .manage(ExecState::default())
        .manage(ExecContexts::default())
        .manage(DrainState::default())
        .manage(ElasticState::default())
        .manage(PrometheusState::default())
        .manage(ClipboardState::default())
        .setup(|app| {
            // The updater's Windows install path ends with its own
            // process::exit after cleanup_before_exit, which drops the app's
            // resources but sends no exit event: the drop runs the clear.
            let clipboard = app.state::<ClipboardState>().inner().clone();
            app.resources_table().add(ClearAtExit(clipboard));
            app.manage(cluster_access_state(app.path().app_config_dir()));
            // Ends timed unlocks and follows other instances' changes (#662).
            tauri::async_runtime::spawn(run_ticker(app.handle().clone()));
            Ok(())
        })
        // Every command is classified in write_guard::COMMANDS; a write to a
        // read-only cluster is refused before it runs (#662).
        .invoke_handler(write_guard::guarded(tauri::generate_handler![
            elastic_detect,
            integrations_detect,
            kibana_port_forward,
            prometheus_detect,
            prometheus_test,
            prometheus_metrics,
            prometheus_sparklines,
            prometheus_cluster_usage,
            prometheus_node_metrics,
            prometheus_alerts,
            prometheus_alert_expr,
            prometheus_save_auth,
            prometheus_auth_method,
            prometheus_disconnect,
            grafana_port_forward,
            open_grafana_explore,
            open_grafana_workload,
            open_grafana_home,
            elastic_test,
            elastic_search,
            elastic_close_cursor,
            elastic_save_auth,
            elastic_auth_method,
            elastic_use_eck_credentials,
            elastic_disconnect,
            kibana_discover_url,
            open_kibana_discover,
            open_kibana_workload,
            open_kibana_home,
            list_pods,
            list_namespaces,
            list_deployments,
            list_services,
            list_ingresses,
            list_configmaps,
            read_configmap_value,
            copy_configmap_value,
            list_secrets,
            reveal_secret_value,
            copy_secret_value,
            export_secret_env,
            list_events,
            list_helm_releases,
            list_pod_metrics,
            cluster_capacity,
            probe_cluster,
            list_jobs,
            list_cronjobs,
            list_statefulsets,
            list_daemonsets,
            list_nodes,
            list_pvcs,
            get_resource_yaml,
            discover_resource_kinds,
            list_resource_table,
            get_dynamic_resource_yaml,
            apply_resource_yaml,
            resource_facts,
            evaluate_resources,
            apply_resources,
            clear_resources_override,
            deployment_history,
            compare_revisions,
            rollback_deployment,
            set_node_schedulable,
            drain_plan,
            start_drain,
            stop_drain,
            list_drains,
            start_exec,
            exec_send,
            stop_exec,
            watch_resources,
            unwatch_resources,
            watch_kubeconfig,
            unwatch_kubeconfig,
            stream_logs,
            stream_pod_log,
            get_pod_containers,
            stop_logs,
            delete_pod,
            restart_deployment,
            scale_deployment,
            list_contexts,
            kubeconfig_sources,
            get_current_context,
            set_context,
            start_port_forward,
            stop_port_forward,
            export_log,
            cluster_settings,
            set_cluster_environment,
            set_environment_variants,
            make_cluster_writable,
            make_cluster_read_only,
            set_cluster_access_preferences,
        ]))
        .build(context());
    match app {
        Ok(app) => app.run(|handle, event| {
            // Every exit the app is told about, the restart after an update
            // included: a pending clipboard clear runs now, on its condition
            // (#661). A crash or a kill is not covered.
            if let tauri::RunEvent::Exit = event {
                handle
                    .state::<ClipboardState>()
                    .clear_pending_now(EXIT_WAIT);
            }
        }),
        Err(e) => {
            eprintln!("error while running tauri application: {e}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod capability_tests {
    use serde_json::{json, Value};
    use tauri::ipc::CallbackFn;
    use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{App, Manager, WebviewWindowBuilder};

    /// Whether the capabilities let the window `label` call the plugin command
    /// `cmd`. The mock app has the real capabilities; the plugins that are not
    /// registered in it answer "not found" to a call that was let through.
    fn allowed(app: &App<MockRuntime>, label: &str, cmd: &str) -> bool {
        let webview = app.get_webview_window(label).unwrap_or_else(|| {
            WebviewWindowBuilder::new(app, label, Default::default())
                .build()
                .expect("webview")
        });
        let answer = get_ipc_response(
            &webview,
            InvokeRequest {
                cmd: cmd.to_string(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .expect("url"),
                body: json!({}).into(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        );
        match answer {
            Err(Value::String(e)) => !e.contains("not allowed"),
            _ => true,
        }
    }

    fn app() -> App<MockRuntime> {
        let mut context = super::context::<MockRuntime>();
        // The test opens the windows itself.
        context.config_mut().app.windows.clear();
        mock_builder().build(context).expect("app")
    }

    #[test]
    fn a_log_pop_out_listens_emits_and_closes_itself_and_nothing_else() {
        let app = app();
        let popout = |cmd: &str| allowed(&app, "logs-shop/api-0", cmd);
        for cmd in [
            "plugin:event|listen",
            "plugin:event|unlisten",
            "plugin:event|emit",
            "plugin:window|destroy",
        ] {
            assert!(popout(cmd), "{cmd}");
        }
        for cmd in [
            "plugin:updater|check",
            "plugin:updater|download_and_install",
            "plugin:process|restart",
            "plugin:process|exit",
            "plugin:webview|create_webview_window",
            "plugin:webview|create_webview",
            "plugin:dialog|open",
            "plugin:event|emit_to",
            "plugin:window|set_focus",
            "plugin:app|version",
        ] {
            assert!(!popout(cmd), "{cmd}");
        }
    }

    #[test]
    fn the_main_window_keeps_what_it_uses_and_an_unknown_window_has_nothing() {
        let app = app();
        for cmd in [
            "plugin:event|listen",
            "plugin:event|emit_to",
            "plugin:window|set_focus",
            "plugin:updater|check",
            "plugin:process|restart",
            "plugin:webview|create_webview_window",
            "plugin:dialog|open",
            "plugin:app|version",
        ] {
            assert!(allowed(&app, "main", cmd), "{cmd}");
            assert!(!allowed(&app, "other", cmd), "{cmd}");
        }
    }
}
