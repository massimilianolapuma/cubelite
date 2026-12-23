//! Any resource kind, without a typed client: discovery of the kinds a
//! cluster serves, lists through the API server's Table (the columns
//! `kubectl get` prints) and single objects as YAML.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::{KubeClient, KubeconfigError};

/// `Accept` for aggregated discovery, as kubectl sends it: v2 (GA in 1.30),
/// v2beta1 (1.27–1.29), else the plain legacy document.
const AGGREGATED_DISCOVERY: &str = "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList,application/json";

/// One listable resource kind the cluster serves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceKindInfo {
    /// API group; `""` for the core group (`/api/v1`).
    pub group: String,
    /// The group's preferred version (the first one discovery lists).
    pub version: String,
    /// Kind, e.g. `HorizontalPodAutoscaler`.
    pub kind: String,
    /// Plural resource name used in URLs, e.g. `horizontalpodautoscalers`.
    pub plural: String,
    /// Whether objects live in a namespace.
    pub namespaced: bool,
    /// Short names (`hpa`), empty when the server lists none.
    pub short_names: Vec<String>,
}

// Serde mirrors of the `apidiscovery.k8s.io/v2` APIGroupDiscoveryList.
#[derive(Deserialize)]
struct DiscoveryList {
    kind: String,
    #[serde(default)]
    items: Vec<DiscoveryGroup>,
}

#[derive(Deserialize)]
struct DiscoveryGroup {
    #[serde(default)]
    metadata: DiscoveryMeta,
    #[serde(default)]
    versions: Vec<DiscoveryVersion>,
}

#[derive(Deserialize, Default)]
struct DiscoveryMeta {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct DiscoveryVersion {
    version: String,
    #[serde(default)]
    resources: Vec<DiscoveryResource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryResource {
    resource: String,
    #[serde(default)]
    scope: String,
    response_kind: Option<DiscoveryKind>,
    #[serde(default)]
    short_names: Vec<String>,
    #[serde(default)]
    verbs: Vec<String>,
}

#[derive(Deserialize)]
struct DiscoveryKind {
    kind: String,
}

/// The listable kinds of an aggregated discovery document (`/api` or
/// `/apis`), each at the most preferred version that serves it; `None` when `doc` is not
/// an `APIGroupDiscoveryList` (a server without aggregated discovery).
pub(crate) fn parse_aggregated(doc: &serde_json::Value) -> Option<Vec<ResourceKindInfo>> {
    let list: DiscoveryList = serde_json::from_value(doc.clone()).ok()?;
    if list.kind != "APIGroupDiscoveryList" {
        return None;
    }
    let mut kinds = Vec::new();
    for group in list.items {
        let name = group.metadata.name;
        // Versions come in preference order; a kind served only in an older
        // version keeps that version (kubectl's preferred resources).
        let mut seen = HashSet::new();
        for version in group.versions {
            for r in version.resources {
                if r.resource.contains('/') || !r.verbs.iter().any(|v| v == "list") {
                    continue;
                }
                let Some(kind) = r.response_kind else {
                    continue;
                };
                if seen.insert(r.resource.clone()) {
                    kinds.push(ResourceKindInfo {
                        group: name.clone(),
                        version: version.version.clone(),
                        kind: kind.kind,
                        plural: r.resource,
                        namespaced: r.scope == "Namespaced",
                        short_names: r.short_names,
                    });
                }
            }
        }
    }
    kinds.sort_by(|a, b| (&a.group, &a.kind).cmp(&(&b.group, &b.kind)));
    Some(kinds)
}

fn client_error(e: impl std::fmt::Display) -> KubeconfigError {
    KubeconfigError::ClientError {
        reason: e.to_string(),
    }
}

/// `Accept` for the server-side Table (what `kubectl get` prints).
const TABLE_ACCEPT: &str = "application/json;as=Table;v=v1;g=meta.k8s.io";
/// Rows per Table page, as `kubectl get` chunks.
const PAGE_SIZE: &str = "500";

/// Which resource to list or fetch: what discovery tells about a kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceRef {
    /// API group; `""` for the core group.
    pub group: String,
    pub version: String,
    pub plural: String,
    pub namespaced: bool,
}

/// One column of a Table (a `priority: 0` column definition).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TableColumn {
    pub name: String,
    /// OpenAPI type: `string`, `integer`, `number`, `boolean` or `date`.
    pub column_type: String,
    pub format: String,
    pub description: String,
}

/// One object of a Table: its identity plus the cells of [`ResourceTable::columns`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TableRow {
    pub name: String,
    pub namespace: Option<String>,
    /// RFC 3339 creation timestamp.
    pub creation_timestamp: Option<String>,
    /// Cells of the `priority: 0` columns, in column order.
    pub cells: Vec<serde_json::Value>,
}

/// A whole list as the API server's Table: the columns `kubectl get` shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResourceTable {
    pub columns: Vec<TableColumn>,
    pub rows: Vec<TableRow>,
}

// Serde mirrors of `meta.k8s.io/v1` Table (with `includeObject=Metadata`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TablePage {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    metadata: ListMeta,
    #[serde(default)]
    column_definitions: Vec<ColumnDefinition>,
    #[serde(default)]
    rows: Vec<PageRow>,
}

#[derive(Deserialize, Default)]
struct ListMeta {
    #[serde(rename = "continue")]
    cont: Option<String>,
}

#[derive(Deserialize)]
struct ColumnDefinition {
    name: String,
    #[serde(rename = "type", default)]
    column_type: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    priority: i32,
}

#[derive(Deserialize)]
struct PageRow {
    #[serde(default)]
    cells: Vec<serde_json::Value>,
    object: Option<RowObject>,
}

