//! A stub API server and stub proxies on loopback, for the proxy tests: what
//! a request, a watch, a log, a shell and a port-forward need, and a record
//! of what each proxy was asked and could read.

#![allow(dead_code)] // Each test binary uses a part of it.

use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cubelite_core::KubeClient;
use futures::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{rustls, TlsAcceptor};
use tokio_tungstenite::tungstenite::{handshake::derive_accept_key, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;

pub const TOKEN: &str = "s3cret-token";
/// A name no resolver knows: only a proxy can lead to it.
pub const HOST: &str = "api.cubelite.invalid";

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

/// TLS for the API server and the https proxy: one certificate, its own CA.
#[derive(Clone)]
pub struct Tls {
    acceptor: TlsAcceptor,
    pub pem: String,
}

impl Tls {
    pub fn new() -> Self {
        let names = [HOST.to_string(), "127.0.0.1".to_string()];
        let made = rcgen::generate_simple_self_signed(names).expect("certificate");
        let key = rustls::pki_types::PrivatePkcs8KeyDer::from(made.signing_key.serialize_der());
        #[allow(deprecated)] // As in the app (#761).
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![made.cert.der().clone()], key.into())
            .expect("server");
        Self {
            acceptor: TlsAcceptor::from(Arc::new(config)),
            pem: made.cert.pem(),
        }
    }
}

async fn accept(tls: Option<Tls>, socket: TcpStream) -> io::Result<Box<dyn Stream>> {
    Ok(match tls {
        None => Box::new(socket),
        Some(tls) => Box::new(tls.acceptor.accept(socket).await?),
    })
}

/// Reads up to the end of an HTTP head.
async fn head(socket: &mut (impl AsyncRead + Unpin)) -> io::Result<String> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await?);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

/// The API server: `/version`, one pod in a list and one in a watch, its log,
/// its shell (says "hello") and its ports (send back what they get). Every
/// request without the token is refused.
pub async fn api_server(tls: Option<Tls>) -> SocketAddr {
    Api::start(tls, 0).await.addr
}

/// The API server with a record of its requests.
pub struct Api {
    pub addr: SocketAddr,
    /// The head of each request.
    heads: Arc<Mutex<Vec<String>>>,
}

impl Api {
    /// It answers the first `busy` requests with a 503.
    pub async fn start(tls: Option<Tls>, busy: usize) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let heads = Arc::default();
        let api = Self { addr, heads };
        let heads = api.heads.clone();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(answer(tls.clone(), socket, heads.clone(), busy));
            }
        });
        api
    }

    /// The heads so far, which are then forgotten.
    pub fn take_heads(&self) -> Vec<String> {
        std::mem::take(&mut self.heads.lock().expect("heads"))
    }
}

async fn answer(
    tls: Option<Tls>,
    socket: TcpStream,
    heads: Arc<Mutex<Vec<String>>>,
    busy: usize,
) -> io::Result<()> {
    let mut socket = accept(tls, socket).await?;
    loop {
        let head = head(&mut socket).await?;
        let requests = {
            let mut heads = heads.lock().expect("heads");
            heads.push(head.clone());
            heads.len()
        };
        if requests <= busy {
            let refusal = "HTTP/1.1 503 X\r\ncontent-length: 0\r\n\r\n";
            socket.write_all(refusal.as_bytes()).await?;
            continue;
        }
        let path = head.split(' ').nth(1).unwrap_or_default().to_string();
        if !head.contains(&format!("Bearer {TOKEN}")) {
            let refusal = "HTTP/1.1 401 X\r\ncontent-length: 0\r\n\r\n";
            socket.write_all(refusal.as_bytes()).await?;
            continue;
        }
        if head.to_ascii_lowercase().contains("upgrade: websocket") {
            return websocket(socket, &head, &path).await;
        }
        let pod = |name: &str| {
            format!(
                r#"{{"kind":"Pod","apiVersion":"v1","metadata":{{"name":"{name}","namespace":"d","uid":"{name}","resourceVersion":"2"}},"spec":{{"containers":[]}}}}"#
            )
        };
        let (body, ends) = if path.starts_with("/version") {
            (r#"{"gitVersion":"v1.32.0"}"#.to_string(), true)
        } else if path.contains("/log") {
            ("2026-12-24T10:00:00Z a line\n".to_string(), true)
        } else if path.contains("watch=true") {
            let event = format!(r#"{{"type":"ADDED","object":{}}}"#, pod("watched"));
            (event + "\n", false)
        } else {
            let list = format!(
                r#"{{"kind":"PodList","apiVersion":"v1","metadata":{{"resourceVersion":"1"}},"items":[{}]}}"#,
                pod("listed")
            );
            (list, true)
        };
        let length = body.len();
        let framing = if ends {
            format!("content-length: {length}")
        } else {
            "transfer-encoding: chunked".to_string()
        };
        let head =
            format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n{framing}\r\n\r\n");
        socket.write_all(head.as_bytes()).await?;
        if ends {
            socket.write_all(body.as_bytes()).await?;
        } else {
            let chunk = format!("{length:x}\r\n{body}\r\n");
            socket.write_all(chunk.as_bytes()).await?;
            // The watch stays open until the client leaves.
            let _ = socket.read_u8().await;
        }
    }
}

async fn websocket(mut socket: Box<dyn Stream>, head: &str, path: &str) -> io::Result<()> {
    let key = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(": ")?;
            name.eq_ignore_ascii_case("sec-websocket-key")
                .then(|| value.trim())
        })
        .expect("key");
    let answer = format!(
        "HTTP/1.1 101 X\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\
         sec-websocket-protocol: v4.channel.k8s.io\r\nsec-websocket-accept: {}\r\n\r\n",
        derive_accept_key(key.as_bytes())
    );
    socket.write_all(answer.as_bytes()).await?;
    let mut ws = WebSocketStream::from_raw_socket(socket, Role::Server, None).await;
    let send = |bytes: Vec<u8>| Message::Binary(bytes.into());
    if path.contains("/exec") {
        let _ = ws.send(send(b"\x01hello\n".to_vec())).await;
        let _ = ws
            .send(send(b"\x03{\"status\":\"Success\"}".to_vec()))
            .await;
        let _ = ws.close(None).await;
        return Ok(());
    }
    for channel in [0, 1] {
        let port = 80u16.to_le_bytes();
        let _ = ws.send(send(vec![channel, port[0], port[1]])).await;
    }
    while let Some(Ok(message)) = ws.next().await {
        if message.is_binary() && message.len() > 1 {
            let _ = ws.send(message).await;
        }
    }
    Ok(())
}

