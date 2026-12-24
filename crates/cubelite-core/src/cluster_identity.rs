//! Which cluster a kubeconfig context means. The context's name does not say
//! it: the same name can be in another file, or the file can be written again.

use base64::Engine;
use k8s_openapi::api::core::v1::Namespace;
use kube::config::{AuthInfo, Cluster as ClusterEntry, ExecConfig};
use kube::{Api, Client, Config};
use rustls::pki_types::{pem::PemObject, CertificateDer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use std::sync::LazyLock;

use crate::client::Loaded;
use crate::error::{api_error, KubeconfigError};
use crate::integration::REQUEST_TIMEOUT;
use crate::proxy::Proxy;

/// The namespace whose UID names a cluster: every cluster has it, made once
/// with the cluster and never again.
const KUBE_SYSTEM: &str = "kube-system";

/// What tells a cluster from others. Two of them are compared with
/// [`ClusterIdentity::same_as`], not with `==`, which says only that the
/// kubeconfig has the same in both.
///
/// Credentials for a service inside a cluster, and what was opened to it, are
/// tied to this (`Serialize`: it is kept beside them in the OS keychain).
/// Never shown: its `Debug` has no value.
///
/// The proxy is no part of it but of [`Reached`]: it can come from
/// `HTTPS_PROXY`, which depends on how the app was started, not on the cluster.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClusterIdentity {
    /// The server's URL in one spelling ([`normalized`]).
    server: String,
    /// The API server proves who it is: https, with its certificate checked.
    verified: bool,
    /// The name its certificate is checked for, when not the server's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tls_server_name: Option<String>,
    /// SHA-256 of the CA certificates, the same whether the kubeconfig has
    /// them inline or in a file. None for a server that is not verified, and
    /// when the kubeconfig names no CA: the certificate is then one from the
    /// system's roots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ca_sha256: Option<String>,
    /// SHA-256 of the user's exec plugin: command, arguments and the
    /// environment written in the kubeconfig. Behind one gateway address they
    /// can be all that names the cluster, so they stand in for a UID that was
    /// never read. Never shown nor logged: the environment can hold secrets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exec_sha256: Option<String>,
    /// UID of `kube-system`, when it could be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uid: Option<String>,
}

impl std::fmt::Debug for ClusterIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ClusterIdentity(..)")
    }
}

/// Whether two identities are of one cluster.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SameCluster {
    /// They are.
    Yes,
    /// They are not.
    No,
    /// It cannot be told: a UID that would tell could not be read.
    Unknown,
}

/// Why the UID of a cluster is not known.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NoUid {
    /// The API server did not answer; asking again would wait as long.
    #[error("timed out after 15 s")]
    TimedOut,
    /// The API server could not be reached: the transport's text.
    #[error("{0}")]
    Unreachable(String),
    /// The API server answered, without telling it.
    #[error("{0}")]
    Refused(String),
}

/// What a client found out about its cluster.
#[derive(Debug, Clone)]
pub struct Cluster {
    /// The identity, with the UID when it could be read.
    pub identity: ClusterIdentity,
    /// Why it has no UID.
    pub no_uid: Option<NoUid>,
}

/// What a kubeconfig says of the way to a cluster, without asking it. A
/// client made for one can be used as long as the file says the same.
#[derive(Clone, PartialEq)]
pub struct Reached {
    identity: ClusterIdentity,
    /// The exec plugin of the user: behind one gateway address, its
    /// arguments can be all that names the cluster.
    exec: Option<serde_json::Value>,
    /// Behind another proxy the same address can be another cluster. Kept in
    /// memory only: it can hold a password.
    proxy: Option<Proxy>,
}

impl Reached {
    pub(crate) fn of(Loaded { config, proxy, .. }: &Loaded) -> Self {
        Self {
            proxy: proxy.clone(),
            identity: ClusterIdentity::of(config),
            exec: config
                .auth_info
                .exec
                .as_ref()
                .and_then(|exec| serde_json::to_value(exec).ok()),
        }
    }

    /// What `context` of `kubeconfig` says now (both as for
    /// [`crate::KubeClient::new`]). Reads the files only: no request, no
    /// exec plugin.
    ///
    /// # Errors
    ///
    /// Returns [`KubeconfigError`] when the kubeconfig cannot be loaded.
    pub async fn now(kubeconfig: &str, context: Option<&str>) -> Result<Self, KubeconfigError> {
        let loaded = crate::client::load_config(kubeconfig, context).await?;
        Ok(Self::of(&loaded))
    }

