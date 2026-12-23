//! Integration credentials in the OS keychain (Elasticsearch #483,
//! Prometheus #484): one entry per (service, kube context) holding the
//! secret and the endpoint binding it was saved for. Secrets never travel
//! back to the frontend.
//!
//! The default endpoint shared by every context (#528) keeps its
//! credentials once, in a keychain service of its own (`<service>.default`,
//! see [`location`]), so no context name can collide with it. A context
//! reads them only when its resolved endpoint is the default (`shared`), and
//! only for the binding they were saved with.
//!
//! The binding is the endpoint's origin (scheme, host, port) plus the TLS
//! setting, for per-context and default credentials alike: a path change on
//! the same origin keeps the stored secret, any other change needs it typed
//! again. Changing that rule would invalidate every stored credential.
//!
//! An endpoint inside a cluster has no address of its own: `logging/es` is
//! in many clusters, and a context name can come to mean another one. A
//! secret for it is also tied to the cluster it was saved for
//! ([`ClusterIdentity`]), in a field of its own: older versions ignore it.

use cubelite_core::integration::{DEFAULT_ACCOUNT, DEFAULT_SERVICE_SUFFIX};
use cubelite_core::ClusterIdentity;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Keychain record: the credentials and the endpoint binding they belong to.
#[derive(Serialize, Deserialize)]
pub(crate) struct Stored<A> {
    pub(crate) binding: String,
    /// The cluster of a secret for an endpoint inside it; none for every
    /// other record, and for those saved before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cluster: Option<ClusterIdentity>,
    pub(crate) auth: A,
}

/// Credentials as they are stored.
pub(crate) trait Auth {
    /// Whether they are a secret, or a choice that reads one when connecting
    /// (the ECK user, the Azure CLI), always from the right place.
    fn is_secret(&self) -> bool;
}

/// What the credentials are wanted for.
#[derive(Clone, Copy)]
pub(crate) struct Use<'a> {
    /// The endpoint is the default shared by every context.
    pub(crate) shared: bool,
    pub(crate) binding: &'a str,
    /// The cluster an endpoint inside it is reached through; none for an
    /// external one.
    pub(crate) cluster: Option<&'a ClusterIdentity>,
}

fn entry(service: &str, context: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(service, context).map_err(|e| format!("Keychain unavailable: {e}"))
}

/// The record stored for `context`, if any.
pub(crate) fn read<A: DeserializeOwned>(
    service: &str,
    context: &str,
) -> Result<Option<Stored<A>>, String> {
    match entry(service, context)?.get_password() {
        Ok(json) => serde_json::from_str(&json)
            .map(Some)
            .map_err(|_| "Stored credentials are unreadable; save them again".to_string()),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Keychain error: {e}")),
    }
}

/// Stores `record` for `context`; `None` deletes the entry.
pub(crate) fn write<A: Serialize>(
    service: &str,
    context: &str,
    record: Option<&Stored<A>>,
) -> Result<(), String> {
    let entry = entry(service, context)?;
    let Some(record) = record else {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("Keychain error: {e}")),
        };
    };
    let json = serde_json::to_string(record).map_err(|e| e.to_string())?;
    entry
        .set_password(&json)
        .map_err(|e| format!("Keychain error: {e}"))
}

const MOVED: &str =
    "The saved credentials belong to another endpoint or TLS setting; save them again for this one";

const NO_CLUSTER: &str = "Enter the Elasticsearch credentials again in Preferences → Integrations: the saved ones are from before CubeLite tied them to a cluster, so it cannot tell which cluster they are for. They were not sent.";

const OTHER_CLUSTER: &str = "Enter the Elasticsearch credentials for this cluster in Preferences → Integrations: the saved ones are for another cluster, because this context now has a different server or certificate authority. They were not sent.";

/// Keychain service of the default endpoint's credentials.
fn default_service(service: &str) -> String {
    format!("{service}{DEFAULT_SERVICE_SUFFIX}")
}

/// Keychain (service, account) of the credentials saved for `context`'s
/// endpoint: the default's own service when it is the shared default.
pub(crate) fn location<'a>(service: &str, context: &'a str, shared: bool) -> (String, &'a str) {
    if shared {
        (default_service(service), DEFAULT_ACCOUNT)
    } else {
        (service.to_string(), context)
    }
}

