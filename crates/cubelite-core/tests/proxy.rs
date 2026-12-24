//! A cluster behind the proxy its kubeconfig names (`proxy-url`, #807).

mod stubs;

use std::time::Duration;

use cubelite_core::exec::{start_exec, ExecChannel, ExecLine};
use cubelite_core::logs::stream_pod_logs;
use cubelite_core::portforward::forward_pod_port;
use cubelite_core::{KubeClient, ResourceInfo, ResourceType, ResourceWatcher, WatchEvent};
use futures::StreamExt;
use stubs::{api_server, Kind, Kubeconfig, Proxy, Tls, HOST, TOKEN};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Everything the app does with a cluster: requests, a watch, a log, a shell
/// and a port-forward.
async fn use_cluster(client: &KubeClient) {
    assert_eq!(client.server_version().await.expect("version"), "v1.32.0");
    let pods = client.list_pods(Some("d")).await.expect("pods");
    assert_eq!(pods[0].name, "listed");

    let mut watch =
        ResourceWatcher::new(client.client()).watch_resources(Some("d"), ResourceType::Pod);
    for expected in ["listed", "watched"] {
        match watch.next().await {
            Some(WatchEvent::Applied(ResourceInfo::Pod(pod))) => assert_eq!(pod.name, expected),
            other => panic!("{expected}: {other:?}"),
        }
    }

    let line = stream_pod_logs(client.client(), "d".into(), "p".into(), 10)
        .next()
        .await;
    assert!(format!("{line:?}").contains("a line"), "{line:?}");

    let mut shell = start_exec(client.client(), "d", "p", None, vec!["sh".into()])
        .await
        .expect("shell");
    let hello = ExecLine {
        channel: ExecChannel::Stdout,
        text: "hello".into(),
    };
    assert_eq!(shell.output.recv().await, Some(hello));

    let (port, forward) = forward_pod_port(client.client(), "d".into(), "p".into(), 0, 80)
        .await
        .expect("forward");
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    socket.write_all(b"ping").await.expect("write");
    let mut echo = [0; 4];
    socket.read_exact(&mut echo).await.expect("read");
    assert_eq!(&echo, b"ping");
    forward.abort();
}

/// Uses the cluster `https://HOST:6443` through a proxy; what the proxy was
/// asked. The proxy never sees the token.
async fn through(kind: Kind, tls: &Tls, proxy_url: impl Fn(u16) -> String) -> Vec<String> {
    let api = api_server(Some(tls.clone())).await;
    let proxy = Proxy::start(kind, api).await;
    let url = proxy_url(proxy.addr.port());
    let file = Kubeconfig::new(&format!("https://{HOST}:6443"), Some(&url), Some(tls));
    let client = file.client().await.expect("client");
    tokio::time::timeout(Duration::from_secs(20), use_cluster(&client))
        .await
        .expect("in time");
    assert!(!proxy.read().is_empty() && !proxy.read().contains(TOKEN));
    let mut asked = proxy.asked();
    asked.dedup();
    asked
}

#[tokio::test]
async fn an_http_proxy_leads_to_the_cluster() {
    let tls = Tls::new();
    let asked = through(Kind::Http(None), &tls, |p| format!("http://127.0.0.1:{p}")).await;
    assert_eq!(asked, [format!("CONNECT {HOST}:6443")]);
}

#[tokio::test]
async fn an_http_proxy_gets_its_user_and_password_decoded() {
    let tls = Tls::new();
    let asked = through(Kind::Http(None), &tls, |p| {
        format!("http://me%40corp:p%3Aw%2F1@127.0.0.1:{p}")
    })
    .await;
    // me@corp:p:w/1
    let auth = "Basic bWVAY29ycDpwOncvMQ==";
    assert_eq!(asked, [format!("CONNECT {HOST}:6443 {auth}")]);
}

#[tokio::test]
async fn an_https_proxy_leads_to_the_cluster() {
    let tls = Tls::new();
    let asked = through(Kind::Http(Some(tls.clone())), &tls, |p| {
        format!("https://127.0.0.1:{p}")
    })
    .await;
    assert_eq!(asked, [format!("CONNECT {HOST}:6443")]);
}

#[tokio::test]
async fn a_socks5_proxy_leads_to_the_cluster_and_resolves_its_name() {
    for scheme in ["socks5", "socks5h"] {
        let tls = Tls::new();
        let asked = through(Kind::Socks5(false), &tls, |p| {
            format!("{scheme}://127.0.0.1:{p}")
        })
        .await;
        assert_eq!(asked, [format!("{HOST}:6443")], "{scheme}");
    }
}

#[tokio::test]
async fn a_socks5_proxy_gets_its_user_and_password_decoded() {
    let tls = Tls::new();
    let asked = through(Kind::Socks5(true), &tls, |p| {
        format!("socks5://me%40corp:p%3Aw%2F1@127.0.0.1:{p}")
    })
    .await;
    assert_eq!(asked, [format!("{HOST}:6443 me@corp:p:w/1")]);
}

