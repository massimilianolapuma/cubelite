//! Elasticsearch log history and Kibana links (#483, #500).
//!
//! Endpoints (no secrets) live in the frontend's settings; credentials live
//! in the OS keychain under service `cubelite.elastic`, account = kube
//! context, bound to the endpoint they were saved for (and, for one inside
//! the cluster, to that cluster), and never travel back to the frontend.

use std::future::Future;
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
use cubelite_core::{ClusterIdentity, IdentityError, KubeClient};

use super::vault;
use super::web_ui::{http_base, open_in_browser};
use tauri::State;

use super::cache::{through, through_client, ConnCache, ConnKey, ServiceForwards};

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

const OTHER_CLUSTER: &str = "Enter the Elasticsearch credentials for this cluster in Preferences → Integrations: the saved ones are for another cluster, or the way this context reaches its cluster changed (server, certificate authority, proxy). They were not sent.";

/// Why the cluster a secret is for cannot be told, and what to do.
fn untold(e: IdentityError) -> String {
    match e {
        IdentityError::Kubeconfig(e) => e.to_string(),
        IdentityError::NoUid(reason) => format!(
            "CubeLite does not save or send Elasticsearch credentials here: it cannot tell this cluster from another one, because its certificate is not verified and its kube-system namespace cannot be read ({reason}). Add the cluster's certificate authority to the kubeconfig, or use an external https:// endpoint."
        ),
    }
}

/// Refuses the secret of an endpoint inside a cluster unless it was saved
/// for that cluster. `now` tells the cluster; it is asked only for a secret.
async fn check_cluster(
    stored: &vault::Stored<EsAuth>,
    endpoint: &EsEndpoint,
    now: impl Future<Output = Result<ClusterIdentity, IdentityError>>,
) -> Result<(), String> {
    if !is_secret(&stored.auth) || matches!(endpoint.target, EsTarget::External { .. }) {
        return Ok(());
    }
    let saved_for = stored.cluster.as_ref().ok_or(NO_CLUSTER)?;
    if *saved_for == now.await.map_err(untold)? {
        Ok(())
    } else {
        Err(OTHER_CLUSTER.to_string())
    }
}

