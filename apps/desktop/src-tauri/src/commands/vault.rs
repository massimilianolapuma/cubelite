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
//! secret for it also keeps the cluster it was saved for
//! ([`ClusterIdentity`]), in a field of its own that older versions ignore;
//! whoever takes the secret compares it (`elastic::check_cluster`).

use std::sync::{Mutex, PoisonError};

use cubelite_core::integration::{DEFAULT_ACCOUNT, DEFAULT_SERVICE_SUFFIX};
use cubelite_core::ClusterIdentity;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Keychain record: the credentials and the endpoint binding they belong to.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Stored<A> {
    pub(crate) binding: String,
    /// The cluster of a secret for an endpoint inside it; none for every
    /// other record, and for those saved before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cluster: Option<ClusterIdentity>,
    pub(crate) auth: A,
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

/// Held by every write, so that one that depends on a read
/// ([`replace`]) never undoes another.
static WRITING: Mutex<()> = Mutex::new(());

/// Stores `record` for `context`; `None` deletes the entry.
pub(crate) fn write<A: Serialize>(
    service: &str,
    context: &str,
    record: Option<&Stored<A>>,
) -> Result<(), String> {
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    write_entry(service, context, record)
}

/// Stores `new` for `context` unless another record took the place of `old`.
pub(crate) fn replace<A: Serialize + DeserializeOwned + PartialEq>(
    service: &str,
    context: &str,
    old: &Stored<A>,
    new: &Stored<A>,
) -> Result<(), String> {
    let _writing = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    if read::<A>(service, context)?.as_ref() != Some(old) {
        return Ok(());
    }
    write_entry(service, context, Some(new))
}

fn write_entry<A: Serialize>(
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
    "The saved credentials belong to another endpoint or TLS setting. In Preferences → Integrations, enter them for this one, or save No authentication to remove them.";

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

/// The record usable with `binding`: the context's own record, else
/// (shared endpoints only) the default's. `None` when nothing applies; an
/// error when the record that would apply was saved for another endpoint,
/// so a secret never reaches a URL it was not saved for.
pub(crate) fn pick<A>(
    own: Option<Stored<A>>,
    default: impl FnOnce() -> Result<Option<Stored<A>>, String>,
    shared: bool,
    binding: &str,
) -> Result<Option<Stored<A>>, String> {
    match own {
        Some(stored) if stored.binding == binding => return Ok(Some(stored)),
        // Without the default, the context's own record is the only one.
        Some(_) if !shared => return Err(MOVED.to_string()),
        _ if !shared => return Ok(None),
        _ => {}
    }
    match default()? {
        None => Ok(None),
        Some(stored) if stored.binding == binding => Ok(Some(stored)),
        Some(_) => Err(MOVED.to_string()),
    }
}

/// The record stored for `context` usable with `binding` (see [`pick`]).
pub(crate) fn load<A: DeserializeOwned>(
    service: &str,
    context: &str,
    shared: bool,
    binding: &str,
) -> Result<Option<Stored<A>>, String> {
    let own = read::<A>(service, context)?;
    let default = || read::<A>(&default_service(service), DEFAULT_ACCOUNT);
    pick(own, default, shared, binding)
}

/// What the form shows of the credentials stored for an endpoint; never the
/// secret.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMethod {
    /// The method's name; `none` when nothing is stored for the endpoint.
    pub(crate) method: &'static str,
    /// Why they cannot be used now, and what to do.
    pub(crate) problem: Option<String>,
    /// What is stored belongs to another endpoint. Said, not hidden as an
    /// absence: it is known, and saving `none` removes it.
    pub(crate) other_endpoint: bool,
}

impl StoredMethod {
    pub(crate) fn of(method: &'static str, problem: Option<String>) -> Self {
        Self {
            method,
            problem,
            other_endpoint: false,
        }
    }
}

/// [`load`] for the form: the record, or what to show in its place.
pub(crate) fn stored<A: DeserializeOwned>(
    service: &str,
    context: &str,
    shared: bool,
    binding: &str,
) -> Result<Result<Stored<A>, StoredMethod>, String> {
    match load(service, context, shared, binding) {
        Ok(Some(stored)) => Ok(Ok(stored)),
        Ok(None) => Ok(Err(StoredMethod::of("none", None))),
        Err(e) if e == MOVED => Ok(Err(StoredMethod {
            other_endpoint: true,
            ..StoredMethod::of("none", Some(e))
        })),
        Err(e) => Err(e),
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
    fn records_are_read_by_older_and_newer_versions() {
        /// The record as 0.13.0 declares it.
        #[derive(Deserialize)]
        struct Old {
            binding: String,
            auth: String,
        }
        let mut new = record("in-cluster:logging/es:9200:http", "secret").expect("record");
        new.cluster = serde_json::from_value(serde_json::json!({
            "server": "https://127.0.0.1:6443/", "verified": false, "uid": "one"
        }))
        .expect("identity");
        assert!(new.cluster.is_some());
        let json = serde_json::to_string(&new).expect("json");
        let old: Old = serde_json::from_str(&json).expect("an old version reads it");
        assert_eq!((old.binding, old.auth), (new.binding, new.auth));

        let json = r#"{"binding":"https://a","auth":"own"}"#;
        let read: Stored<String> = serde_json::from_str(json).expect("an old record");
        assert_eq!(read.cluster, None);
        // An external record is written as before.
        assert_eq!(serde_json::to_string(&read).expect("json"), json);
    }

    #[test]
    fn own_credentials_win_and_must_match_the_binding() {
        assert_eq!(
            pick(
                record("https://a|false", "own"),
                no_default,
                false,
                "https://a|false"
            ),
            Ok(record("https://a|false", "own"))
        );
        assert!(pick(
            record("https://b|false", "own"),
            no_default,
            false,
            "https://a|false"
        )
        .is_err());
        assert_eq!(pick(None, no_default, false, "https://a|false"), Ok(None));
    }

    #[test]
    fn shared_endpoints_fall_back_to_the_default_account() {
        let default = || Ok(record("https://a|false", "default"));
        assert_eq!(
            pick(None, default, true, "https://a|false"),
            Ok(record("https://a|false", "default"))
        );
        // A stale record of the context does not hide the default's.
        assert_eq!(
            pick(
                record("https://old|false", "own"),
                default,
                true,
                "https://a|false"
            ),
            Ok(record("https://a|false", "default"))
        );
        assert_eq!(
            pick(
                record("https://a|false", "own"),
                no_default,
                true,
                "https://a|false"
            ),
            Ok(record("https://a|false", "own"))
        );
        assert_eq!(pick(None, nothing_saved, true, "https://a|false"), Ok(None));
    }

    #[test]
    fn default_credentials_never_go_to_another_binding() {
        let default = || Ok(record("https://a|false", "default"));
        assert!(pick(None, default, true, "https://evil|false").is_err());
        assert!(pick(None, default, true, "https://a|true").is_err());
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