    /// Whether another cluster can come to answer in the same way while the
    /// file stays as it is: a server on this computer, one that does not
    /// prove who it is, or one with a CA of its own at a private address (the
    /// VM of minikube, Docker Desktop), where a cluster made again keeps
    /// both. Its UID must then be asked at each use.
    pub fn can_change_hands(&self) -> bool {
        let identity = &self.identity;
        !identity.verified
            || is_local(&identity.server)
            || (identity.ca_sha256.is_some() && is_private(&identity.server))
    }

    /// The identity, before anything is asked.
    pub fn identity(&self) -> &ClusterIdentity {
        &self.identity
    }

    /// The way of a mock client in tests.
    #[cfg(test)]
    pub(crate) fn mock(server: &str, verified: bool) -> Self {
        Self {
            identity: ClusterIdentity {
                server: normalized(server),
                verified,
                tls_server_name: None,
                ca_sha256: None,
                exec_sha256: None,
                uid: None,
            },
            exec: None,
            proxy: None,
        }
    }
}

/// `url` in one spelling: the host in lower case, no default port, no slash
/// at the end, and none of the user and password it may carry.
fn normalized(url: &str) -> String {
    let Ok(mut url) = url::Url::parse(url) else {
        // Not reached: the client needs a URL too. Never shown.
        return String::new();
    };
    // They cannot fail on a URL with a host.
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    url.as_str().trim_end_matches('/').to_string()
}

/// Whether two server URLs are one server, however each is spelled
/// ([`normalized`]). Another port is another server.
pub fn same_server(a: &str, b: &str) -> bool {
    let (one, other) = (normalized(a), normalized(b));
    // Not read as URLs: only the same text is the same server.
    a == b || (!one.is_empty() && one == other)
}

/// The server at `url`, to keep what the user set for it: equal for two
/// spellings of one server ([`normalized`]), and for two ports of a server on
/// this computer when it has a CA, which must then be the same for both:
/// minikube, kind and k3d change the port when they start again. With no CA to
/// tell it (`None`, also when the certificate is not checked) another port can
/// be any other cluster. Never a user or a password. `None` for what is not the
/// URL of a server.
pub fn server_key(url: &str, ca: Option<&str>) -> Option<String> {
    let mut url = url::Url::parse(&normalized(url)).ok()?;
    url.host()?;
    if ca.is_some() && is_local(url.as_str()) {
        url.set_port(None).ok()?;
    }
    Some(url.as_str().trim_end_matches('/').to_string())
}

/// Whether `server` is on this computer, as minikube, kind and k3d clusters
/// are. k3d writes `0.0.0.0`, which connects to loopback.
fn is_local(server: &str) -> bool {
    let Ok(url) = url::Url::parse(server) else {
        return false;
    };
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unspecified(),
        None => false,
    }
}

/// Whether `server` has a private address, or a name under `.internal`
/// (`kubernetes.docker.internal`).
fn is_private(server: &str) -> bool {
    let Ok(url) = url::Url::parse(server) else {
        return false;
    };
    match url.host() {
        Some(url::Host::Domain(name)) => name.trim_end_matches('.').ends_with(".internal"),
        Some(url::Host::Ipv4(ip)) => ip.is_private() || ip.is_link_local(),
        // fc00::/7 and fe80::/10.
        Some(url::Host::Ipv6(ip)) => {
            let first = ip.segments()[0];
            first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80
        }
        None => false,
    }
}

/// One digest of `parts`, each with its length: no two lists share it.
fn sha256<'a>(parts: impl Iterator<Item = &'a [u8]>) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part);
    }
    base64::engine::general_purpose::STANDARD.encode(digest.finalize())
}

/// SHA-256 of the certificates of a CA bundle, in no order: that says nothing
/// about the cluster.
fn ca_digest(mut certs: Vec<&[u8]>) -> String {
    certs.sort_unstable();
    sha256(certs.into_iter())
}

