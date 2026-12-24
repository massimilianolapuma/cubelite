//! Reaching Prometheus: the API server's service proxy for in-cluster
//! endpoints (a port-forward when the proxy is forbidden or unavailable),
//! HTTPS for external ones (spec §3, §6).

use std::net::SocketAddr;
use std::time::{SystemTime, UNIX_EPOCH};

use futures::future::join_all;
use k8s_openapi::api::core::v1::Service;
use kube::api::ListParams;
use kube::{Api, Client};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    azure, error_reason, metrics_queries, parse_series, sparkline_queries, unwrap_data, Chart,
    ChartData, MetricsRequest, MetricsResult, PromAuth, PromEndpoint, PromError, PromTarget,
    Sparklines, SPARKLINE_RANGE, SPARKLINE_STEP,
};
use crate::integration::{
    self, open_service_tunnel, service_host, SendError, ServiceTunnel, TunnelError, REQUEST_TIMEOUT,
};

/// What goes in `Authorization`.
enum Credential {
    None,
    Header(String),
    /// Resolved on every request: the cached Azure token is refreshed
    /// before it expires, so a long-lived connection keeps working.
    Azure,
}

enum Route {
    /// `/api/v1/namespaces/{ns}/services/{scheme}:{svc}:{port}/proxy` on the API server.
    Proxy { client: Client, base: String },
    /// Direct HTTP: external, or through a port-forward tunnel.
    Http {
        http: reqwest::Client,
        base: String,
        auth: Credential,
        _tunnel: Option<ServiceTunnel>,
    },
}

/// A response and whether the API server (not Prometheus) produced it.
struct Answer {
    status: u16,
    body: String,
    from_api_server: bool,
}

/// The largest answers read. Sparklines of 27,000 pods fit in the first; the
/// Metrics section asks for ten charts at once, each of some tens of KiB.
#[derive(Clone, Copy)]
struct Limits {
    answer: usize,
    chart: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            answer: 32 * 1024 * 1024,
            chart: 4 * 1024 * 1024,
        }
    }
}

/// An open connection to a Prometheus endpoint.
pub struct PromConnection {
    route: Route,
    /// Tests lower them.
    limits: Limits,
    /// Alerting rules for Open in Grafana on an alert (#530).
    pub(crate) rules: super::alerts::RulesCache,
}

impl std::fmt::Debug for PromConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let base = match &self.route {
            Route::Proxy { base, .. } | Route::Http { base, .. } => base,
        };
        f.debug_struct("PromConnection")
            .field("base", base)
            .finish_non_exhaustive()
    }
}

/// Server facts for Preferences → Test connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromInfo {
    /// `version` from build info (`unknown` for services without it).
    pub version: String,
    /// cAdvisor series exist (CPU and memory charts).
    pub cadvisor: bool,
    /// kube-state-metrics series exist (requests, limits, restarts).
    pub kube_state_metrics: bool,
    /// Values of the `cluster` label (to pick one in a shared workspace).
    pub clusters: Vec<String>,
}

/// A Prometheus or Grafana service found in the cluster.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedPrometheus {
    /// `prometheus` or `grafana` (#525).
    pub kind: String,
    /// Namespace.
    pub namespace: String,
    /// Service name.
    pub name: String,
    /// HTTP port.
    pub port: u16,
    /// Whether the port speaks HTTPS.
    pub https: bool,
}

/// The API server path proxying to a service port.
pub fn proxy_base(namespace: &str, service: &str, port: u16, https: bool) -> String {
    format!(
        "/api/v1/namespaces/{namespace}/services/{}:{service}:{port}/proxy",
        if https { "https" } else { "http" }
    )
}

fn send_error(e: SendError) -> PromError {
    match e {
        SendError::Config(t) => PromError::Config(t),
        SendError::Connect(t) => PromError::Connect(t),
        SendError::TooLarge(limit) => PromError::TooLarge(limit),
    }
}

fn tunnel_error(e: TunnelError) -> PromError {
    match e {
        TunnelError::Config(t) => PromError::Config(t),
        TunnelError::Connect(t) => PromError::Connect(t),
    }
}

