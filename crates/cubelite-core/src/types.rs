//! Domain types that model a Kubernetes kubeconfig file.
//!
//! These types map closely to the [kubeconfig v1 API spec] but are stripped
//! down to the fields relevant for context discovery and switching.
//!
//! [kubeconfig v1 API spec]: https://kubernetes.io/docs/concepts/configuration/organize-cluster-access-kubeconfig/

use serde::{Deserialize, Deserializer, Serialize};

/// Reads an explicit `null` as the type's default, like a missing key.
///
/// kubectl writes `contexts: null` / `users: null` / `clusters: null` for an
/// empty list (#557); kubectl and kube-rs read them as empty lists.
fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

// ---------------------------------------------------------------------------
// Top-level kubeconfig document
// ---------------------------------------------------------------------------

/// A fully parsed Kubernetes kubeconfig document.
///
/// This struct is the internal representation produced after loading and
/// (optionally) merging one or more kubeconfig files.  All context, cluster,
/// and user entries discovered across the input files are collected here.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct KubeConfigFile {
    /// All named contexts discovered in the kubeconfig(s).
    #[serde(default, deserialize_with = "null_as_default")]
    pub contexts: Vec<NamedContext>,

    /// All named clusters discovered in the kubeconfig(s).
    #[serde(default, deserialize_with = "null_as_default")]
    pub clusters: Vec<NamedCluster>,

    /// All named users / credentials discovered in the kubeconfig(s).
    #[serde(default, deserialize_with = "null_as_default")]
    pub users: Vec<NamedUser>,

    /// The name of the currently active context, if any.
    #[serde(rename = "current-context", default)]
    pub current_context: Option<String>,
}

// ---------------------------------------------------------------------------
// Named entries — the standard kubeconfig "named" wrappers
// ---------------------------------------------------------------------------

/// A named context entry inside a kubeconfig file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NamedContext {
    /// The unique name used to reference this context (e.g. `"prod-us-east"`).
    pub name: String,

    /// The context details (cluster + user + optional namespace).
    #[serde(default)]
    pub context: Option<ContextDetails>,
}

/// A named cluster entry inside a kubeconfig file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NamedCluster {
    /// The unique name used to reference this cluster.
    pub name: String,

    /// The cluster connection details.
    #[serde(default)]
    pub cluster: Option<ClusterDetails>,
}

/// A named user / credentials entry inside a kubeconfig file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NamedUser {
    /// The unique name used to reference these credentials.
    pub name: String,

    /// The authentication details for this user.
    #[serde(default)]
    pub user: Option<UserDetails>,
}

// ---------------------------------------------------------------------------
// Inner detail structs
// ---------------------------------------------------------------------------

/// The inner details of a kubeconfig context.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ContextDetails {
    /// Name of the cluster this context points to.
    #[serde(default)]
    pub cluster: String,

    /// Name of the user / credentials to authenticate as.
    #[serde(default)]
    pub user: String,

    /// Optional default namespace for this context.
    #[serde(default)]
    pub namespace: Option<String>,
}

/// The inner details of a kubeconfig cluster entry.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ClusterDetails {
    /// The API server URL (e.g. `"https://192.168.1.10:6443"`).
    #[serde(rename = "server", default)]
    pub server: String,

    /// PEM-encoded CA certificate data (base64, inline).
    #[serde(rename = "certificate-authority-data", default)]
    pub certificate_authority_data: Option<String>,

    /// Path to a CA certificate file on disk.
    #[serde(rename = "certificate-authority", default)]
    pub certificate_authority: Option<String>,

    /// Whether to skip TLS verification (insecure; not recommended in production).
    #[serde(rename = "insecure-skip-tls-verify", default)]
    pub insecure_skip_tls_verify: bool,
}

/// Authentication details for a kubeconfig user entry.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UserDetails {
    /// A bearer token used to authenticate with the API server.
    #[serde(default)]
    pub token: Option<String>,

    /// PEM-encoded client certificate data (base64, inline).
    #[serde(rename = "client-certificate-data", default)]
    pub client_certificate_data: Option<String>,

    /// Path to a client certificate file on disk.
    #[serde(rename = "client-certificate", default)]
    pub client_certificate: Option<String>,

    /// PEM-encoded client private key data (base64, inline).
    #[serde(rename = "client-key-data", default)]
    pub client_key_data: Option<String>,

    /// Path to a client private key file on disk.
    #[serde(rename = "client-key", default)]
    pub client_key: Option<String>,

    /// Optional username for basic authentication.
    #[serde(default)]
    pub username: Option<String>,
}

// ---------------------------------------------------------------------------
// High-level context descriptor (returned by public APIs)
// ---------------------------------------------------------------------------