/// SHA-256 of an exec plugin: command, arguments and the environment written in
/// the kubeconfig.
fn exec_digest(exec: &ExecConfig) -> String {
    // The order of the environment says nothing about the cluster.
    let mut env: Vec<[&str; 2]> = (exec.env.iter().flatten())
        .map(|entry| ["name", "value"].map(|key| entry.get(key).map_or("", String::as_str)))
        .collect();
    env.sort_unstable();
    // A digest of each list, so that no argument passes for a part of the
    // environment.
    let command = exec.command.as_deref().unwrap_or_default();
    let args = sha256(exec.args.iter().flatten().map(String::as_bytes));
    let env = sha256(env.iter().flatten().map(|part| part.as_bytes()));
    sha256([command, &args, &env].into_iter().map(str::as_bytes))
}

/// The key of this run's [`Connection::mark`]s. `None` when the system gives no
/// random value: nothing is told apart then, and no change is made.
fn mark_key() -> Option<&'static [u8; 32]> {
    static KEY: LazyLock<Option<[u8; 32]>> = LazyLock::new(|| {
        let mut key = [0; 32];
        getrandom::fill(&mut key).ok().map(|()| key)
    });
    KEY.as_ref()
}

/// What a kubeconfig says of the connection of a context, read with the files:
/// see [`crate::ContextInfo`] for both.
#[derive(Clone, Default)]
pub(crate) struct Connection {
    pub ca: Option<String>,
    pub mark: Option<String>,
}

impl Connection {
    /// Of a context that uses these entries, their paths absolute. The context
    /// list and the client both ask here, so that what they say can be compared.
    pub(crate) fn of(cluster: Option<&ClusterEntry>, user: Option<&AuthInfo>) -> Self {
        let server = cluster
            .and_then(|c| c.server.as_deref())
            .unwrap_or_default();
        let verified = normalized(server).starts_with("https:")
            && !cluster.is_some_and(|c| c.insecure_skip_tls_verify == Some(true));
        // Nothing is checked against them otherwise.
        let checked = cluster.filter(|_| verified);
        let ca = checked
            .and_then(|cluster| ca_of(cluster).unwrap_or_else(|()| Some(CA_UNREADABLE.into())));
        let name = checked.and_then(|c| c.tls_server_name.as_deref());
        let proxy = cluster.and_then(|c| c.proxy_url.as_deref());
        let exec = user.and_then(|u| u.exec.as_ref()).map(exec_digest);
        let part = |of: Option<&str>| sha256(of.into_iter().map(str::as_bytes));
        let parts = [
            verified.to_string(),
            part(ca.as_deref()),
            part(name),
            part(proxy.map(without_password).as_deref()),
            part(exec.as_deref()),
        ];
        let mark = mark_key().map(|key| {
            let parts = parts.iter().map(String::as_bytes);
            sha256(std::iter::once(key.as_slice()).chain(parts))
        });
        Self { ca, mark }
    }
}

/// In place of the digest of a CA that is named and cannot be read: which
/// cluster it stands for is not known, and that is not the same as no CA. No
/// digest is this word.
pub const CA_UNREADABLE: &str = "unreadable";

/// The digest of the CA `cluster` names, inline or in a file; an error when it
/// cannot be read.
fn ca_of(cluster: &ClusterEntry) -> Result<Option<String>, ()> {
    // As kube reads them: inline first.
    let inline = cluster.certificate_authority_data.as_deref();
    let pem = match (inline, cluster.certificate_authority.as_deref()) {
        (Some(inline), _) => base64::engine::general_purpose::STANDARD
            .decode(inline)
            .map_err(drop)?,
        (None, Some(path)) => std::fs::read(path).map_err(drop)?,
        (None, None) => return Ok(None),
    };
    let certs: Vec<_> = CertificateDer::pem_slice_iter(&pem)
        .collect::<Result<_, _>>()
        .map_err(drop)?;
    if certs.is_empty() {
        return Err(());
    }
    Ok(Some(ca_digest(certs.iter().map(|c| &**c).collect())))
}

/// The proxy at `url` without its password, which is renewed.
fn without_password(url: &str) -> String {
    url::Url::parse(url).map_or_else(
        |_| url.to_string(),
        |mut url| {
            let _ = url.set_password(None);
            url.to_string()
        },
    )
}

