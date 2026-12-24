//! The proxy between this computer and an API server: the `proxy-url` of the
//! kubeconfig, else the one of the environment, as kubectl reads them (#807).
//!
//! kube has proxies of its own (features `http-proxy` and `socks5`). They are
//! not used: they give a SOCKS5 proxy no user nor password and an HTTP one
//! what is percent-encoded in the URL, know no `NO_PROXY` nor loopback, ask
//! for port 443 of a plain http server that names no port, and their errors
//! show the password. Here kube is never told of a proxy; its other layers
//! are the same.

use std::net::IpAddr;

use base64::Engine;
use http::{HeaderValue, Uri};
use hyper::rt::{Read, Write};
use hyper_timeout::TimeoutConnector;
use hyper_util::client::legacy::connect::proxy::Tunnel;
use hyper_util::client::legacy::connect::{Connection, HttpConnector};
use hyper_util::client::legacy::{Client as HyperClient, Error as HyperError};
use hyper_util::rt::{TokioExecutor, TokioIo};
use kube::client::{retry::RetryPolicy, Body, ConfigExt};
use kube::{Client, Config};
use percent_encoding::percent_decode_str;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tower::retry::RetryLayer;
use tower::{BoxError, Service, ServiceBuilder, ServiceExt};

/// A proxy and how to sign in to it. No `Debug`: it has the password.
#[derive(Clone, PartialEq)]
pub(crate) struct Proxy {
    /// Its address, with a port and without user and password. The scheme is
    /// http, https or socks5.
    uri: Uri,
    /// User and password, decoded.
    auth: Option<(String, String)>,
}

/// Without user and password.
impl std::fmt::Display for Proxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.uri.to_string().trim_end_matches('/'))
    }
}

const NO_SCHEME: &str = "it has no scheme: write http://, https:// or socks5:// before the host";
const NOT_ENCODED: &str =
    "a '/', '\\', '?' or '#' in the user or password must be percent-encoded \
     (%2F, %5C, %3F, %23)";

