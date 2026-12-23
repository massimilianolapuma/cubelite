//! The namespaces a list or a watch is asked for (#704): all of them, or a
//! chosen set.
//!
//! All namespaces is one cluster-wide request, and its failure is the call's
//! error. A set is asked one namespace at a time, a few together, on the one
//! client of the call: what a namespace refuses is listed next to the items of
//! the others. That is the only form that works for a user allowed some
//! namespaces only.

use std::collections::HashSet;
use std::future::Future;

use futures::stream::{FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};

use crate::dynamic::{ResourceRef, TableColumn, TableRow};
use crate::helm::HelmReleaseInfo;
use crate::metrics::PodMetricsInfo;
use crate::resources::{
    ConfigMapInfo, CronJobInfo, DeploymentInfo, EventInfo, IngressInfo, JobInfo, PodInfo, PvcInfo,
    SecretInfo, ServiceInfo, StatefulSetInfo, WorkloadRef,
};
use crate::{KubeClient, KubeconfigError};

/// How many namespaces a set may hold.
pub const MAX_NAMESPACES: usize = 200;

/// How many namespaces of a set are asked at the same time by one call.
const IN_FLIGHT: usize = 6;

/// The namespaces a list or a watch is asked for. Built by
/// [`NamespaceScope::new`], which checks them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NamespaceScope {
    /// Every namespace, with one cluster-wide request.
    All,
    /// These namespaces, each asked on its own: 1 to [`MAX_NAMESPACES`] valid
    /// names, none twice, in the order given.
    #[non_exhaustive]
    Only(Vec<String>),
}

impl NamespaceScope {
    /// The scope the window names: `None` for all namespaces, or a list of
    /// names. A name given twice counts once.
    ///
    /// # Errors
    ///
    /// Returns [`KubeconfigError::ClientError`] for a name that is not a
    /// DNS-1123 label, an empty list (which is not "all"), or more than
    /// [`MAX_NAMESPACES`] names.
    pub fn new(names: Option<Vec<String>>) -> Result<Self, KubeconfigError> {
        let Some(names) = names else {
            return Ok(Self::All);
        };
        let mut seen = HashSet::new();
        let mut only = Vec::new();
        for name in names {
            crate::names::check_namespace(&name)?;
            if seen.insert(name.clone()) {
                only.push(name);
            }
        }
        let refused = |reason: String| Err(KubeconfigError::ClientError { reason });
        match only.len() {
            0 => refused("No namespace was chosen".to_string()),
            1..=MAX_NAMESPACES => Ok(Self::Only(only)),
            n => refused(format!(
                "{n} namespaces were chosen, and at most {MAX_NAMESPACES} can be: choose fewer, or all namespaces"
            )),
        }
    }
}

/// A namespace of a set that did not answer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamespaceFailure {
    pub namespace: String,
    /// The text the call would fail with if it asked for this namespace alone.
    pub message: String,
    /// The API server answered with a 403.
    pub forbidden: bool,
}

/// What a scope answered: the items of the namespaces that did, and the
/// namespaces that did not. `failed` is always empty for all namespaces, whose
/// failure is the call's error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScopedList<T> {
    /// In the order of the set, one namespace after the other.
    pub items: Vec<T>,
    /// In the order of the set.
    pub failed: Vec<NamespaceFailure>,
}

/// A [`ScopedList`] of the rows of the API server's Table, with its columns;
/// on the wire, the list's fields and `columns` side by side.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScopedTable {
    /// Those of the first namespace of the set that answered (they depend on
    /// the kind, not on the namespace); empty when none did.
    pub columns: Vec<TableColumn>,
    #[serde(flatten)]
    pub list: ScopedList<TableRow>,
}