#[derive(Deserialize)]
struct RowObject {
    #[serde(default)]
    metadata: RowMeta,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RowMeta {
    #[serde(default)]
    name: String,
    namespace: Option<String>,
    creation_timestamp: Option<String>,
}

/// The collection URL of `resource`: in `namespace` for a namespaced kind
/// (all namespaces when `None`); a cluster-scoped kind ignores `namespace`.
pub(crate) fn resource_path(resource: &ResourceRef, namespace: Option<&str>) -> String {
    let base = if resource.group.is_empty() {
        format!("/api/{}", resource.version)
    } else {
        format!("/apis/{}/{}", resource.group, resource.version)
    };
    match namespace {
        Some(ns) if resource.namespaced => {
            format!("{base}/namespaces/{}/{}", path_segment(ns), resource.plural)
        }
        _ => format!("{base}/{}", resource.plural),
    }
}

/// Whether `value` may go into a request path as it is: lowercase letters,
/// digits, `-` and `.`, starting and ending with a letter or a digit (so no
/// `/`, and neither `.` nor `..`). Discovery's groups, versions and plurals,
/// and the names of namespaces and Secrets, are all of this form.
pub(crate) fn is_path_segment(value: &str) -> bool {
    let bytes = value.as_bytes();
    let edge = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    bytes.first().is_some_and(edge)
        && bytes.last().is_some_and(edge)
        && bytes.iter().all(|b| edge(b) || matches!(b, b'-' | b'.'))
}

/// Check a resource reference before its group, version and plural go into a
/// request path as they are ([`resource_path`]): a reference that comes from
/// the webview must not reach another resource through a `/` (#661).
///
/// # Errors
///
/// [`KubeconfigError::ClientError`] naming the first part that is not a
/// [path segment](is_path_segment); the group may be empty (the core group).
pub(crate) fn validate_ref(resource: &ResourceRef) -> Result<(), KubeconfigError> {
    let parts = [
        ("group", &resource.group, true),
        ("version", &resource.version, false),
        ("plural", &resource.plural, false),
    ];
    for (part, value, may_be_empty) in parts {
        if (may_be_empty && value.is_empty()) || is_path_segment(value) {
            continue;
        }
        return Err(client_error(format!(
            "invalid resource reference: the {part} \"{value}\" may hold only lowercase letters, digits, '-' and '.'"
        )));
    }
    Ok(())
}

/// `value` as one URL path segment: every byte outside the RFC 3986
/// unreserved set is percent-encoded. Object names of some kinds
/// (ClusterRoles, e.g.) may hold `?`, `#` or `:`.
fn path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The query of one Table page. A plain function: the serializer is not
/// `Send`, so it must not live across an `.await`.
fn table_query(cont: Option<&str>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("includeObject", "Metadata");
    query.append_pair("limit", PAGE_SIZE);
    if let Some(token) = cont {
        query.append_pair("continue", token);
    }
    query.finish()
}

/// The listable resources of one legacy `APIResourceList` not already in
/// `seen` (plural names of this group, from more preferred versions).
fn push_legacy(
    kinds: &mut Vec<ResourceKindInfo>,
    seen: &mut HashSet<String>,
    group: &str,
    version: &str,
    list: k8s_openapi::apimachinery::pkg::apis::meta::v1::APIResourceList,
) {
    for r in list.resources {
        if r.name.contains('/') || !r.verbs.iter().any(|v| v == "list") {
            continue;
        }
        if seen.insert(r.name.clone()) {
            kinds.push(ResourceKindInfo {
                group: group.to_string(),
                version: version.to_string(),
                kind: r.kind,
                plural: r.name,
                namespaced: r.namespaced,
                short_names: r.short_names.unwrap_or_default(),
            });
        }
    }
}

/// The `priority: 0` columns and their indices in a row's cells.
fn shown_columns(defs: &[ColumnDefinition]) -> (Vec<TableColumn>, Vec<usize>) {
    defs.iter()
        .enumerate()
        .filter(|(_, d)| d.priority == 0)
        .map(|(i, d)| {
            (
                TableColumn {
                    name: d.name.clone(),
                    column_type: d.column_type.clone(),
                    format: d.format.clone(),
                    description: d.description.clone(),
                },
                i,
            )
        })
        .unzip()
}

/// What one aggregated discovery request gave.
enum Aggregated {
    Kinds(Vec<ResourceKindInfo>),
    /// The server does not do aggregated discovery: use the legacy one.
    Unsupported,
}

impl KubeClient {
    /// Every listable resource kind the cluster serves (core and named
    /// groups, CRDs included), each at its group's preferred version,
    /// sorted by group and kind.
    ///
    /// One aggregated discovery request each for `/api` and `/apis`; servers
    /// without aggregated discovery (before 1.30, or 406 / 404 / a legacy
    /// document) fall back to the per-group legacy discovery.
    ///
    /// # Errors
    ///
    /// [`KubeconfigError::ClientError`] when the API server refuses or
    /// cannot be reached (a 403 keeps its status in the message).
    pub async fn discover_kinds(&self) -> Result<Vec<ResourceKindInfo>, KubeconfigError> {
        let mut kinds = Vec::new();
        for path in ["/api", "/apis"] {
            match self.aggregated(path).await? {
                Aggregated::Kinds(found) => kinds.extend(found),
                Aggregated::Unsupported => return self.legacy_kinds().await,
            }
        }
        kinds.sort_by(|a, b| (&a.group, &a.kind).cmp(&(&b.group, &b.kind)));
        Ok(kinds)
    }