/// A resolved, self-contained description of a single Kubernetes context.
///
/// Unlike [`NamedContext`], this struct includes the cluster server URL and
/// namespace so callers can display or filter contexts without extra lookups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextInfo {
    /// The unique name of this context.
    pub name: String,

    /// The API server URL for the cluster this context points to, if resolvable.
    pub cluster_server: Option<String>,

    /// The default namespace, falling back to `"default"` when absent.
    pub namespace: String,

    /// Whether this is the currently active context.
    pub is_active: bool,

    /// The kubeconfig file that defines this context (the first file in the
    /// `KUBECONFIG` list that contains it). `None` for payloads from builds
    /// that predate multi-file support.
    #[serde(default)]
    pub source: Option<String>,

    /// The kubeconfig file that supplies the cluster (server, CA) this context
    /// connects to: its own file, else the first one that defines the name.
    /// `None` when no file does.
    #[serde(default)]
    pub cluster_source: Option<String>,

    /// The kubeconfig file that supplies the user (exec plugin, token) this
    /// context authenticates as, found like `cluster_source`.
    #[serde(default)]
    pub user_source: Option<String>,

    /// SHA-256 of the CA certificates the server is checked against, the same
    /// whether they are inline or in a file. Public, so it can be kept. `None`
    /// when the kubeconfig names no CA, or the certificate is not checked;
    /// [`crate::CA_UNREADABLE`] when it names one that cannot be read.
    #[serde(default)]
    pub cluster_ca: Option<String>,

    /// What the kubeconfig says of the connection, as one opaque value: whether
    /// the certificate is checked, against which CA and name, the proxy, and the
    /// exec plugin with its arguments and environment. Two are equal when all of
    /// it is. No tokens, client certificates or passwords in it: those are
    /// renewed. Keyed with a value made at each start, as the environment can
    /// hold secrets: it means nothing outside this process and is never kept.
    #[serde(default)]
    pub connection_mark: Option<String>,
}

/// One entry of the resolved kubeconfig file list (`KUBECONFIG` or the
/// `~/.kube/config` fallback), in merge order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KubeconfigSource {
    /// File path as listed in `KUBECONFIG`.
    pub path: String,

    /// `false` when the file does not exist; missing files are skipped, as
    /// kubectl does.
    pub exists: bool,

    /// Number of contexts this file contributes to the merged config.
    pub contexts: usize,

    /// Context names defined in this file but hidden by an earlier file with
    /// the same name (first file wins).
    pub shadowed: Vec<String>,

    /// Cluster names this file defines differently from an earlier file
    /// (server, CA or TLS settings). This file's contexts still use this
    /// file's definition, so the list is informational.
    #[serde(default)]
    pub redefined_clusters: Vec<String>,

    /// User names this file defines differently from an earlier file. This
    /// file's contexts still use this file's definition.
    #[serde(default)]
    pub redefined_users: Vec<String>,
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kubeconfig_file_default_is_empty() {
        let cfg = KubeConfigFile::default();
        assert!(cfg.contexts.is_empty());
        assert!(cfg.clusters.is_empty());
        assert!(cfg.users.is_empty());
        assert!(cfg.current_context.is_none());
    }

    #[test]
    fn null_lists_read_as_empty() {
        // What `kubectl config set-cluster --kubeconfig <new file>` writes (#557).
        let yaml = "apiVersion: v1\nclusters:\n- cluster:\n    server: https://c.example.com:6443\n  name: c\ncontexts: null\ncurrent-context: \"\"\nkind: Config\nusers: null\n";
        let cfg: KubeConfigFile = serde_yaml::from_str(yaml).expect("null lists parse");
        assert!(cfg.contexts.is_empty());
        assert!(cfg.users.is_empty());
        assert_eq!(cfg.clusters.len(), 1);

        let all_null: KubeConfigFile =
            serde_yaml::from_str("clusters: null\ncontexts: null\nusers: null\n")
                .expect("all null");
        assert!(all_null.clusters.is_empty());
        assert!(all_null.contexts.is_empty());
        assert!(all_null.users.is_empty());
    }

    #[test]
    fn a_list_of_the_wrong_type_is_still_an_error() {
        assert!(serde_yaml::from_str::<KubeConfigFile>("contexts: 42\n").is_err());
    }

    #[test]
    fn context_details_default_namespace_is_none() {
        let details = ContextDetails::default();
        assert!(details.namespace.is_none());
    }

    #[test]
    fn cluster_details_insecure_defaults_to_false() {
        let details = ClusterDetails::default();
        assert!(!details.insecure_skip_tls_verify);
    }
}
