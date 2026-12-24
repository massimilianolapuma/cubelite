//! Elasticsearch log history and Kibana links (#483, #500).
//!
//! Endpoints (no secrets) live in the frontend's settings; credentials live
//! in the OS keychain under service `cubelite.elastic`, account = kube
//! context, bound to the endpoint they were saved for (and, for one inside
//! the cluster, to that cluster), and never travel back to the frontend.

use std::sync::Arc;

use cubelite_core::elastic::transport::{self, DetectedService, EsConnection, EsInfo};
use cubelite_core::elastic::{
    kibana_discover_home, kibana_discover_url as discover_url, kibana_workload_discover_url,
    ElasticError, EsAuth, EsEndpoint, EsTarget, FieldPreset, HistoryCursor, HistoryPage,
    HistoryQuery, KibanaService,
};

use cubelite_core::elastic::cluster_filter::{self, ClusterFilter};
use cubelite_core::integration;
use cubelite_core::prometheus::Workload;
use cubelite_core::{Cluster, ClusterIdentity, ExpectedCluster, KubeClient, NoUid, SameCluster};

use super::vault::{self, StoredMethod};
use super::web_ui::{http_base, open_in_browser};
use super::write_guard::WriteError;
use tauri::State;

use super::cache::{ConnCache, ConnKey, Opened, ServiceForwards};

const KEYCHAIN_SERVICE: &str = "cubelite.elastic";

/// Open connections per (kubeconfig, context), and the port-forwards to
/// in-cluster Kibanas (#505).
#[derive(Default)]
pub struct ElasticState {
    connections: ConnCache<EsEndpoint, EsConnection>,
    kibana: ServiceForwards,
}

impl ElasticState {
    /// Closes the context's connections and Kibana forwards (endpoint
    /// saved, credentials changed, disconnect).
    async fn forget(&self, context: &str, every_context: bool) {
        if every_context {
            // The default's credentials changed (#528).
            self.connections.clear().await;
        } else {
            self.connections.forget(context).await;
        }
        self.kibana.forget(context).await;
    }
}

fn binding(endpoint: &EsEndpoint) -> Result<String, String> {
    integration::check_shared(&endpoint.target, endpoint.shared)?;
    integration::binding(&endpoint.target, endpoint.skip_tls_verify)
}

/// Whether `auth` is a secret, or a choice (the ECK user, read from the
/// cluster that gets it).
fn is_secret(auth: &EsAuth) -> bool {
    !matches!(auth, EsAuth::None | EsAuth::EckUser)
}

const NO_CLUSTER: &str = "Enter the Elasticsearch credentials again in Preferences → Integrations: the saved ones are from before CubeLite tied them to a cluster, so it cannot tell which cluster they are for. They were not sent.";

const OTHER_CLUSTER: &str = "Enter the Elasticsearch credentials for this cluster in Preferences → Integrations: the saved ones are for another cluster, or the server, the certificate authority or the sign-in command of this context changed. They were not sent.";

/// Why the UID of `cluster` is not known.
fn reason(cluster: &Cluster) -> String {
    cluster
        .no_uid
        .as_ref()
        .map(ToString::to_string)
        .unwrap_or_default()
}

/// Whether the cluster answered, but does not let this user read its UID.
fn refuses(cluster: &Cluster) -> bool {
    matches!(cluster.no_uid, Some(NoUid::Refused(_)))
}

/// What to do for `cluster`, which cannot be told from another one, to be.
fn how_to_tell(cluster: &Cluster) -> &'static str {
    if !refuses(cluster) {
        "Try again when the cluster runs."
    } else if cluster.identity.is_local() {
        "Only its kube-system namespace tells it from the other clusters on this computer: use a user that can read it, or an external https:// endpoint."
    } else {
        "Its certificate is not verified, so only its kube-system namespace tells it from another one: use a user that can read it, add the cluster's certificate authority to the kubeconfig, or use an external https:// endpoint."
    }
}

/// The cluster `kube` goes to, for a secret to be saved for; what to do when
/// it cannot be told from another one.
async fn told(kube: &KubeClient) -> Result<&ClusterIdentity, String> {
    let cluster = kube.cluster().await;
    if cluster.identity.is_told() {
        return Ok(&cluster.identity);
    }
    Err(format!(
        "The Elasticsearch credentials were not saved: this cluster could not be asked which one it is ({}). {}",
        reason(cluster),
        how_to_tell(cluster)
    ))
}