    /// Every object of `resource` as the API server's Table: the
    /// `priority: 0` columns (`kubectl get` without `-o wide`) and, per row,
    /// name, namespace and creation time. Follows `continue` tokens.
    ///
    /// # Errors
    ///
    /// [`KubeconfigError::Api`] when the API server refuses (a 403 keeps its
    /// code), [`KubeconfigError::ClientError`] when it cannot be reached or
    /// answers something not a Table.
    pub async fn list_table(
        &self,
        resource: &ResourceRef,
        namespace: Option<&str>,
    ) -> Result<ResourceTable, KubeconfigError> {
        validate_ref(resource)?;
        let path = resource_path(resource, namespace);
        crate::names::check_scope(namespace)?;
        let mut columns: Option<(Vec<TableColumn>, Vec<usize>)> = None;
        let mut rows = Vec::new();
        let mut cont: Option<String> = None;
        let mut seen_tokens = HashSet::new();
        loop {
            let query = table_query(cont.as_deref());
            let request = http::Request::get(format!("{path}?{query}"))
                .header(http::header::ACCEPT, TABLE_ACCEPT)
                .body(Vec::new())
                .map_err(client_error)?;
            let page: TablePage = self
                .client()
                .request(request)
                .await
                .map_err(crate::error::api_error)?;
            if page.kind != "Table" {
                return Err(client_error(format!(
                    "the API server answered {} instead of a Table for {path}",
                    if page.kind.is_empty() {
                        "an unknown document"
                    } else {
                        &page.kind
                    }
                )));
            }
            let (_, keep) = columns.get_or_insert_with(|| shown_columns(&page.column_definitions));
            let keep = keep.clone();
            rows.extend(page.rows.into_iter().map(|row| {
                let meta = row.object.map(|o| o.metadata).unwrap_or_default();
                TableRow {
                    name: meta.name,
                    namespace: meta.namespace,
                    creation_timestamp: meta.creation_timestamp,
                    cells: keep
                        .iter()
                        .map(|&i| row.cells.get(i).cloned().unwrap_or(serde_json::Value::Null))
                        .collect(),
                }
            }));
            match page.metadata.cont.filter(|c| !c.is_empty()) {
                Some(next) if !seen_tokens.insert(next.clone()) => {
                    return Err(client_error(format!(
                        "the API server repeated a continue token for {path}"
                    )));
                }
                Some(next) => cont = Some(next),
                None => break,
            }
        }
        let columns = columns.map(|(c, _)| c).unwrap_or_default();
        Ok(ResourceTable { columns, rows })
    }

    /// One object of `resource` as YAML, `managedFields` stripped (like
    /// `kubectl get -o yaml`). A cluster-scoped kind ignores `namespace`.
    ///
    /// # Errors
    ///
    /// [`KubeconfigError::ClientError`] when `name` is empty, a namespaced
    /// kind has no `namespace`, the namespace or name is not valid (#671)
    /// (all without a request), the API server
    /// refuses (a 403 keeps its status in the message) or the object does
    /// not exist.
    pub async fn get_dynamic_yaml(
        &self,
        resource: &ResourceRef,
        namespace: Option<&str>,
        name: &str,
    ) -> Result<String, KubeconfigError> {
        validate_ref(resource)?;
        if name.is_empty() {
            return Err(client_error("an object name is required"));
        }
        if resource.namespaced && namespace.is_none_or(str::is_empty) {
            return Err(client_error(format!(
                "{} is namespaced: a namespace is required",
                resource.plural
            )));
        }
        crate::names::check_scope(namespace)?;
        crate::names::check_any_name(name)?;
        let path = format!(
            "{}/{}",
            resource_path(resource, namespace),
            path_segment(name)
        );
        self.yaml_at(&path).await
    }

    /// The object at `path` as YAML: managedFields stripped, and redacted if
    /// the answer is a Secret or a list of them, whatever the path asked for.
    async fn yaml_at(&self, path: &str) -> Result<String, KubeconfigError> {
        let request = http::Request::get(path)
            .body(Vec::new())
            .map_err(client_error)?;
        let object: serde_json::Value =
            self.client().request(request).await.map_err(client_error)?;
        crate::client::to_clean_yaml(&object)
    }

    async fn aggregated(&self, path: &str) -> Result<Aggregated, KubeconfigError> {
        let request = http::Request::get(path)
            .header(http::header::ACCEPT, AGGREGATED_DISCOVERY)
            .body(Vec::new())
            .map_err(client_error)?;
        match self.client().request::<serde_json::Value>(request).await {
            Ok(doc) => {
                Ok(parse_aggregated(&doc).map_or(Aggregated::Unsupported, Aggregated::Kinds))
            }
            Err(kube::Error::Api(status)) if status.code == 406 || status.code == 404 => {
                Ok(Aggregated::Unsupported)
            }
            Err(e) => Err(client_error(e)),
        }
    }