/// The auth of a record whose binding matched, if it is for the cluster in use.
fn of_this_cluster<A: Auth>(stored: Stored<A>, wanted: Use) -> Result<Option<A>, String> {
    let Some(now) = wanted.cluster.filter(|_| stored.auth.is_secret()) else {
        return Ok(Some(stored.auth));
    };
    match stored.cluster {
        Some(cluster) if &cluster == now => Ok(Some(stored.auth)),
        Some(_) => Err(OTHER_CLUSTER.to_string()),
        None => Err(NO_CLUSTER.to_string()),
    }
}

/// The credentials for `wanted`: the context's own record, else (shared
/// endpoints only) the default's. `None` when nothing applies; an error when
/// the record that would apply was saved for another endpoint or cluster, so
/// a secret never reaches a place it was not saved for.
pub(crate) fn pick<A: Auth>(
    own: Option<Stored<A>>,
    default: impl FnOnce() -> Result<Option<Stored<A>>, String>,
    wanted: Use,
) -> Result<Option<A>, String> {
    match own {
        Some(stored) if stored.binding == wanted.binding => {
            return of_this_cluster(stored, wanted);
        }
        // Without the default, the context's own record is the only one.
        Some(_) if !wanted.shared => return Err(MOVED.to_string()),
        _ if !wanted.shared => return Ok(None),
        _ => {}
    }
    match default()? {
        None => Ok(None),
        Some(stored) if stored.binding == wanted.binding => of_this_cluster(stored, wanted),
        Some(_) => Err(MOVED.to_string()),
    }
}

fn find<A: Auth + DeserializeOwned>(
    service: &str,
    context: &str,
    wanted: Use,
) -> Result<Option<A>, String> {
    let own = read::<A>(service, context)?;
    let default = || read::<A>(&default_service(service), DEFAULT_ACCOUNT);
    pick(own, default, wanted)
}

/// Credentials stored for `context` usable for `wanted` (see [`pick`]);
/// `none` when nothing is stored.
pub(crate) fn load<A: Auth + DeserializeOwned>(
    service: &str,
    context: &str,
    wanted: Use,
    none: A,
) -> Result<A, String> {
    Ok(find(service, context, wanted)?.unwrap_or(none))
}

/// The stored credentials that apply to `wanted`, if any. Not an error for a
/// record of another endpoint: the form shows "none" then, and asks for them
/// when it is saved. One that cannot be tied to this cluster is an error,
/// which the form shows.
pub(crate) fn stored<A: Auth + DeserializeOwned>(
    service: &str,
    context: &str,
    wanted: Use,
) -> Result<Option<A>, String> {
    match find(service, context, wanted) {
        Err(e) if e == MOVED => Ok(None),
        other => other,
    }
}