/// Asks each of `names`, [`IN_FLIGHT`] at a time: the answers and the
/// failures, both in the order of `names`.
///
/// Until the API server has answered one of them, with anything (a refusal is
/// an answer), only the first [`IN_FLIGHT`] are asked. If all of those fail to
/// reach it, the others are not asked and fail with the first one's error: a
/// cluster that is not there costs one connect timeout, not one per round.
async fn ask_each<'a, R, Fut>(
    names: &'a [String],
    ask: impl Fn(Option<&'a str>) -> Fut,
) -> (Vec<R>, Vec<NamespaceFailure>)
where
    Fut: Future<Output = Result<R, KubeconfigError>>,
{
    let call = |(place, name): (usize, &'a String)| {
        let call = ask(Some(name));
        async move { (place, name, call.await) }
    };
    let (first, rest) = names.split_at(names.len().min(IN_FLIGHT));
    let mut rest = (first.len()..).zip(rest);
    // Unordered, so that a namespace slow to answer holds one place and not
    // the ones after it.
    let mut running: FuturesUnordered<_> = first.iter().enumerate().map(call).collect();
    let mut answered = false;
    let mut settled = Vec::with_capacity(names.len());
    while let Some((place, name, result)) = running.next().await {
        answered |= matches!(result, Ok(_) | Err(KubeconfigError::Api { .. }));
        settled.push((place, name, result));
        if answered {
            let room = IN_FLIGHT.saturating_sub(running.len());
            running.extend(rest.by_ref().take(room).map(call));
        }
    }
    settled.sort_by_key(|(place, ..)| *place);

    let mut answers = Vec::new();
    let mut failed: Vec<NamespaceFailure> = Vec::new();
    for (_, name, result) in settled {
        match result {
            Ok(answer) => answers.push(answer),
            Err(error) => failed.push(NamespaceFailure {
                namespace: name.clone(),
                forbidden: matches!(error, KubeconfigError::Api { code: 403, .. }),
                message: error.to_string(),
            }),
        }
    }
    // Some are left only when nothing answered.
    let lost = failed.first().map(|f| f.message.clone());
    if let Some(message) = lost {
        failed.extend(rest.map(|(_, name)| NamespaceFailure {
            namespace: name.clone(),
            message: message.clone(),
            forbidden: false,
        }));
    }
    (answers, failed)
}

/// `list` over `scope`: once with `None` for all namespaces, whose error is
/// the call's; once per namespace of a set, whose errors are listed.
async fn per_namespace<'a, T, Fut>(
    scope: &'a NamespaceScope,
    list: impl Fn(Option<&'a str>) -> Fut,
) -> Result<ScopedList<T>, KubeconfigError>
where
    Fut: Future<Output = Result<Vec<T>, KubeconfigError>>,
{
    match scope {
        NamespaceScope::All => Ok(ScopedList {
            items: list(None).await?,
            failed: Vec::new(),
        }),
        NamespaceScope::Only(names) => {
            let (answers, failed) = ask_each(names, list).await;
            Ok(ScopedList {
                items: answers.into_iter().flatten().collect(),
                failed,
            })
        }
    }
}