    /// Legacy discovery (`/api`, `/apis` and one request per group
    /// version). A group version that fails (an APIService down, e.g.
    /// metrics-server) is skipped, as kubectl does, instead of failing all.
    async fn legacy_kinds(&self) -> Result<Vec<ResourceKindInfo>, KubeconfigError> {
        let client = self.client();
        let mut kinds = Vec::new();
        let core = client
            .list_core_api_versions()
            .await
            .map_err(client_error)?;
        let mut seen = HashSet::new();
        for version in &core.versions {
            if let Ok(list) = client.list_core_api_resources(version).await {
                push_legacy(&mut kinds, &mut seen, "", version, list);
            }
        }
        let groups = client.list_api_groups().await.map_err(client_error)?;
        for group in groups.groups {
            let preferred = group.preferred_version.as_ref().map(|v| v.version.clone());
            let mut versions: Vec<_> = group.versions.iter().collect();
            // Preferred version first, then the order the server lists.
            versions.sort_by_key(|v| Some(&v.version) != preferred.as_ref());
            let mut seen = HashSet::new();
            for v in versions {
                if let Ok(list) = client.list_api_group_resources(&v.group_version).await {
                    push_legacy(&mut kinds, &mut seen, &group.name, &v.version, list);
                }
            }
        }
        kinds.sort_by(|a, b| (&a.group, &a.kind).cmp(&(&b.group, &b.kind)));
        Ok(kinds)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apis_doc() -> serde_json::Value {
        serde_json::json!({
            "kind": "APIGroupDiscoveryList", "apiVersion": "apidiscovery.k8s.io/v2",
            "items": [{
                "metadata": {"name": "autoscaling"},
                "versions": [
                    {"version": "v2", "resources": [{
                        "resource": "horizontalpodautoscalers", "scope": "Namespaced",
                        "responseKind": {"group": "autoscaling", "version": "v2", "kind": "HorizontalPodAutoscaler"},
                        "shortNames": ["hpa"], "verbs": ["get", "list", "watch"],
                        "subresources": [{"subresource": "status"}]
                    }]},
                    {"version": "v1", "resources": [{
                        "resource": "horizontalpodautoscalers", "scope": "Namespaced",
                        "responseKind": {"group": "autoscaling", "version": "v1", "kind": "HorizontalPodAutoscaler"},
                        "verbs": ["get", "list"]
                    }]}
                ]
            }]
        })
    }

    fn core_doc() -> serde_json::Value {
        serde_json::json!({
            "kind": "APIGroupDiscoveryList", "apiVersion": "apidiscovery.k8s.io/v2",
            "items": [{"metadata": {}, "versions": [{"version": "v1", "resources": [
                {"resource": "namespaces", "scope": "Cluster",
                 "responseKind": {"group": "", "version": "v1", "kind": "Namespace"}, "shortNames": ["ns"], "verbs": ["list"]},
                {"resource": "bindings", "scope": "Namespaced",
                 "responseKind": {"group": "", "version": "v1", "kind": "Binding"}, "verbs": ["create"]}
            ]}]}]
        })
    }

    #[test]
    fn parse_aggregated_reads_kinds_with_the_preferred_version() {
        let kinds = parse_aggregated(&apis_doc()).expect("aggregated");
        assert_eq!(
            kinds,
            vec![ResourceKindInfo {
                group: "autoscaling".into(),
                version: "v2".into(),
                kind: "HorizontalPodAutoscaler".into(),
                plural: "horizontalpodautoscalers".into(),
                namespaced: true,
                short_names: vec!["hpa".into()],
            }]
        );
    }

    #[test]
    fn parse_aggregated_skips_unlistable_and_reads_the_core_group() {
        let kinds = parse_aggregated(&core_doc()).expect("aggregated");
        assert_eq!(kinds.len(), 1);
        assert_eq!(
            (
                kinds[0].group.as_str(),
                kinds[0].kind.as_str(),
                kinds[0].namespaced
            ),
            ("", "Namespace", false)
        );
    }

    use crate::test_support::{mock_client, requests};
    use http::StatusCode;
    use std::sync::{Arc, Mutex};

    const AGGREGATED: &str = "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList,application/json";

    #[tokio::test]
    async fn discover_kinds_asks_for_aggregated_discovery_on_api_and_apis() {
        let (client, server) = mock_client(|_, uri| match uri {
            "/api" => (StatusCode::OK, core_doc()),
            "/apis" => (StatusCode::OK, apis_doc()),
            other => panic!("unexpected {other}"),
        });
        let kinds = client.discover_kinds().await.expect("discover");
        assert_eq!(
            kinds.iter().map(|k| k.kind.as_str()).collect::<Vec<_>>(),
            vec!["Namespace", "HorizontalPodAutoscaler"]
        );
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|s| s.accept.as_deref() == Some(AGGREGATED)));
    }

    #[tokio::test]
    async fn discover_kinds_falls_back_to_legacy_discovery_on_406() {
        // The first /api answers 406 to the aggregated Accept; legacy follows.
        let refused = Arc::new(Mutex::new(false));
        let (client, _server) = mock_client(move |_, uri| {
            let mut done = refused.lock().expect("lock");
            if uri == "/api" && !*done {
                *done = true;
                return (
                    StatusCode::NOT_ACCEPTABLE,
                    serde_json::json!({
                        "kind": "Status", "apiVersion": "v1", "status": "Failure", "code": 406, "reason": "NotAcceptable"
                    }),
                );
            }
            match uri {
                "/api" => (
                    StatusCode::OK,
                    serde_json::json!({"kind": "APIVersions", "versions": ["v1"], "serverAddressByClientCIDRs": []}),
                ),
                "/api/v1" => (
                    StatusCode::OK,
                    serde_json::json!({"kind": "APIResourceList", "groupVersion": "v1", "resources": [
                        {"name": "namespaces", "singularName": "namespace", "namespaced": false, "kind": "Namespace", "verbs": ["list"], "shortNames": ["ns"]},
                        {"name": "namespaces/status", "singularName": "", "namespaced": false, "kind": "Namespace", "verbs": ["get"]}
                    ]}),
                ),
                "/apis" => (
                    StatusCode::OK,
                    serde_json::json!({"kind": "APIGroupList", "apiVersion": "v1", "groups": [{
                        "name": "autoscaling",
                        "versions": [{"groupVersion": "autoscaling/v2", "version": "v2"}, {"groupVersion": "autoscaling/v1", "version": "v1"}],
                        "preferredVersion": {"groupVersion": "autoscaling/v2", "version": "v2"}
                    }]}),
                ),
                "/apis/autoscaling/v2" | "/apis/autoscaling/v1" => {
                    let version = uri.rsplit('/').next().unwrap_or("v2");
                    (
                        StatusCode::OK,
                        serde_json::json!({"kind": "APIResourceList", "groupVersion": format!("autoscaling/{version}"), "resources": [
                            {"name": "horizontalpodautoscalers", "singularName": "horizontalpodautoscaler", "namespaced": true, "kind": "HorizontalPodAutoscaler", "verbs": ["list"]}
                        ]}),
                    )
                }
                other => panic!("unexpected {other}"),
            }
        });
        let kinds = client.discover_kinds().await.expect("discover");
        let found: Vec<(&str, &str, &str, bool)> = kinds
            .iter()
            .map(|k| {
                (
                    k.group.as_str(),
                    k.version.as_str(),
                    k.kind.as_str(),
                    k.namespaced,
                )
            })
            .collect();
        assert_eq!(
            found,
            vec![
                ("", "v1", "Namespace", false),
                ("autoscaling", "v2", "HorizontalPodAutoscaler", true)
            ]
        );
    }