impl Proxy {
    /// Reads a proxy's URL. The errors never quote it: it can hold a password.
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let (scheme, rest) = text.split_once("://").ok_or(NO_SCHEME)?;
        let scheme = scheme.to_ascii_lowercase();
        // What is in front can also be a user and a password.
        if scheme.is_empty() || !scheme.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(NO_SCHEME.to_string());
        }
        // The name of the cluster goes to a SOCKS5 proxy as it is, so both
        // spellings mean the same, as for kubectl.
        let (scheme, default_port) = match scheme.as_str() {
            "http" => ("http", 80),
            "https" => ("https", 443),
            "socks5" | "socks5h" => ("socks5", 1080),
            _ => {
                return Err(format!(
                    "{scheme}:// is not supported, only http://, https:// and socks5:// are"
                ))
            }
        };
        // Cut there, a password would be read as the path, and its start as
        // the port or the user as the host.
        let end = rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len());
        if rest[end..].contains('@') {
            return Err(NOT_ENCODED.to_string());
        }
        let url = url::Url::parse(&format!("{scheme}://{}", &rest[..end]))
            .map_err(|e| format!("it cannot be read: {e}"))?;
        let host = url
            .host_str()
            .filter(|host| !host.is_empty())
            .ok_or("it has no host")?;
        let port = url.port().unwrap_or(default_port);
        let uri = Uri::builder()
            .scheme(scheme)
            .authority(format!("{host}:{port}"))
            .path_and_query("/")
            .build()
            .map_err(|_| "its host is not valid")?;
        let decoded = |text| {
            percent_decode_str(text)
                .decode_utf8()
                .map(|text| text.into_owned())
                .map_err(|_| "its user or password is not UTF-8 once decoded")
        };
        let auth = match (url.username(), url.password()) {
            ("", None) => None,
            (user, password) => Some((decoded(user)?, decoded(password.unwrap_or_default())?)),
        };
        if let (Some((user, password)), "socks5") = (&auth, scheme) {
            if user.is_empty() || user.len() > 255 || password.len() > 255 {
                return Err(
                    "SOCKS5 needs a user, and takes up to 255 bytes for the user and for \
                     the password"
                        .to_string(),
                );
            }
        }
        Ok(Self { uri, auth })
    }

    /// The proxy `env` sets for `server`, as Go's `ProxyFromEnvironment`:
    /// `HTTPS_PROXY`, or `HTTP_PROXY` for a plain http server, unless
    /// `NO_PROXY` or loopback says to go straight; each name also in lower
    /// case. What differs from Go:
    /// - `0.0.0.0` (k3d writes it), `::` and `localhost` in any letters count
    ///   as this computer too;
    /// - a proxy that cannot be used is an error, where Go connects directly
    ///   or fails later;
    /// - in `NO_PROXY`, brackets need no port after them (`[fd00::1]`), and a
    ///   block of IPv4 addresses written as IPv6 is not known;
    /// - `REQUEST_METHOD`, set for a CGI program, is not looked at.
    pub(crate) fn of_environment(
        server: &Uri,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, String> {
        let (name, default_port) = match server.scheme_str() {
            Some("https") => ("HTTPS_PROXY", 443),
            Some("http") => ("HTTP_PROXY", 80),
            _ => return Ok(None),
        };
        let any = |upper: &str| {
            [upper.to_string(), upper.to_ascii_lowercase()]
                .into_iter()
                .find_map(|name| Some((env(&name).filter(|value| !value.is_empty())?, name)))
        };
        let Some((value, name)) = any(name) else {
            return Ok(None);
        };
        let host = server.host().unwrap_or_default();
        let port = server.port_u16().unwrap_or(default_port);
        let (no_proxy, _) = any("NO_PROXY").unwrap_or_default();
        if goes_straight(host, port, &no_proxy) {
            return Ok(None);
        }
        let url = if value.contains("://") {
            value
        } else {
            format!("http://{value}")
        };
        Self::parse(&url)
            .map(Some)
            .map_err(|problem| format!("the proxy in {name} cannot be used: {problem}"))
    }

    /// A client for `config` whose connections all go through this proxy:
    /// requests, watches and websockets. `context` is for the messages.
    pub(crate) fn client(&self, config: Config, context: &str) -> Result<Client, kube::Error> {
        let mut tcp = HttpConnector::new();
        tcp.enforce_http(false);
        let way = format!("context '{context}', through the proxy {self}");
        match self.uri.scheme_str() {
            Some("socks5") => {
                let proxy = self.clone();
                let socks = tower::service_fn(move |server: Uri| {
                    let (proxy, tcp) = (proxy.clone(), tcp.clone());
                    async move {
                        let mut socket = tcp.oneshot(proxy.uri).await?.into_inner();
                        socks5(&mut socket, &server, proxy.auth.as_ref()).await?;
                        Ok::<_, BoxError>(TokioIo::new(socket))
                    }
                });
                over(socks, config, way)
            }
            // The proxy's certificate is checked as the server's is, by the
            // kubeconfig's CA and for its tls-server-name when it has them,
            // and not at all with insecure-skip-tls-verify: kubectl does the
            // same.
            Some("https") => {
                let tls = config.rustls_https_connector_with_connector(tcp)?;
                over(self.tunnel(tls)?, config, way)
            }
            _ => over(self.tunnel(tcp)?, config, way),
        }
    }

    /// HTTP CONNECT over `connector`, signed in to the proxy. For a plain http
    /// server too, where kubectl sends the requests to the proxy itself.
    fn tunnel<C>(&self, connector: C) -> Result<Tunnel<C>, kube::Error> {
        let tunnel = Tunnel::new(self.uri.clone(), connector);
        let Some((user, password)) = &self.auth else {
            return Ok(tunnel);
        };
        let auth = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        let auth = HeaderValue::try_from(format!("Basic {auth}"))
            .map_err(|e| kube::Error::HttpError(e.into()))?;
        Ok(tunnel.with_auth(auth))
    }
}

