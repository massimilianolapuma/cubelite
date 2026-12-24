//! A stub API server on loopback, kubeconfig files that point to it, and an
//! OS keychain that lives in memory: what the integration commands need to
//! run without a cluster, `~/.kube` or the real keychain.

use std::any::Any;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Once};

use keyring::credential::{Credential, CredentialApi, CredentialBuilderApi};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::{rustls, TlsAcceptor};

/// A connection, with TLS or without.
trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

/// Two self-signed certificates (no private key was kept).
pub(crate) const CA_A: &str = "-----BEGIN CERTIFICATE-----
MIICCTCCAa4CCQCNaKaLGcYcADAKBggqhkjOPQQDAjARMQ8wDQYDVQQDDAZ0ZXN0
LWEwIBcNMjYxMjIzMjAwMDU4WhgPMjEyNjExMjkyMDAwNThaMBExDzANBgNVBAMM
BnRlc3QtYTCCAUswggEDBgcqhkjOPQIBMIH3AgEBMCwGByqGSM49AQECIQD/////
AAAAAQAAAAAAAAAAAAAAAP///////////////zBbBCD/////AAAAAQAAAAAAAAAA
AAAAAP///////////////AQgWsY12Ko6k+ez671VdpiGvGUdBrDMU7D2O848PifS
YEsDFQDEnTYIhucEk2pmeOETnSa3gZ9+kARBBGsX0fLhLEJH+Lzm5WOkQPJ3A32B
LeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfUCIQD/
////AAAAAP//////////vOb6racXnoTzucrC/GMlUQIBAQNCAAS/pWdcSKaXQ14c
feKC82EgmyD/UP5rpA2pH/6ICGen4Er5P04MG5GCt7bm7pNjCr9ekR4koDHZ32z+
NA/N3wV1MAoGCCqGSM49BAMCA0kAMEYCIQDrS5futqzDRgqv+UWSOi5brspuKlga
NviDxfkmUxwQXwIhAKJnmn82NVEUWcSwdMFNoz3DsIfCr5vZnKtUXUrbZkRv
-----END CERTIFICATE-----
";
pub(crate) const CA_B: &str = "-----BEGIN CERTIFICATE-----
MIICCTCCAa4CCQD/K3FQVUvqNDAKBggqhkjOPQQDAjARMQ8wDQYDVQQDDAZ0ZXN0
LWIwIBcNMjYxMjIzMjAwMDU4WhgPMjEyNjExMjkyMDAwNThaMBExDzANBgNVBAMM
BnRlc3QtYjCCAUswggEDBgcqhkjOPQIBMIH3AgEBMCwGByqGSM49AQECIQD/////
AAAAAQAAAAAAAAAAAAAAAP///////////////zBbBCD/////AAAAAQAAAAAAAAAA
AAAAAP///////////////AQgWsY12Ko6k+ez671VdpiGvGUdBrDMU7D2O848PifS
YEsDFQDEnTYIhucEk2pmeOETnSa3gZ9+kARBBGsX0fLhLEJH+Lzm5WOkQPJ3A32B
LeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfUCIQD/
////AAAAAP//////////vOb6racXnoTzucrC/GMlUQIBAQNCAARSa9gAtcvt1sX/
Ghvgub81v7hfKGsRuKXVramdHqBpzFT34svoIoXC5ZZljospvnB0YKmHZw6quJs/
vx0jSKBrMAoGCCqGSM49BAMCA0kAMEYCIQDTp8+hpIAotBCpqebBGxUFS+H7gKst
CjnUjabmjgRKcgIhALdZ06Hhf3NOlS1IOdiv5qwnS64RSrHDbThDzwsDA5C5
-----END CERTIFICATE-----
";

/// An API server with one service, `logging/web` on port 80, and its ready
/// pod. Every service proxy request is answered as an old Prometheus would.
/// It runs until its test ends.
///
/// It speaks plain http, so it is not verified: it is told by the UID of its
/// `kube-system` namespace (its URL, unless the test sets one).
pub(crate) struct ApiServer {
    pub url: String,
    uid: Arc<Mutex<Option<String>>>,
    requests: Arc<Mutex<Vec<String>>>,
    hangs: Arc<AtomicBool>,
}

impl ApiServer {
    pub(crate) async fn start() -> Self {
        Self::serve(None).await
    }

    /// One that proves who it is, and its CA as PEM: a verified cluster.
    pub(crate) async fn start_tls() -> (Self, String) {
        let names = ["127.0.0.1".to_string(), "::ffff:127.0.0.1".to_string()];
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
        let server = Self::serve(Some(TlsAcceptor::from(Arc::new(config)))).await;
        (server, made.cert.pem())
    }

    /// Its URL in a spelling of loopback that no kubeconfig has: it counts as
    /// a remote one.
    pub(crate) fn remote_url(&self) -> String {
        self.url.replace("127.0.0.1", "[::ffff:127.0.0.1]")
    }