#[derive(Clone)]
pub enum Kind {
    /// HTTP CONNECT, over TLS or not.
    Http(Option<Tls>),
    /// CONNECT is answered with this status.
    HttpRefusing(u16),
    /// SOCKS5; with user and password when true.
    Socks5(bool),
    /// SOCKS5, answered with this error.
    Socks5Refusing(u8),
}

/// Sends `bytes` one at a time, each in a packet of its own.
async fn trickle(socket: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> io::Result<()> {
    for byte in bytes {
        socket.write_all(&[*byte]).await?;
        socket.flush().await?;
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    Ok(())
}

/// A proxy that leads to `upstream` whatever it is asked for.
pub struct Proxy {
    pub addr: SocketAddr,
    /// Each target asked for, then the credentials given.
    asked: Arc<Mutex<Vec<String>>>,
    /// All the client sent through the tunnels.
    read: Arc<Mutex<Vec<u8>>>,
}

impl Proxy {
    pub async fn start(kind: Kind, upstream: SocketAddr) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let (asked, read) = (Arc::default(), Arc::default());
        let proxy = Self { addr, asked, read };
        let (asked, read) = (proxy.asked.clone(), proxy.read.clone());
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let (kind, asked, read) = (kind.clone(), asked.clone(), read.clone());
                tokio::spawn(async move {
                    let (client, target) = greet(kind, socket).await?;
                    asked.lock().expect("asked").push(target);
                    if let Some(client) = client {
                        relay(client, TcpStream::connect(upstream).await?, read).await?;
                    }
                    io::Result::Ok(())
                });
            }
        });
        proxy
    }

    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().expect("asked").clone()
    }

    /// What it could read of the traffic, as text.
    pub fn read(&self) -> String {
        String::from_utf8_lossy(&self.read.lock().expect("read")).into_owned()
    }
}

/// The client once its target is known (none when refused), and the target
/// with the credentials.
async fn greet(kind: Kind, socket: TcpStream) -> io::Result<(Option<Box<dyn Stream>>, String)> {
    match kind {
        Kind::Http(tls) => {
            let mut socket = accept(tls, socket).await?;
            let asked = connect(&mut socket, 200).await?;
            Ok((Some(socket), asked))
        }
        Kind::HttpRefusing(status) => {
            let mut socket = accept(None, socket).await?;
            Ok((None, connect(&mut socket, status).await?))
        }
        Kind::Socks5Refusing(error) => {
            let mut socket = socket;
            Ok((None, socks5(&mut socket, false, error).await?))
        }
        Kind::Socks5(auth) => {
            let mut socket = socket;
            let asked = socks5(&mut socket, auth, 0).await?;
            Ok((Some(Box::new(socket)), asked))
        }
    }
}

