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

/// How a client reaches its cluster, and what tells that cluster from others.
///
/// Credentials for a service inside a cluster, and what was opened to it, are
/// tied to this (`Serialize`: it is kept beside them in the OS keychain).
/// Never shown: its `Debug` has no value.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClusterIdentity {
    server: String,
    /// The API server proves who it is: https, with its certificate checked.
    verified: bool,
    /// The name its certificate is checked for, when not the server's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tls_server_name: Option<String>,
    /// The proxy it is reached through, without the user in its URL: a
    /// private address is another machine behind another proxy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy: Option<String>,
    /// SHA-256 of the CA certificates, the same whether the kubeconfig has
    /// them inline or in a file. None when it names no CA: a verified server
    /// then has a certificate from the system's roots, which only the owner of
    /// its name can get, so the URL is enough to tell it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ca_sha256: Option<String>,
    /// UID of `kube-system`, for a server that is not verified: anything can
    /// answer at its URL (`https://127.0.0.1:6443` is every local cluster).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    uid: Option<String>,
}

impl std::fmt::Debug for ClusterIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ClusterIdentity(..)")
    }
}

/// Why a context's cluster cannot be told.
#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    /// The kubeconfig cannot be loaded.
    #[error(transparent)]
    Kubeconfig(#[from] KubeconfigError),
    /// The API server is not verified, and the UID that would tell it from
    /// another one could not be read (the API server's or transport's text).
    #[error("{0}")]
    NoUid(String),
}

/// A URL without the user and password it may carry.
fn without_userinfo(url: &http::Uri) -> String {
    let host = url
        .authority()
        .and_then(|a| a.as_str().rsplit('@').next())
        .unwrap_or_default();
    format!(
        "{}://{host}{}",
        url.scheme_str().unwrap_or_default(),
        url.path()
    )
}