impl ClusterIdentity {
    /// What the configuration says, without the UID.
    fn of(config: &Config) -> Self {
        let verified =
            config.cluster_url.scheme_str() == Some("https") && !config.accept_invalid_certs;
        // A CA that nothing is checked against says nothing.
        let certs = config.root_cert.as_ref().filter(|_| verified);
        let ca_sha256 = certs.map(|certs| ca_digest(certs.iter().map(Vec::as_slice).collect()));
        let exec_sha256 = config.auth_info.exec.as_ref().map(exec_digest);
        Self {
            server: normalized(&config.cluster_url.to_string()),
            verified,
            tls_server_name: config.tls_server_name.clone().filter(|_| verified),
            ca_sha256,
            exec_sha256,
            uid: None,
        }
    }

    /// Whether a secret can be kept for it: the UID is known, or its
    /// certificate proves an address that is not on this computer. A local
    /// address is every local cluster, also with one CA (minikube's).
    ///
    /// A cluster with its own CA at a private address passes without its UID,
    /// on purpose: users with rights on some namespaces only of a private
    /// cluster can never read it, and could save nothing.
    pub fn is_told(&self) -> bool {
        self.uid.is_some() || (self.verified && !self.is_local())
    }

    /// Whether its API server is on this computer.
    pub fn is_local(&self) -> bool {
        is_local(&self.server)
    }

    /// Whether its UID could be read.
    pub fn has_uid(&self) -> bool {
        self.uid.is_some()
    }

    /// Whether `now` is the cluster `self` was found to be when something was
    /// saved for it, or opened to it. The two are not alike: a UID known then
    /// and not read now leaves it unknown, as a cluster that has another one
    /// only needs to refuse the question.
    pub fn same_as(&self, now: &Self) -> SameCluster {
        use SameCluster::{No, Unknown, Yes};
        let same_uid = match (&self.uid, &now.uid) {
            (Some(a), Some(b)) => Some(a == b),
            _ => None,
        };
        // A server that stopped proving who it is, or began to, is not
        // trusted with what the other was: what it says of itself, the UID
        // included, was worth something else.
        if self.verified != now.verified || same_uid == Some(false) {
            return No;
        }
        let same_server = self.server == now.server;
        let local = self.is_local() && now.is_local();
        if !self.verified {
            // Anything can answer at its address, so only the UID counts. A
            // local address says nothing (`127.0.0.1:6443` is every local
            // cluster, and the port changes at each start); a remote one
            // must also be the same, as the UID is not proof by itself.
            return match same_uid {
                _ if !local && !same_server => No,
                Some(_) => Yes,
                None => Unknown,
            };
        }
        // Another CA, another cluster: the certificate would not pass there.
        if self.ca_sha256 != now.ca_sha256 {
            return No;
        }
        let same_name = self.tls_server_name == now.tls_server_name;
        let same_address = same_server && same_name;
        // A cluster near this computer can move: a new port at each start of
        // minikube, kind and k3d, a new address of a VM. Its own CA and the
        // UID say it is the same (minikube has one CA for all its clusters,
        // so the CA alone does not). A public address does not move: a
        // company's CA signs for many clusters, and a UID is only what a
        // server says of itself. Nor does one with the system's roots:
        // anyone has a certificate from them, for a name.
        let near = |server: &str| is_local(server) || is_private(server);
        let own_ca = self.ca_sha256.is_some();
        let can_move = if local {
            own_ca || same_name
        } else {
            own_ca && same_name && near(&self.server) && near(&now.server)
        };
        if same_uid == Some(true) {
            return if can_move || same_address { Yes } else { No };
        }
        if self.uid.is_some() {
            return if can_move || same_address {
                Unknown
            } else {
                No
            };
        }
        // Its UID was never read: the address is what is left, and behind a
        // gateway, where clusters share it, the way to sign in.
        if !same_address {
            return if local { Unknown } else { No };
        }
        if self.exec_sha256 == now.exec_sha256 {
            Yes
        } else {
            No
        }
    }