    async fn serve(tls: Option<TlsAcceptor>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let scheme = if tls.is_some() { "https" } else { "http" };
        let url = format!("{scheme}://{}", listener.local_addr().expect("addr"));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        let uid = Arc::new(Mutex::new(Some(url.clone())));
        let served = uid.clone();
        let hangs = Arc::new(AtomicBool::new(false));
        let silent = hangs.clone();
        // Accepted and never answered; closed when the test ends.
        let mut held = Vec::new();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let mut socket: Box<dyn Stream> = match &tls {
                    None => Box::new(socket),
                    Some(tls) => match tls.accept(socket).await {
                        Ok(socket) => Box::new(socket),
                        Err(_) => continue,
                    },
                };
                let mut head = Vec::new();
                let mut buf = [0u8; 4096];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buf).await {
                        Ok(n) if n > 0 => head.extend_from_slice(&buf[..n]),
                        _ => break,
                    }
                    // A TLS hello: refused, as this speaks none.
                    if head.first() == Some(&0x16) {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let line = head.lines().next().unwrap_or_default().to_string();
                let path = line.split(' ').nth(1).unwrap_or_default().to_string();
                log.lock().expect("log").push(path.clone());
                if silent.load(Ordering::SeqCst) {
                    held.push(socket);
                    continue;
                }
                if let Some(reply) = shell_answer(&head) {
                    // Open, and silent, until the test ends.
                    let _ = socket.write_all(reply.as_bytes()).await;
                    held.push(socket);
                    continue;
                }
                let uid = served.lock().expect("uid").clone();
                let (status, body) = answer(&path, uid);
                let body = body.to_string();
                let reply = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        Self {
            url,
            uid,
            requests,
            hangs,
        }
    }

    /// From now on connections are accepted and never answered.
    pub(crate) fn hang(&self) {
        self.hangs.store(true, Ordering::SeqCst);
    }

    /// Another cluster takes the address; `None` refuses to tell (a 403).
    pub(crate) fn set_uid(&self, uid: Option<&str>) {
        *self.uid.lock().expect("uid") = uid.map(str::to_string);
    }

    /// The paths asked since the last call.
    pub(crate) fn requests(&self) -> Vec<String> {
        std::mem::take(&mut *self.requests.lock().expect("log"))
    }
}

/// The answer to a request that opens a shell: a WebSocket, as an API server
/// makes one. `None` for any other request.
fn shell_answer(head: &str) -> Option<String> {
    use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
    let header = |name: &str| {
        head.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    };
    let accept = derive_accept_key(header("sec-websocket-key")?.as_bytes());
    let protocol = header("sec-websocket-protocol")?.split(',').next()?;
    Some(format!(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\
         sec-websocket-accept: {accept}\r\nsec-websocket-protocol: {protocol}\r\n\r\n"
    ))
}

fn answer(path: &str, uid: Option<String>) -> (u16, serde_json::Value) {
    let pod = json!({
        "apiVersion": "v1", "kind": "Pod",
        "metadata": { "name": "web-0", "namespace": "logging" },
        "spec": { "containers": [{ "name": "web" }] },
        "status": { "phase": "Running", "conditions": [{ "type": "Ready", "status": "True" }] }
    });
    let path = path.split('?').next().unwrap_or_default();
    if path.contains("/proxy/") {
        return (
            200,
            json!({ "status": "success", "data": { "resultType": "vector", "result": [] } }),
        );
    }
    let refusal = |code: u16, reason: &str| {
        let message = format!("{path} {reason}");
        (
            code,
            json!({ "apiVersion": "v1", "kind": "Status", "status": "Failure", "code": code,
                    "reason": reason, "message": message }),
        )
    };
    match path {
        "/api/v1/namespaces/kube-system" => match uid {
            Some(uid) => (
                200,
                json!({ "apiVersion": "v1", "kind": "Namespace",
                        "metadata": { "name": "kube-system", "uid": uid } }),
            ),
            None => refusal(403, "Forbidden"),
        },
        "/api/v1/namespaces/logging/services/web" => (
            200,
            json!({
                "apiVersion": "v1", "kind": "Service",
                "metadata": { "name": "web", "namespace": "logging" },
                "spec": { "selector": { "app": "web" }, "ports": [{ "port": 80 }] }
            }),
        ),
        "/api/v1/namespaces/logging/pods" => (
            200,
            json!({ "apiVersion": "v1", "kind": "PodList", "metadata": {}, "items": [pod] }),
        ),
        "/api/v1/namespaces/logging/pods/web-0" => (200, pod),
        _ => refusal(404, "NotFound"),
    }
}

/// What the context list, and so the webview, says `context` means in the
/// kubeconfig file at `path`.
pub(crate) fn expected_in(path: &std::path::Path, context: &str) -> cubelite_core::ExpectedCluster {
    let list = cubelite_core::KubeConfig::load_from_paths(&[path.to_path_buf()]).expect("load");
    let info = list.get_context(context).expect("context");
    cubelite_core::ExpectedCluster {
        cluster_server: info.cluster_server,
        source: info.source,
        cluster_source: info.cluster_source,
        user_source: info.user_source,
        cluster_ca: info.cluster_ca,
        connection_mark: info.connection_mark,
    }
}