/// Plain http: the tunnel hides nothing from the proxy.
#[tokio::test]
async fn an_http_api_server_is_reached_on_its_own_port() {
    let api = api_server(None).await;
    for (kind, scheme, asked) in [
        (Kind::Http(None), "http", format!("CONNECT {HOST}:80")),
        (Kind::Socks5(false), "socks5", format!("{HOST}:80")),
    ] {
        let proxy = Proxy::start(kind, api).await;
        let url = format!("{scheme}://{}", proxy.addr);
        let file = Kubeconfig::new(&format!("http://{HOST}"), Some(&url), None);
        let client = file.client().await.expect("client");
        client.server_version().await.expect("version");
        assert_eq!(proxy.asked(), [asked]);
        assert!(proxy.read().contains(TOKEN));
    }
}

/// `ssh -D` to a bastion: the API server is on the loopback of the bastion.
#[tokio::test]
async fn a_loopback_api_server_is_reached_through_its_proxy_url() {
    let tls = Tls::new();
    let api = api_server(Some(tls.clone())).await;
    let proxy = Proxy::start(Kind::Socks5(false), api).await;
    let url = format!("socks5://{}", proxy.addr);
    let file = Kubeconfig::new("https://127.0.0.1:1", Some(&url), Some(&tls));
    let client = file.client().await.expect("client");
    client.server_version().await.expect("version");
    assert_eq!(proxy.asked(), ["127.0.0.1:1"]);
}

#[tokio::test]
async fn a_proxy_that_refuses_is_named_without_its_password() {
    let api = api_server(None).await;
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.local_addr().expect("addr")
    };
    let refusing = |status| Proxy::start(Kind::HttpRefusing(status), api);
    let (asks, denies) = (refusing(407).await, refusing(403).await);
    let socks = Proxy::start(Kind::Socks5(true), api).await;
    for (scheme, addr, user, problem) in [
        (
            "http",
            asks.addr,
            "mallory:s3cret@",
            "proxy authorization required",
        ),
        ("http", denies.addr, "mallory:s3cret@", "unsuccessful"),
        ("http", closed, "mallory:s3cret@", "failed to create"),
        ("socks5", closed, "mallory:s3cret@", "failed to create"),
        ("socks5", socks.addr, "", "refused the way to sign in"),
    ] {
        let url = format!("{scheme}://{user}{addr}");
        let file = Kubeconfig::new(&format!("https://{HOST}"), Some(&url), None);
        let client = file.client().await.expect("client");
        let error = client.server_version().await.expect_err("refused");
        let error = error.to_string();
        for part in ["'ctx'", &format!("{scheme}://{addr}"), problem] {
            assert!(error.contains(part), "{part}: {error}");
        }
        assert!(
            !error.contains("s3cret") && !error.contains("mallory"),
            "{error}"
        );
    }
}

#[tokio::test]
async fn a_proxy_url_that_cannot_be_used_says_why_without_its_password() {
    for (url, problem) in [
        (
            "socks4://mallory:s3cret@proxy:1080",
            "socks4:// is not supported",
        ),
        ("mallory:s3cret@proxy:3128", "no scheme"),
        ("proxy:3128", "no scheme"),
        ("mallory:s3cret@x://proxy", "no scheme"),
        ("http://mallory:s3cret@proxy:port", "port"),
        ("http://mallory:s3cret@", "host"),
        ("socks5://mallory:s3cret@", "host"),
        ("http://mallory:12/s3cret@proxy:3128", "percent-encoded"),
        ("socks5://mallory:12#s3cret@proxy:3128", "percent-encoded"),
        ("http://s3cret%ff@proxy:3128", "UTF-8"),
        (
            &format!("socks5://mallory:s3cret{}@proxy", "x".repeat(250)),
            "255",
        ),
    ] {
        let file = Kubeconfig::new(&format!("https://{HOST}"), Some(url), None);
        let error = file.client().await.err().expect(url).to_string();
        for part in ["'ctx'", "proxy-url", problem] {
            assert!(error.contains(part), "{url}: {error}");
        }
        assert!(
            !error.contains("s3cret") && !error.contains("mallory"),
            "{error}"
        );
    }
}

/// The reader of YAML quotes the lines around what it could not read.
#[tokio::test]
async fn a_kubeconfig_that_cannot_be_read_does_not_show_its_lines() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config");
    let url = "http://mallory:s3cret@proxy: 80";
    let text = format!("clusters:\n- name: c\n  cluster:\n    proxy-url: {url}\n");
    std::fs::write(&path, text).expect("write kubeconfig");
    let error = KubeClient::new(&path.to_string_lossy(), Some("c")).await;
    let error = error.err().expect("not YAML").to_string();
    assert!(error.contains("line 4 column"), "{error}");
    assert!(
        !error.contains("s3cret") && !error.contains("mallory"),
        "{error}"
    );
}

/// A proxy that takes the connection and says nothing: the probe's three
/// seconds count for it too.
#[tokio::test]
async fn a_silent_proxy_does_not_hold_a_probe() {
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let url = format!("http://{}", silent.local_addr().expect("addr"));
    let file = Kubeconfig::new(&format!("https://{HOST}"), Some(&url), None);
    file.client().await.expect("client");
    let probe = KubeClient::new_probe(&file.path, Some("ctx"))
        .await
        .expect("client");
    let version = tokio::time::timeout(Duration::from_secs(10), probe.server_version());
    let error = version.await.expect("in time").expect_err("no answer");
    assert!(error.to_string().contains("through the proxy"), "{error}");
}