/// Said for saved credentials when it is not known which cluster this is.
fn not_asked(cluster: &Cluster) -> String {
    // Entering them again is a way out only where a save is accepted.
    let what_to_do = if refuses(cluster) && cluster.identity.is_told() {
        "Use a user that can read its kube-system namespace. Enter them again only if you know that it is the same cluster."
    } else {
        how_to_tell(cluster)
    };
    format!(
        "The saved Elasticsearch credentials were not sent: this cluster could not be asked which one it is ({}). {what_to_do}",
        reason(cluster)
    )
}

/// Whether using `stored` with `endpoint` depends on the cluster.
fn is_tied(stored: &vault::Stored<EsAuth>, endpoint: &EsEndpoint) -> bool {
    is_secret(&stored.auth) && matches!(endpoint.target, EsTarget::InCluster { .. })
}

/// The cluster `kube` goes to, if it is the one `stored` was saved for.
async fn check_cluster<'a>(
    stored: &vault::Stored<EsAuth>,
    kube: &'a KubeClient,
) -> Result<&'a ClusterIdentity, String> {
    let saved_for = stored.cluster.as_ref().ok_or(NO_CLUSTER)?;
    let cluster = kube.cluster().await;
    match saved_for.same_as(&cluster.identity) {
        SameCluster::Yes => Ok(&cluster.identity),
        SameCluster::No => Err(OTHER_CLUSTER.to_string()),
        SameCluster::Unknown => Err(not_asked(cluster)),
    }
}

/// Credentials stored for `context` (or the default, #528), usable only with
/// `endpoint`, on the cluster of the very client that will carry them;
/// `EsAuth::None` when nothing is stored. A record without the UID of its
/// cluster gets it here, so that from then on only that cluster passes.
async fn load_auth(
    context: &str,
    endpoint: &EsEndpoint,
    kube: Option<&KubeClient>,
) -> Result<EsAuth, String> {
    let (binding, shared, owner) = (binding(endpoint)?, endpoint.shared, context.to_string());
    let stored = keychain(move || vault::load(KEYCHAIN_SERVICE, &owner, shared, &binding)).await?;
    let Some(stored) = stored else {
        return Ok(EsAuth::None);
    };
    if !is_tied(&stored, endpoint) {
        return Ok(stored.auth);
    }
    let now = check_cluster(&stored, kube.ok_or("No cluster connection")?).await?;
    let auth = stored.auth.clone();
    if now.has_uid() && stored.cluster.as_ref().is_some_and(|c| !c.has_uid()) {
        let completed = vault::Stored {
            binding: stored.binding.clone(),
            cluster: Some(now.clone()),
            auth: auth.clone(),
        };
        // An endpoint inside a cluster is never the shared default. They can
        // be used also when this fails; the next use tries again.
        let owner = context.to_string();
        let _ =
            keychain(move || vault::replace(KEYCHAIN_SERVICE, &owner, &stored, &completed)).await;
    }
    Ok(auth)
}

fn store_auth(
    context: &str,
    endpoint: &EsEndpoint,
    cluster: Option<ClusterIdentity>,
    auth: &EsAuth,
) -> Result<(), String> {
    let record = match auth {
        EsAuth::None => None,
        _ => Some(vault::Stored {
            binding: binding(endpoint)?,
            cluster,
            auth: auth.clone(),
        }),
    };
    let (service, account) = vault::location(KEYCHAIN_SERVICE, context, endpoint.shared);
    vault::write(&service, account, record.as_ref())
}

fn method(auth: &EsAuth) -> &'static str {
    match auth {
        EsAuth::None => "none",
        EsAuth::Basic { .. } => "basic",
        EsAuth::ApiKey { .. } => "api-key",
        EsAuth::Bearer { .. } => "bearer",
        EsAuth::EckUser => "eck-user",
    }
}

use vault::blocking as keychain;

/// A dead tunnel or a network change: the next call connects again.
fn must_reconnect<T>(result: &Result<T, ElasticError>) -> bool {
    matches!(result, Err(ElasticError::Connect(_)))
}

fn text(e: ElasticError) -> String {
    e.to_string()
}

pub(crate) async fn kube(kubeconfig_path: &str, context: &str) -> Result<KubeClient, String> {
    KubeClient::new(kubeconfig_path, Some(context))
        .await
        .map_err(|e| e.to_string())
}

/// The client `endpoint` needs: none for an external one.
async fn kube_for(key: &ConnKey, endpoint: &EsEndpoint) -> Result<Option<Arc<KubeClient>>, String> {
    match endpoint.target {
        EsTarget::InCluster { .. } => Ok(Some(Arc::new(kube(&key.0, &key.1).await?))),
        EsTarget::External { .. } => Ok(None),
    }
}