/// Opens a connection to `endpoint`. In-cluster endpoints need `kube`.
///
/// Credentials go only over HTTPS; Azure tokens only to Azure Monitor hosts.
pub async fn connect(
    kube: Option<Client>,
    endpoint: &PromEndpoint,
    auth: &PromAuth,
) -> Result<PromConnection, PromError> {
    match &endpoint.target {
        PromTarget::External { url } => {
            let parsed = integration::check_external_url(url, *auth != PromAuth::None)
                .map_err(PromError::Config)?;
            let credential = match auth {
                PromAuth::AzureCli => {
                    if !azure::is_azure_monitor_url(&parsed) {
                        return Err(PromError::Config(
                            "Azure CLI sign-in works only with https://…prometheus.monitor.azure.com endpoints"
                                .to_string(),
                        ));
                    }
                    // Fail early (az missing, logged out) rather than per chart.
                    azure::token().await?;
                    Credential::Azure
                }
                other => other.header().map_or(Credential::None, Credential::Header),
            };
            let http = integration::external_builder(&parsed, endpoint.skip_tls_verify)
                .build()
                .map_err(|e| PromError::Connect(e.to_string()))?;
            Ok(PromConnection {
                route: Route::Http {
                    http,
                    base: parsed.as_str().trim_end_matches('/').to_string(),
                    auth: credential,
                    _tunnel: None,
                },
                limits: Limits::default(),
                rules: Default::default(),
            })
        }
        PromTarget::InCluster {
            namespace,
            service,
            port,
            https,
        } => {
            if *auth != PromAuth::None {
                return Err(PromError::Config(
                    "In-cluster Prometheus is reached with your cluster credentials; choose No authentication"
                        .to_string(),
                ));
            }
            integration::check_target(&endpoint.target).map_err(PromError::Config)?;
            let client =
                kube.ok_or_else(|| PromError::Config("No cluster connection".to_string()))?;
            let proxy = PromConnection {
                route: Route::Proxy {
                    client: client.clone(),
                    base: proxy_base(namespace, service, *port, *https),
                },
                limits: Limits::default(),
                rules: Default::default(),
            };
            let probe = proxy
                .fetch("/api/v1/status/buildinfo", proxy.limits.answer)
                .await?;
            match (probe.from_api_server, probe.status) {
                // Prometheus answered (an old one may lack build info).
                (false, _) => return Ok(proxy),
                (true, 404) => {
                    return Err(PromError::Config(format!(
                        "Service {namespace}/{service} not found: {}",
                        error_reason(&probe.body, 404)
                    )))
                }
                // Forbidden (no `services/proxy` RBAC) or unavailable (no
                // endpoints, error reaching the pod): try a port-forward.
                (true, 403 | 500 | 502 | 503) => {}
                (true, status) => {
                    return Err(PromError::Http {
                        status,
                        reason: error_reason(&probe.body, status),
                    })
                }
            }
            let tunnel = open_service_tunnel(&client, namespace, service, *port)
                .await
                .map_err(tunnel_error)?;
            let host = service_host(namespace, service);
            let http = integration::http_builder(endpoint.skip_tls_verify)
                .no_proxy()
                .resolve(&host, SocketAddr::from(([127, 0, 0, 1], tunnel.local_port)))
                .build()
                .map_err(|e| PromError::Connect(e.to_string()))?;
            let scheme = if *https { "https" } else { "http" };
            Ok(PromConnection {
                route: Route::Http {
                    http,
                    base: format!("{scheme}://{host}:{}", tunnel.local_port),
                    auth: Credential::None,
                    _tunnel: Some(tunnel),
                },
                limits: Limits::default(),
                rules: Default::default(),
            })
        }
    }
}

/// Series whose `cluster` label names the clusters with Kubernetes metrics
/// (cAdvisor, kube-state-metrics), not every scraped job.
pub const CLUSTER_SERIES: [&str; 2] = ["container_cpu_usage_seconds_total", "kube_pod_info"];