    #[tokio::test]
    async fn discover_kinds_reports_403() {
        let (client, _server) = mock_client(|_, _| {
            (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "kind": "Status", "apiVersion": "v1", "status": "Failure", "code": 403, "reason": "Forbidden", "message": "forbidden"
                }),
            )
        });
        let err = client.discover_kinds().await.expect_err("403");
        let text = err.to_string();
        assert!(text.contains("403") || text.contains("orbidden"), "{text}");
    }

    const TABLE: &str = "application/json;as=Table;v=v1;g=meta.k8s.io";

    fn hpa_ref() -> ResourceRef {
        ResourceRef {
            group: "autoscaling".into(),
            version: "v2".into(),
            plural: "horizontalpodautoscalers".into(),
            namespaced: true,
        }
    }

    fn table(rows: serde_json::Value, cont: Option<&str>) -> serde_json::Value {
        serde_json::json!({
            "kind": "Table", "apiVersion": "meta.k8s.io/v1",
            "metadata": {"resourceVersion": "1", "continue": cont},
            "columnDefinitions": [
                {"name": "Name", "type": "string", "format": "name", "description": "name", "priority": 0},
                {"name": "Reference", "type": "string", "format": "", "description": "ref", "priority": 0},
                {"name": "Targets", "type": "string", "format": "", "description": "targets", "priority": 0},
                {"name": "Age", "type": "date", "format": "", "description": "age", "priority": 0},
                {"name": "Selector", "type": "string", "format": "", "description": "sel", "priority": 1}
            ],
            "rows": rows
        })
    }

    fn row(name: &str) -> serde_json::Value {
        serde_json::json!({
            "cells": [name, "Deployment/web", "5%/80%", "6d", "app=web"],
            "object": {"kind": "PartialObjectMetadata", "apiVersion": "meta.k8s.io/v1",
                "metadata": {"name": name, "namespace": "shop", "creationTimestamp": "2026-11-01T10:00:00Z"}}
        })
    }

    #[test]
    fn resource_path_covers_core_named_namespaced_and_cluster_scope() {
        let pods = ResourceRef {
            group: "".into(),
            version: "v1".into(),
            plural: "pods".into(),
            namespaced: true,
        };
        let pv = ResourceRef {
            group: "".into(),
            version: "v1".into(),
            plural: "persistentvolumes".into(),
            namespaced: false,
        };
        assert_eq!(
            resource_path(&pods, Some("shop")),
            "/api/v1/namespaces/shop/pods"
        );
        assert_eq!(resource_path(&pods, None), "/api/v1/pods");
        assert_eq!(
            resource_path(&hpa_ref(), Some("shop")),
            "/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers"
        );
        assert_eq!(
            resource_path(&pv, Some("shop")),
            "/api/v1/persistentvolumes"
        );
    }

    #[tokio::test]
    async fn list_table_keeps_priority_zero_columns_and_reads_row_metadata() {
        let (client, server) =
            mock_client(|_, _| (StatusCode::OK, table(serde_json::json!([row("web")]), None)));
        let t = client
            .list_table(&hpa_ref(), Some("shop"))
            .await
            .expect("table");
        assert_eq!(
            t.columns
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Name", "Reference", "Targets", "Age"]
        );
        assert_eq!(t.columns[3].column_type, "date");
        assert_eq!(t.rows.len(), 1);
        assert_eq!(t.rows[0].cells.len(), 4);
        assert_eq!(t.rows[0].cells[2], serde_json::json!("5%/80%"));
        assert_eq!(t.rows[0].name, "web");
        assert_eq!(t.rows[0].namespace.as_deref(), Some("shop"));
        assert_eq!(
            t.rows[0].creation_timestamp.as_deref(),
            Some("2026-11-01T10:00:00Z")
        );
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].accept.as_deref(), Some(TABLE));
        assert!(seen[0]
            .uri
            .starts_with("/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers?"));
        assert!(seen[0].uri.contains("includeObject=Metadata"));
        assert!(seen[0].uri.contains("limit=500"));
    }

    #[tokio::test]
    async fn list_table_follows_continue_tokens() {
        let (client, server) = mock_client(|_, uri| {
            if uri.contains("continue=abc%3D") {
                (StatusCode::OK, table(serde_json::json!([row("b")]), None))
            } else {
                (
                    StatusCode::OK,
                    table(serde_json::json!([row("a")]), Some("abc=")),
                )
            }
        });
        let t = client.list_table(&hpa_ref(), None).await.expect("table");
        assert_eq!(
            t.rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), 2);
        assert!(seen[0]
            .uri
            .starts_with("/apis/autoscaling/v2/horizontalpodautoscalers?"));
    }

    #[tokio::test]
    async fn list_table_with_no_rows_still_returns_columns() {
        let (client, _server) =
            mock_client(|_, _| (StatusCode::OK, table(serde_json::json!([]), None)));
        let t = client
            .list_table(&hpa_ref(), Some("shop"))
            .await
            .expect("table");
        assert_eq!(t.columns.len(), 4);
        assert!(t.rows.is_empty());
    }

    #[tokio::test]
    async fn list_table_reports_403() {
        let (client, _server) = mock_client(|_, _| {
            (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "kind": "Status", "apiVersion": "v1", "status": "Failure", "code": 403, "reason": "Forbidden", "message": "forbidden"
                }),
            )
        });
        let text = client
            .list_table(&hpa_ref(), Some("shop"))
            .await
            .expect_err("403")
            .to_string();
        assert!(text.contains("403") || text.contains("orbidden"), "{text}");
    }

    #[tokio::test]
    async fn get_dynamic_yaml_fetches_the_object_and_strips_managed_fields() {
        let pdb = ResourceRef {
            group: "policy".into(),
            version: "v1".into(),
            plural: "poddisruptionbudgets".into(),
            namespaced: true,
        };
        let (client, server) = mock_client(|_, _| {
            (
                StatusCode::OK,
                serde_json::json!({
                    "apiVersion": "policy/v1", "kind": "PodDisruptionBudget",
                    "metadata": {"name": "web", "namespace": "shop", "managedFields": [{"manager": "kubectl"}]},
                    "spec": {"minAvailable": 1}
                }),
            )
        });
        let yaml = client
            .get_dynamic_yaml(&pdb, Some("shop"), "web")
            .await
            .expect("yaml");
        assert!(yaml.contains("name: web"), "{yaml}");
        assert!(yaml.contains("minAvailable: 1"), "{yaml}");
        assert!(!yaml.contains("managedFields"), "{yaml}");
        let seen = requests(client, server).await;
        assert_eq!(
            seen[0].uri,
            "/apis/policy/v1/namespaces/shop/poddisruptionbudgets/web"
        );
    }

    #[tokio::test]
    async fn get_dynamic_yaml_of_a_cluster_scoped_core_type() {
        let pv = ResourceRef {
            group: "".into(),
            version: "v1".into(),
            plural: "persistentvolumes".into(),
            namespaced: false,
        };
        let (client, server) = mock_client(|_, _| {
            (
                StatusCode::OK,
                serde_json::json!({"apiVersion": "v1", "kind": "PersistentVolume", "metadata": {"name": "pv-1"}}),
            )
        });
        let yaml = client
            .get_dynamic_yaml(&pv, Some("shop"), "pv-1")
            .await
            .expect("yaml");
        assert!(yaml.contains("kind: PersistentVolume"), "{yaml}");
        let seen = requests(client, server).await;
        assert_eq!(seen[0].uri, "/api/v1/persistentvolumes/pv-1");
    }

    #[tokio::test]
    async fn get_dynamic_yaml_reports_403() {
        let (client, _server) = mock_client(|_, _| {
            (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "kind": "Status", "apiVersion": "v1", "status": "Failure", "code": 403, "reason": "Forbidden", "message": "forbidden"
                }),
            )
        });
        let text = client
            .get_dynamic_yaml(&hpa_ref(), Some("shop"), "web")
            .await
            .expect_err("403")
            .to_string();
        assert!(text.contains("403") || text.contains("orbidden"), "{text}");
    }

    #[test]
    fn resource_path_encodes_the_namespace() {
        assert_eq!(
            resource_path(&hpa_ref(), Some("a b?c")),
            "/apis/autoscaling/v2/namespaces/a%20b%3Fc/horizontalpodautoscalers"
        );
    }

    #[tokio::test]
    async fn get_dynamic_yaml_encodes_the_object_name() {
        let cr = ResourceRef {
            group: "rbac.authorization.k8s.io".into(),
            version: "v1".into(),
            plural: "clusterroles".into(),
            namespaced: false,
        };
        let (client, server) = mock_client(|_, _| {
            (
                StatusCode::OK,
                serde_json::json!({"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRole", "metadata": {"name": "r"}}),
            )
        });
        // Kubernetes accepts these as RBAC names (only `/`, `%`, `.` and
        // `..` are refused for every kind): encoded, each stays one segment.
        let names = [
            (
                "system:controller:job-controller",
                "system%3Acontroller%3Ajob-controller",
            ),
            ("system:a?b#c", "system%3Aa%3Fb%23c"),
            ("my role", "my%20role"),
        ];
        for (name, _) in names {
            client
                .get_dynamic_yaml(&cr, None, name)
                .await
                .expect("yaml");
        }
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), names.len());
        for ((_, encoded), request) in names.iter().zip(&seen) {
            assert_eq!(
                request.uri,
                format!("/apis/rbac.authorization.k8s.io/v1/clusterroles/{encoded}")
            );
        }
    }

    #[tokio::test]
    async fn get_dynamic_yaml_rejects_an_empty_name_without_a_request() {
        let (client, server) = mock_client(|_, _| (StatusCode::OK, serde_json::json!({})));
        let text = client
            .get_dynamic_yaml(&hpa_ref(), Some("shop"), "")
            .await
            .expect_err("empty name")
            .to_string();
        assert!(text.contains("name"), "{text}");
        assert!(requests(client, server).await.is_empty());
    }

    #[tokio::test]
    async fn get_dynamic_yaml_rejects_a_namespaced_kind_without_namespace() {
        let (client, server) = mock_client(|_, _| (StatusCode::OK, serde_json::json!({})));
        for ns in [None, Some("")] {
            let text = client
                .get_dynamic_yaml(&hpa_ref(), ns, "web")
                .await
                .expect_err("no namespace")
                .to_string();
            assert!(text.contains("namespace"), "{text}");
        }
        assert!(requests(client, server).await.is_empty());
    }

    #[tokio::test]
    async fn list_table_fails_on_a_repeated_continue_token() {
        let (client, _server) = mock_client(|_, _| {
            (
                StatusCode::OK,
                table(serde_json::json!([row("a")]), Some("same")),
            )
        });
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            client.list_table(&hpa_ref(), None),
        )
        .await
        .expect("list_table must not loop forever");
        let text = result.expect_err("repeated token").to_string();
        assert!(text.contains("continue"), "{text}");
    }

    /// Tauri commands spawn these futures on a multi-threaded runtime.
    #[tokio::test]
    async fn the_client_futures_are_send() {
        fn assert_send<T: Send>(_: &T) {}
        let (client, _server) = mock_client(|_, _| (StatusCode::OK, serde_json::json!({})));
        let r = hpa_ref();
        assert_send(&client.discover_kinds());
        assert_send(&client.list_table(&r, None));
        assert_send(&client.get_dynamic_yaml(&r, None, "x"));
    }

    #[test]
    fn parse_aggregated_keeps_kinds_served_only_in_an_older_version() {
        // kube-prometheus-stack: Alertmanager in v1 (preferred), AlertmanagerConfig only in v1alpha1.
        let doc = serde_json::json!({
            "kind": "APIGroupDiscoveryList", "apiVersion": "apidiscovery.k8s.io/v2",
            "items": [{"metadata": {"name": "monitoring.coreos.com"}, "versions": [
                {"version": "v1", "resources": [
                    {"resource": "alertmanagers", "scope": "Namespaced",
                     "responseKind": {"group": "monitoring.coreos.com", "version": "v1", "kind": "Alertmanager"}, "verbs": ["list"]}
                ]},
                {"version": "v1alpha1", "resources": [
                    {"resource": "alertmanagers", "scope": "Namespaced",
                     "responseKind": {"group": "monitoring.coreos.com", "version": "v1alpha1", "kind": "Alertmanager"}, "verbs": ["list"]},
                    {"resource": "alertmanagerconfigs", "scope": "Namespaced",
                     "responseKind": {"group": "monitoring.coreos.com", "version": "v1alpha1", "kind": "AlertmanagerConfig"}, "verbs": ["list"]}
                ]}
            ]}]
        });
        let kinds = parse_aggregated(&doc).expect("aggregated");
        let found: Vec<(&str, &str)> = kinds
            .iter()
            .map(|k| (k.kind.as_str(), k.version.as_str()))
            .collect();
        assert_eq!(
            found,
            vec![("Alertmanager", "v1"), ("AlertmanagerConfig", "v1alpha1")]
        );
    }

    #[tokio::test]
    async fn legacy_discovery_skips_a_broken_group_and_merges_versions() {
        // A plain APIGroupList answers the aggregated Accept (no aggregated discovery);
        // metrics.k8s.io is down (503); monitoring has a kind only in its older version.
        let (client, _server) = mock_client(|_, uri| match uri {
            "/api" => (
                StatusCode::OK,
                serde_json::json!({"kind": "APIVersions", "versions": ["v1"], "serverAddressByClientCIDRs": []}),
            ),
            "/api/v1" => (
                StatusCode::OK,
                serde_json::json!({"kind": "APIResourceList", "groupVersion": "v1", "resources": [
                    {"name": "pods", "singularName": "pod", "namespaced": true, "kind": "Pod", "verbs": ["list"], "shortNames": ["po"]}
                ]}),
            ),
            "/apis" => (
                StatusCode::OK,
                serde_json::json!({"kind": "APIGroupList", "apiVersion": "v1", "groups": [
                    {"name": "metrics.k8s.io", "versions": [{"groupVersion": "metrics.k8s.io/v1beta1", "version": "v1beta1"}],
                     "preferredVersion": {"groupVersion": "metrics.k8s.io/v1beta1", "version": "v1beta1"}},
                    {"name": "monitoring.coreos.com",
                     "versions": [{"groupVersion": "monitoring.coreos.com/v1alpha1", "version": "v1alpha1"}, {"groupVersion": "monitoring.coreos.com/v1", "version": "v1"}],
                     "preferredVersion": {"groupVersion": "monitoring.coreos.com/v1", "version": "v1"}}
                ]}),
            ),
            "/apis/metrics.k8s.io/v1beta1" => (
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::json!({
                    "kind": "Status", "apiVersion": "v1", "status": "Failure", "code": 503, "reason": "ServiceUnavailable"
                }),
            ),
            "/apis/monitoring.coreos.com/v1" => (
                StatusCode::OK,
                serde_json::json!({"kind": "APIResourceList", "groupVersion": "monitoring.coreos.com/v1", "resources": [
                    {"name": "alertmanagers", "singularName": "alertmanager", "namespaced": true, "kind": "Alertmanager", "verbs": ["list"]}
                ]}),
            ),
            "/apis/monitoring.coreos.com/v1alpha1" => (
                StatusCode::OK,
                serde_json::json!({"kind": "APIResourceList", "groupVersion": "monitoring.coreos.com/v1alpha1", "resources": [
                    {"name": "alertmanagers", "singularName": "alertmanager", "namespaced": true, "kind": "Alertmanager", "verbs": ["list"]},
                    {"name": "alertmanagerconfigs", "singularName": "alertmanagerconfig", "namespaced": true, "kind": "AlertmanagerConfig", "verbs": ["list"]}
                ]}),
            ),
            other => panic!("unexpected {other}"),
        });
        let kinds = client
            .discover_kinds()
            .await
            .expect("discover despite a broken group");
        let found: Vec<(&str, &str, &str)> = kinds
            .iter()
            .map(|k| (k.group.as_str(), k.version.as_str(), k.kind.as_str()))
            .collect();
        assert_eq!(
            found,
            vec![
                ("", "v1", "Pod"),
                ("monitoring.coreos.com", "v1", "Alertmanager"),
                ("monitoring.coreos.com", "v1alpha1", "AlertmanagerConfig"),
            ]
        );
        assert_eq!(kinds[0].short_names, vec!["po".to_string()]);
    }

    #[tokio::test]
    async fn list_table_rejects_an_answer_that_is_not_a_table() {
        let (client, _server) = mock_client(|_, _| {
            (
                StatusCode::OK,
                serde_json::json!({"kind": "HorizontalPodAutoscalerList", "apiVersion": "autoscaling/v2", "metadata": {}, "items": []}),
            )
        });
        let text = client
            .list_table(&hpa_ref(), Some("shop"))
            .await
            .expect_err("not a table")
            .to_string();
        assert!(text.contains("Table"), "{text}");
    }

    /// References as discovery and the app's fixtures give them.
    fn real_refs() -> Vec<ResourceRef> {
        [
            ("", "v1", "pods"),
            ("", "v1", "persistentvolumes"),
            ("apps", "v1", "daemonsets"),
            ("autoscaling", "v2", "horizontalpodautoscalers"),
            ("networking.k8s.io", "v1", "ingressclasses"),
            ("rbac.authorization.k8s.io", "v1", "clusterrolebindings"),
            ("monitoring.coreos.com", "v1alpha1", "alertmanagerconfigs"),
            ("elasticsearch.k8s.elastic.co", "v1", "elasticsearches"),
            ("cert-manager.io", "v1", "certificaterequests"),
            ("acme.cert-manager.io", "v1beta1", "challenges"),
            // A CRD's plural may hold a hyphen.
            ("example.com", "v1", "backup-schedules"),
        ]
        .into_iter()
        .map(|(group, version, plural)| ResourceRef {
            group: group.into(),
            version: version.into(),
            plural: plural.into(),
            namespaced: true,
        })
        .collect()
    }

    #[test]
    fn validate_ref_accepts_what_discovery_returns() {
        for r in real_refs() {
            assert!(validate_ref(&r).is_ok(), "{r:?}");
        }
        assert!(validate_ref(&hpa_ref()).is_ok());
    }

    #[test]
    fn validate_ref_rejects_anything_that_is_not_one_path_segment() {
        let base = hpa_ref();
        for bad in [
            "",
            ".",
            "..",
            "namespaces/shop/secrets",
            "a b",
            "Pods",
            "-pods",
            "pods-",
            "pods.",
            "a%2Fb",
            "a?b",
            "a#b",
            "a\\b",
        ] {
            let plural = ResourceRef {
                plural: bad.into(),
                ..base.clone()
            };
            let version = ResourceRef {
                version: bad.into(),
                ..base.clone()
            };
            assert!(validate_ref(&plural).is_err(), "plural {bad:?}");
            assert!(validate_ref(&version).is_err(), "version {bad:?}");
            if !bad.is_empty() {
                let group = ResourceRef {
                    group: bad.into(),
                    ..base.clone()
                };
                assert!(validate_ref(&group).is_err(), "group {bad:?}");
            }
        }
        let text = validate_ref(&ResourceRef {
            plural: "namespaces/shop/secrets".into(),
            ..base
        })
        .expect_err("slash")
        .to_string();
        assert!(text.contains("plural"), "{text}");
    }

    /// A reference built to reach Secrets through its plural: one Secret,
    /// and the SecretList of a namespace.
    fn secret_reaching_refs() -> Vec<(ResourceRef, &'static str)> {
        vec![
            (
                ResourceRef {
                    group: "".into(),
                    version: "v1".into(),
                    plural: "namespaces/shop/secrets".into(),
                    namespaced: false,
                },
                "api",
            ),
            (
                ResourceRef {
                    group: "".into(),
                    version: "v1".into(),
                    plural: "namespaces/shop".into(),
                    namespaced: false,
                },
                "secrets",
            ),
        ]
    }

    const SENTINEL: &str = "dyn4mic-s3ntinel-v4lue";

    fn sentinel_secret() -> serde_json::Value {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(SENTINEL);
        serde_json::json!({
            "apiVersion": "v1", "kind": "Secret",
            "metadata": {"name": "api", "namespace": "shop", "annotations": {
                "kubectl.kubernetes.io/last-applied-configuration":
                    serde_json::json!({"apiVersion": "v1", "kind": "Secret", "data": {"K": b64}}).to_string()
            }},
            "data": {"K": b64},
        })
    }

    fn assert_no_sentinel(yaml: &str) {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(SENTINEL);
        assert!(!yaml.contains(SENTINEL), "{yaml}");
        assert!(!yaml.contains(&b64), "{yaml}");
    }

    #[tokio::test]
    async fn a_reference_built_to_reach_a_secret_is_refused_without_a_request() {
        let (client, server) = mock_client(|_, _| (StatusCode::OK, sentinel_secret()));
        for (r, name) in secret_reaching_refs() {
            let err = client
                .get_dynamic_yaml(&r, None, name)
                .await
                .expect_err("refused");
            assert!(err.to_string().contains("plural"), "{err}");
            assert!(client.list_table(&r, None).await.is_err());
        }
        assert!(requests(client, server).await.is_empty());
    }

    #[tokio::test]
    async fn with_the_validation_out_of_the_way_the_answer_is_still_redacted() {
        // The second layer: what the API server answered decides, not the path.
        let (client, server) = mock_client(|_, uri| {
            if uri.ends_with("/secrets") {
                let mut item = sentinel_secret();
                if let Some(o) = item.as_object_mut() {
                    o.remove("apiVersion");
                    o.remove("kind");
                }
                (
                    StatusCode::OK,
                    serde_json::json!({"apiVersion": "v1", "kind": "SecretList", "metadata": {}, "items": [item]}),
                )
            } else {
                (StatusCode::OK, sentinel_secret())
            }
        });
        for (r, name) in secret_reaching_refs() {
            let path = format!("{}/{}", resource_path(&r, None), path_segment(name));
            let yaml = client.yaml_at(&path).await.expect("yaml");
            assert_no_sentinel(&yaml);
            assert!(yaml.contains("REDACTED"), "{yaml}");
        }
        let seen = requests(client, server).await;
        assert_eq!(seen[0].uri, "/api/v1/namespaces/shop/secrets/api");
        assert_eq!(seen[1].uri, "/api/v1/namespaces/shop/secrets");
    }

    #[test]
    fn parse_aggregated_rejects_a_legacy_document() {
        let legacy = serde_json::json!({"kind": "APIGroupList", "apiVersion": "v1", "groups": []});
        assert_eq!(parse_aggregated(&legacy), None);
    }
}