async fn open(
    kube: Option<&KubeClient>,
    endpoint: &EsEndpoint,
    auth: &EsAuth,
) -> Result<EsConnection, String> {
    transport::connect(kube.map(KubeClient::client), endpoint, auth)
        .await
        .map_err(text)
}

/// The cached connection for `endpoint`, with the stored credentials.
async fn connection(
    state: &ElasticState,
    key: &ConnKey,
    endpoint: &EsEndpoint,
) -> Result<Arc<EsConnection>, String> {
    state
        .connections
        .get_or_connect(key, endpoint, || async {
            let kube = kube_for(key, endpoint).await?;
            let auth = load_auth(&key.1, endpoint, kube.as_deref()).await?;
            let opened = Opened::through(kube.clone()).await?;
            Ok((opened, open(kube.as_deref(), endpoint, &auth).await?))
        })
        .await
}

/// Elasticsearch and Kibana services the user can see in the cluster.
#[tauri::command]
pub async fn elastic_detect(
    kubeconfig_path: String,
    context: String,
) -> Result<Vec<DetectedService>, String> {
    transport::detect(kube(&kubeconfig_path, &context).await?.client())
        .await
        .map_err(text)
}

/// Connects once and reports version, health and matching indices.
/// `auth` tests credentials before saving them; `None` uses the stored ones
/// (only when they were saved for this endpoint).
#[tauri::command]
pub async fn elastic_test(
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
    auth: Option<EsAuth>,
) -> Result<EsInfo, String> {
    let key: ConnKey = (kubeconfig_path, context);
    let kube = kube_for(&key, &endpoint).await?;
    let auth = match auth {
        Some(typed) => typed,
        None => load_auth(&key.1, &endpoint, kube.as_deref()).await?,
    };
    let conn = open(kube.as_deref(), &endpoint, &auth).await?;
    conn.info(&endpoint).await.map_err(text)
}

/// One page of a pod's history, through a cached connection.
///
/// The cache lock is never held while connecting (port-forward, kube API
/// calls, keychain), so one slow cluster cannot block other contexts.
#[tauri::command]
pub async fn elastic_search(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
    query: HistoryQuery,
) -> Result<HistoryPage, String> {
    let key: ConnKey = (kubeconfig_path, context);
    let conn = connection(&state, &key, &endpoint).await?;
    let result = conn.search(&endpoint, &query).await;
    if must_reconnect(&result) {
        state.connections.invalidate(&key, &conn).await;
    }
    result.map_err(text)
}

/// Closes the point in time of a history cursor (#531) when its search is
/// replaced or closed. Best effort and never an error: only a cached
/// connection is used (none means the PIT's tunnel is gone, and the PIT
/// expires on its own).
#[tauri::command]
pub async fn elastic_close_cursor(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
    cursor: HistoryCursor,
) -> Result<(), String> {
    let key: ConnKey = (kubeconfig_path, context);
    let cached = state
        .connections
        .get_or_connect(&key, &endpoint, || async {
            Err("not connected".to_string())
        })
        .await;
    if let Ok(conn) = cached {
        conn.close_cursor(&cursor).await;
    }
    Ok(())
}

/// Refuses to keep what would never be sent (credentials for plain http to
/// another host) or never searched (a cluster filter without its field).
fn check_savable(endpoint: &EsEndpoint, auth: &EsAuth) -> Result<(), String> {
    if *auth == EsAuth::None {
        return Ok(());
    }
    cluster_filter::check(endpoint.cluster_filter.as_ref(), endpoint.preset)?;
    if let EsTarget::External { url } = &endpoint.target {
        transport::check_external_url(url, auth).map_err(text)?;
    }
    Ok(())
}

/// Saves `auth` for the key's context (see [`elastic_save_auth`]).
async fn save_auth(key: &ConnKey, endpoint: EsEndpoint, auth: EsAuth) -> Result<(), String> {
    check_savable(&endpoint, &auth)?;
    let cluster = match endpoint.target {
        EsTarget::InCluster { .. } if is_secret(&auth) => {
            Some(told(&kube(&key.0, &key.1).await?).await?.clone())
        }
        _ => None,
    };
    let context = key.1.clone();
    keychain(move || store_auth(&context, &endpoint, cluster, &auth)).await
}

/// Saves `auth` for `context` in the keychain, bound to `endpoint` and, when
/// it is inside the cluster, to the cluster the context means now (`none`
/// deletes it), and drops the cached connections.
#[tauri::command]
pub async fn elastic_save_auth(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
    auth: EsAuth,
) -> Result<(), String> {
    let shared = endpoint.shared;
    let key: ConnKey = (kubeconfig_path, context);
    save_auth(&key, endpoint, auth).await?;
    state.forget(&key.1, shared).await;
    Ok(())
}