/// `/api/v1/label/<label>/values` with one `match[]` per selector; an error
/// for a name that is not a Prometheus label name.
pub fn label_values_path(label: &str, matches: &[&str]) -> Result<String, PromError> {
    let valid = label
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(PromError::Config(format!("Invalid label name \"{label}\"")));
    }
    let pairs: Vec<(&str, String)> = matches.iter().map(|m| ("match[]", m.to_string())).collect();
    let query = encode(&pairs);
    Ok(if query.is_empty() {
        format!("/api/v1/label/{label}/values")
    } else {
        format!("/api/v1/label/{label}/values?{query}")
    })
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn encode(pairs: &[(&str, String)]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        ser.append_pair(k, v);
    }
    ser.finish()
}

impl PromConnection {
    /// GET `path` (from `/api/v1/…`) with a 15 s limit and at most
    /// `max_bytes` of answer, on every route and for every status.
    async fn fetch(&self, path: &str, max_bytes: usize) -> Result<Answer, PromError> {
        match &self.route {
            Route::Proxy { client, base } => {
                let request = http::Request::get(format!("{base}{path}"))
                    .body(kube::client::Body::from(Vec::new()))
                    .map_err(|e| PromError::Config(e.to_string()))?;
                let exchange = async {
                    let response = client
                        .send(request)
                        .await
                        .map_err(|e| PromError::Connect(e.to_string()))?;
                    let status = response.status().as_u16();
                    let body = integration::read_limited(response.into_body(), max_bytes)
                        .await
                        .map_err(send_error)?;
                    Ok::<_, PromError>((status, body))
                };
                let (status, body) = tokio::time::timeout(REQUEST_TIMEOUT, exchange)
                    .await
                    .map_err(|_| PromError::Connect("timed out after 15 s".to_string()))??;
                // The API server's own errors are `Status` objects; Prometheus
                // answers `{"status":"error",…}` or its data.
                let from_api_server = !(200..300).contains(&status)
                    && serde_json::from_str::<Value>(&body)
                        .ok()
                        .is_some_and(|v| v.get("kind").and_then(Value::as_str) == Some("Status"));
                Ok(Answer {
                    status,
                    body,
                    from_api_server,
                })
            }
            Route::Http {
                http, base, auth, ..
            } => {
                let header = match auth {
                    Credential::None => None,
                    Credential::Header(h) => Some(h.clone()),
                    Credential::Azure => Some(format!("Bearer {}", azure::token().await?)),
                };
                let request = http.get(format!("{base}{path}"));
                let response = integration::send(request, header.as_deref(), max_bytes)
                    .await
                    .map_err(send_error)?;
                if response.status == 401 && matches!(auth, Credential::Azure) {
                    // Expired, revoked or another tenant: fetch a new one next time.
                    azure::forget().await;
                }
                Ok(Answer {
                    status: response.status,
                    body: response.body,
                    from_api_server: false,
                })
            }
        }
    }

    /// GET `path`, parsed as JSON (also used by the alerts list, #530).
    pub(crate) async fn get(&self, path: &str) -> Result<Value, PromError> {
        self.get_within(path, self.limits.answer).await
    }

    async fn get_within(&self, path: &str, max_bytes: usize) -> Result<Value, PromError> {
        let answer = self.fetch(path, max_bytes).await?;
        if !(200..300).contains(&answer.status) {
            return Err(PromError::Http {
                status: answer.status,
                reason: error_reason(&answer.body, answer.status),
            });
        }
        serde_json::from_str(&answer.body).map_err(|e| PromError::Response(e.to_string()))
    }

    /// `query_range` → `data`.
    pub async fn query_range(
        &self,
        query: &str,
        start: u64,
        end: u64,
        step: u64,
    ) -> Result<Value, PromError> {
        self.range_within(query, (start, end, step), self.limits.answer)
            .await
    }