    /// Adds the UID, asked through `client`.
    pub(crate) async fn ask(mut self, client: Client) -> Cluster {
        let namespaces: Api<Namespace> = Api::all(client);
        let read = tokio::time::timeout(REQUEST_TIMEOUT, namespaces.get(KUBE_SYSTEM)).await;
        let uid = match read {
            Err(_) => Err(NoUid::TimedOut),
            Ok(Err(e)) => Err(match api_error(e) {
                e @ KubeconfigError::Api { .. } => NoUid::Refused(e.to_string()),
                e => NoUid::Unreachable(e.to_string()),
            }),
            Ok(Ok(namespace)) => namespace
                .metadata
                .uid
                .filter(|uid| !uid.is_empty())
                .ok_or_else(|| NoUid::Refused("the namespace has no UID".to_string())),
        };
        let no_uid = match uid {
            Ok(uid) => {
                self.uid = Some(uid);
                None
            }
            Err(e) => Some(e),
        };
        Cluster {
            identity: self,
            no_uid,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SameCluster::{No, Unknown, Yes};
    use super::*;
    use crate::test_support::{mock_client, requests};

    /// Any PEM block: the CA is compared, not verified, here.
    fn pem(content: &str) -> String {
        let der = base64::engine::general_purpose::STANDARD.encode(content);
        format!("-----BEGIN CERTIFICATE-----\n{der}\n-----END CERTIFICATE-----\n")
    }

    /// What a kubeconfig says with `server`, more fields of its cluster
    /// entry, and its user.
    async fn reached(server: &str, more: &str, user: &str) -> Reached {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("ca.crt"), pem("ca a")).expect("ca");
        let path = dir.path().join("config");
        std::fs::write(
            &path,
            format!(
                "contexts: [{{name: default, context: {{cluster: c, user: u}}}}]\n\
                 clusters: [{{name: c, cluster: {{server: '{server}'{more}}}}}]\n\
                 users: [{{name: u, user: {user}}}]\n"
            ),
        )
        .expect("write kubeconfig");
        Reached::now(&path.to_string_lossy(), Some("default"))
            .await
            .expect("kubeconfig")
    }

    async fn of(server: &str, more: &str) -> ClusterIdentity {
        reached(server, more, "{token: t}").await.identity
    }

    fn with(mut identity: ClusterIdentity, uid: &str) -> ClusterIdentity {
        identity.uid = Some(uid.to_string());
        identity
    }

    fn ca(content: &str) -> String {
        let data = base64::engine::general_purpose::STANDARD.encode(content);
        format!(", certificate-authority-data: {data}")
    }

    const REMOTE: &str = "https://api.example";

    #[tokio::test]
    async fn a_server_is_one_in_every_spelling() {
        let a = of(REMOTE, "").await;
        for same in [
            "https://api.example/",
            "https://api.example:443",
            "https://API.Example",
            "https://me:s3cret@api.example",
        ] {
            assert_eq!(a, of(same, "").await, "{same}");
        }
        for other in [
            "https://api.example:6443",
            "https://api.example/k8s/clusters/one",
            "https://api2.example",
        ] {
            assert_eq!(a.same_as(&of(other, "").await), No, "{other}");
        }
        let json = serde_json::to_string(&of("https://me:s3cret@api.example", "").await);
        assert!(!json.expect("json").contains("s3cret"));
        assert_eq!(format!("{a:?}"), "ClusterIdentity(..)");
    }

    #[tokio::test]
    async fn a_verified_remote_cluster_is_its_server_name_and_ca_and_its_uid_when_known() {
        let a = of(REMOTE, &ca(&pem("ca a"))).await;
        let file = of(REMOTE, ", certificate-authority: ca.crt").await;
        assert_eq!(a.same_as(&file), Yes, "the same CA as a file");
        assert_eq!(
            a.same_as(&of(REMOTE, &ca(&pem("ca b"))).await),
            No,
            "another CA"
        );
        assert_eq!(a.same_as(&of(REMOTE, "").await), No, "the system's roots");
        let named = format!("{}, tls-server-name: api.one", ca(&pem("ca a")));
        assert_eq!(a.same_as(&of(REMOTE, &named).await), No, "another name");

        // Two clusters behind one gateway: the UID tells them, when read.
        assert_eq!(with(a.clone(), "one").same_as(&with(a.clone(), "one")), Yes);
        assert_eq!(with(a.clone(), "one").same_as(&with(a.clone(), "two")), No);
        assert_eq!(with(a.clone(), "one").same_as(&a), Unknown, "refused now");
        assert_eq!(a.same_as(&with(a.clone(), "one")), Yes, "not known then");
        assert!(a.is_told());

        let json = serde_json::to_string(&with(a.clone(), "one")).expect("json");
        let read: ClusterIdentity = serde_json::from_str(&json).expect("identity");
        assert_eq!(read, with(a, "one"));
    }

    #[test]
    fn one_server_in_two_spellings_is_the_same_and_another_port_is_not() {
        for same in [
            "https://api.example/",
            "https://api.example:443",
            "https://API.Example",
        ] {
            assert!(same_server(REMOTE, same), "{same}");
        }
        for other in [
            "https://api.example:6443",
            "http://api.example",
            "https://api2.example",
            "",
            "not a url",
        ] {
            assert!(!same_server(REMOTE, other), "{other}");
        }
        assert!(!same_server("https://127.0.0.1:1", "https://127.0.0.1:2"));
        assert!(!same_server("not a url", "nor this"));
    }

    #[test]
    fn what_is_set_for_a_server_is_kept_under_one_key() {
        for same in [
            "https://api.example/",
            "https://api.example:443",
            "https://API.Example",
            "https://user:secret@api.example/?token=secret#x",
        ] {
            for ca in [None, Some("ca")] {
                let key = server_key(same, ca);
                assert_eq!(key.as_deref(), Some("https://api.example"));
            }
        }
        let ca = Some("ca");
        // minikube, kind and k3d come back on another port.
        for (one, other) in [
            ("https://127.0.0.1:32771", "https://127.0.0.1:49153/"),
            ("https://localhost:6443", "https://LOCALHOST"),
            ("https://0.0.0.0:6550", "https://0.0.0.0:6551"),
            ("https://[::1]:1", "https://[::1]:2"),
        ] {
            assert_eq!(server_key(one, ca), server_key(other, ca), "{one}");
            assert!(server_key(one, ca).is_some());
            let (one, other) = (server_key(one, None), server_key(other, None));
            assert_ne!(one, other, "nothing tells that it is the same one");
        }
        for (one, other) in [
            ("https://api.example:6443", "https://api.example"),
            ("http://api.example", "https://api.example"),
            ("https://192.168.49.2:8443", "https://192.168.49.2:8444"),
            (
                "https://127.0.0.1:1/k8s/clusters/a",
                "https://127.0.0.1:1/k8s/clusters/b",
            ),
            ("http://127.0.0.1:1", "https://127.0.0.1:1"),
        ] {
            assert_ne!(server_key(one, ca), server_key(other, ca), "{one}");
        }
        for none in ["", "not a url", "localhost:6443", "10.0.0.1"] {
            assert_eq!(server_key(none, ca), None, "{none}");
        }
    }

    fn exec(args: &str, env: &str) -> String {
        format!(
            "{{exec: {{apiVersion: client.authentication.k8s.io/v1beta1, command: tsh, \
             args: [{args}], env: [{{name: A, value: '{env}'}}], interactiveMode: Never}}}}"
        )
    }

    #[tokio::test]
    async fn the_sign_in_command_counts_while_the_uid_was_never_read() {
        let of = |args: &'static str, env: &'static str| async move {
            reached(REMOTE, "", &exec(args, env)).await.identity
        };
        let a = of("--kube-cluster=a", "1").await;
        assert_eq!(a.same_as(&of("--kube-cluster=a", "1").await), Yes);
        assert_eq!(a.same_as(&of("--kube-cluster=a", "2").await), No, "env");
        let b = of("--kube-cluster=b", "1").await;
        assert_eq!(a.same_as(&b), No);
        assert_eq!(a.same_as(&with(b.clone(), "two")), No);
        assert_eq!(of("x, y", "1").await.same_as(&of("xy", "1").await), No);
        // The UID says more than the command.
        assert_eq!(with(a.clone(), "one").same_as(&with(b, "one")), Yes);
        let json = serde_json::to_string(&a).expect("json");
        assert!(!json.contains("kube-cluster"), "{json}");
    }

    #[tokio::test]
    async fn the_sign_in_digest_keeps_its_parts_apart() {
        let of = |rest: &'static str| async move {
            let user = format!(
                "{{exec: {{apiVersion: client.authentication.k8s.io/v1beta1, \
                 interactiveMode: Never, command: tsh{rest}}}}}"
            );
            reached(REMOTE, "", &user).await.identity
        };
        let env = of(", env: [{name: A, value: x}, {name: B, value: s3cret}]").await;
        let turned = of(", env: [{value: s3cret, name: B}, {value: x, name: A}]").await;
        assert_eq!(env.same_as(&turned), Yes, "the order of the entries");
        for other in [
            "",
            ", env: [{name: A, value: x}]",
            ", env: [{name: A, value: s3cret}, {name: B, value: x}]",
            ", args: [A, x, B, s3cret]",
            ", args: [A, x], env: [{name: B, value: s3cret}]",
        ] {
            assert_eq!(env.same_as(&of(other).await), No, "{other}");
        }
        let json = serde_json::to_string(&env).expect("json");
        assert!(!json.contains("s3cret"), "{json}");
    }