/// The auth method stored for `endpoint`, never the secret; `none` when the
/// stored one belongs to another endpoint, which is said. One that cannot be used here is
/// still told, with the reason: the form must not take it for `none`.
#[tauri::command]
pub async fn elastic_auth_method(
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
) -> Result<StoredMethod, String> {
    auth_method(&(kubeconfig_path, context), endpoint).await
}

async fn auth_method(key: &ConnKey, endpoint: EsEndpoint) -> Result<StoredMethod, String> {
    let (binding, shared, context) = (binding(&endpoint)?, endpoint.shared, key.1.clone());
    let stored =
        keychain(move || vault::stored::<EsAuth>(KEYCHAIN_SERVICE, &context, shared, &binding))
            .await?;
    let stored = match stored {
        Ok(stored) => stored,
        Err(shown) => return Ok(shown),
    };
    let usable = if is_tied(&stored, &endpoint) {
        match kube(&key.0, &key.1).await {
            Ok(kube) => check_cluster(&stored, &kube).await.map(|_| ()),
            Err(e) => Err(e),
        }
    } else {
        Ok(())
    };
    Ok(StoredMethod::of(method(&stored.auth), usable.err()))
}

/// Uses ECK's `elastic` user for this in-cluster endpoint: checks it can be
/// read now, then stores only the choice (`eck-user`). The password is read
/// from the cluster at each connection, never stored, so rotations work. Bound
/// to the cluster the user saw, as every command that reads a Secret (#808).
#[tauri::command]
pub async fn elastic_use_eck_credentials(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    expected: ExpectedCluster,
    endpoint: EsEndpoint,
) -> Result<String, WriteError> {
    let EsTarget::InCluster {
        namespace, service, ..
    } = &endpoint.target
    else {
        return Err(WriteError::Text(
            "ECK credentials apply to in-cluster endpoints only".to_string(),
        ));
    };
    let client = KubeClient::new_expecting(&kubeconfig_path, &context, &expected).await?;
    transport::eck_credentials(client.client(), namespace, service)
        .await
        .map_err(|e| WriteError::Text(text(e)))?;
    let c = context.clone();
    keychain(move || store_auth(&c, &endpoint, None, &EsAuth::EckUser))
        .await
        .map_err(WriteError::Text)?;
    state.forget(&context, false).await;
    Ok(method(&EsAuth::EckUser).to_string())
}

/// Closes the cached connections of `context` (their port-forwards too).
#[tauri::command]
pub async fn elastic_disconnect(
    state: State<'_, ElasticState>,
    context: String,
) -> Result<(), String> {
    state.forget(&context, false).await;
    Ok(())
}

/// Port-forward to an in-cluster Kibana (#505), reused while its pod is ready.
#[tauri::command]
pub async fn kibana_port_forward(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    service: KibanaService,
) -> Result<u16, String> {
    state.kibana.port(kubeconfig_path, context, service).await
}

/// Kibana Discover URL for a pod's logs. Every link refuses a cluster filter
/// it could not carry ([`cluster_filter::check`]).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn kibana_discover_url(
    kibana_url: String,
    preset: FieldPreset,
    namespace: String,
    pod: String,
    container: Option<String>,
    from: String,
    to: String,
    cluster_filter: Option<ClusterFilter>,
) -> Result<String, String> {
    cluster_filter::check(cluster_filter.as_ref(), preset)?;
    Ok(discover_url(
        &kibana_url,
        preset,
        &namespace,
        &pod,
        container.as_deref(),
        &from,
        &to,
        cluster_filter.as_ref(),
    ))
}

/// Opens Kibana Discover for a pod's logs in the default browser (the URL
/// is built here, see `web_ui`).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn open_kibana_discover(
    app: tauri::AppHandle,
    kibana_url: String,
    preset: FieldPreset,
    namespace: String,
    pod: String,
    container: Option<String>,
    from: String,
    to: String,
    cluster_filter: Option<ClusterFilter>,
) -> Result<(), String> {
    cluster_filter::check(cluster_filter.as_ref(), preset)?;
    let base = http_base(&kibana_url, "Kibana")?;
    let target = discover_url(
        base.as_str(),
        preset,
        &namespace,
        &pod,
        container.as_deref(),
        &from,
        &to,
        cluster_filter.as_ref(),
    );
    open_in_browser(&app, target)
}

