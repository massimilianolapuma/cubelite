//! A proxy taken from the environment says how the app was started, not which
//! cluster a context means.
//!
//! One test in a binary of its own: it sets the process environment.

use cubelite_core::Reached;

#[tokio::test]
async fn the_proxy_of_the_environment_does_not_change_the_cluster() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config");
    let write = |more: &str| {
        let text = format!(
            "contexts: [{{name: c, context: {{cluster: c, user: u}}}}]\n\
             clusters: [{{name: c, cluster: {{server: 'https://api.example'{more}}}}}]\n\
             users: [{{name: u, user: {{token: t}}}}]\n"
        );
        std::fs::write(&path, text).expect("write kubeconfig");
    };
    let spec = path.to_string_lossy().into_owned();
    let now = || async { Reached::now(&spec, Some("c")).await.expect("kubeconfig") };

    for name in ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] {
        std::env::remove_var(name);
    }
    write("");
    let without = now().await;
    std::env::set_var("HTTPS_PROXY", "http://proxy.example:3128");
    assert!(without == now().await, "HTTPS_PROXY");
    std::env::set_var("NO_PROXY", "api.example");
    assert!(without == now().await, "NO_PROXY");
    // Nor does one in the file.
    write(", proxy-url: 'socks5://127.0.0.1:1080'");
    assert!(without == now().await, "proxy-url");
}