/// Runs a keychain call on the blocking pool: it can block on a system
/// prompt (macOS keychain ACL) and must not stall the async runtime.
pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Auth for String {
        fn is_secret(&self) -> bool {
            self != "choice"
        }
    }

    fn external(shared: bool, binding: &str) -> Use<'_> {
        Use {
            shared,
            binding,
            cluster: None,
        }
    }

    const IN_CLUSTER: &str = "in-cluster:logging/es:9200:http";

    fn cluster(ca: &str) -> ClusterIdentity {
        serde_json::from_value(serde_json::json!({
            "server": "https://127.0.0.1:6443/", "ca_sha256": ca
        }))
        .expect("identity")
    }

    fn in_cluster(cluster: &ClusterIdentity) -> Use<'_> {
        Use {
            shared: false,
            binding: IN_CLUSTER,
            cluster: Some(cluster),
        }
    }

    #[test]
    fn an_in_cluster_secret_goes_only_to_the_cluster_it_was_saved_for() {
        let (a, b) = (cluster("a"), cluster("b"));
        let saved = || {
            let mut stored = record(IN_CLUSTER, "secret");
            if let Some(s) = &mut stored {
                s.cluster = Some(a.clone());
            }
            stored
        };
        assert_eq!(
            pick(saved(), no_default, in_cluster(&a)),
            Ok(Some("secret".to_string()))
        );
        assert_eq!(
            pick(saved(), no_default, in_cluster(&b)),
            Err(OTHER_CLUSTER.to_string())
        );
    }

    #[test]
    fn an_in_cluster_secret_without_a_cluster_is_asked_again() {
        let a = cluster("a");
        assert_eq!(
            pick(record(IN_CLUSTER, "secret"), no_default, in_cluster(&a)),
            Err(NO_CLUSTER.to_string())
        );
        // A choice holds no secret: it stays valid.
        assert_eq!(
            pick(record(IN_CLUSTER, "choice"), no_default, in_cluster(&a)),
            Ok(Some("choice".to_string()))
        );
    }

    #[test]
    fn records_are_read_by_older_and_newer_versions() {
        /// The record as 0.13.0 declares it.
        #[derive(Deserialize)]
        struct Old {
            binding: String,
            auth: String,
        }
        let mut new = record(IN_CLUSTER, "secret").expect("record");
        new.cluster = Some(cluster("a"));
        let json = serde_json::to_string(&new).expect("json");
        let old: Old = serde_json::from_str(&json).expect("an old version reads it");
        assert_eq!(
            (old.binding.as_str(), old.auth.as_str()),
            (IN_CLUSTER, "secret")
        );

        let json = r#"{"binding":"https://a","auth":"own"}"#;
        let read: Stored<String> = serde_json::from_str(json).expect("an old record");
        assert_eq!(read.cluster, None);
        // An external record is written as before.
        assert_eq!(serde_json::to_string(&read).expect("json"), json);
    }

    fn record(binding: &str, auth: &str) -> Option<Stored<String>> {
        Some(Stored {
            binding: binding.into(),
            cluster: None,
            auth: auth.into(),
        })
    }

    fn nothing_saved() -> Result<Option<Stored<String>>, String> {
        Ok(None)
    }

    fn no_default() -> Result<Option<Stored<String>>, String> {
        panic!("the default's account must not be read")
    }

    #[test]
    fn own_credentials_win_and_must_match_the_binding() {
        assert_eq!(
            pick(
                record("https://a|false", "own"),
                no_default,
                external(false, "https://a|false")
            ),
            Ok(Some("own".to_string()))
        );
        assert!(pick(
            record("https://b|false", "own"),
            no_default,
            external(false, "https://a|false")
        )
        .is_err());
        assert_eq!(
            pick(None, no_default, external(false, "https://a|false")),
            Ok(None)
        );
    }

    #[test]
    fn shared_endpoints_fall_back_to_the_default_account() {
        let default = || Ok(record("https://a|false", "default"));
        assert_eq!(
            pick(None, default, external(true, "https://a|false")),
            Ok(Some("default".to_string()))
        );
        // A stale record of the context does not hide the default's.
        assert_eq!(
            pick(
                record("https://old|false", "own"),
                default,
                external(true, "https://a|false")
            ),
            Ok(Some("default".to_string()))
        );
        assert_eq!(
            pick(
                record("https://a|false", "own"),
                no_default,
                external(true, "https://a|false")
            ),
            Ok(Some("own".to_string()))
        );
        assert_eq!(
            pick(None, nothing_saved, external(true, "https://a|false")),
            Ok(None)
        );
    }

    #[test]
    fn default_credentials_never_go_to_another_binding() {
        let default = || Ok(record("https://a|false", "default"));
        assert!(pick(None, default, external(true, "https://evil|false")).is_err());
        assert!(pick(None, default, external(true, "https://a|true")).is_err());
    }

    #[test]
    fn the_default_has_a_service_of_its_own() {
        assert_eq!(
            location("cubelite.elastic", "prod", false),
            ("cubelite.elastic".to_string(), "prod")
        );
        assert_eq!(
            location("cubelite.elastic", "prod", true),
            ("cubelite.elastic.default".to_string(), "default")
        );
        // A context named like the default's account never reaches it.
        for name in [DEFAULT_ACCOUNT, "*default*"] {
            assert_ne!(
                location("cubelite.elastic", name, false),
                location("cubelite.elastic", name, true)
            );
        }
    }
}