    async fn range_within(
        &self,
        query: &str,
        (start, end, step): (u64, u64, u64),
        max_bytes: usize,
    ) -> Result<Value, PromError> {
        let params = encode(&[
            ("query", query.to_string()),
            ("start", start.to_string()),
            ("end", end.to_string()),
            ("step", step.to_string()),
        ]);
        let path = format!("/api/v1/query_range?{params}");
        unwrap_data(self.get_within(&path, max_bytes).await?)
    }

    /// Instant `query` → `data`.
    pub async fn query(&self, query: &str) -> Result<Value, PromError> {
        let params = encode(&[("query", query.to_string())]);
        unwrap_data(self.get(&format!("/api/v1/query?{params}")).await?)
    }

    /// Values of `label` on the series matching any of `matches` (every
    /// series when empty), sorted, without blanks (#528: the `cluster`
    /// values of a workspace shared by many clusters).
    pub async fn label_values(
        &self,
        label: &str,
        matches: &[&str],
    ) -> Result<Vec<String>, PromError> {
        let data = unwrap_data(self.get(&label_values_path(label, matches)?).await?)?;
        let mut values: Vec<String> = data
            .as_array()
            .ok_or_else(|| PromError::Response("label values are not a list".to_string()))?
            .iter()
            .filter_map(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .map(str::to_owned)
            .collect();
        values.sort();
        values.dedup();
        Ok(values)
    }

    /// Version, exporters present and `cluster` label values.
    pub async fn info(&self, endpoint: &PromEndpoint) -> Result<PromInfo, PromError> {
        // The first call decides reachability; the rest are best effort.
        let has = |data: Result<Value, PromError>| {
            data.ok()
                .and_then(|d| parse_series(&d, &[]).ok())
                .is_some_and(|s| !s.is_empty())
        };
        let cluster = endpoint
            .cluster
            .as_deref()
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(|c| format!("{{cluster={}}}", super::escape(c)))
            .unwrap_or_default();
        let probe = self.query("vector(1)").await?;
        drop(probe);
        let version = self
            .get("/api/v1/status/buildinfo")
            .await
            .ok()
            .and_then(|v| {
                v.pointer("/data/version")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "unknown".to_string());
        let cadvisor = has(self
            .query(&format!(
                "count(container_cpu_usage_seconds_total{cluster})"
            ))
            .await);
        let kube_state_metrics = has(self
            .query(&format!(
                "count(kube_pod_container_resource_requests{cluster})"
            ))
            .await);
        let clusters = match self.label_values("cluster", &CLUSTER_SERIES).await {
            Ok(values) if !values.is_empty() => values,
            // Servers without the label values API (or without matching
            // series): the clusters `up` knows.
            _ => self
                .query("count by (cluster) (up)")
                .await
                .ok()
                .and_then(|d| parse_series(&d, &["cluster"]).ok())
                .map(|s| {
                    s.into_iter()
                        .map(|s| s.label)
                        .filter(|l| !l.is_empty())
                        .collect()
                })
                .unwrap_or_default(),
        };
        Ok(PromInfo {
            version,
            cadvisor,
            kube_state_metrics,
            clusters,
        })
    }

    /// Every chart of the Metrics section, queried concurrently; a failing
    /// chart carries its error while the others render.
    pub async fn metrics(
        &self,
        endpoint: &PromEndpoint,
        request: &MetricsRequest,
    ) -> Result<MetricsResult, PromError> {
        let step = request.range.step();
        let end = now_secs() / step * step;
        let start = end.saturating_sub(request.range.seconds());
        let queries = metrics_queries(request, endpoint.cluster.as_deref());
        let label: &[&str] = if request.per_container {
            &["container"]
        } else {
            &[]
        };
        let results = join_all(queries.iter().map(|(chart, q)| async move {
            let label: &[&str] = if matches!(
                chart,
                Chart::NetworkRx | Chart::NetworkTx | Chart::RestartsTotal
            ) {
                &[]
            } else {
                label
            };
            // The total is one evaluation at the end of the range.
            let from = if *chart == Chart::RestartsTotal {
                end
            } else {
                start
            };
            self.range_within(q, (from, end, step), self.limits.chart)
                .await
                .and_then(|data| parse_series(&data, label))
        }))
        .await;
        // Unreachable or rejected credentials are everyone's problem:
        // report them once (the caller then drops the connection).
        if results.iter().all(|r| {
            matches!(
                r,
                Err(PromError::Connect(_)
                    | PromError::Http {
                        status: 401 | 403,
                        ..
                    })
            )
        }) {
            if let Some(Err(e)) = results.into_iter().next() {
                return Err(e);
            }
            return Err(PromError::Response("no charts".to_string()));
        }
        let charts = queries
            .into_iter()
            .zip(results)
            .map(|((chart, query), result)| match result {
                Ok(series) => ChartData {
                    chart,
                    query,
                    series,
                    error: None,
                },
                Err(e) => ChartData {
                    chart,
                    query,
                    series: Vec::new(),
                    error: Some(e.to_string()),
                },
            })
            .collect();
        Ok(MetricsResult {
            start,
            end,
            step,
            charts,
        })
    }

    /// Last hour of CPU and memory per pod of the namespaces of `scope`, keyed
    /// `namespace/pod`.
    pub async fn sparklines(
        &self,
        endpoint: &PromEndpoint,
        scope: &crate::NamespaceScope,
    ) -> Result<Sparklines, PromError> {
        let end = now_secs() / SPARKLINE_STEP * SPARKLINE_STEP;
        let start = end.saturating_sub(SPARKLINE_RANGE);
        let (cpu, memory) = sparkline_queries(scope, endpoint.cluster.as_deref());
        let (cpu, memory) = futures::join!(
            self.query_range(&cpu, start, end, SPARKLINE_STEP),
            self.query_range(&memory, start, end, SPARKLINE_STEP)
        );
        let by_pod = |data: Value| -> Result<_, PromError> {
            Ok(parse_series(&data, &["namespace", "pod"])?
                .into_iter()
                .filter(|s| !s.label.starts_with('/') && !s.label.ends_with('/'))
                .map(|s| (s.label, s.points))
                .collect())
        };
        Ok(Sparklines {
            cpu: by_pod(cpu?)?,
            memory: by_pod(memory?)?,
        })
    }
}

/// Classifies a service as a Prometheus server (not Alertmanager, node
/// exporter, operator or Pushgateway) or a Grafana (#525).
pub fn classify(service: &Service) -> Option<DetectedPrometheus> {
    let meta = &service.metadata;
    let name = meta.name.clone()?;
    let labels = meta.labels.clone().unwrap_or_default();
    let label = |k: &str| labels.get(k).map(String::as_str);
    let excluded = [
        "alertmanager",
        "node-exporter",
        "operator",
        "pushgateway",
        "kube-state-metrics",
        "headless",
        "image-renderer",
    ];
    if excluded.iter().any(|x| name.contains(x)) {
        return None;
    }
    let grafana = label("app.kubernetes.io/name") == Some("grafana")
        || label("app") == Some("grafana")
        || name.ends_with("-grafana")
        || name == "grafana";
    let prometheus = label("app.kubernetes.io/name") == Some("prometheus")
        || label("operated-prometheus") == Some("true")
        || label("app") == Some("prometheus")
        || name == "prometheus-operated"
        || name == "prometheus-server"
        || name.ends_with("-prometheus")
        || name == "prometheus";
    let (kind, wanted): (&str, &[i32]) = match (grafana, prometheus) {
        (true, _) => ("grafana", &[80, 3000]),
        (false, true) => ("prometheus", &[9090]),
        (false, false) => return None,
    };
    let ports = service.spec.as_ref()?.ports.clone().unwrap_or_default();
    let port = ports
        .iter()
        .find(|p| wanted.contains(&p.port))
        .or_else(|| {
            ports.iter().find(|p| {
                matches!(
                    p.name.as_deref(),
                    Some("web" | "http" | "http-web" | "service")
                )
            })
        })
        .or_else(|| ports.first())?;
    Some(DetectedPrometheus {
        kind: kind.to_string(),
        namespace: meta.namespace.clone().unwrap_or_default(),
        name,
        port: u16::try_from(port.port).ok()?,
        https: port.name.as_deref().is_some_and(|n| n.contains("https")),
    })
}

/// Prometheus and Grafana services in every namespace the user can list:
/// Prometheus first (`prometheus-operated`, kube-prometheus-stack's, at the
/// top), then Grafana.
pub async fn detect(client: Client) -> Result<Vec<DetectedPrometheus>, PromError> {
    let services: Api<Service> = Api::all(client);
    let list = services
        .list(&ListParams::default())
        .await
        .map_err(|e| PromError::Connect(e.to_string()))?;
    let mut found: Vec<_> = list.items.iter().filter_map(classify).collect();
    found.sort_by_key(|d| {
        (
            d.kind != "prometheus",
            d.name != "prometheus-operated",
            d.namespace.clone(),
            d.name.clone(),
        )
    });
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{mock_client, mock_server, prom_endpoint, prom_matrix};
    use serde_json::json;

    #[tokio::test]
    async fn an_answer_over_the_limit_is_an_error_of_its_own_on_both_routes() {
        let large = json!({ "status": "success", "data": "x".repeat(1024) });
        for status in [200u16, 503] {
            let (url, _server) = mock_server(vec![(status, large.to_string())]).await;
            let mut direct = connect(None, &prom_endpoint(&url), &PromAuth::None)
                .await
                .expect("connect");
            direct.limits.answer = 512;
            assert_eq!(direct.query("up").await, Err(PromError::TooLarge(512)));

            let body = large.clone();
            let (client, _server) = mock_client(move |_, _| {
                (
                    http::StatusCode::from_u16(status).expect("status"),
                    body.clone(),
                )
            });
            let proxy = PromConnection {
                route: Route::Proxy {
                    client: client.client(),
                    base: String::new(),
                },
                limits: Limits {
                    answer: 512,
                    chart: 512,
                },
                rules: Default::default(),
            };
            assert_eq!(proxy.query("up").await, Err(PromError::TooLarge(512)));
        }
        let limits = Limits::default();
        assert_eq!((limits.answer, limits.chart), (32 << 20, 4 << 20));
        assert_eq!(
            PromError::TooLarge(limits.answer).to_string(),
            "Prometheus sent an answer that is too large (over 32 MiB): narrow the time range or the namespaces"
        );
    }

    #[tokio::test]
    async fn a_chart_over_its_own_limit_leaves_the_others() {
        let request: MetricsRequest = serde_json::from_value(json!({
            "namespace": "shop", "workload": { "kind": "pod", "name": "api-0" },
            "range": "1h", "perContainer": false
        }))
        .expect("request");
        let charts = metrics_queries(&request, None).len();
        // The connection answers in any order: one of the charts is too large.
        let mut answers = vec![prom_matrix(json!([])); charts];
        answers[0].1 = json!({ "status": "success", "data": "x".repeat(1024) }).to_string();
        let (url, _server) = mock_server(answers).await;
        let endpoint = prom_endpoint(&url);
        let mut conn = connect(None, &endpoint, &PromAuth::None)
            .await
            .expect("connect");
        conn.limits.chart = 512;
        let result = conn.metrics(&endpoint, &request).await.expect("metrics");
        let errors: Vec<_> = result
            .charts
            .iter()
            .filter_map(|c| c.error.as_ref())
            .collect();
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(
            errors[0].contains("too large (over 512 bytes)"),
            "{errors:?}"
        );
    }

    #[test]
    fn a_json_error_text_is_cut_as_any_other() {
        let long = "x".repeat(5000);
        let body = json!({ "status": "error", "error": long });
        assert_eq!(error_reason(&body.to_string(), 500), "x".repeat(200));
        assert_eq!(error_reason(&long, 500), "x".repeat(200));
        let reason = "x".repeat(200);
        assert_eq!(
            unwrap_data(body),
            Err(PromError::Http {
                status: 400,
                reason
            })
        );
    }
}