/// Asks a SOCKS5 proxy for a connection to `server` (RFC 1928 and 1929).
/// hyper-util's own sends an IPv6 address as a name, brackets included.
async fn socks5(
    socket: &mut TcpStream,
    server: &Uri,
    auth: Option<&(String, String)>,
) -> Result<(), BoxError> {
    const NOT_SOCKS: &str = "the proxy did not answer as a SOCKS5 proxy does";
    const CLOSED: &str = "the proxy closed the connection";
    let host = server.host().unwrap_or_default();
    let port = server.port_u16().unwrap_or(443);

    // With a user, none is offered too, as Go does.
    let ways: &[u8] = if auth.is_some() {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    };
    socket.write_all(ways).await?;
    let mut answer = [0; 2];
    read(socket, &mut answer, CLOSED).await?;
    match (answer, auth) {
        ([5, 0], _) => {}
        ([5, 2], Some((user, password))) => {
            // `Proxy::parse` has checked that each length fits its byte.
            let mut request = vec![1];
            for text in [user, password] {
                request.push(u8::try_from(text.len())?);
                request.extend_from_slice(text.as_bytes());
            }
            socket.write_all(&request).await?;
            // One that refuses them may just hang up (RFC 1929).
            let closed = "the proxy closed the connection after the user and password";
            read(socket, &mut answer, closed).await?;
            if answer[1] != 0 {
                return Err("the proxy refused the user and password".into());
            }
        }
        ([5, 0xff], None) => return Err("the proxy asks for a user and password".into()),
        ([5, 0xff], Some(_)) => return Err("the proxy takes no user and password, nor none".into()),
        _ => return Err(NOT_SOCKS.into()),
    }

    let mut request = vec![5, 1, 0];
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            request.push(1);
            request.extend_from_slice(&ip.octets());
        }
        Ok(IpAddr::V6(ip)) => {
            request.push(4);
            request.extend_from_slice(&ip.octets());
        }
        Err(_) => {
            let length = u8::try_from(host.len()).map_err(|_| "the server's name is too long")?;
            request.extend_from_slice(&[3, length]);
            request.extend_from_slice(host.as_bytes());
        }
    }
    request.extend_from_slice(&port.to_be_bytes());
    socket.write_all(&request).await?;
    // The status first: what comes after a refusal can be missing.
    read(socket, &mut answer, CLOSED).await?;
    if answer[0] != 5 {
        return Err(NOT_SOCKS.into());
    }
    let problem = match answer[1] {
        0 => {
            // The address it connected from is of no use, but must be read.
            read(socket, &mut answer, CLOSED).await?;
            let length = match answer[1] {
                1 => 4,
                3 => {
                    let mut length = [0];
                    read(socket, &mut length, CLOSED).await?;
                    usize::from(length[0])
                }
                4 => 16,
                _ => return Err(NOT_SOCKS.into()),
            };
            read(socket, &mut vec![0; length + 2], CLOSED).await?;
            return Ok(());
        }
        2 => "not allowed by its rules",
        3 => "network unreachable",
        4 => "host unreachable",
        5 => "connection refused",
        6 => "timed out",
        8 => "it does not take this type of address",
        _ => "general failure",
    };
    Err(format!("the proxy could not connect to {host}:{port}: {problem}").into())
}

/// Fills `buffer`; `closed` when the proxy hangs up before that.
async fn read(
    socket: &mut TcpStream,
    buffer: &mut [u8],
    closed: &'static str,
) -> Result<(), BoxError> {
    match socket.read_exact(buffer).await {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Err(closed.into()),
        Err(e) => Err(e.into()),
    }
}

/// `server` with its port written: hyper-util's tunnel takes 443 for any
/// server that names none.
fn with_port(server: Uri) -> Uri {
    if server.port().is_some() || server.scheme_str() != Some("http") {
        return server;
    }
    let mut parts = server.clone().into_parts();
    parts.authority = server
        .host()
        .and_then(|host| format!("{host}:80").parse().ok());
    Uri::from_parts(parts).unwrap_or(server)
}

