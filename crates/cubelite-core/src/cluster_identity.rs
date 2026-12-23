//! Which cluster a kubeconfig context means. The context's name does not say
//! it: the same name can be in another file, or the file can be written again.

use base64::Engine;
use k8s_openapi::api::core::v1::Namespace;
use kube::{Api, Client, Config};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{api_error, KubeconfigError};
use crate::integration::REQUEST_TIMEOUT;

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
/// The proxy is no part of it: kube also takes one from `HTTPS_PROXY`, which
/// depends on how the app was started, not on the cluster.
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
    /// The API server's or transport's text.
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
}

impl Reached {
    pub(crate) fn of(config: &Config) -> Self {
        Self {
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
        let config = crate::client::load_config(kubeconfig, context).await?;
        Ok(Self::of(&config))
    }

    /// Whether another cluster can come to answer in the same way while the
    /// file stays as it is: a server on this computer, or one that does not
    /// prove who it is. Its UID must then be asked at each use.
    pub fn can_change_hands(&self) -> bool {
        !self.identity.verified || is_local(&self.identity.server)
    }

    /// The identity, before anything is asked.
    pub(crate) fn identity(&self) -> &ClusterIdentity {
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
                uid: None,
            },
            exec: None,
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

impl ClusterIdentity {
    /// What the configuration says, without the UID.
    fn of(config: &Config) -> Self {
        let verified =
            config.cluster_url.scheme_str() == Some("https") && !config.accept_invalid_certs;
        // A CA that nothing is checked against says nothing.
        let certs = config.root_cert.as_ref().filter(|_| verified);
        let ca_sha256 = certs.map(|certs| {
            // The order of a bundle says nothing about the cluster.
            let mut certs: Vec<&Vec<u8>> = certs.iter().collect();
            certs.sort();
            let mut digest = Sha256::new();
            for der in certs {
                digest.update((der.len() as u64).to_be_bytes());
                digest.update(der);
            }
            base64::engine::general_purpose::STANDARD.encode(digest.finalize())
        });
        Self {
            server: normalized(&config.cluster_url.to_string()),
            verified,
            tls_server_name: config.tls_server_name.clone().filter(|_| verified),
            ca_sha256,
            uid: None,
        }
    }

    /// Whether it tells the cluster from every other one: a server that is
    /// not verified does so only with its UID.
    pub fn is_told(&self) -> bool {
        self.verified || self.uid.is_some()
    }

    /// Whether `self` and `now` are of one cluster.
    pub fn same_as(&self, now: &Self) -> SameCluster {
        use SameCluster::{No, Unknown, Yes};
        let same_uid = match (&self.uid, &now.uid) {
            (Some(a), Some(b)) => Some(a == b),
            _ => None,
        };
        let same_server = self.server == now.server;
        let local = is_local(&self.server) && is_local(&now.server);
        // A server that stopped proving who it is, or began to, is not
        // trusted with what the other was: what it says of itself, the UID
        // included, was worth something else.
        if self.verified != now.verified {
            return No;
        }
        if !self.verified {
            // Anything can answer at its address, so only the UID counts. A
            // local address says nothing (`127.0.0.1:6443` is every local
            // cluster, and the port changes at each start); a remote one
            // must also be the same, as the UID is not proof by itself.
            if !local && !same_server {
                return No;
            }
            return match same_uid {
                Some(true) => Yes,
                Some(false) => No,
                None => Unknown,
            };
        }
        // Another CA, another cluster: the certificate would not pass there.
        if self.ca_sha256 != now.ca_sha256 {
            return No;
        }
        let same_name = self.tls_server_name == now.tls_server_name;
        if local {
            // minikube keeps one CA for all its clusters, so the UID tells
            // them apart, and the port, new at each start, is left out.
            // Without the UID the port is all there is: a different one may
            // be the same cluster started again, or another.
            return match same_uid {
                Some(true) => Yes,
                Some(false) => No,
                None if same_server && same_name => Yes,
                None => Unknown,
            };
        }
        // Its certificate proves the address and the name. Behind a gateway
        // several clusters share them, and the CA: the UID tells those apart
        // where it can be read. Where it cannot, they pass for one.
        if !same_server || !same_name || same_uid == Some(false) {
            return No;
        }
        Yes
    }

    /// Adds the UID, asked through `client`.
    pub(crate) async fn ask(mut self, client: Client) -> Cluster {
        let namespaces: Api<Namespace> = Api::all(client);
        let read = tokio::time::timeout(REQUEST_TIMEOUT, namespaces.get(KUBE_SYSTEM)).await;
        let uid = match read {
            Err(_) => Err(NoUid::TimedOut),
            Ok(Err(e)) => Err(NoUid::Refused(api_error(e).to_string())),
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
        assert_eq!(with(a.clone(), "one").same_as(&a), Yes, "not known now");
        assert_eq!(a.same_as(&with(a.clone(), "one")), Yes, "not known then");
        assert!(a.is_told());

        let json = serde_json::to_string(&with(a.clone(), "one")).expect("json");
        let read: ClusterIdentity = serde_json::from_str(&json).expect("identity");
        assert_eq!(read, with(a, "one"));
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
        assert_eq!(with(first.clone(), "one").same_as(&first), Yes);
        let named = of(
            "https://127.0.0.1:52001",
            &format!("{ca}, tls-server-name: x"),
        )
        .await;
        assert_eq!(first.same_as(&named), Unknown, "a tunnel to another server");
        // The same UID does not make up for another CA or another place.
        let other_ca = of("https://127.0.0.1:52001", "").await;
        assert_eq!(
            with(first.clone(), "one").same_as(&with(other_ca, "one")),
            No
        );
        let remote = of(REMOTE, &ca).await;
        assert_eq!(with(first, "one").same_as(&with(remote, "one")), No);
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
        let exec = |cluster: &str| {
            format!(
                "{{exec: {{apiVersion: client.authentication.k8s.io/v1beta1, command: tsh, \
                 args: [--kube-cluster={cluster}], interactiveMode: Never}}}}"
            )
        };
        let a = reached(REMOTE, "", &exec("a")).await;
        assert!(a == reached("https://api.example/", "", &exec("a")).await);
        assert!(
            a != reached(REMOTE, "", &exec("b")).await,
            "another cluster of a gateway"
        );
        assert!(!a.can_change_hands());
        for (server, more) in [
            ("https://127.0.0.1:1", ""),
            ("https://0.0.0.0:1", ""),
            ("https://localhost:1", ""),
            (REMOTE, ", insecure-skip-tls-verify: true"),
            ("http://api.example", ""),
        ] {
            let reached = reached(server, more, "{token: t}").await;
            assert!(reached.can_change_hands(), "{server}{more}");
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
            assert!(reason.contains("is forbidden"), "{reason}");
            assert!(ask(verified, 200, namespace("")).await.no_uid.is_some());
        }
    }
}