impl ClusterIdentity {
    /// What the configuration says; complete for a verified server.
    pub(crate) fn of(config: &Config) -> Self {
        let ca_sha256 = config.root_cert.as_ref().map(|certs| {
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
            server: without_userinfo(&config.cluster_url),
            verified: config.cluster_url.scheme_str() == Some("https")
                && !config.accept_invalid_certs,
            tls_server_name: config.tls_server_name.clone(),
            proxy: config.proxy_url.as_ref().map(without_userinfo),
            ca_sha256,
            uid: None,
        }
    }

    /// Whether it tells the cluster without asking it for its UID.
    pub(crate) fn is_complete(&self) -> bool {
        self.verified || self.uid.is_some()
    }

    /// Adds the UID read through `client` when the server is not verified.
    pub(crate) async fn complete(mut self, client: Client) -> Result<Self, IdentityError> {
        if self.is_complete() {
            return Ok(self);
        }
        let namespaces: Api<Namespace> = Api::all(client);
        let read = tokio::time::timeout(REQUEST_TIMEOUT, namespaces.get(KUBE_SYSTEM))
            .await
            .map_err(|_| IdentityError::NoUid("timed out after 15 s".to_string()))?
            .map_err(|e| IdentityError::NoUid(api_error(e).to_string()))?;
        self.uid = read.metadata.uid.filter(|uid| !uid.is_empty());
        if self.uid.is_none() {
            return Err(IdentityError::NoUid("the namespace has no UID".to_string()));
        }
        Ok(self)
    }

    /// The identity of a mock client in tests.
    #[cfg(test)]
    pub(crate) fn mock(verified: bool) -> Self {
        Self {
            server: "https://mock/".to_string(),
            verified,
            tls_server_name: None,
            proxy: None,
            ca_sha256: None,
            uid: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{mock_client, requests};
    use crate::KubeClient;

    /// Any PEM block: the CA is compared, not verified, here.
    fn pem(content: &str) -> String {
        let der = base64::engine::general_purpose::STANDARD.encode(content);
        format!("-----BEGIN CERTIFICATE-----\n{der}\n-----END CERTIFICATE-----\n")
    }

    /// The identity of a context named `default` at `server`, with more
    /// fields of its cluster entry.
    async fn identity(server: &str, more: &str) -> Result<ClusterIdentity, IdentityError> {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("ca.crt"), pem("ca a")).expect("ca");
        let path = dir.path().join("config");
        std::fs::write(
            &path,
            format!(
                "contexts: [{{name: default, context: {{cluster: c, user: u}}}}]\n\
                 clusters: [{{name: c, cluster: {{server: '{server}'{more}}}}}]\n\
                 users: [{{name: u, user: {{token: t}}}}]\n"
            ),
        )
        .expect("write kubeconfig");
        KubeClient::identity_of(&path.to_string_lossy(), Some("default")).await
    }

    fn ca(content: &str) -> String {
        let data = base64::engine::general_purpose::STANDARD.encode(pem(content));
        format!(", certificate-authority-data: {data}")
    }

    /// No server answers here: a verified cluster is told without asking it.
    const SERVER: &str = "https://127.0.0.1:1";

    #[tokio::test]
    async fn a_verified_cluster_is_its_server_and_its_ca() {
        let of = |server: &'static str, more: String| async move {
            identity(server, &more).await.expect("identity")
        };
        let a = of(SERVER, ca("ca a")).await;
        assert_eq!(a, of(SERVER, ca("ca a")).await);
        assert_eq!(
            a,
            of(SERVER, ", certificate-authority: ca.crt".into()).await,
            "the same CA as a file"
        );
        assert_ne!(a, of(SERVER, ca("ca b")).await, "another CA");
        assert_ne!(a, of(SERVER, String::new()).await, "the system's roots");
        assert_ne!(
            a,
            of("https://127.0.0.1:2", ca("ca a")).await,
            "another server"
        );
        let named = of(SERVER, format!("{}, tls-server-name: api.one", ca("ca a"))).await;
        assert_ne!(a, named, "another server name");

        assert_eq!(format!("{a:?}"), "ClusterIdentity(..)");
        let json = serde_json::to_string(&a).expect("json");
        assert_eq!(a, serde_json::from_str(&json).expect("identity"));
    }

    #[tokio::test]
    async fn the_proxy_counts_without_its_user() {
        let through = |proxy: &str| {
            let more = format!("{}, proxy-url: '{proxy}'", ca("ca a"));
            async move { identity(SERVER, &more).await.expect("identity") }
        };
        let one = through("socks5://127.0.0.1:1080").await;
        assert_ne!(one, through("socks5://127.0.0.1:1081").await);
        let with_user = through("socks5://me:s3cret@127.0.0.1:1080").await;
        assert_eq!(one, with_user);
        let json = serde_json::to_string(&with_user).expect("json");
        assert!(!json.contains("s3cret") && !json.contains("me:"), "{json}");
    }

    #[tokio::test]
    async fn a_server_that_is_not_verified_must_give_its_uid() {
        for (server, more) in [
            (SERVER, ", insecure-skip-tls-verify: true"),
            ("http://127.0.0.1:1", ""),
        ] {
            let error = identity(server, more).await.expect_err("nothing answers");
            assert!(matches!(error, IdentityError::NoUid(_)), "{error}");
        }
    }

    #[tokio::test]
    async fn the_uid_tells_clusters_that_are_not_verified() {
        let read = |status: u16, body: serde_json::Value| async move {
            let (client, server) = mock_client(move |_, _| {
                (
                    http::StatusCode::from_u16(status).expect("status"),
                    body.clone(),
                )
            });
            let identity = ClusterIdentity::mock(false).complete(client.client()).await;
            let seen = requests(client, server).await;
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].uri, "/api/v1/namespaces/kube-system");
            identity
        };
        let namespace =
            |uid: &str| serde_json::json!({ "metadata": { "name": "kube-system", "uid": uid } });
        let one = read(200, namespace("one")).await.expect("identity");
        assert_eq!(one, read(200, namespace("one")).await.expect("identity"));
        assert_ne!(one, read(200, namespace("two")).await.expect("identity"));

        let refusal = serde_json::json!({
            "kind": "Status", "status": "Failure", "code": 403, "reason": "Forbidden",
            "message": "namespaces \"kube-system\" is forbidden"
        });
        let error = read(403, refusal).await.expect_err("refused");
        assert!(error.to_string().contains("is forbidden"), "{error}");
        assert!(read(200, namespace("")).await.is_err());

        // A verified one is never asked.
        let (client, server) = mock_client(|_, _| (http::StatusCode::OK, serde_json::json!({})));
        let verified = ClusterIdentity::mock(true).complete(client.client()).await;
        assert!(verified.is_ok());
        assert!(requests(client, server).await.is_empty());
    }
}