async fn connect(socket: &mut Box<dyn Stream>, status: u16) -> io::Result<String> {
    let head = head(socket).await?;
    let auth = head
        .lines()
        .find_map(|l| l.strip_prefix("Proxy-Authorization: "));
    let target = head.lines().next().unwrap_or_default();
    let target = target.trim_end_matches(" HTTP/1.1");
    let asked = match auth {
        Some(auth) => format!("{target} {auth}"),
        None => target.to_string(),
    };
    let answer = format!("HTTP/1.1 {status} X\r\n\r\n");
    trickle(socket, answer.as_bytes()).await?;
    Ok(asked)
}

async fn socks5(socket: &mut TcpStream, auth: bool, error: u8) -> io::Result<String> {
    async fn text(socket: &mut TcpStream) -> io::Result<String> {
        let mut bytes = vec![0; socket.read_u8().await?.into()];
        socket.read_exact(&mut bytes).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
    assert_eq!(socket.read_u8().await?, 5);
    let mut methods = vec![0; socket.read_u8().await?.into()];
    socket.read_exact(&mut methods).await?;
    let method = if auth { 2 } else { 0 };
    if !methods.contains(&method) {
        socket.write_all(&[5, 0xff]).await?;
        return Err(io::Error::other("no method"));
    }
    trickle(socket, &[5, method]).await?;
    let mut credentials = String::new();
    if auth {
        assert_eq!(socket.read_u8().await?, 1);
        let user = text(socket).await?;
        credentials = format!(" {user}:{}", text(socket).await?);
        trickle(socket, &[1, 0]).await?;
    }
    let mut request = [0; 4];
    socket.read_exact(&mut request).await?;
    let host = match request[3] {
        1 => std::net::Ipv4Addr::from(socket.read_u32().await?).to_string(),
        3 => text(socket).await?,
        4 => {
            let ip = std::net::Ipv6Addr::from(socket.read_u128().await?);
            format!("the address [{ip}]")
        }
        other => panic!("address type {other}"),
    };
    let port = socket.read_u16().await?;
    trickle(socket, &[5, error, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
    Ok(format!("{host}:{port}{credentials}"))
}

async fn relay(
    client: Box<dyn Stream>,
    server: TcpStream,
    read: Arc<Mutex<Vec<u8>>>,
) -> io::Result<()> {
    let (mut client_read, mut client_write) = tokio::io::split(client);
    let (mut server_read, mut server_write) = server.into_split();
    let up = async {
        let mut buf = [0; 4096];
        loop {
            let n = client_read.read(&mut buf).await?;
            if n == 0 {
                return server_write.shutdown().await;
            }
            read.lock().expect("read").extend_from_slice(&buf[..n]);
            server_write.write_all(&buf[..n]).await?;
        }
    };
    let down = tokio::io::copy(&mut server_read, &mut client_write);
    tokio::select! {
        r = up => r,
        r = down => r.map(|_| ()),
    }
}

/// A kubeconfig with one context, `ctx`, kept as long as this.
pub struct Kubeconfig {
    _dir: tempfile::TempDir,
    pub path: String,
}

impl Kubeconfig {
    pub fn new(server: &str, proxy_url: Option<&str>, tls: Option<&Tls>) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config");
        let mut cluster = serde_json::json!({ "server": server });
        if let Some(proxy_url) = proxy_url {
            cluster["proxy-url"] = proxy_url.into();
        }
        if let Some(tls) = tls {
            use base64::Engine;
            let ca = base64::engine::general_purpose::STANDARD.encode(&tls.pem);
            cluster["certificate-authority-data"] = ca.into();
        }
        let config = serde_json::json!({
            "apiVersion": "v1",
            "kind": "Config",
            "current-context": "ctx",
            "contexts": [{ "name": "ctx", "context": { "cluster": "c", "user": "u" } }],
            "clusters": [{ "name": "c", "cluster": cluster }],
            "users": [{ "name": "u", "user": { "token": TOKEN } }],
        });
        std::fs::write(&path, config.to_string()).expect("write kubeconfig");
        let path = path.to_string_lossy().into_owned();
        Self { _dir: dir, path }
    }

    /// Adds `more` to the cluster and to the user.
    pub fn with(self, cluster: serde_json::Value, user: serde_json::Value) -> Self {
        let text = std::fs::read_to_string(&self.path).expect("read kubeconfig");
        let mut config: serde_json::Value = serde_json::from_str(&text).expect("json");
        for (place, more) in [("/clusters/0/cluster", cluster), ("/users/0/user", user)] {
            let place = config.pointer_mut(place).and_then(|v| v.as_object_mut());
            let more = more.as_object().expect("object").clone();
            place.expect("object").extend(more);
        }
        std::fs::write(&self.path, config.to_string()).expect("write kubeconfig");
        self
    }

    pub async fn client(&self) -> Result<KubeClient, cubelite_core::KubeconfigError> {
        // The app installs it at the start.
        let _ = cubelite_core::integration::http_builder(false);
        KubeClient::new(&self.path, Some("ctx")).await
    }
}