    #[tokio::test]
    async fn a_cluster_with_its_own_ca_can_move() {
        let own = ca(&pem("minikube"));
        let first = with(of("https://192.168.64.2:8443", &own).await, "one");
        for moved in [
            "https://192.168.64.9:8443",
            "https://127.0.0.1:5000",
            "https://kubernetes.docker.internal:6443",
        ] {
            let moved = of(moved, &own).await;
            assert_eq!(first.same_as(&with(moved.clone(), "one")), Yes);
            assert_eq!(first.same_as(&with(moved.clone(), "two")), No);
            assert_eq!(first.same_as(&moved), Unknown);
        }
        // Not under another name, and not to or from a public address: one
        // CA can sign for many clusters, as a company's does.
        let named = format!("{own}, tls-server-name: other");
        let public = with(of(REMOTE, &own).await, "one");
        for (a, b) in [
            (
                &first,
                &with(of("https://192.168.64.9:8443", &named).await, "one"),
            ),
            (
                &first,
                &with(of("https://192.168.64.2:8443", &named).await, "one"),
            ),
            (&first, &public),
            (&public, &first),
            (
                &public,
                &with(of("https://api2.example", &own).await, "one"),
            ),
            (&public, &with(of(REMOTE, &named).await, "one")),
        ] {
            assert_eq!(a.same_as(b), No);
        }
        let mut unread = public.clone();
        unread.uid = None;
        assert_eq!(first.same_as(&unread), No);
        // With the system's roots its name is what is proven.
        let public = with(of(REMOTE, "").await, "one");
        let other = with(of("https://api2.example", "").await, "one");
        assert_eq!(public.same_as(&other), No);
    }