/// The client kube makes for `config`, over the connections of `proxy`; `way`
/// begins the message of one that failed.
fn over<P>(proxy: P, config: Config, way: String) -> Result<Client, kube::Error>
where
    P: Service<Uri> + Clone + Send + Sync + 'static,
    P::Response: Connection + Read + Write + Send + Unpin + 'static,
    P::Future: Send + 'static,
    P::Error: Into<BoxError>,
{
    let proxy = proxy.map_request(with_port as fn(Uri) -> Uri);
    let mut connector = TimeoutConnector::new(config.rustls_https_connector_with_connector(proxy)?);
    connector.set_connect_timeout(config.connect_timeout);
    connector.set_read_timeout(config.read_timeout);
    connector.set_write_timeout(config.write_timeout);
    let client: HyperClient<_, Body> = HyperClient::builder(TokioExecutor::new()).build(connector);
    let server = with_port(config.cluster_url.clone());
    let retry = config
        .default_retry
        .then(|| RetryLayer::new(RetryPolicy::server_retry()));
    let service = ServiceBuilder::new()
        .layer(config.base_uri_layer())
        .option_layer(retry)
        .option_layer(config.auth_layer()?)
        .layer(config.extra_headers_layer()?)
        .map_err(move |error: HyperError| -> BoxError {
            if !error.is_connect() {
                return error.into();
            }
            let reason = reason(&error, &server);
            Unreachable {
                way: way.clone(),
                reason,
                error,
            }
            .into()
        })
        .service(client);
    Ok(Client::new(service, config.default_namespace))
}

/// A connection the proxy did not lead to the API server: hyper's own text is
/// "client error (Connect)".
#[derive(Debug, thiserror::Error)]
#[error("{way}: {reason}")]
struct Unreachable {
    way: String,
    reason: String,
    #[source]
    error: HyperError,
}

/// What is under `error`, a connection to `server` that failed: its sources,
/// each once.
fn reason(error: &HyperError, server: &Uri) -> String {
    let mut texts: Vec<String> = Vec::new();
    let mut source = std::error::Error::source(error);
    while let Some(error) = source {
        let text = match error.to_string() {
            // hyper-util's text for any answer to CONNECT but 200 and 407.
            text if text == "tunnel error: unsuccessful" => {
                let (host, port) = (server.host().unwrap_or_default(), server.port_u16());
                let port = port.unwrap_or(443);
                let why = if port == 443 {
                    ""
                } else {
                    ": it may allow only port 443"
                };
                format!("the proxy refused to connect to {host}:{port}{why}")
            }
            text => text,
        };
        if texts.last() != Some(&text) {
            texts.push(text);
        }
        source = error.source();
    }
    if texts.is_empty() {
        return error.to_string();
    }
    texts.join(": ")
}