/// Opens Kibana Discover for a workload's pods, or a whole namespace
/// without one (#526, #529): the same filter as the history.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn open_kibana_workload(
    app: tauri::AppHandle,
    kibana_url: String,
    preset: FieldPreset,
    namespace: String,
    workload: Option<Workload>,
    from: String,
    to: String,
    cluster_filter: Option<ClusterFilter>,
) -> Result<(), String> {
    cluster_filter::check(cluster_filter.as_ref(), preset)?;
    let base = http_base(&kibana_url, "Kibana")?;
    let target = kibana_workload_discover_url(
        base.as_str(),
        preset,
        &namespace,
        workload.as_ref(),
        &from,
        &to,
        cluster_filter.as_ref(),
    );
    open_in_browser(&app, target)
}

/// Opens Kibana Discover without a filter (#526).
#[tauri::command]
pub fn open_kibana_home(app: tauri::AppHandle, kibana_url: String) -> Result<(), String> {
    let base = http_base(&kibana_url, "Kibana")?;
    open_in_browser(&app, kibana_discover_home(base.as_str()))
}

#[cfg(test)]
mod tests {
    use super::super::test_cluster::{memory_keychain, ApiServer, KubeconfigFile, CA_A, CA_B};
    use super::*;

    fn in_cluster() -> EsEndpoint {
        serde_json::from_value(serde_json::json!({
            "target": { "kind": "in-cluster", "namespace": "logging", "service": "web",
                        "port": 80, "https": false },
            "indexPattern": "logs-*"
        }))
        .expect("endpoint")
    }

    fn stored(method: &'static str, problem: Option<&str>) -> Result<StoredMethod, String> {
        let problem = problem.map(str::to_string);
        Ok(StoredMethod::of(method, problem))
    }

    fn secret() -> EsAuth {
        EsAuth::ApiKey {
            key: "dummy".into(),
        }
    }

    /// Nothing went to the service: the cluster was only asked which it is.
    fn assert_only_asked_its_uid(requests: &[String]) {
        assert!(!requests.is_empty());
        for path in requests {
            assert_eq!(path, "/api/v1/namespaces/kube-system");
        }
    }

    #[tokio::test]
    async fn clusters_that_are_not_verified_are_told_by_their_uid() {
        memory_keychain();
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("es-uid", &server.url, CA_A);
        let (state, key, endpoint) = (ElasticState::default(), file.key(), in_cluster());
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        let first = connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        let same = connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        assert!(Arc::ptr_eq(&first, &same), "the same UID");
        server.requests();

        // Another cluster at the same address, the kubeconfig untouched: the
        // open connection is not used, and the credentials are not sent.
        server.set_uid(Some("another"));
        let error = match connection(&state, &key, &endpoint).await {
            Ok(_) => panic!("the connection of the old cluster was reused"),
            Err(e) => e,
        };
        assert!(error.contains("for another cluster"), "{error}");
        assert_only_asked_its_uid(&server.requests());

        // A cluster that does not tell its UID.
        server.set_uid(None);
        let error = refused(&key, &endpoint).await;
        assert!(
            error.contains("could not be asked which one it is")
                && error.contains("Forbidden")
                && error.contains("on this computer")
                && !error.contains("Enter them again")
                && !error.contains("another cluster"),
            "{error}"
        );
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            stored("api-key", Some(&error))
        );
        let error = save_auth(&key, endpoint.clone(), secret())
            .await
            .expect_err("not saved");
        assert!(
            error.contains("were not saved") && error.contains("on this computer"),
            "{error}"
        );
        assert_only_asked_its_uid(&server.requests());