    #[tokio::test]
    async fn the_order_of_a_ca_bundle_does_not_count() {
        let bundle = |first: &str, second: &str| ca(&format!("{}{}", pem(first), pem(second)));
        let a = of(REMOTE, &bundle("ca a", "ca b")).await;
        assert_eq!(a, of(REMOTE, &bundle("ca b", "ca a")).await);
        assert_eq!(a.same_as(&of(REMOTE, &ca(&pem("ca a"))).await), No);
    }

    #[tokio::test]
    async fn a_verified_local_cluster_keeps_its_identity_when_its_port_changes() {
        let ca = ca(&pem("minikube"));
        let first = of("https://127.0.0.1:52001", &ca).await;
        for again in [
            "https://127.0.0.1:52002",
            "https://localhost:52001",
            "https://0.0.0.0:52003",
            "https://[::1]:52001",
        ] {
            let again = of(again, &ca).await;
            let one = with(first.clone(), "one");
            assert_eq!(one.same_as(&with(again.clone(), "one")), Yes);
            assert_eq!(one.same_as(&with(again.clone(), "two")), No);
            // Without the UID the port is all there is.
            assert_eq!(one.same_as(&again), Unknown);
            assert_eq!(first.same_as(&again), Unknown);
        }
        assert_eq!(with(first.clone(), "one").same_as(&first), Unknown);
        assert_eq!(first.same_as(&first), Yes, "never read");
        assert!(!first.is_told() && with(first.clone(), "one").is_told());
        let named = of(
            "https://127.0.0.1:52001",
            &format!("{ca}, tls-server-name: x"),
        )
        .await;
        assert_eq!(first.same_as(&named), Unknown, "a tunnel to another server");
        // The same UID does not make up for another CA.
        let other_ca = of("https://127.0.0.1:52001", "").await;
        assert_eq!(
            with(first.clone(), "one").same_as(&with(other_ca, "one")),
            No
        );
    }

