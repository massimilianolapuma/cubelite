//! A proxy says how a cluster is reached, not which one it is: another one
//! in the kubeconfig ends the open connections, as the same address can be
//! another cluster behind it, and asks for no credentials again.
//!
//! One test in a binary of its own: it sets the process environment.

use cubelite_core::Reached;

#[tokio::test]
async fn a_proxy_counts_for_the_way_to_a_cluster_not_for_the_cluster() {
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
    let direct = now().await;
    assert!(direct == now().await);
    let mut ways = vec![direct.clone()];
    let mut other_way = |way: Reached, what: &str| {
        assert!(!ways.contains(&way), "{what}: the same way");
        assert_eq!(way.identity(), direct.identity(), "{what}");
        ways.push(way);
    };

    std::env::set_var("HTTPS_PROXY", "http://proxy.example:3128");
    other_way(now().await, "HTTPS_PROXY");
    std::env::set_var("NO_PROXY", "api.example");
    assert!(direct == now().await, "NO_PROXY");
    for url in [
        "http://127.0.0.1:1080",
        "socks5://127.0.0.1:1080",
        "socks5://127.0.0.1:1081",
        "socks5://me:one@127.0.0.1:1081",
        "socks5://me:two@127.0.0.1:1081",
    ] {
        write(&format!(", proxy-url: '{url}'"));
        other_way(now().await, url);
        assert!(now().await == now().await, "{url}");
    }
}