        // Without a secret it can be used, but no connection is reused.
        save_auth(&key, endpoint.clone(), EsAuth::None)
            .await
            .expect("remove");
        let first = connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        let second = connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        assert!(!Arc::ptr_eq(&first, &second));
    }

    /// The error of a connection that must not be made.
    async fn refused(key: &ConnKey, endpoint: &EsEndpoint) -> String {
        match connection(&ElasticState::default(), key, endpoint).await {
            Ok(_) => panic!("connected with the stored credentials"),
            Err(e) => e,
        }
    }

    #[tokio::test]
    async fn stored_credentials_stay_on_the_cluster_they_were_saved_for() {
        memory_keychain();
        let (old, new) = (ApiServer::start().await, ApiServer::start().await);
        let file = KubeconfigFile::new("es-bound", &old.url, CA_A);
        let (key, endpoint) = (file.key(), in_cluster());
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            stored("api-key", None)
        );
        connection(&ElasticState::default(), &key, &endpoint)
            .await
            .expect("the cluster they were saved for");
        old.requests();

        file.write(&new.url, CA_A);
        let error = refused(&key, &endpoint).await;
        assert!(error.contains("for another cluster"), "{error}");
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            stored("api-key", Some(&error))
        );
        assert_only_asked_its_uid(&new.requests());

        // The same cluster at another address of this computer, as after a
        // restart of minikube or kind.
        new.set_uid(Some(&old.url));
        connection(&ElasticState::default(), &key, &endpoint)
            .await
            .expect("the same cluster on another port");
        new.set_uid(Some("another"));

        // Another file with the same context name is no way around it.
        let other = KubeconfigFile::new("es-bound", &new.url, CA_A);
        refused(&other.key(), &endpoint).await;
        // Entered again for the new cluster, they work there.
        save_auth(&other.key(), endpoint.clone(), secret())
            .await
            .expect("save");
        connection(&ElasticState::default(), &other.key(), &endpoint)
            .await
            .expect("saved for this cluster");
    }

    #[tokio::test]
    async fn in_cluster_records_of_older_versions_are_asked_again_once() {
        memory_keychain();
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("es-legacy", &server.url, CA_A);
        let (key, endpoint) = (file.key(), in_cluster());
        store_auth(&key.1, &endpoint, None, &secret()).expect("an old record");
        let error = refused(&key, &endpoint).await;
        assert!(
            error.contains("Preferences → Integrations") && error.contains("before CubeLite tied"),
            "{error}"
        );
        assert!(server.requests().is_empty(), "nothing is sent");
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        connection(&ElasticState::default(), &key, &endpoint)
            .await
            .expect("asked once");

        // The ECK user is a choice, not a secret: it needs no cluster.
        store_auth(&key.1, &endpoint, None, &EsAuth::EckUser).expect("an old record");
        assert_eq!(auth_method(&key, endpoint).await, stored("eck-user", None));

        // Nor does an external endpoint, or its removal, even without a kubeconfig.
        let key = (
            "/no/such/file".to_string(),
            "es-legacy-external".to_string(),
        );
        let external: EsEndpoint = serde_json::from_value(serde_json::json!({
            "target": { "kind": "external", "url": "https://es.example" },
            "indexPattern": "logs-*"
        }))
        .expect("endpoint");
        store_auth(&key.1, &external, None, &secret()).expect("an old record");
        assert_eq!(auth_method(&key, external).await, stored("api-key", None));
        save_auth(&key, in_cluster(), EsAuth::None)
            .await
            .expect("remove");
    }

    #[tokio::test]
    async fn a_connection_never_outlives_its_cluster() {
        memory_keychain();
        let (old, new) = (ApiServer::start().await, ApiServer::start().await);
        let file = KubeconfigFile::new("es-cache", &old.url, CA_A);
        let (state, key, endpoint) = (ElasticState::default(), file.key(), in_cluster());
        let conn = || connection(&state, &key, &endpoint);

        let first = conn().await.expect("connection");
        file.write(&old.url, CA_B);
        let same = conn().await.expect("connection");
        assert!(Arc::ptr_eq(&first, &same), "the same cluster");

        old.requests();
        file.write(&new.url, CA_B);
        let other_server = conn().await.expect("connection");
        assert!(!Arc::ptr_eq(&first, &other_server));
        assert!(old.requests().is_empty() && !new.requests().is_empty());
    }

    /// A record for `cluster`, as saved when it told `uid`.
    async fn put(key: &ConnKey, uid: Option<&str>) {
        let reached = cubelite_core::Reached::now(&key.0, Some(&key.1))
            .await
            .expect("kubeconfig");
        let mut cluster = serde_json::to_value(reached.identity()).expect("json");
        if let Some(uid) = uid {
            cluster["uid"] = uid.into();
        }
        let cluster = serde_json::from_value(cluster).expect("identity");
        store_auth(&key.1, &in_cluster(), Some(cluster), &secret()).expect("store");
    }

    #[tokio::test]
    async fn credentials_of_a_cluster_that_does_not_run_wait_for_it() {
        memory_keychain();
        // Verified, on this computer; nothing answers.
        let file = KubeconfigFile::new("es-stopped", "https://127.0.0.1:1", CA_A);
        let (key, endpoint) = (file.key(), in_cluster());
        let saved = save_auth(&key, endpoint.clone(), secret()).await;
        let error = saved.expect_err("no UID to save them for");
        assert!(
            error.contains("were not saved") && error.contains("when the cluster runs"),
            "{error}"
        );
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            stored("none", None)
        );

        put(&key, Some("one")).await;
        for port in [1, 2] {
            file.write(&format!("https://127.0.0.1:{port}"), CA_A);
            let error = refused(&key, &endpoint).await;
            assert!(
                error.contains("were not sent")
                    && error.contains("when the cluster runs")
                    && !error.contains("another cluster"),
                "{error}"
            );
            let shown = auth_method(&key, endpoint.clone()).await;
            assert_eq!(shown, stored("api-key", Some(&error)));
        }
        file.write("https://127.0.0.1:1", CA_B);
        let shown = auth_method(&key, endpoint.clone()).await;
        assert_eq!(shown, stored("api-key", Some(OTHER_CLUSTER)));
        // A kubeconfig that cannot be read does not hide them either.
        file.write_cluster("server: [");
        let shown = auth_method(&key, endpoint).await.expect("answer");
        assert!(shown.method == "api-key" && shown.problem.is_some());
    }

    /// Loopback in a spelling no kubeconfig has: verified, and it counts as
    /// remote. Nothing answers.
    const REMOTE: &str = "https://[::ffff:127.0.0.1]:1";

    #[tokio::test]
    async fn a_remote_cluster_that_refuses_its_uid_does_not_get_what_was_saved_with_one() {
        memory_keychain();
        let file = KubeconfigFile::new("es-gateway", REMOTE, CA_A);
        let (key, endpoint) = (file.key(), in_cluster());
        put(&key, Some("one")).await;
        let error = refused(&key, &endpoint).await;
        assert!(
            error.contains("could not be asked which one it is"),
            "{error}"
        );

        // Saved while it could not be read: its address and CA are enough.
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        assert_eq!(auth_method(&key, endpoint).await, stored("api-key", None));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn another_sign_in_command_is_another_cluster_while_no_uid_is_known() {
        memory_keychain();
        let file = KubeconfigFile::new("es-command", REMOTE, CA_A);
        let (key, endpoint) = (file.key(), in_cluster());
        let _runs = file.use_exec_plugin();
        put(&key, None).await;
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            stored("api-key", None)
        );
        file.use_user("{token: t}");
        assert_eq!(
            auth_method(&key, endpoint).await,
            stored("api-key", Some(OTHER_CLUSTER))
        );
    }

    #[tokio::test]
    async fn a_record_without_the_uid_gets_it_at_the_first_use() {
        memory_keychain();
        let (server, ca) = ApiServer::start_tls().await;
        let file = KubeconfigFile::new("es-complete", &server.remote_url(), &ca);
        let (key, endpoint) = (file.key(), in_cluster());
        server.set_uid(None);
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        let connect = || async { connection(&ElasticState::default(), &key, &endpoint).await };
        connect().await.expect("not known then, nor now");
        server.set_uid(Some("one"));
        connect().await.expect("not known then");
        // From now on it must be the same one, and say so.
        server.set_uid(Some("two"));
        let error = refused(&key, &endpoint).await;
        assert!(error.contains("for another cluster"), "{error}");
        server.set_uid(None);
        let error = refused(&key, &endpoint).await;
        assert!(
            error.contains("could not be asked which one it is")
                && error.contains("Enter them again only if"),
            "{error}"
        );
        server.set_uid(Some("one"));
        connect().await.expect("the same cluster");
    }

    #[tokio::test]
    async fn a_verified_cluster_on_this_computer_is_the_same_after_a_restart() {
        memory_keychain();
        let (server, ca) = ApiServer::start_tls().await;
        let file = KubeconfigFile::new("es-restart", "https://127.0.0.1:1", &ca);
        let (key, endpoint) = (file.key(), in_cluster());
        // As saved when it was at port 1.
        put(&key, Some("one")).await;
        file.write(&server.url, &ca);
        server.set_uid(Some("one"));
        connection(&ElasticState::default(), &key, &endpoint)
            .await
            .expect("the same cluster on another port");
        server.set_uid(Some("two"));
        let error = refused(&key, &endpoint).await;
        assert!(error.contains("for another cluster"), "{error}");
    }

    #[tokio::test]
    async fn what_is_stored_for_another_endpoint_is_said() {
        memory_keychain();
        let key = ("/no/such/file".to_string(), "es-moved".to_string());
        let external = |url: &str| -> EsEndpoint {
            serde_json::from_value(serde_json::json!({
                "target": { "kind": "external", "url": url }, "indexPattern": "logs-*"
            }))
            .expect("endpoint")
        };
        save_auth(&key, external("https://old.example"), secret())
            .await
            .expect("save");
        let new = external("https://new.example");
        let shown = auth_method(&key, new.clone()).await.expect("answer");
        assert!(shown.other_endpoint && shown.method == "none");
        assert!(shown.problem.expect("problem").contains("another endpoint"));
        save_auth(&key, new.clone(), EsAuth::None)
            .await
            .expect("remove");
        assert_eq!(auth_method(&key, new.clone()).await, stored("none", None));
        connection(&ElasticState::default(), &key, &new)
            .await
            .expect("nothing in the way");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_reused_connection_runs_no_exec_plugin() {
        memory_keychain();
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("es-exec", &server.url, CA_A);
        let runs = file.use_exec_plugin();
        let (state, key, endpoint) = (ElasticState::default(), file.key(), in_cluster());
        let first = connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        let (opened, _) = (runs(), server.requests());
        assert!(opened > 0);
        for _ in 0..3 {
            let same = connection(&state, &key, &endpoint)
                .await
                .expect("connection");
            assert!(Arc::ptr_eq(&first, &same));
            assert_eq!(server.requests(), ["/api/v1/namespaces/kube-system"]);
        }
        assert_eq!(runs(), opened);
    }

    #[tokio::test]
    async fn a_cluster_that_does_not_answer_is_waited_for_once() {
        memory_keychain();
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("es-hung", &server.url, CA_A);
        let (state, key, endpoint) = (ElasticState::default(), file.key(), in_cluster());
        save_auth(&key, endpoint.clone(), secret())
            .await
            .expect("save");
        connection(&state, &key, &endpoint)
            .await
            .expect("connection");
        server.hang();
        let start = std::time::Instant::now();
        let error = match connection(&state, &key, &endpoint).await {
            Ok(_) => panic!("nothing answers"),
            Err(e) => e,
        };
        assert!(error.contains("did not answer"), "{error}");
        assert!(start.elapsed().as_secs() < 20, "{:?}", start.elapsed());
    }

    #[tokio::test]
    async fn what_could_not_be_used_is_not_saved() {
        memory_keychain();
        let key = ("/no/such/file".to_string(), "es-refused".to_string());
        let external = |url: &str| -> EsEndpoint {
            serde_json::from_value(serde_json::json!({
                "target": { "kind": "external", "url": url },
                "indexPattern": "logs-*",
                "preset": "fluent-bit"
            }))
            .expect("endpoint")
        };
        let is_stored = || vault::read::<EsAuth>(KEYCHAIN_SERVICE, &key.1).map(|r| r.is_some());

        let plain = external("http://es.example:9200");
        assert_eq!(
            save_auth(&key, plain.clone(), secret()).await,
            Err("Credentials are only sent over https://".to_string())
        );
        assert_eq!(is_stored(), Ok(false));

        let mut unfiltered = external("https://es.example");
        unfiltered.cluster_filter = Some(ClusterFilter {
            field: String::new(),
            value: "eu".into(),
        });
        let error = save_auth(&key, unfiltered, secret())
            .await
            .expect_err("refused");
        assert!(error.contains("but no field"), "{error}");
        assert_eq!(is_stored(), Ok(false));

        for url in ["https://es.example", "http://localhost:9200"] {
            save_auth(&key, external(url), secret())
                .await
                .expect("save");
            assert_eq!(is_stored(), Ok(true), "{url}");
        }
        // Removing them is never refused.
        save_auth(&key, plain, EsAuth::None).await.expect("remove");
        assert_eq!(is_stored(), Ok(false));
    }

    #[test]
    fn kibana_links_refuse_a_filter_they_could_not_carry() {
        let link = |field: &str| {
            kibana_discover_url(
                "https://kb.example".into(),
                FieldPreset::FluentBit,
                "shop".into(),
                "api-0".into(),
                None,
                "now-1h".into(),
                "now".into(),
                Some(ClusterFilter {
                    field: field.into(),
                    value: "eu".into(),
                }),
            )
        };
        assert!(link("").expect_err("refused").contains("but no field"));
        assert!(link("cluster").expect("url").contains("cluster"));
    }

    #[test]
    fn only_a_lost_connection_is_opened_again() {
        let gone: Result<(), _> = Err(ElasticError::Connect("refused".into()));
        let large: Result<(), _> = Err(ElasticError::TooLarge(1));
        assert!(must_reconnect(&gone) && !must_reconnect(&large));
    }

    #[test]
    fn method_names_match_the_auth_tags() {
        for auth in [
            EsAuth::None,
            EsAuth::Basic {
                username: "u".into(),
                password: "p".into(),
            },
            EsAuth::ApiKey { key: "k".into() },
            EsAuth::Bearer { token: "t".into() },
            EsAuth::EckUser,
        ] {
            let tag = serde_json::to_value(&auth).expect("json")["method"]
                .as_str()
                .map(str::to_owned);
            assert_eq!(tag.as_deref(), Some(method(&auth)));
        }
    }
}