/// The lists of a [`NamespaceScope`]. Each answers `Ok` for a set, whatever
/// its namespaces answered: a failure is in [`ScopedList::failed`].
///
/// # Errors
///
/// For all namespaces, the error of the `list_*` method of the same name.
impl KubeClient {
    /// [`KubeClient::list_pods`] over `scope`.
    pub async fn list_pods_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<PodInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_pods(ns)).await
    }

    /// [`KubeClient::list_deployments`] over `scope`.
    pub async fn list_deployments_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<DeploymentInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_deployments(ns)).await
    }

    /// [`KubeClient::list_services`] over `scope`.
    pub async fn list_services_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<ServiceInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_services(ns)).await
    }

    /// [`KubeClient::list_ingresses`] over `scope`.
    pub async fn list_ingresses_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<IngressInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_ingresses(ns)).await
    }

    /// [`KubeClient::list_configmaps`] over `scope`.
    pub async fn list_configmaps_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<ConfigMapInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_configmaps(ns)).await
    }

    /// [`KubeClient::list_secrets`] over `scope`.
    pub async fn list_secrets_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<SecretInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_secrets(ns)).await
    }

    /// [`KubeClient::list_helm_releases`] over `scope`.
    pub async fn list_helm_releases_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<HelmReleaseInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_helm_releases(ns)).await
    }

    /// [`KubeClient::list_pod_metrics`] over `scope`.
    pub async fn list_pod_metrics_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<PodMetricsInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_pod_metrics(ns)).await
    }

    /// [`KubeClient::list_jobs`] over `scope`.
    pub async fn list_jobs_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<JobInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_jobs(ns)).await
    }

    /// [`KubeClient::list_cronjobs`] over `scope`.
    pub async fn list_cronjobs_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<CronJobInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_cronjobs(ns)).await
    }

    /// [`KubeClient::list_statefulsets`] over `scope`.
    pub async fn list_statefulsets_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<StatefulSetInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_statefulsets(ns)).await
    }

    /// [`KubeClient::list_daemonsets`] over `scope`.
    pub async fn list_daemonsets_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<WorkloadRef>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_daemonsets(ns)).await
    }

    /// [`KubeClient::list_pvcs`] over `scope`.
    pub async fn list_pvcs_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<PvcInfo>, KubeconfigError> {
        per_namespace(scope, |ns| self.list_pvcs(ns)).await
    }

    /// [`KubeClient::list_events`] over `scope`, most recent first across the
    /// whole set.
    pub async fn list_events_in(
        &self,
        scope: &NamespaceScope,
    ) -> Result<ScopedList<EventInfo>, KubeconfigError> {
        let mut events = per_namespace(scope, |ns| self.list_events(ns)).await?;
        crate::client::sort_events(&mut events.items);
        Ok(events)
    }

    /// [`KubeClient::list_table`] over `scope`. A cluster-scoped kind has no
    /// namespaces: it is asked once, as for all of them.
    ///
    /// # Errors
    ///
    /// As [`KubeClient::list_table`] for all namespaces and for a
    /// cluster-scoped kind; for a set, only a `resource` that is not valid.
    pub async fn list_table_in(
        &self,
        resource: &ResourceRef,
        scope: &NamespaceScope,
    ) -> Result<ScopedTable, KubeconfigError> {
        crate::dynamic::validate_ref(resource)?;
        let (tables, failed) = match scope {
            NamespaceScope::Only(names) if resource.namespaced => {
                ask_each(names, |ns| self.list_table(resource, ns)).await
            }
            _ => (vec![self.list_table(resource, None).await?], Vec::new()),
        };
        let mut columns = None;
        let mut items = Vec::new();
        for table in tables {
            columns.get_or_insert(table.columns);
            items.extend(table.rows);
        }
        Ok(ScopedTable {
            columns: columns.unwrap_or_default(),
            list: ScopedList { items, failed },
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use http::StatusCode;
    use serde_json::{json, Value};

    use super::*;
    use crate::test_support::{mock_client, mock_client_or_hang, mock_transport, requests, Reply};

    fn only(names: &[&str]) -> NamespaceScope {
        NamespaceScope::new(Some(names.iter().map(|n| n.to_string()).collect())).expect("scope")
    }

    fn refused(names: Vec<String>) -> String {
        match NamespaceScope::new(Some(names)) {
            Err(KubeconfigError::ClientError { reason }) => reason,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// The namespace a request is for; `None` for a cluster-wide one.
    fn namespace(uri: &str) -> Option<&str> {
        uri.split_once("/namespaces/")?.1.split('/').next()
    }

    fn status(code: u16, message: &str) -> (StatusCode, Value) {
        (
            StatusCode::from_u16(code).expect("status"),
            json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure",
                    "message": message, "reason": "X", "code": code }),
        )
    }

    /// A Helm release Secret, a metrics item and a plain object at once: one
    /// item every list turns into one row, named after its namespace.
    fn object(ns: &str) -> Value {
        json!({
            "metadata": { "name": format!("in-{ns}"), "namespace": ns,
                          "labels": { "name": format!("in-{ns}"), "version": "1" } },
            "type": "helm.sh/release.v1",
            "data": { "release": "" },
            "involvedObject": {},
            "containers": [{ "name": "c", "usage": { "cpu": "1m", "memory": "1Ki" } }],
        })
    }

    fn listed(items: Value) -> (StatusCode, Value) {
        (
            StatusCode::OK,
            json!({ "metadata": { "resourceVersion": "1" }, "items": items }),
        )
    }

    /// The namespaces of a list's items and its failures, or its error's text.
    type Answer = Result<(Vec<String>, Vec<NamespaceFailure>), String>;

    /// Every list over `scope`, with its name.
    async fn every_list(
        client: &KubeClient,
        scope: &NamespaceScope,
    ) -> Vec<(&'static str, Answer)> {
        macro_rules! lists {
            ($($list:ident),* $(,)?) => { vec![$((
                stringify!($list),
                client.$list(scope).await
                    .map(|l| (l.items.into_iter().map(|i| i.namespace).collect(), l.failed))
                    .map_err(|e| e.to_string()),
            )),*] };
        }
        lists![
            list_pods_in,
            list_deployments_in,
            list_services_in,
            list_ingresses_in,
            list_configmaps_in,
            list_secrets_in,
            list_events_in,
            list_helm_releases_in,
            list_pod_metrics_in,
            list_jobs_in,
            list_cronjobs_in,
            list_statefulsets_in,
            list_daemonsets_in,
            list_pvcs_in,
        ]
    }

    #[test]
    fn a_scope_is_all_or_a_checked_set() {
        assert_eq!(NamespaceScope::new(None).expect("all"), NamespaceScope::All);
        // The order given is kept; a name given twice counts once.
        assert_eq!(
            only(&["shop", "api", "shop"]),
            NamespaceScope::Only(vec!["shop".into(), "api".into()])
        );
        assert_eq!(refused(vec![]), "No namespace was chosen");
        assert_eq!(
            refused(vec!["shop".into(), "a/b".into()]),
            "Invalid namespace \"a/b\""
        );
    }

    #[test]
    fn a_scope_holds_at_most_200_names() {
        let names = |n: usize| (0..n).map(|i| format!("ns-{i}")).collect::<Vec<_>>();
        assert!(NamespaceScope::new(Some(names(200))).is_ok());
        let text = refused(names(201));
        assert!(text.contains("201") && text.contains("200"), "{text}");
        // Counted without the repeated ones.
        let twice = [names(200), names(200)].concat();
        assert!(NamespaceScope::new(Some(twice)).is_ok());
    }

    #[tokio::test]
    async fn all_namespaces_is_one_cluster_wide_request_per_list() {
        let (client, server) = mock_client(|_, _| listed(json!([object("b"), object("a")])));
        let answers = every_list(&client, &NamespaceScope::All).await;
        let lists = answers.len();
        for (list, answer) in answers {
            let (mut items, failed) = answer.expect(list);
            items.sort();
            assert_eq!(items, ["a", "b"], "{list}");
            assert_eq!(failed, [], "{list}");
        }
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), lists);
        assert!(seen.iter().all(|s| namespace(&s.uri).is_none()));
    }

    #[tokio::test]
    async fn a_refusal_of_all_namespaces_is_the_error_of_the_list() {
        let (client, server) = mock_client(|_, _| status(403, "no"));
        let answers = every_list(&client, &NamespaceScope::All).await;
        let lists = answers.len();
        for (list, answer) in answers {
            let text = answer.expect_err(list);
            assert!(text.starts_with("kubernetes client error: "), "{text}");
        }
        assert_eq!(requests(client, server).await.len(), lists);
    }

    /// The 403 says nothing of a refusal and the 500 does: the code decides.
    #[tokio::test]
    async fn every_list_asks_each_namespace_and_lists_what_failed() {
        let (client, server) = mock_client(|_, uri| match namespace(uri) {
            Some("b") => status(403, "no"),
            Some("d") => status(500, "a 403, it is forbidden"),
            Some(ns) => listed(json!([object(ns)])),
            None => panic!("cluster-wide: {uri}"),
        });
        let scope = only(&["d", "c", "b", "a"]);
        let answers = every_list(&client, &scope).await;
        for (list, answer) in &answers {
            let (items, failed) = answer.as_ref().expect(list);
            assert_eq!(*items, ["c", "a"], "{list}");
            let failed: Vec<_> = failed
                .iter()
                .map(|f| (f.namespace.as_str(), f.forbidden))
                .collect();
            assert_eq!(failed, [("d", false), ("b", true)], "{list}");
        }
        // The text of a failure is the one the namespace alone gives.
        let alone = client.list_pods(Some("b")).await.expect_err("refused");
        let (_, pods) = answers[0].1.as_ref().expect("pods");
        assert_eq!(pods[1].message, alone.to_string());
        let seen = requests(client, server).await;
        assert_eq!(seen.len(), answers.len() * 4 + 1);
    }

    #[tokio::test]
    async fn a_set_that_fails_everywhere_is_an_answer_with_no_items() {
        let (client, _server) = mock_client(|_, _| status(404, "404 page not found"));
        for scope in [only(&["a"]), only(&["a", "b"])] {
            for (list, answer) in every_list(&client, &scope).await {
                let (items, failed) = answer.expect(list);
                assert!(items.is_empty(), "{list}");
                let NamespaceScope::Only(names) = &scope else {
                    unreachable!()
                };
                assert_eq!(failed.len(), names.len(), "{list}");
                assert!(failed.iter().all(|f| !f.forbidden), "{list}");
                assert!(failed.iter().all(|f| f.message.contains("404")), "{list}");
            }
        }
    }

    /// Events are read newest first, not one namespace after the other.
    #[tokio::test]
    async fn events_of_a_set_are_sorted_across_it() {
        let (client, _server) = mock_client(|_, uri| {
            let times: &[&str] = match namespace(uri) {
                Some("a") => &["2026-12-01T10:00:00Z", "2026-12-01T12:00:00Z"],
                _ => &["2026-12-01T11:00:00Z", "2026-12-01T13:00:00Z"],
            };
            let ns = namespace(uri);
            listed(
                times
                    .iter()
                    .map(|t| json!({ "metadata": { "namespace": ns }, "involvedObject": {}, "lastTimestamp": t }))
                    .collect(),
            )
        });
        let events = client.list_events_in(&only(&["a", "b"])).await.expect("ok");
        let hours: Vec<_> = events
            .items
            .iter()
            .filter_map(|e| {
                Some((
                    e.namespace.as_str(),
                    e.last_timestamp.as_deref()?.get(11..13)?,
                ))
            })
            .collect();
        assert_eq!(hours, [("b", "13"), ("a", "12"), ("b", "11"), ("a", "10")]);
    }

    /// Lists `scope`'s pods against an API server where `hangs` tells the
    /// namespaces that never answer, and gives the namespaces asked for once
    /// nothing moves any more.
    async fn asked(scope: NamespaceScope, hangs: fn(&str) -> bool) -> Vec<String> {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&asked);
        let (client, _server) = mock_client_or_hang(move |_, uri| {
            let ns = namespace(uri).expect("a namespace").to_string();
            let answer = (!hangs(&ns)).then(|| listed(json!([])));
            seen.lock().unwrap().push(ns);
            answer
        });
        // tokio's clock is paused: it moves only when every task waits.
        let list = tokio::time::timeout(Duration::from_secs(60), client.list_pods_in(&scope));
        assert!(list.await.is_err(), "a namespace never answers");
        let asked = asked.lock().unwrap();
        asked.clone()
    }

    #[tokio::test(start_paused = true)]
    async fn six_namespaces_are_asked_at_the_same_time() {
        let names: Vec<String> = (0..20).map(|i| format!("ns-{i}")).collect();
        let scope = NamespaceScope::new(Some(names.clone())).expect("scope");
        assert_eq!(asked(scope, |_| true).await, names[..6]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_namespace_slow_to_answer_does_not_hold_the_others() {
        let names: Vec<String> = (0..20).map(|i| format!("ns-{i}")).collect();
        let scope = NamespaceScope::new(Some(names.clone())).expect("scope");
        assert_eq!(asked(scope, |ns| ns == "ns-0").await.len(), 20);
    }

    /// Answers that arrive in another order are put back in the set's.
    #[tokio::test(start_paused = true)]
    async fn answers_are_in_the_order_of_the_set() {
        let names = ["a", "b", "c", "d"].map(String::from);
        let (answers, failed) = ask_each(&names, |ns| async move {
            let ns = ns.unwrap_or_default();
            let wait = u64::from(b'z' - ns.as_bytes()[0]);
            tokio::time::sleep(Duration::from_secs(wait)).await;
            if ns == "a" || ns == "c" {
                Ok(ns)
            } else {
                Err(KubeconfigError::Api {
                    code: 403,
                    reason: "no".into(),
                })
            }
        })
        .await;
        assert_eq!(answers, ["a", "c"]);
        let failed: Vec<_> = failed.into_iter().map(|f| f.namespace).collect();
        assert_eq!(failed, ["b", "d"]);
    }

    // --- A cluster that cannot be reached ---

    /// `list_pods_in` over `n` namespaces of a server that does with each
    /// what `reply` says: the answer, and the namespaces asked, in order.
    async fn pods_of(
        n: usize,
        reply: impl Fn(&str) -> Reply + Send + 'static,
    ) -> (ScopedList<PodInfo>, Vec<String>) {
        let names: Vec<String> = (0..n).map(|i| format!("ns-{i}")).collect();
        let (client, server) =
            mock_transport(move |_, uri| reply(namespace(uri).expect("a namespace")));
        let scope = NamespaceScope::new(Some(names)).expect("scope");
        let list = client.list_pods_in(&scope).await.expect("an answer");
        let asked = requests(client, server).await;
        let asked = asked
            .iter()
            .filter_map(|s| namespace(&s.uri).map(str::to_string));
        (list, asked.collect())
    }

    /// Each answer costs a connect timeout there: only the first six are asked.
    #[tokio::test]
    async fn a_cluster_that_is_not_there_is_asked_for_six_namespaces_and_no_more() {
        for n in [1, 5, 6, 7, 20] {
            let (list, asked) = pods_of(n, |_| Reply::Lost("connection refused")).await;
            assert_eq!(asked.len(), n.min(IN_FLIGHT), "{n} namespaces");
            assert!(list.items.is_empty());
            // Those not asked fail as the others did.
            let names: Vec<_> = list.failed.iter().map(|f| f.namespace.clone()).collect();
            let all: Vec<_> = (0..n).map(|i| format!("ns-{i}")).collect();
            assert_eq!(names, all, "all of them, in the order of the set");
            for f in &list.failed {
                assert!(f.message.contains("connection refused"), "{}", f.message);
                assert_eq!(f.message, list.failed[0].message);
                assert!(!f.forbidden);
            }
        }
    }

    #[tokio::test]
    async fn one_answer_of_the_server_of_any_kind_and_all_namespaces_are_asked() {
        for answer in [200, 403, 500] {
            let (list, asked) = pods_of(20, move |ns| match ns {
                "ns-3" if answer == 200 => {
                    let (status, body) = listed(json!([object(ns)]));
                    Reply::Answer(status, body)
                }
                "ns-3" => {
                    let (status, body) = status(answer, "no");
                    Reply::Answer(status, body)
                }
                _ => Reply::Lost("connection reset"),
            })
            .await;
            assert_eq!(asked.len(), 20, "{answer}");
            assert_eq!(
                list.items.len() + list.failed.len(),
                20,
                "{answer}: each once"
            );
            let forbidden = list.failed.iter().filter(|f| f.forbidden);
            assert_eq!(forbidden.count(), usize::from(answer == 403));
        }
    }

    #[tokio::test]
    async fn a_connection_lost_among_answers_is_only_that_namespaces_failure() {
        let (list, asked) = pods_of(20, |ns| {
            if ns == "ns-0" {
                return Reply::Lost("connection reset");
            }
            let (status, body) = listed(json!([object(ns)]));
            Reply::Answer(status, body)
        })
        .await;
        assert_eq!(asked.len(), 20);
        assert_eq!(list.items.len(), 19);
        assert_eq!(list.failed.len(), 1);
        assert_eq!(list.failed[0].namespace, "ns-0");
    }

    // --- list_table_in ---

    fn hpas(namespaced: bool) -> ResourceRef {
        ResourceRef {
            group: "autoscaling".into(),
            version: "v2".into(),
            plural: "horizontalpodautoscalers".into(),
            namespaced,
        }
    }

    /// A Table of one row, whose only column is named after `ns`.
    fn table(ns: &str) -> (StatusCode, Value) {
        (
            StatusCode::OK,
            json!({ "kind": "Table", "metadata": {},
                "columnDefinitions": [{ "name": format!("Name in {ns}"), "type": "string", "format": "name", "description": "", "priority": 0 }],
                "rows": [{ "cells": [ns], "object": { "metadata": { "name": format!("in-{ns}"), "namespace": ns } } }] }),
        )
    }

    fn column_names(table: &ScopedTable) -> Vec<&str> {
        table.columns.iter().map(|c| c.name.as_str()).collect()
    }

    #[tokio::test]
    async fn a_table_takes_its_columns_from_the_first_namespace_that_answered() {
        let (client, server) = mock_client(|_, uri| match namespace(uri) {
            Some("a") => status(403, "no"),
            Some(ns) => table(ns),
            None => panic!("cluster-wide: {uri}"),
        });
        let all = client
            .list_table_in(&hpas(true), &only(&["a", "b", "c"]))
            .await
            .expect("an answer");
        assert_eq!(column_names(&all), ["Name in b"]);
        let rows: Vec<_> = all.list.items.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(rows, ["in-b", "in-c"]);
        assert_eq!(all.list.failed.len(), 1);
        assert_eq!(all.list.failed[0].namespace, "a");
        assert!(all.list.failed[0].forbidden);

        let none = client
            .list_table_in(&hpas(true), &only(&["a"]))
            .await
            .expect("an answer");
        assert!(none.columns.is_empty() && none.list.items.is_empty());
        assert_eq!(none.list.failed.len(), 1);
        assert_eq!(requests(client, server).await.len(), 4);
    }

    #[tokio::test]
    async fn a_table_of_all_namespaces_or_of_a_cluster_scoped_kind_is_one_request() {
        for (resource, scope) in [
            (hpas(true), NamespaceScope::All),
            (hpas(false), only(&["a", "b"])),
        ] {
            let (client, server) = mock_client(|_, _| table("x"));
            let all = client.list_table_in(&resource, &scope).await.expect("ok");
            assert_eq!(column_names(&all), ["Name in x"]);
            assert_eq!(all.list.items.len(), 1);
            let seen = requests(client, server).await;
            assert_eq!(seen.len(), 1);
            assert_eq!(namespace(&seen[0].uri), None);

            // And its refusal is the call's error, with the same text.
            let (client, _server) = mock_client(|_, _| status(403, "no"));
            let error = client.list_table_in(&resource, &scope).await;
            let alone = client.list_table(&resource, None).await;
            assert_eq!(
                error.expect_err("refused").to_string(),
                alone.expect_err("refused").to_string()
            );
        }
    }

    #[tokio::test]
    async fn a_table_of_a_kind_that_is_not_valid_is_the_error_of_the_call() {
        let (client, server) = mock_client(|_, _| table("x"));
        let mut resource = hpas(true);
        resource.plural = "a/b".into();
        assert!(client
            .list_table_in(&resource, &only(&["a"]))
            .await
            .is_err());
        assert!(requests(client, server).await.is_empty());
    }

    #[test]
    fn the_wire_form_is_items_and_failed_with_a_tables_columns_beside_them() {
        let failed = vec![NamespaceFailure {
            namespace: "a".into(),
            message: "no".into(),
            forbidden: true,
        }];
        let list = ScopedList {
            items: vec![TableRow {
                name: "x".into(),
                namespace: None,
                creation_timestamp: None,
                cells: vec![],
            }],
            failed,
        };
        let row =
            json!({ "name": "x", "namespace": null, "creation_timestamp": null, "cells": [] });
        let refusal = json!({ "namespace": "a", "message": "no", "forbidden": true });
        assert_eq!(
            serde_json::to_value(&list).expect("json"),
            json!({ "items": [row], "failed": [refusal] })
        );
        let table = ScopedTable {
            columns: vec![],
            list,
        };
        assert_eq!(
            serde_json::to_value(&table).expect("json"),
            json!({ "columns": [], "items": [row], "failed": [refusal] })
        );
    }

    /// Tauri commands spawn these futures on a multi-threaded runtime.
    #[tokio::test]
    async fn the_scoped_futures_are_send() {
        fn assert_send<T: Send>(_: &T) {}
        let (client, _server) = mock_client(|_, _| listed(json!([])));
        let (scope, resource) = (only(&["a"]), hpas(true));
        assert_send(&client.list_pods_in(&scope));
        assert_send(&client.list_events_in(&scope));
        assert_send(&client.list_table_in(&resource, &scope));
    }
}