/// A kubeconfig file whose context `context` can be made to mean another
/// cluster by writing the file again.
pub(crate) struct KubeconfigFile {
    dir: tempfile::TempDir,
    context: &'static str,
    user: Mutex<String>,
}

impl KubeconfigFile {
    pub(crate) fn new(context: &'static str, server: &str, ca: &str) -> Self {
        let file = Self {
            dir: tempfile::tempdir().expect("tempdir"),
            context,
            user: Mutex::new("{token: t}".to_string()),
        };
        file.write(server, ca);
        file
    }

    pub(crate) fn write(&self, server: &str, ca: &str) {
        use base64::Engine;
        let ca = base64::engine::general_purpose::STANDARD.encode(ca);
        self.write_cluster(&format!(
            "server: '{server}', certificate-authority-data: {ca}"
        ));
    }

    /// The fields of the cluster entry as YAML.
    pub(crate) fn write_cluster(&self, cluster: &str) {
        let name = self.context;
        let user = self.user.lock().expect("user");
        std::fs::write(
            self.dir.path().join("config"),
            format!(
                "contexts: [{{name: {name}, context: {{cluster: c, user: u}}}}]\n\
                 clusters: [{{name: c, cluster: {{{cluster}}}}}]\n\
                 users: [{{name: u, user: {user}}}]\n"
            ),
        )
        .expect("write kubeconfig");
    }

    /// The user gets a token from a plugin; tells how many times it ran.
    #[cfg(unix)]
    pub(crate) fn use_exec_plugin(&self) -> impl Fn() -> usize {
        let count = self.dir.path().join("runs");
        let credential = r#"{"kind":"ExecCredential","apiVersion":"client.authentication.k8s.io/v1beta1","status":{"token":"t"}}"#;
        let script = self.dir.path().join("plugin");
        let text = format!("echo x >> '{}'\necho '{credential}'\n", count.display());
        std::fs::write(&script, text).expect("write plugin");
        let user = format!(
            "{{exec: {{apiVersion: client.authentication.k8s.io/v1beta1, command: /bin/sh, \
             args: ['{}'], interactiveMode: Never}}}}",
            script.display()
        );
        self.use_user(&user);
        move || std::fs::read_to_string(&count).map_or(0, |runs| runs.lines().count())
    }

    /// Gives the context another user.
    #[cfg(unix)]
    pub(crate) fn use_user(&self, user: &str) {
        let config = self.dir.path().join("config");
        let mut old = self.user.lock().expect("user");
        let text = std::fs::read_to_string(&config).expect("read kubeconfig");
        std::fs::write(&config, text.replace(&*old, user)).expect("write kubeconfig");
        *old = user.to_string();
    }

    pub(crate) fn path(&self) -> String {
        self.dir
            .path()
            .join("config")
            .to_string_lossy()
            .into_owned()
    }

    /// The cache key of the context.
    pub(crate) fn key(&self) -> (String, String) {
        (self.path(), self.context.to_string())
    }
}

/// (service, account).
type Account = (String, String);

static SECRETS: LazyLock<Mutex<HashMap<Account, Vec<u8>>>> = LazyLock::new(Default::default);

struct MemoryEntry(String, String);

impl MemoryEntry {
    fn key(&self) -> Account {
        (self.0.clone(), self.1.clone())
    }
}

impl CredentialApi for MemoryEntry {
    fn set_secret(&self, secret: &[u8]) -> keyring::Result<()> {
        SECRETS
            .lock()
            .expect("secrets")
            .insert(self.key(), secret.to_vec());
        Ok(())
    }
    fn get_secret(&self) -> keyring::Result<Vec<u8>> {
        let secrets = SECRETS.lock().expect("secrets");
        secrets
            .get(&self.key())
            .cloned()
            .ok_or(keyring::Error::NoEntry)
    }
    fn delete_credential(&self) -> keyring::Result<()> {
        let removed = SECRETS.lock().expect("secrets").remove(&self.key());
        removed.map(|_| ()).ok_or(keyring::Error::NoEntry)
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
}

struct MemoryKeychain;

impl CredentialBuilderApi for MemoryKeychain {
    fn build(
        &self,
        _: Option<&str>,
        service: &str,
        user: &str,
    ) -> keyring::Result<Box<Credential>> {
        Ok(Box::new(MemoryEntry(service.into(), user.into())))
    }
    fn as_any(&self) -> &dyn Any {
        self
    }
}

/// Makes every keychain call of this test binary use the memory. The tests
/// share it: each uses a context name of its own.
pub(crate) fn memory_keychain() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| keyring::set_default_credential_builder(Box::new(MemoryKeychain)));
}