/// Credentials stored for `context` (or the default, #528), usable only with
/// `endpoint`, on the cluster of the very client that will carry them;
/// `EsAuth::None` when nothing is stored.
async fn load_auth(
    context: &str,
    endpoint: &EsEndpoint,
    kube: Option<&KubeClient>,
) -> Result<EsAuth, String> {
    let (binding, shared, context) = (binding(endpoint)?, endpoint.shared, context.to_string());
    let stored =
        keychain(move || vault::load(KEYCHAIN_SERVICE, &context, shared, &binding)).await?;
    let Some(stored) = stored else {
        return Ok(EsAuth::None);
    };
    let now = async {
        match kube {
            Some(kube) => kube.identity().await,
            None => Err(IdentityError::NoUid("no cluster connection".to_string())),
        }
    };
    check_cluster(&stored, endpoint, now).await?;
    Ok(stored.auth)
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
async fn kube_for(key: &ConnKey, endpoint: &EsEndpoint) -> Result<Option<KubeClient>, String> {
    match endpoint.target {
        EsTarget::InCluster { .. } => kube(&key.0, &key.1).await.map(Some),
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
    let now = || through(key, &endpoint.target);
    state
        .connections
        .get_or_connect(key, endpoint, now, || async {
            let kube = kube_for(key, endpoint).await?;
            let auth = load_auth(&key.1, endpoint, kube.as_ref()).await?;
            let through = through_client(kube.as_ref()).await;
            Ok((through, open(kube.as_ref(), endpoint, &auth).await?))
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
        None => load_auth(&key.1, &endpoint, kube.as_ref()).await?,
    };
    let conn = open(kube.as_ref(), &endpoint, &auth).await?;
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
        .get_or_connect(
            &key,
            &endpoint,
            || through(&key, &endpoint.target),
            || async { Err("not connected".to_string()) },
        )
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
        EsTarget::InCluster { .. } if is_secret(&auth) => Some(
            KubeClient::identity_of(&key.0, Some(&key.1))
                .await
                .map_err(untold)?,
        ),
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

/// The auth method stored for `endpoint` (`none`, `basic`, `api-key`,
/// `bearer`, `eck-user`), never the secret; `none` when the stored one
/// belongs to another endpoint, an error that says what to do when it cannot
/// be used on the cluster the context means now.
#[tauri::command]
pub async fn elastic_auth_method(
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
) -> Result<String, String> {
    auth_method(&(kubeconfig_path, context), endpoint).await
}

async fn auth_method(key: &ConnKey, endpoint: EsEndpoint) -> Result<String, String> {
    let (binding, shared, context) = (binding(&endpoint)?, endpoint.shared, key.1.clone());
    let stored =
        keychain(move || vault::stored::<EsAuth>(KEYCHAIN_SERVICE, &context, shared, &binding))
            .await?;
    let Some(stored) = stored else {
        return Ok("none".to_string());
    };
    let now = KubeClient::identity_of(&key.0, Some(&key.1));
    check_cluster(&stored, &endpoint, now).await?;
    Ok(method(&stored.auth).to_string())
}

/// Uses ECK's `elastic` user for this in-cluster endpoint: checks it can be
/// read now, then stores only the choice (`eck-user`). The password is read
/// from the cluster at each connection, never stored, so rotations work.
#[tauri::command]
pub async fn elastic_use_eck_credentials(
    state: State<'_, ElasticState>,
    kubeconfig_path: String,
    context: String,
    endpoint: EsEndpoint,
) -> Result<String, String> {
    let EsTarget::InCluster {
        namespace, service, ..
    } = &endpoint.target
    else {
        return Err("ECK credentials apply to in-cluster endpoints only".to_string());
    };
    transport::eck_credentials(
        kube(&kubeconfig_path, &context).await?.client(),
        namespace,
        service,
    )
    .await
    .map_err(text)?;
    let c = context.clone();
    keychain(move || store_auth(&c, &endpoint, None, &EsAuth::EckUser)).await?;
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
            error.contains("cannot tell this cluster from another one")
                && error.contains("Forbidden")
                && error.contains("certificate authority"),
            "{error}"
        );
        assert_eq!(
            auth_method(&key, endpoint.clone()).await,
            Err(error.clone())
        );
        let saved = save_auth(&key, endpoint.clone(), secret()).await;
        assert_eq!(saved, Err(error));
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
            auth_method(&key, endpoint.clone()).await.as_deref(),
            Ok("api-key")
        );
        connection(&ElasticState::default(), &key, &endpoint)
            .await
            .expect("the cluster they were saved for");
        old.requests();

        for (server, ca) in [(&new, CA_A), (&old, CA_B)] {
            file.write(&server.url, ca);
            let error = refused(&key, &endpoint).await;
            assert!(error.contains("for another cluster"), "{error}");
            assert_eq!(auth_method(&key, endpoint.clone()).await, Err(error));
            assert_only_asked_its_uid(&server.requests());
        }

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
        assert_eq!(auth_method(&key, endpoint).await.as_deref(), Ok("eck-user"));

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
        assert_eq!(auth_method(&key, external).await.as_deref(), Ok("api-key"));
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
        file.write(&old.url, CA_A);
        let same = conn().await.expect("connection");
        assert!(Arc::ptr_eq(&first, &same), "the same cluster");

        file.write(&old.url, CA_B);
        let other_ca = conn().await.expect("connection");
        assert!(!Arc::ptr_eq(&first, &other_ca), "another CA");

        old.requests();
        file.write(&new.url, CA_B);
        let other_server = conn().await.expect("connection");
        assert!(!Arc::ptr_eq(&other_ca, &other_server));
        assert!(old.requests().is_empty() && !new.requests().is_empty());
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
        let stored = || vault::read::<EsAuth>(KEYCHAIN_SERVICE, &key.1).map(|r| r.is_some());

        let plain = external("http://es.example:9200");
        assert_eq!(
            save_auth(&key, plain.clone(), secret()).await,
            Err("Credentials are only sent over https://".to_string())
        );
        assert_eq!(stored(), Ok(false));

        let mut unfiltered = external("https://es.example");
        unfiltered.cluster_filter = Some(ClusterFilter {
            field: String::new(),
            value: "eu".into(),
        });
        let error = save_auth(&key, unfiltered, secret())
            .await
            .expect_err("refused");
        assert!(error.contains("but no field"), "{error}");
        assert_eq!(stored(), Ok(false));

        for url in ["https://es.example", "http://localhost:9200"] {
            save_auth(&key, external(url), secret())
                .await
                .expect("save");
            assert_eq!(stored(), Ok(true), "{url}");
        }
        // Removing them is never refused.
        save_auth(&key, plain, EsAuth::None).await.expect("remove");
        assert_eq!(stored(), Ok(false));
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
