mod cache;
pub mod cluster_access;
pub mod configmaps;
pub mod elastic;
pub mod integrations;
pub mod kubeconfig_watch;
pub mod kubernetes;
pub mod limits;
pub mod log_window;
pub mod nodes;
pub mod prometheus;
pub mod prometheus_cluster;
pub mod rollout;
pub mod secrets;
#[cfg(test)]
mod test_cluster;
#[cfg(test)]
mod ts_parity;
mod vault;
mod web_ui;
pub mod write_guard;

/// The label of the app's main window; the log pop-outs are `logs-…`.
const MAIN_WINDOW: &str = "main";

/// What a log pop-out's label starts with; the rest is its pod (`shop/api-0`).
const POPOUT_PREFIX: &str = "logs-";

/// Whether a command's caller is the main window. The write guard already
/// refuses to a log pop-out every command it does not use; the commands that
/// read one value of a Secret or a ConfigMap check it again themselves.
pub(crate) fn is_main_window(label: &str) -> bool {
    label == MAIN_WINDOW
}

/// Whether `label` is a log pop-out's.
pub(crate) fn is_log_popout(label: &str) -> bool {
    label.starts_with(POPOUT_PREFIX)
}
