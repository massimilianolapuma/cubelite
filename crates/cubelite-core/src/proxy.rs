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
use hyper_util::client::legacy::connect::proxy::{SocksV5, Tunnel};
use hyper_util::client::legacy::connect::{Connection, HttpConnector};
use hyper_util::client::legacy::{Client as HyperClient, Error as HyperError};
use hyper_util::rt::TokioExecutor;
use kube::client::{retry::RetryPolicy, Body, ConfigExt};
use kube::{Client, Config};
use percent_encoding::percent_decode_str;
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
    "a '/', '?' or '#' in the user or password must be percent-encoded (%2F, %3F, %23)";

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
        // Cut there, a password would be read as the path and its start as
        // the port.
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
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
    /// case. Two differences: `0.0.0.0`, which k3d writes, and `LocalHost` in
    /// any letters count as this computer, and a value that cannot be read is
    /// an error, where Go leaves it out without a word.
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
                let mut socks = SocksV5::new(self.uri.clone(), tcp);
                if let Some((user, password)) = &self.auth {
                    socks = socks.with_auth(user.clone(), password.clone());
                }
                over(socks, config, way)
            }
            // The proxy's certificate is checked as the cluster's is, with
            // the kubeconfig's CA: kubectl does the same.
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

/// `server` with its port written: hyper-util's proxies take 443 for any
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
            let reason = reason(&error);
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

/// What is under `error`: its sources, each once.
fn reason(error: &HyperError) -> String {
    let mut texts: Vec<String> = Vec::new();
    let mut source = std::error::Error::source(error);
    while let Some(error) = source {
        let text = error.to_string();
        if texts.last() != Some(&text) {
            texts.push(text);
        }
        source = error.source();
    }
    if texts.is_empty() {
        return error.to_string();
    }
    // Said also when the kubeconfig has no user and the proxy wants one.
    texts.join(": ").replace(
        "server does not support user/pass authentication",
        "the proxy refused the way to sign in (user and password, or none)",
    )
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
        ] {
            assert_eq!(straight(server, no_proxy), expected, "{server} {no_proxy}");
        }
    }
}
