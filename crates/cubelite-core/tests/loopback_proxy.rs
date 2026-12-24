//! Requests to a loopback endpoint never go through an HTTP proxy: plain
//! http with credentials is accepted there because it stays on the host.
//!
//! One test in a binary of its own: it sets the process environment.

use std::sync::{Arc, Mutex};

use cubelite_core::elastic::{self, EsAuth, EsEndpoint, EsTarget};
use cubelite_core::prometheus::{self, PromAuth, PromEndpoint, PromTarget};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// A proxy that records the head of every request and answers 502.
async fn proxy() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("addr"));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut head = Vec::new();
            let mut buf = [0u8; 4096];
            while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                match socket.read(&mut buf).await {
                    Ok(n) if n > 0 => head.extend_from_slice(&buf[..n]),
                    _ => break,
                }
            }
            log.lock()
                .expect("log")
                .push(String::from_utf8_lossy(&head).into_owned());
            let _ = socket
                .write_all(b"HTTP/1.1 502 X\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
        }
    });
    (url, seen)
}

/// Port nothing listens on.
async fn closed_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    listener.local_addr().expect("addr").port()
}

fn es(url: &str) -> EsEndpoint {
    EsEndpoint {
        target: EsTarget::External { url: url.into() },
        index_pattern: "logs-*".into(),
        preset: Default::default(),
        kibana_url: None,
        kibana_service: None,
        skip_tls_verify: false,
        cluster_filter: None,
        shared: false,
    }
}

fn prom(url: &str) -> PromEndpoint {
    PromEndpoint {
        target: PromTarget::External { url: url.into() },
        cluster: None,
        grafana_url: None,
        grafana_datasource: None,
        grafana_service: None,
        skip_tls_verify: false,
        shared: false,
    }
}

/// The error of `info()` on Elasticsearch at `url`.
async fn es_error(url: &str, auth: EsAuth) -> String {
    let endpoint = es(url);
    let conn = elastic::transport::connect(None, &endpoint, &auth)
        .await
        .expect("connect");
    format!("{:?}", conn.info(&endpoint).await.expect_err("no server"))
}

/// The error of `info()` on Prometheus at `url`.
async fn prom_error(url: &str, auth: PromAuth) -> String {
    let endpoint = prom(url);
    let conn = prometheus::transport::connect(None, &endpoint, &auth)
        .await
        .expect("connect");
    format!("{:?}", conn.info(&endpoint).await.expect_err("no server"))
}

#[tokio::test]
async fn loopback_endpoints_never_use_the_proxy() {
    let (proxy_url, seen) = proxy().await;
    for name in ["NO_PROXY", "no_proxy", "http_proxy", "REQUEST_METHOD"] {
        std::env::remove_var(name);
    }
    std::env::set_var("HTTP_PROXY", &proxy_url);
    let requests = || std::mem::take(&mut *seen.lock().expect("log"));

    let port = closed_port().await;
    for host in ["127.0.0.1", "localhost", "LOCALHOST", "[::1]"] {
        let url = format!("http://{host}:{port}");
        let auth = EsAuth::ApiKey {
            key: "dummy".into(),
        };
        let error = es_error(&url, auth).await;
        assert_eq!(requests(), Vec::<String>::new(), "Elasticsearch at {url}");
        assert!(error.starts_with("Connect("), "{url}: {error}");

        let auth = PromAuth::Bearer {
            token: "dummy".into(),
        };
        let error = prom_error(&url, auth).await;
        assert_eq!(requests(), Vec::<String>::new(), "Prometheus at {url}");
        assert!(error.starts_with("Connect("), "{url}: {error}");
    }

    // Any other host keeps the proxy.
    es_error("http://es.example:9200", EsAuth::None).await;
    let sent = requests();
    assert!(
        sent.first()
            .is_some_and(|r| r.starts_with("GET http://es.example:9200/ ")),
        "{sent:?}"
    );
    prom_error("http://prom.example:9090", PromAuth::None).await;
    let sent = requests();
    assert!(
        sent.first()
            .is_some_and(|r| r.starts_with("GET http://prom.example:9090/")),
        "{sent:?}"
    );
}