/// Whether the server `host`, on `port`, is reached without the proxy of the
/// environment: it is on this computer, or `no_proxy` has it. The entries are
/// read as Go does: `*`, an address with or without a port, a CIDR block, a
/// domain (itself and all under it; only under it with a dot or `*.` first).
fn goes_straight(host: &str, port: u16, no_proxy: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let ip = host.parse::<IpAddr>().ok().map(|ip| ip.to_canonical());
    if host == "localhost" || ip.is_some_and(|ip| ip.is_loopback() || ip.is_unspecified()) {
        return true;
    }
    no_proxy.split(',').any(|entry| {
        let entry = entry.trim().to_lowercase();
        if entry == "*" {
            return true;
        }
        if let Ok(block) = entry.parse::<ipnet::IpNet>() {
            return ip.is_some_and(|ip| block.contains(&ip));
        }
        let (name, only_port) = match entry.strip_prefix('[') {
            Some(rest) => match rest.split_once(']') {
                Some((ip, port)) => (ip, port.trim_start_matches(':')),
                None => return false,
            },
            // More than one colon: an IPv6 address.
            None => match entry.split_once(':') {
                Some((name, port)) if !port.contains(':') => (name, port),
                _ => (entry.as_str(), ""),
            },
        };
        if name.is_empty() {
            return false;
        }
        if !only_port.is_empty() && only_port != port.to_string() {
            return false;
        }
        if let Ok(named) = name.parse::<IpAddr>() {
            return ip == Some(named.to_canonical());
        }
        let name = name
            .strip_prefix('*')
            .filter(|n| n.starts_with('.'))
            .unwrap_or(name);
        let (below, itself) = match name.strip_prefix('.') {
            Some(domain) => (domain, false),
            None => (name, true),
        };
        // The server's name is in ASCII, whatever letters it has.
        let below = match url::Host::parse(below) {
            Ok(host) if !below.is_ascii() => host.to_string(),
            _ => below.to_string(),
        };
        if ip.is_some() {
            return false;
        }
        match host.strip_suffix(&below) {
            Some("") => itself,
            Some(sub) => sub.ends_with('.'),
            None => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `socks5` says to a proxy that sends `answers` one after another,
    /// each after it has heard something, and hangs up.
    async fn answered(auth: bool, answers: &'static [&'static [u8]]) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let proxy = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut heard = [0; 512];
            for answer in answers {
                assert!(socket.read(&mut heard).await.unwrap() > 0);
                socket.write_all(answer).await.unwrap();
            }
            // Hears what comes next, if anything does, and hangs up.
            let next = socket.read(&mut heard);
            let _ = tokio::time::timeout(std::time::Duration::from_millis(100), next).await;
        });
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        let auth = auth.then(|| ("me".to_string(), "pw".to_string()));
        let server = "https://api.example:6443".parse().unwrap();
        let said = super::socks5(&mut socket, &server, auth.as_ref()).await;
        // The proxy hears that the client is gone, and ends.
        drop(socket);
        proxy.await.unwrap();
        said.map_or_else(|e| e.to_string(), |()| "connected".to_string())
    }

    #[tokio::test]
    async fn a_socks5_proxy_that_hangs_up_is_told_in_words() {
        let closed = "the proxy closed the connection";
        assert_eq!(answered(false, &[]).await, closed);
        assert_eq!(answered(false, &[&[5, 0]]).await, closed);
        assert_eq!(
            answered(false, &[&[5, 0], &[5, 0, 0, 1, 127]]).await,
            closed
        );
        assert_eq!(
            answered(true, &[&[5, 2]]).await,
            format!("{closed} after the user and password")
        );
        // A refusal cut short still says why.
        assert_eq!(
            answered(false, &[&[5, 0], &[5, 5]]).await,
            "the proxy could not connect to api.example:6443: connection refused"
        );
        let whole: &[&[u8]] = &[&[5, 0], &[5, 0, 0, 1, 127, 0, 0, 1, 0, 80]];
        assert_eq!(answered(false, whole).await, "connected");
    }

    fn read(server: &str, vars: &[(&str, &str)]) -> Result<Option<String>, String> {
        let server = server.parse().expect("uri");
        let env = |name: &str| {
            let var = vars.iter().find(|(n, _)| *n == name);
            var.map(|(_, value)| value.to_string())
        };
        Proxy::of_environment(&server, env).map(|proxy| proxy.map(|p| p.to_string()))
    }

    #[test]
    fn a_url_is_read_as_kubectl_reads_it() {
        for (url, shown, auth) in [
            ("http://proxy", "http://proxy:80", None),
            ("HTTPS://Proxy/", "https://proxy:443", None),
            ("socks5://proxy", "socks5://proxy:1080", None),
            ("socks5h://[::1]:9", "socks5://[::1]:9", None),
            ("http://me@proxy:80", "http://proxy:80", Some(("me", ""))),
            ("http://:k@proxy:81/x", "http://proxy:81", Some(("", "k"))),
            (
                "socks5://a%40b:c%3Ad@proxy",
                "socks5://proxy:1080",
                Some(("a@b", "c:d")),
            ),
            // More than one '@': the last one ends the password.
            ("http://a:b@c@proxy", "http://proxy:80", Some(("a", "b@c"))),
        ] {
            let proxy = Proxy::parse(url).unwrap_or_else(|e| panic!("{url}: {e}"));
            assert_eq!(proxy.to_string(), shown, "{url}");
            let auth = auth.map(|(user, password): (&str, &str)| (user.into(), password.into()));
            assert!(proxy.auth == auth, "{url}");
        }
    }

    #[test]
    fn the_scheme_of_the_server_chooses_the_variable() {
        let vars = [
            ("HTTPS_PROXY", "tls.example:1"),
            ("http_proxy", "http://plain:2"),
        ];
        let tls = Ok(Some("http://tls.example:1".to_string()));
        assert_eq!(read("https://api.example", &vars), tls);
        let plain = Ok(Some("http://plain:2".to_string()));
        assert_eq!(read("http://api.example", &vars), plain);
        assert_eq!(read("http://api.example", &vars[..1]), Ok(None));
        assert_eq!(read("https://api.example", &vars[1..]), Ok(None));
        // Upper case first, but not when it is empty.
        let both = [("HTTPS_PROXY", "upper"), ("https_proxy", "lower")];
        assert_eq!(
            read("https://a.b", &both),
            Ok(Some("http://upper:80".into()))
        );
        let empty = [("HTTPS_PROXY", ""), ("https_proxy", "lower")];
        assert_eq!(
            read("https://a.b", &empty),
            Ok(Some("http://lower:80".into()))
        );
        assert_eq!(read("https://a.b", &[("ALL_PROXY", "all")]), Ok(None));
        let error = read("https://a.b", &[("https_proxy", "ftp://me:pw@x")]).expect_err("ftp");
        assert!(
            error.contains("https_proxy") && !error.contains("pw"),
            "{error}"
        );
    }

    #[test]
    fn no_proxy_and_loopback_are_read_as_go_reads_them() {
        let straight = |server: &str, no_proxy: &str| {
            let vars = [("HTTPS_PROXY", "ftp://unread"), ("no_proxy", no_proxy)];
            // The proxy cannot be used, so an error means it was taken.
            read(server, &vars).is_ok()
        };
        for local in [
            "https://127.0.0.1:6443",
            "https://127.8.8.8",
            "https://localhost:1",
            "https://LocalHost",
            "https://[::1]:6443",
            "https://[::ffff:127.0.0.1]:6443",
            "https://0.0.0.0:6550",
        ] {
            assert!(straight(local, ""), "{local}");
        }
        for (server, no_proxy, expected) in [
            ("https://api.example", "", false),
            ("https://api.example", "*", true),
            ("https://10.0.0.1", "x, *", true),
            ("https://api.example", "other,api.example", true),
            ("https://api.example", " API.Example ", true),
            ("https://API.example", "example", true),
            ("https://api.example", ".example", true),
            ("https://api.example", "*.example", true),
            ("https://example", "*.example", false),
            ("https://example", ".example", false),
            ("https://notexample", "example", false),
            ("https://api.example:6443", "api.example:6443", true),
            ("https://api.example:6443", "api.example:443", false),
            ("https://api.example", ".example:443", true),
            ("https://xn--mnchen-3ya.example", "münchen.example", true),
            ("https://192.168.49.2:8443", "192.168.0.0/16", true),
            ("https://192.168.49.2:8443", "10.0.0.0/8", false),
            ("https://192.168.49.2:8443", "192.168.49.2", true),
            ("https://192.168.49.2:8443", "192.168.49.2:8443", true),
            ("https://192.168.49.2:8443", "192.168.49.2:443", false),
            ("https://192.168.49.2:8443", "49.2", false),
            ("https://[fd00::1]:6443", "fd00::1", true),
            ("https://[fd00::1]:6443", "[fd00::1]:6443", true),
            ("https://[fd00::1]:6443", "[fd00::1]:443", false),
            ("https://[fd00::1]:6443", "fd00::/8", true),
            ("https://api.example", ",:443,.,", false),
            ("https://api.example.", "", false),
            ("https://api.example.:6443", " ,:6443,[]:6443", false),
        ] {
            assert_eq!(straight(server, no_proxy), expected, "{server} {no_proxy}");
        }
    }

    /// A tunnel to a server that neither reads nor answers.
    async fn to_a_silent_server(set: impl Fn(&mut Config), body: usize) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _ = crate::integration::http_builder(false); // Installs ring.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let proxy = format!("http://{}", listener.local_addr().expect("addr"));
        let held = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(socket.read_u8().await.expect("read"));
            }
            socket
                .write_all(b"HTTP/1.1 200 X\r\n\r\n")
                .await
                .expect("write");
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut config = Config::new("http://api.example".parse().expect("uri"));
        (config.read_timeout, config.write_timeout) = (None, None);
        set(&mut config);
        let proxy = Proxy::parse(&proxy).expect("proxy");
        let client = proxy.client(config, "c").expect("client");
        let request = http::Request::post("/x")
            .body(vec![0; body])
            .expect("request");
        let answer = client.request_text(request);
        let answer = tokio::time::timeout(std::time::Duration::from_secs(10), answer).await;
        held.abort();
        answer.expect("in time").expect_err("no answer").to_string()
    }

    #[tokio::test]
    async fn the_timeouts_of_the_configuration_count_in_the_tunnel() {
        let short = Some(std::time::Duration::from_millis(200));
        to_a_silent_server(|config| config.read_timeout = short, 0).await;
        // More than the buffers between the two take.
        to_a_silent_server(|config| config.write_timeout = short, 64 << 20).await;
    }
}