    #[tokio::test]
    async fn a_cluster_that_is_not_verified_is_its_uid() {
        let skip = ", insecure-skip-tls-verify: true";
        for (server, more) in [("https://127.0.0.1:1", skip), ("http://127.0.0.1:1", "")] {
            let a = of(server, more).await;
            assert!(!a.is_told() && with(a.clone(), "one").is_told());
            assert_eq!(a.same_as(&a), Unknown);
            assert_eq!(with(a.clone(), "one").same_as(&a), Unknown);
            let restarted = of(&server.replace(":1", ":2"), more).await;
            let one = with(a.clone(), "one");
            assert_eq!(one.same_as(&with(restarted.clone(), "one")), Yes);
            assert_eq!(one.same_as(&with(restarted, "two")), No);
            // A CA that nothing is checked against does not count.
            assert_eq!(
                one.same_as(&with(of("http://127.0.0.1:1", &ca(&pem("a"))).await, "one")),
                Yes
            );
        }
        let remote = with(of(REMOTE, skip).await, "one");
        assert_eq!(
            remote.same_as(&with(of("https://api2.example", skip).await, "one")),
            No
        );
        assert_eq!(remote.same_as(&of("https://api2.example", skip).await), No);
        // It cannot take the place of the verified one by its UID alone.
        assert_eq!(with(of(REMOTE, "").await, "one").same_as(&remote), No);
    }

    #[tokio::test]
    async fn a_client_is_used_while_the_file_says_the_same() {
        let exec = |cluster: &str| exec(&format!("--kube-cluster={cluster}"), "1");
        let a = reached(REMOTE, "", &exec("a")).await;
        assert!(a == reached("https://api.example/", "", &exec("a")).await);
        assert!(
            a != reached(REMOTE, "", &exec("b")).await,
            "another cluster of a gateway"
        );
        assert!(!a.can_change_hands());
        let own = ca(&pem("minikube"));
        for (server, more) in [
            ("https://127.0.0.1:1", ""),
            ("https://0.0.0.0:1", ""),
            ("https://localhost:1", ""),
            (REMOTE, ", insecure-skip-tls-verify: true"),
            ("http://api.example", ""),
            ("https://192.168.64.2:8443", &own),
            ("https://10.0.0.1", &own),
            ("https://kubernetes.docker.internal:6443", &own),
            ("https://[fd00::1]:6443", &own),
        ] {
            let reached = reached(server, more, "{token: t}").await;
            assert!(reached.can_change_hands(), "{server}{more}");
        }
        for (server, more) in [(REMOTE, own.as_str()), ("https://10.0.0.1", "")] {
            let reached = reached(server, more, "{token: t}").await;
            assert!(!reached.can_change_hands(), "{server}{more}");
        }
    }

    #[tokio::test]
    async fn the_uid_is_asked_of_every_cluster() {
        let ask = |verified: bool, status: u16, body: serde_json::Value| async move {
            let (client, server) = mock_client(move |_, _| {
                let status = http::StatusCode::from_u16(status).expect("status");
                (status, body.clone())
            });
            let cluster = Reached::mock("https://mock", verified)
                .identity
                .ask(client.client())
                .await;
            let seen = requests(client, server).await;
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].uri, "/api/v1/namespaces/kube-system");
            cluster
        };
        let namespace =
            |uid: &str| serde_json::json!({ "metadata": { "name": "kube-system", "uid": uid } });
        for verified in [true, false] {
            let one = ask(verified, 200, namespace("one")).await;
            assert!(one.no_uid.is_none() && one.identity.is_told());
            assert_eq!(one.identity.uid.as_deref(), Some("one"));

            let refusal = serde_json::json!({
                "kind": "Status", "status": "Failure", "code": 403, "reason": "Forbidden",
                "message": "namespaces \"kube-system\" is forbidden"
            });
            let refused = ask(verified, 403, refusal).await;
            assert_eq!(refused.identity.is_told(), verified);
            let reason = refused.no_uid.expect("reason").to_string();
            assert!(reason.contains("is forbidden"));
            assert!(ask(verified, 200, namespace("")).await.no_uid.is_some());
        }
    }
}
