//! The proxy of the environment, for a context without a `proxy-url`: as
//! kubectl, and never for a cluster on this computer (#807).
//!
//! One test in a binary of its own: it sets the process environment.

mod stubs;

use stubs::{api_server, Kind, Kubeconfig, Proxy, Tls, HOST};

#[tokio::test]
async fn the_proxy_of_the_environment_is_used_as_kubectl_does() {
    for name in ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"] {
        std::env::remove_var(name);
        std::env::remove_var(name.to_lowercase());
    }
    let tls = Tls::new();
    let api = api_server(Some(tls.clone())).await;
    let proxy = Proxy::start(Kind::Http(None), api).await;
    let own = Proxy::start(Kind::Socks5(false), api).await;
    let remote = Kubeconfig::new(&format!("https://{HOST}:6443"), None, Some(&tls));
    let local = Kubeconfig::new(&format!("https://{api}"), None, Some(&tls));
    let own_url = format!("socks5://{}", own.addr);
    let both = Kubeconfig::new(&format!("https://{HOST}:6443"), Some(&own_url), Some(&tls));
    let version = |file| async move {
        let file: &Kubeconfig = file;
        let client = file.client().await.expect("client");
        client.server_version().await.map_err(|e| e.to_string())
    };

    // No scheme: http, as kubectl reads it.
    std::env::set_var("HTTPS_PROXY", proxy.addr.to_string());
    assert_eq!(version(&remote).await, Ok("v1.32.0".into()));
    assert_eq!(proxy.asked(), [format!("CONNECT {HOST}:6443")]);
    assert_eq!(version(&local).await, Ok("v1.32.0".into()), "local");
    assert_eq!(proxy.asked().len(), 1, "a local cluster went to the proxy");

    // The proxy-url wins, and NO_PROXY says nothing of it.
    std::env::set_var("no_proxy", "example.com,.cubelite.invalid:6443");
    assert_eq!(version(&both).await, Ok("v1.32.0".into()), "proxy-url");
    assert_eq!(own.asked(), [format!("{HOST}:6443")]);
    let direct = version(&remote).await.expect_err("no such host");
    assert!(!direct.contains("proxy"), "{direct}");
    assert_eq!(proxy.asked().len(), 1, "NO_PROXY");

    // One that cannot be used is named; a local cluster does not need it.
    std::env::remove_var("no_proxy");
    std::env::set_var("HTTPS_PROXY", "socks4://me:s3cret@proxy");
    let error = remote.client().await.err().expect("refused").to_string();
    assert!(error.contains("'ctx'") && error.contains("HTTPS_PROXY"));
    assert!(!error.contains("s3cret") && !error.contains("me:"));
    assert_eq!(version(&local).await, Ok("v1.32.0".into()), "local");
}
