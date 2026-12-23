//! Watch streaming for Kubernetes resources.
//!
//! This module provides [`ResourceWatcher`], which wraps a [`kube::Client`] and
//! emits a stream of [`WatchEvent`] items as resources change in the cluster.
//!
//! ## Example
//!
//! ```no_run
//! use cubelite_core::{ResourceWatcher, ResourceType};
//! use futures::StreamExt;
//!
//! # async fn example(client: kube::Client) {
//! let watcher = ResourceWatcher::new(client);
//! let mut stream = watcher.watch_resources(Some("default"), ResourceType::Pod);
//! while let Some(event) = stream.next().await {
//!     println!("{event:?}");
//! }
//! # }
//! ```

use std::pin::Pin;
use std::time::Duration;

use futures::{Stream, StreamExt};
use k8s_openapi::api::{
    apps::v1::{Deployment, StatefulSet},
    batch::v1::{CronJob, Job},
    core::v1::{
        ConfigMap, Container, Namespace, Node, PersistentVolumeClaim, Pod, PodSpec, Secret, Service,
    },
    networking::v1::Ingress,
};
use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
use kube::{
    runtime::{
        utils::Backoff,
        watcher::{self, DefaultBackoff},
    },
    Api, Client,
};
use serde::{Deserialize, Serialize};

use crate::limits::{active_override, detect_manager, OVERRIDE_ANNOTATION};
use crate::metrics::{parse_cpu_millis, parse_memory_bytes};
use crate::nodes::controller_of;
use crate::resources::{
    ConfigMapInfo, ConfigMapKeyInfo, ContainerInfo, ContainerResourcesInfo, CronJobInfo,
    DeploymentConditionInfo, DeploymentInfo, IngressInfo, JobInfo, NamespaceInfo, NodeInfo,
    PodInfo, PvcInfo, QuantityInfo, ResourcePairInfo, SecretInfo, SecretKeyInfo, ServiceInfo,
    StatefulSetInfo, TaintInfo, TemplateContainerInfo,
};
use crate::scope::NamespaceScope;

/// Selects which Kubernetes resource type to watch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResourceType {
    /// Watch pods.
    Pod,
    /// Watch namespaces.
    Namespace,
    /// Watch deployments.
    Deployment,
    /// Watch services.
    Service,
    /// Watch ingresses.
    Ingress,
    /// Watch config maps.
    ConfigMap,
    /// Watch secrets.
    Secret,
}

/// A Kubernetes resource payload, discriminated by type.
///
/// Wraps the lightweight `*Info` structs from [`crate::resources`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "data")]
pub enum ResourceInfo {
    /// A pod resource.
    Pod(PodInfo),
    /// A namespace resource.
    Namespace(NamespaceInfo),
    /// A deployment resource.
    Deployment(DeploymentInfo),
    /// A service resource.
    Service(ServiceInfo),
    /// An ingress resource.
    Ingress(IngressInfo),
    /// A config map resource.
    ConfigMap(ConfigMapInfo),
    /// A secret resource.
    Secret(SecretInfo),
}

/// A single watch event emitted from a [`ResourceWatcher`] stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", content = "payload")]
pub enum WatchEvent {
    /// A resource was created or updated (including the initial listing phase).
    Applied(ResourceInfo),
    /// A resource was deleted.
    Deleted(ResourceInfo),
    /// A watch error occurred. The inner string contains the error description.
    Error(String),
}

/// Wraps a [`kube::Client`] and exposes watch streams for Kubernetes resources.
///
/// Construct via [`ResourceWatcher::new`], then call [`watch_resources`] to
/// obtain a streaming iterator of [`WatchEvent`] items.
///
/// [`watch_resources`]: ResourceWatcher::watch_resources
pub struct ResourceWatcher {
    client: Client,
}

impl ResourceWatcher {
    /// Create a new [`ResourceWatcher`] backed by `client`.
    pub fn new(client: Client) -> Self {
        Self { client }
    }

    /// Return a stream of [`WatchEvent`] items for the given resource type.
    ///
    /// `namespace` scopes the watch to a single namespace.  Pass `None` to
    /// watch across all namespaces (cluster-scoped watch).  Note that
    /// [`ResourceType::Namespace`] is always cluster-scoped regardless.
    ///
    /// The stream yields [`WatchEvent::Applied`] for creates/updates (including
    /// the initial list phase), [`WatchEvent::Deleted`] for deletions, and
    /// [`WatchEvent::Error`] when the underlying `kube` watcher encounters an
    /// error.  Internal lifecycle events (`Init`, `InitDone`) are suppressed.
    ///
    /// After an error the watch is tried again following a pause: 0.8 to 1.6 s,
    /// then twice as long at each error in a row, up to 30 to 60 s; back to the
    /// start once a list completes or a change arrives. The `kube` watcher
    /// alone asks again at once, without end when the user may not list or
    /// watch the resource (#764).
    pub fn watch_resources(
        &self,
        namespace: Option<&str>,
        resource_type: ResourceType,
    ) -> Pin<Box<dyn Stream<Item = WatchEvent> + Send>> {
        // A namespace that is not valid ends the stream on its error, without
        // a request (#671).
        if let Err(invalid) = crate::names::check_scope(namespace) {
            let error = WatchEvent::Error(invalid.to_string());
            return Box::pin(futures::stream::once(async move { error }));
        }
        let client = self.client.clone();
        let config = watcher::Config::default();
        // Own the namespace string so the returned stream is 'static.
        let ns = namespace.map(str::to_owned);

        match resource_type {
            ResourceType::Pod => {
                let api: Api<Pod> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, pod_to_info, ResourceInfo::Pod)
                    }),
                )
            }
            ResourceType::Namespace => {
                // Namespaces are cluster-scoped; the namespace argument is ignored.
                let api: Api<Namespace> = Api::all(client);
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, namespace_to_info, ResourceInfo::Namespace)
                    }),
                )
            }
            ResourceType::Deployment => {
                let api: Api<Deployment> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, deployment_to_info, ResourceInfo::Deployment)
                    }),
                )
            }
            ResourceType::Service => {
                let api: Api<Service> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, service_to_info, ResourceInfo::Service)
                    }),
                )
            }
            ResourceType::Ingress => {
                let api: Api<Ingress> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, ingress_to_info, ResourceInfo::Ingress)
                    }),
                )
            }
            ResourceType::ConfigMap => {
                let api: Api<ConfigMap> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(ev, configmap_to_info, ResourceInfo::ConfigMap)
                    }),
                )
            }
            ResourceType::Secret => {
                let api: Api<Secret> = match ns.as_deref() {
                    Some(n) => Api::namespaced(client, n),
                    None => Api::all(client),
                };
                Box::pin(
                    paced(watcher::watcher(api, config)).filter_map(|ev| async move {
                        map_event(
                            ev.map_err(secret_watch_error),
                            secret_to_info,
                            ResourceInfo::Secret,
                        )
                    }),
                )
            }
        }
    }

    /// [`watch_resources`](Self::watch_resources) over `scope`, as one stream.
    ///
    /// All namespaces is one cluster-wide watch. A set has one watch per
    /// namespace, each with a connection, a list and a pause of its own: a
    /// namespace that is refused waits longer and longer by itself, and the
    /// others go on. Its [`WatchEvent::Error`] starts with its name. Dropping
    /// the stream stops them all.
    ///
    /// Namespaces themselves are cluster-scoped: a set of them is watched as
    /// all.
    pub fn watch_scope(
        &self,
        scope: &NamespaceScope,
        resource_type: ResourceType,
    ) -> Pin<Box<dyn Stream<Item = WatchEvent> + Send>> {
        let names = match scope {
            NamespaceScope::Only(names) if resource_type != ResourceType::Namespace => names,
            _ => return self.watch_resources(None, resource_type),
        };
        let watches = names.iter().map(|name| {
            let namespace = name.clone();
            self.watch_resources(Some(name), resource_type.clone())
                .map(move |event| match event {
                    WatchEvent::Error(reason) => {
                        WatchEvent::Error(format!("Namespace {namespace}: {reason}"))
                    }
                    other => other,
                })
        });
        Box::pin(futures::stream::select_all(watches))
    }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/// The longest pause between two tries, should the backoff ever run out.
const LONGEST_PAUSE: Duration = Duration::from_secs(30);

/// `events` with a pause after each error, kube's default one, which grows
/// while they follow each other.
///
/// Not kube's own `default_backoff()`: that starts over at any event, and the
/// watcher sends an `Init` before each try of a list, so the pause after a
/// refused list never grew. Here only progress starts it over: a list that
/// completed, or a change. The rows of a list still coming in are not.
fn paced<K: Send + 'static>(
    events: impl Stream<Item = Result<watcher::Event<K>, watcher::Error>> + Send + 'static,
) -> impl Stream<Item = Result<watcher::Event<K>, watcher::Error>> + Send {
    let start = (Box::pin(events), DefaultBackoff::default(), None);
    futures::stream::unfold(start, |(mut events, mut backoff, pause)| async move {
        if let Some(pause) = pause {
            tokio::time::sleep(pause).await;
        }
        let event = events.next().await?;
        let pause = match &event {
            Err(_) => Some(backoff.next().unwrap_or(LONGEST_PAUSE)),
            Ok(watcher::Event::Init | watcher::Event::InitApply(_)) => None,
            Ok(watcher::Event::InitDone | watcher::Event::Apply(_) | watcher::Event::Delete(_)) => {
                backoff.reset();
                None
            }
        };
        Some((event, (events, backoff, pause)))
    })
}

/// Map a raw watcher event to a [`WatchEvent`], returning `None` for internal
/// lifecycle bookkeeping events (`Init`, `InitDone`).
fn map_event<K, T, F, W>(
    event: Result<watcher::Event<K>, watcher::Error>,
    convert: F,
    wrap: W,
) -> Option<WatchEvent>
where
    F: Fn(K) -> Option<T>,
    W: Fn(T) -> ResourceInfo,
{
    match event {
        Ok(watcher::Event::Apply(resource)) | Ok(watcher::Event::InitApply(resource)) => {
            convert(resource).map(|info| WatchEvent::Applied(wrap(info)))
        }
        Ok(watcher::Event::Delete(resource)) => {
            convert(resource).map(|info| WatchEvent::Deleted(wrap(info)))
        }
        Ok(watcher::Event::Init) | Ok(watcher::Event::InitDone) => None,
        Err(e) => Some(WatchEvent::Error(e.to_string())),
    }
}

/// A watch error on Secrets that holds no part of a value: a reader's message
/// may quote what it could not read, so such an error is named without it.
fn secret_watch_error(error: watcher::Error) -> watcher::Error {
    fn named(error: kube::Error) -> kube::Error {
        match error {
            kube::Error::SerdeError(_) => {
                kube::Error::SerdeError(<serde_json::Error as serde::de::Error>::custom(
                    "the API server's answer for Secrets could not be read",
                ))
            }
            other => other,
        }
    }
    match error {
        watcher::Error::InitialListFailed(e) => watcher::Error::InitialListFailed(named(e)),
        watcher::Error::WatchStartFailed(e) => watcher::Error::WatchStartFailed(named(e)),
        watcher::Error::WatchFailed(e) => watcher::Error::WatchFailed(named(e)),
        other => other,
    }
}

/// Convert a raw [`Pod`] object into a [`PodInfo`], returning `None` if the
/// pod has no name (which is invalid in a well-formed cluster response).
pub(crate) fn pod_to_info(pod: Pod) -> Option<PodInfo> {
    let name = pod.metadata.name.clone()?;
    let namespace = pod.metadata.namespace.clone().unwrap_or_default();
    let labels = pod.metadata.labels.clone().unwrap_or_default();
    let creation = creation_timestamp(&pod.metadata);
    let deployment = pod_deployment(&pod);
    let has_controller = controller_of(&pod).is_some();

    let spec = pod.spec.unwrap_or_default();
    let status = pod.status.unwrap_or_default();
    let statuses = status.container_statuses.unwrap_or_default();
    let init_statuses = status.init_container_statuses.unwrap_or_default();

    // App containers in spec order, then native sidecars (init containers
    // with `restartPolicy: Always`), as the Deployment's template lists them.
    // A sidecar's readiness and restarts are in `initContainerStatuses`.
    // Plain init containers have no card: they ran before the pod started.
    let sidecars: Vec<&Container> = spec
        .init_containers
        .iter()
        .flatten()
        .filter(|c| c.restart_policy.as_deref() == Some("Always"))
        .collect();
    let info = |c: &Container, sidecar: bool| {
        let own = if sidecar { &init_statuses } else { &statuses };
        ContainerInfo {
            name: c.name.clone(),
            image: c.image.clone(),
            ready: own.iter().any(|cs| cs.name == c.name && cs.ready),
            sidecar,
            resources: container_resources(c),
        }
    };
    let containers: Vec<ContainerInfo> = spec
        .containers
        .iter()
        .map(|c| info(c, false))
        .chain(sidecars.iter().map(|c| info(c, true)))
        .collect();

    // Counted as `kubectl get pods` prints READY and RESTARTS for a running
    // pod: app containers and native sidecars, not plain init containers.
    let total_containers = containers.len() as i32;
    let ready_containers = containers.iter().filter(|c| c.ready).count() as i32;
    let sidecar_restarts: i32 = init_statuses
        .iter()
        .filter(|cs| sidecars.iter().any(|c| c.name == cs.name))
        .map(|cs| cs.restart_count)
        .sum();
    let restarts = statuses.iter().map(|cs| cs.restart_count).sum::<i32>() + sidecar_restarts;

    Some(PodInfo {
        name,
        namespace,
        phase: status.phase,
        ready: total_containers > 0 && ready_containers == total_containers,
        restarts,
        ready_containers,
        total_containers,
        node: spec.node_name,
        pod_ip: status.pod_ip,
        qos_class: status.qos_class,
        containers,
        labels,
        creation_timestamp: creation,
        deployment,
        has_controller,
    })
}

/// The Deployment a pod belongs to: its controller is the ReplicaSet
/// `{deployment}-{pod-template-hash}`, the name the Deployment controller
/// gives the ReplicaSet of each template. `None` for any other owner, for
/// no owner, and for a ReplicaSet that is not named after the pod's hash.
pub(crate) fn pod_deployment(pod: &Pod) -> Option<String> {
    let hash = pod.metadata.labels.as_ref()?.get("pod-template-hash")?;
    let suffix = format!("-{hash}");
    pod.metadata
        .owner_references
        .iter()
        .flatten()
        .filter(|o| o.controller == Some(true) && o.kind == "ReplicaSet")
        .find_map(|o| o.name.strip_suffix(&suffix))
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// CPU and memory requests and limits of one container, with the text the
/// cluster wrote and the parsed amount (millicores, bytes).
pub(crate) fn container_resources(c: &Container) -> ContainerResourcesInfo {
    let resources = c.resources.as_ref();
    let pick = |map: Option<&std::collections::BTreeMap<String, Quantity>>,
                key: &str,
                parse: fn(&str) -> Option<f64>| {
        map.and_then(|m| m.get(key)).map(|q| QuantityInfo {
            text: q.0.clone(),
            amount: parse(&q.0),
        })
    };
    let pair = |key: &str, parse: fn(&str) -> Option<f64>| ResourcePairInfo {
        request: pick(resources.and_then(|r| r.requests.as_ref()), key, parse),
        limit: pick(resources.and_then(|r| r.limits.as_ref()), key, parse),
    };
    ContainerResourcesInfo {
        cpu: pair("cpu", parse_cpu_millis),
        memory: pair("memory", |q| parse_memory_bytes(q).map(|b| b as f64)),
    }
}

/// Extract picker-ready [`ContainerDetail`] rows from a raw [`Pod`].
///
/// Order: app containers (spec order), native sidecars (init containers
/// with `restartPolicy: Always`), plain init containers.
pub fn pod_to_container_details(pod: &Pod) -> Vec<crate::resources::ContainerDetail> {
    use k8s_openapi::api::core::v1::ContainerStatus;

    let spec = pod.spec.clone().unwrap_or_default();
    let status = pod.status.clone().unwrap_or_default();
    let statuses: Vec<ContainerStatus> = status
        .container_statuses
        .unwrap_or_default()
        .into_iter()
        .chain(status.init_container_statuses.unwrap_or_default())
        .collect();

    let detail = |name: &str, init: bool, sidecar: bool| {
        let cs = statuses.iter().find(|s| s.name == name);
        let raw_state = cs.and_then(|s| s.state.clone()).unwrap_or_default();
        let (state, state_reason) = if raw_state.running.is_some() {
            ("running".to_string(), None)
        } else if let Some(terminated) = raw_state.terminated {
            ("terminated".to_string(), terminated.reason)
        } else {
            (
                "waiting".to_string(),
                raw_state.waiting.and_then(|w| w.reason),
            )
        };
        let last_terminated = cs
            .and_then(|s| s.last_state.clone())
            .and_then(|s| s.terminated);
        crate::resources::ContainerDetail {
            name: name.to_string(),
            init: init && !sidecar,
            sidecar,
            restarts: cs.map(|s| s.restart_count).unwrap_or(0),
            ready: cs.map(|s| s.ready).unwrap_or(false),
            state,
            state_reason,
            last_terminated_reason: last_terminated.as_ref().and_then(|t| t.reason.clone()),
            last_terminated_at: last_terminated
                .as_ref()
                .and_then(|t| t.finished_at.as_ref().map(|ts| ts.0.to_string())),
        }
    };

    let app: Vec<_> = spec
        .containers
        .iter()
        .map(|c| detail(&c.name, false, false))
        .collect();
    let init_containers = spec.init_containers.unwrap_or_default();
    let (sidecars, plain_init): (Vec<_>, Vec<_>) = init_containers
        .iter()
        .partition(|c| c.restart_policy.as_deref() == Some("Always"));
    let sidecars: Vec<_> = sidecars
        .iter()
        .map(|c| detail(&c.name, true, true))
        .collect();
    let plain_init: Vec<_> = plain_init
        .iter()
        .map(|c| detail(&c.name, true, false))
        .collect();

    app.into_iter().chain(sidecars).chain(plain_init).collect()
}

/// Convert a raw [`Namespace`] object into a [`NamespaceInfo`], returning
/// `None` if there is no name.
pub(crate) fn namespace_to_info(ns: Namespace) -> Option<NamespaceInfo> {
    let name = ns.metadata.name?;
    let phase = ns.status.as_ref().and_then(|s| s.phase.clone());
    Some(NamespaceInfo { name, phase })
}

/// RFC 3339 creation timestamp from object metadata, if present.
pub(crate) fn creation_timestamp(
    meta: &k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta,
) -> Option<String> {
    meta.creation_timestamp.as_ref().map(|t| t.0.to_string())
}

/// Convert a raw [`Service`] object into a [`ServiceInfo`], returning `None`
/// if there is no name.
pub(crate) fn service_to_info(s: Service) -> Option<ServiceInfo> {
    let name = s.metadata.name.clone()?;
    let namespace = s.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&s.metadata);
    let spec = s.spec.unwrap_or_default();

    let mut external_ips: Vec<String> = spec.external_ips.unwrap_or_default();
    if let Some(lb) = s.status.and_then(|st| st.load_balancer) {
        for ing in lb.ingress.unwrap_or_default() {
            if let Some(ip) = ing.ip {
                external_ips.push(ip);
            } else if let Some(host) = ing.hostname {
                external_ips.push(host);
            }
        }
    }

    let ports = spec
        .ports
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let protocol = p.protocol.unwrap_or_else(|| "TCP".to_string());
            match p.node_port {
                Some(np) => format!("{}:{np}/{protocol}", p.port),
                None => format!("{}/{protocol}", p.port),
            }
        })
        .collect();

    Some(ServiceInfo {
        name,
        namespace,
        service_type: spec.type_,
        cluster_ip: spec.cluster_ip,
        external_ips,
        ports,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`Ingress`] object into an [`IngressInfo`], returning `None`
/// if there is no name.
pub(crate) fn ingress_to_info(i: Ingress) -> Option<IngressInfo> {
    let name = i.metadata.name.clone()?;
    let namespace = i.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&i.metadata);

    let (class, hosts, tls) = match i.spec {
        Some(spec) => {
            let hosts = spec
                .rules
                .unwrap_or_default()
                .into_iter()
                .filter_map(|r| r.host)
                .collect();
            let tls = spec.tls.is_some_and(|t| !t.is_empty());
            (spec.ingress_class_name, hosts, tls)
        }
        None => (None, Vec::new(), false),
    };

    let addresses = i
        .status
        .and_then(|st| st.load_balancer)
        .and_then(|lb| lb.ingress)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|ing| ing.ip.or(ing.hostname))
        .collect();

    Some(IngressInfo {
        name,
        namespace,
        class,
        hosts,
        addresses,
        tls,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`ConfigMap`] object into a [`ConfigMapInfo`], returning
/// `None` if there is no name.
///
/// Each value is measured and dropped: the result holds key names and sizes
/// only (#668). `data` and `binaryData` are listed together, sorted by key
/// (the API server refuses a key in both).
pub(crate) fn configmap_to_info(cm: ConfigMap) -> Option<ConfigMapInfo> {
    let name = cm.metadata.name.clone()?;
    let namespace = cm.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&cm.metadata);

    let text = cm
        .data
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| ConfigMapKeyInfo {
            key,
            size: value.len() as u64,
            binary: false,
        });
    let bytes = cm
        .binary_data
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| ConfigMapKeyInfo {
            key,
            size: value.0.len() as u64,
            binary: true,
        });
    let mut keys: Vec<ConfigMapKeyInfo> = text.chain(bytes).collect();
    keys.sort_by(|a, b| a.key.cmp(&b.key));

    Some(ConfigMapInfo {
        name,
        namespace,
        keys,
        resource_version: cm.metadata.resource_version,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`Secret`] object into a [`SecretInfo`], returning `None`
/// if there is no name.
///
/// Each value is measured (decoded length, UTF-8 or not) and dropped: the
/// result holds key names only (#661). `stringData` is not read: it is
/// write-only, and the API server never returns it.
pub(crate) fn secret_to_info(s: Secret) -> Option<SecretInfo> {
    let name = s.metadata.name.clone()?;
    let namespace = s.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&s.metadata);

    // A BTreeMap iterates in key order.
    let keys = s
        .data
        .unwrap_or_default()
        .into_iter()
        .map(|(key, value)| SecretKeyInfo {
            key,
            size: value.0.len() as u64,
            binary: std::str::from_utf8(&value.0).is_err(),
        })
        .collect();

    Some(SecretInfo {
        name,
        namespace,
        helm_release: s.type_.as_deref() == Some(crate::secrets::HELM_RELEASE_TYPE),
        secret_type: s.type_,
        keys,
        resource_version: s.metadata.resource_version,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`Deployment`] object into a [`DeploymentInfo`], returning
/// `None` if there is no name.
pub(crate) fn deployment_to_info(d: Deployment) -> Option<DeploymentInfo> {
    let name = d.metadata.name.clone()?;
    let namespace = d.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&d.metadata);
    let manager = detect_manager(
        d.metadata.labels.as_ref().unwrap_or(&Default::default()),
        d.metadata
            .annotations
            .as_ref()
            .unwrap_or(&Default::default()),
    );
    let override_annotation = d
        .metadata
        .annotations
        .as_ref()
        .and_then(|a| a.get(OVERRIDE_ANNOTATION))
        .cloned();

    let revision = d
        .metadata
        .annotations
        .as_ref()
        .and_then(|a| a.get(crate::rollout::REVISION))
        .and_then(|r| r.trim().parse::<u64>().ok());

    let (replicas, images, selector, strategy, containers) = match d.spec {
        Some(spec) => {
            let images = spec
                .template
                .spec
                .as_ref()
                .map(|ps| {
                    ps.containers
                        .iter()
                        .filter_map(|c| c.image.clone())
                        .collect()
                })
                .unwrap_or_default();
            let containers = spec
                .template
                .spec
                .as_ref()
                .map(template_containers)
                .unwrap_or_default();
            let selector = spec.selector.match_labels.unwrap_or_default();
            let strategy = spec.strategy.and_then(|s| s.type_);
            (
                spec.replicas.unwrap_or(0),
                images,
                selector,
                strategy,
                containers,
            )
        }
        None => (0, Vec::new(), Default::default(), None, Vec::new()),
    };

    let generation = d.metadata.generation.unwrap_or(0);
    let status = d.status.unwrap_or_default();
    let conditions = status
        .conditions
        .unwrap_or_default()
        .into_iter()
        .map(|c| DeploymentConditionInfo {
            condition_type: c.type_,
            status: c.status,
            reason: c.reason,
        })
        .collect();

    // The API omits a zero count, and a new object has no status yet: both read as 0.
    Some(DeploymentInfo {
        name,
        namespace,
        replicas,
        ready_replicas: status.ready_replicas.unwrap_or(0),
        total_replicas: status.replicas.unwrap_or(0),
        updated_replicas: status.updated_replicas.unwrap_or(0),
        available_replicas: status.available_replicas.unwrap_or(0),
        unavailable_replicas: status.unavailable_replicas.unwrap_or(0),
        generation,
        observed_generation: status.observed_generation.unwrap_or(0),
        images,
        selector,
        strategy,
        conditions,
        creation_timestamp: creation,
        resources_override: active_override(override_annotation.as_deref(), &containers),
        containers,
        manager,
        revision,
    })
}

/// The containers of a pod template with their requests and limits: the
/// regular containers in spec order, then the native sidecars (init
/// containers with `restartPolicy: Always`). Plain init containers are left
/// out: they do not run beside the workload.
pub(crate) fn template_containers(spec: &PodSpec) -> Vec<TemplateContainerInfo> {
    let template = |c: &Container, sidecar: bool| TemplateContainerInfo {
        name: c.name.clone(),
        image: c.image.clone(),
        sidecar,
        resources: container_resources(c),
    };
    let sidecars = spec
        .init_containers
        .iter()
        .flatten()
        .filter(|c| c.restart_policy.as_deref() == Some("Always"))
        .map(|c| template(c, true));
    spec.containers
        .iter()
        .map(|c| template(c, false))
        .chain(sidecars)
        .collect()
}

/// Convert a raw [`Job`] object into a [`JobInfo`], returning `None` if
/// there is no name.
pub(crate) fn job_to_info(j: Job) -> Option<JobInfo> {
    let name = j.metadata.name.clone()?;
    let namespace = j.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&j.metadata);
    let completions = j.spec.as_ref().and_then(|s| s.completions).unwrap_or(1);
    let (succeeded, active, failed) = j
        .status
        .map(|st| {
            (
                st.succeeded.unwrap_or(0),
                st.active.unwrap_or(0),
                st.failed.unwrap_or(0),
            )
        })
        .unwrap_or((0, 0, 0));
    Some(JobInfo {
        name,
        namespace,
        completions,
        succeeded,
        active,
        failed,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`CronJob`] object into a [`CronJobInfo`], returning `None`
/// if there is no name.
pub(crate) fn cronjob_to_info(cj: CronJob) -> Option<CronJobInfo> {
    let name = cj.metadata.name.clone()?;
    let namespace = cj.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&cj.metadata);
    let (schedule, suspend) = cj
        .spec
        .map(|s| (s.schedule, s.suspend.unwrap_or(false)))
        .unwrap_or_default();
    let (active, last_schedule) = cj
        .status
        .map(|st| {
            (
                st.active.map(|a| a.len() as i32).unwrap_or(0),
                st.last_schedule_time.map(|t| t.0.to_string()),
            )
        })
        .unwrap_or((0, None));
    Some(CronJobInfo {
        name,
        namespace,
        schedule,
        suspend,
        active,
        last_schedule,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`StatefulSet`] object into a [`StatefulSetInfo`],
/// returning `None` if there is no name.
pub(crate) fn statefulset_to_info(ss: StatefulSet) -> Option<StatefulSetInfo> {
    let name = ss.metadata.name.clone()?;
    let namespace = ss.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&ss.metadata);
    let replicas = ss.spec.as_ref().and_then(|s| s.replicas).unwrap_or(0);
    let ready_replicas = ss
        .status
        .as_ref()
        .and_then(|s| s.ready_replicas)
        .unwrap_or(0);
    Some(StatefulSetInfo {
        name,
        namespace,
        replicas,
        ready_replicas,
        creation_timestamp: creation,
    })
}

/// Convert a raw [`Node`] object into a [`NodeInfo`], returning `None` if
/// there is no name.
pub(crate) fn node_to_info(n: Node) -> Option<NodeInfo> {
    let name = n.metadata.name.clone()?;
    let creation = creation_timestamp(&n.metadata);
    let roles = n
        .metadata
        .labels
        .as_ref()
        .map(|labels| {
            labels
                .keys()
                .filter_map(|k| k.strip_prefix("node-role.kubernetes.io/"))
                .filter(|r| !r.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let ready = n
        .status
        .as_ref()
        .and_then(|s| s.conditions.as_ref())
        .and_then(|conds| conds.iter().find(|c| c.type_ == "Ready"))
        .map(|c| c.status == "True")
        .unwrap_or(false);
    let version = n
        .status
        .and_then(|s| s.node_info)
        .map(|ni| ni.kubelet_version);
    let spec = n.spec.unwrap_or_default();
    let taints = spec
        .taints
        .unwrap_or_default()
        .into_iter()
        .map(|t| TaintInfo {
            key: t.key,
            // `kubectl` shows an empty value as no value (`key:effect`).
            value: t.value.filter(|v| !v.is_empty()),
            effect: t.effect,
        })
        .collect();
    Some(NodeInfo {
        name,
        status: if ready { "Ready" } else { "NotReady" }.to_string(),
        roles,
        version,
        creation_timestamp: creation,
        unschedulable: spec.unschedulable.unwrap_or(false),
        taints,
    })
}

/// Convert a raw [`PersistentVolumeClaim`] into a [`PvcInfo`], returning
/// `None` if there is no name.
pub(crate) fn pvc_to_info(pvc: PersistentVolumeClaim) -> Option<PvcInfo> {
    let name = pvc.metadata.name.clone()?;
    let namespace = pvc.metadata.namespace.clone().unwrap_or_default();
    let creation = creation_timestamp(&pvc.metadata);
    let storage_class = pvc.spec.as_ref().and_then(|s| s.storage_class_name.clone());
    let volume = pvc.spec.as_ref().and_then(|s| s.volume_name.clone());
    let (status, capacity, access_modes) = pvc
        .status
        .map(|st| {
            let capacity = st
                .capacity
                .as_ref()
                .and_then(|c| c.get("storage"))
                .map(|q| q.0.clone());
            (st.phase, capacity, st.access_modes.unwrap_or_default())
        })
        .unwrap_or((None, None, Vec::new()));
    Some(PvcInfo {
        name,
        namespace,
        status,
        volume,
        capacity,
        access_modes,
        storage_class,
        creation_timestamp: creation,
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    // ------------------------------------------------------------------
    // Refused watches
    // ------------------------------------------------------------------

    use std::sync::{Arc, Mutex};

    use http::StatusCode;
    use tokio::time::Instant;

    const KINDS: [ResourceType; 7] = [
        ResourceType::Pod,
        ResourceType::Namespace,
        ResourceType::Deployment,
        ResourceType::Service,
        ResourceType::Ingress,
        ResourceType::ConfigMap,
        ResourceType::Secret,
    ];

    fn refusal() -> (StatusCode, serde_json::Value) {
        (
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "message": "it is forbidden", "reason": "Forbidden", "code": 403,
            }),
        )
    }

    fn listed(
        items: serde_json::Value,
        next_page: Option<&str>,
    ) -> (StatusCode, serde_json::Value) {
        (
            StatusCode::OK,
            serde_json::json!({
                "metadata": { "resourceVersion": "7", "continue": next_page }, "items": items,
            }),
        )
    }

    /// When each of the first `n` requests of a watch came, on tokio's clock.
    /// `respond` gets how many came before it, and its URI.
    async fn asked_at(
        kind: &ResourceType,
        n: usize,
        respond: impl Fn(usize, &str) -> (StatusCode, serde_json::Value) + Send + 'static,
    ) -> Vec<Instant> {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&asked);
        let (client, _server) = crate::test_support::mock_client(move |_, uri| {
            let mut seen = seen.lock().unwrap();
            seen.push(Instant::now());
            respond(seen.len() - 1, uri)
        });
        let mut stream =
            ResourceWatcher::new(client.client()).watch_resources(Some("team-a"), kind.clone());
        while asked.lock().unwrap().len() < n {
            stream.next().await.expect("a watch never ends by itself");
        }
        let asked = asked.lock().unwrap().clone();
        asked
    }

    fn gaps(asked: &[Instant]) -> Vec<f64> {
        asked
            .windows(2)
            .map(|w| (w[1] - w[0]).as_secs_f64())
            .collect()
    }

    /// The n-th pause in a row: 0.8 s doubled each time, 30 s at most, and up
    /// to as much again at random.
    fn assert_growing(gaps: &[f64], what: &str) {
        for (i, gap) in gaps.iter().enumerate() {
            let least = (0.8 * f64::powi(2.0, i as i32)).min(30.0);
            assert!(
                *gap >= least - 0.01 && *gap <= 2.0 * least + 0.01,
                "{what}: pause {i} is {gap:.2} s, not {least} to {} s: {gaps:.2?}",
                2.0 * least,
            );
        }
    }

    /// A user who may not list (#764) is refused at every try. The watcher
    /// starts each one over with an `Init`, which is not progress.
    #[tokio::test(start_paused = true)]
    async fn a_refused_list_is_asked_again_after_a_growing_pause() {
        for kind in KINDS {
            let asked = asked_at(&kind, 9, |_, _| refusal()).await;
            assert_growing(&gaps(&asked), &format!("{kind:?}"));
        }
    }

    /// The list allowed, the `watch` verb not.
    #[tokio::test(start_paused = true)]
    async fn a_refused_watch_verb_is_asked_again_after_a_growing_pause() {
        for kind in KINDS {
            let asked = asked_at(&kind, 9, |_, uri| {
                if uri.contains("watch=true") {
                    refusal()
                } else {
                    listed(serde_json::json!([]), None)
                }
            })
            .await;
            let gaps = gaps(&asked);
            assert!(gaps[0] < 0.01, "{kind:?}: a listed kind is watched at once");
            assert_growing(&gaps[1..], &format!("{kind:?}"));
        }
    }

    /// The first page lands and the second is refused, over and over: rows of
    /// a list that never completes are not progress either.
    #[tokio::test(start_paused = true)]
    async fn a_list_that_never_completes_is_asked_again_after_a_growing_pause() {
        let asked = asked_at(&ResourceType::Pod, 14, |_, uri| {
            if uri.contains("continue=") {
                refusal()
            } else {
                listed(
                    serde_json::json!([{ "metadata": { "name": "a" } }]),
                    Some("p2"),
                )
            }
        })
        .await;
        let pauses: Vec<f64> = gaps(&asked).into_iter().skip(1).step_by(2).collect();
        assert_growing(&pauses, "Pod");
    }

    #[tokio::test(start_paused = true)]
    async fn progress_takes_the_pause_back_to_its_start() {
        for kind in KINDS {
            // Refused five times, listed, then the watch is refused.
            let asked = asked_at(&kind, 10, |before, _| {
                if before == 5 {
                    listed(serde_json::json!([]), None)
                } else {
                    refusal()
                }
            })
            .await;
            let gaps = gaps(&asked);
            assert_growing(&gaps[..5], &format!("{kind:?} before"));
            assert_growing(&gaps[6..], &format!("{kind:?} after"));
        }
    }

    /// Nothing is lost around a pause, and a watch stopped in one stops there.
    #[tokio::test(start_paused = true)]
    async fn a_pause_loses_no_event_and_ends_with_the_watch() {
        let asked = Arc::new(Mutex::new(0));
        let seen = Arc::clone(&asked);
        let (client, _server) = crate::test_support::mock_client(move |_, _| {
            let mut seen = seen.lock().unwrap();
            *seen += 1;
            if *seen == 2 {
                listed(
                    serde_json::json!([{ "metadata": { "name": "a" } }, { "metadata": { "name": "b" } }]),
                    None,
                )
            } else {
                refusal()
            }
        });
        let mut stream =
            ResourceWatcher::new(client.client()).watch_resources(None, ResourceType::Pod);
        let (send, mut events) = tokio::sync::mpsc::unbounded_channel();
        // As the app runs it, stopped by an abort.
        let task = tokio::spawn(async move {
            while let Some(event) = stream.next().await {
                send.send(event).expect("the test listens");
            }
        });
        let mut said = Vec::new();
        for _ in 0..4 {
            said.push(match events.recv().await {
                Some(WatchEvent::Applied(ResourceInfo::Pod(pod))) => pod.name,
                Some(WatchEvent::Error(_)) => "error".to_string(),
                other => panic!("unexpected {other:?}"),
            });
        }
        assert_eq!(said, ["error", "a", "b", "error"]);

        let stopped_at = Instant::now();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(stopped_at.elapsed() < Duration::from_millis(10));
        tokio::time::sleep(Duration::from_secs(300)).await;
        assert_eq!(*asked.lock().unwrap(), 3);
    }

    // ------------------------------------------------------------------
    // Several namespaces in one stream
    // ------------------------------------------------------------------

    fn only(names: &[&str]) -> NamespaceScope {
        NamespaceScope::new(Some(names.iter().map(|n| n.to_string()).collect())).expect("scope")
    }

    fn is_for(uri: &str, namespace: &str) -> bool {
        uri.contains(&format!("/namespaces/{namespace}/"))
    }

    /// `team-a` is refused for ever. `team-b` lists, then its watch gives a
    /// change and is refused, over and over: progress about once a second.
    #[tokio::test(start_paused = true)]
    async fn each_namespace_of_a_set_has_a_pause_of_its_own() {
        for kind in KINDS {
            if kind == ResourceType::Namespace {
                continue;
            }
            let asked = Arc::new(Mutex::new((Vec::new(), Vec::new())));
            let seen = Arc::clone(&asked);
            let (client, _server) = crate::test_support::mock_client(move |_, uri| {
                let mut seen = seen.lock().unwrap();
                if is_for(uri, "team-a") {
                    seen.0.push(Instant::now());
                    return refusal();
                }
                assert!(is_for(uri, "team-b"), "{uri}");
                seen.1.push(Instant::now());
                match seen.1.len() {
                    1 => listed(serde_json::json!([]), None),
                    n if n % 2 == 0 => (
                        StatusCode::OK,
                        serde_json::json!({ "type": "MODIFIED", "object": {
                            "metadata": { "name": "b", "namespace": "team-b", "resourceVersion": n.to_string() },
                            "spec": { "selector": {}, "template": {}, "containers": [], "schedule": "" },
                        } }),
                    ),
                    _ => refusal(),
                }
            });
            let mut stream = ResourceWatcher::new(client.client())
                .watch_scope(&only(&["team-a", "team-b"]), kind.clone());
            let (mut changes, mut refusals) = (0, Vec::new());
            while asked.lock().unwrap().0.len() < 9 {
                match stream.next().await.expect("a watch never ends by itself") {
                    WatchEvent::Applied(_) => changes += 1,
                    WatchEvent::Error(text) => refusals.push(text),
                    other => panic!("unexpected {other:?}"),
                }
            }
            let (a, b) = asked.lock().unwrap().clone();
            assert_growing(&gaps(&a), &format!("{kind:?} in team-a"));
            // Not held up by team-a, whose last pauses are 30 s and more.
            let longest = gaps(&b).into_iter().fold(0.0, f64::max);
            assert!(longest <= 1.61, "{kind:?} in team-b waited {longest:.2} s");
            assert!(changes > 40, "{kind:?}: {changes} changes in team-b");
            // Each error says where it comes from.
            for ns in ["team-a", "team-b"] {
                let named = format!("Namespace {ns}: ");
                assert!(
                    refusals.iter().any(|text| text.starts_with(&named)),
                    "{kind:?} in {ns}: {refusals:?}"
                );
            }
            assert!(refusals
                .iter()
                .all(|text| text.starts_with("Namespace team-")));
        }
    }

    /// One of them waits after a refusal, one has a watch open and one a list
    /// not answered yet: the app stops them all with an abort.
    #[tokio::test(start_paused = true)]
    async fn a_stopped_set_stops_every_namespace() {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&asked);
        let (client, server) = crate::test_support::mock_client_or_hang(move |_, uri| {
            seen.lock().unwrap().push(uri.to_string());
            if is_for(uri, "team-a") {
                Some(refusal())
            } else if is_for(uri, "team-b") && !uri.contains("watch=true") {
                Some(listed(serde_json::json!([]), None))
            } else {
                None
            }
        });
        let mut stream = ResourceWatcher::new(client.client())
            .watch_scope(&only(&["team-a", "team-b", "team-c"]), ResourceType::Pod);
        let task = tokio::spawn(async move { while stream.next().await.is_some() {} });
        tokio::time::sleep(Duration::from_millis(500)).await;
        let before = asked.lock().unwrap().clone();
        assert_eq!(before.len(), 4, "{before:?}");

        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        tokio::time::sleep(Duration::from_secs(300)).await;
        assert_eq!(*asked.lock().unwrap(), before);
        // The mock ends when nothing holds a client any more.
        let ended = crate::test_support::requests(client, server);
        tokio::time::timeout(Duration::from_secs(5), ended)
            .await
            .expect("no watch is left");
    }

    #[tokio::test(start_paused = true)]
    async fn all_namespaces_and_a_cluster_scoped_kind_are_one_watch() {
        for (scope, kind) in [
            (NamespaceScope::All, ResourceType::Pod),
            (only(&["team-a", "team-b"]), ResourceType::Namespace),
        ] {
            let (client, server) = crate::test_support::mock_client(|_, _| refusal());
            let mut stream = ResourceWatcher::new(client.client()).watch_scope(&scope, kind);
            match stream.next().await {
                Some(WatchEvent::Error(text)) => {
                    assert!(
                        text.starts_with("failed to perform initial object list"),
                        "{text}"
                    );
                }
                other => panic!("unexpected {other:?}"),
            }
            drop(stream);
            let seen = crate::test_support::requests(client, server).await;
            assert_eq!(seen.len(), 1);
            assert!(!seen[0].uri.contains("/namespaces/"), "{}", seen[0].uri);
        }
    }

    // ------------------------------------------------------------------
    // ResourceType serialization
    // ------------------------------------------------------------------

    #[test]
    fn resource_type_roundtrip() {
        let cases = [
            (ResourceType::Pod, "\"pod\""),
            (ResourceType::Namespace, "\"namespace\""),
            (ResourceType::Deployment, "\"deployment\""),
            (ResourceType::Service, "\"service\""),
            (ResourceType::Ingress, "\"ingress\""),
            (ResourceType::ConfigMap, "\"configmap\""),
            (ResourceType::Secret, "\"secret\""),
        ];
        for (rt, expected_json) in cases {
            let json = serde_json::to_string(&rt).unwrap();
            assert_eq!(json, expected_json, "serialized form for {rt:?}");
            let back: ResourceType = serde_json::from_str(&json).unwrap();
            assert_eq!(back, rt, "deserialized form for {rt:?}");
        }
    }

    // ------------------------------------------------------------------
    // WatchEvent serialization
    // ------------------------------------------------------------------

    #[test]
    fn watch_event_applied_pod_serialization() {
        let event = WatchEvent::Applied(ResourceInfo::Pod(PodInfo {
            name: "test-pod".to_string(),
            namespace: "default".to_string(),
            phase: Some("Running".to_string()),
            ready: true,
            restarts: 0,
            ..Default::default()
        }));

        let json = serde_json::to_string(&event).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();

        assert_eq!(v["event"], "Applied");
        assert_eq!(v["payload"]["type"], "Pod");
        assert_eq!(v["payload"]["data"]["name"], "test-pod");
        assert_eq!(v["payload"]["data"]["namespace"], "default");
        assert_eq!(v["payload"]["data"]["ready"], true);
    }

    #[test]
    fn watch_event_error_serialization() {
        let event = WatchEvent::Error("connection refused".to_string());
        let json = serde_json::to_string(&event).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["event"], "Error");
        assert_eq!(v["payload"], "connection refused");
    }

    // ------------------------------------------------------------------
    // Conversion functions
    // ------------------------------------------------------------------

    #[test]
    fn pod_to_info_full() {
        use k8s_openapi::api::core::v1::{Container, ContainerStatus, Pod, PodSpec, PodStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
        use std::collections::BTreeMap;

        let pod = Pod {
            metadata: ObjectMeta {
                name: Some("my-pod".to_string()),
                namespace: Some("kube-system".to_string()),
                labels: Some(BTreeMap::from([("app".to_string(), "my".to_string())])),
                ..Default::default()
            },
            spec: Some(PodSpec {
                node_name: Some("node-1".to_string()),
                containers: vec![Container {
                    name: "main".to_string(),
                    image: Some("nginx:1.27".to_string()),
                    ..Default::default()
                }],
                ..Default::default()
            }),
            status: Some(PodStatus {
                phase: Some("Running".to_string()),
                pod_ip: Some("10.1.2.3".to_string()),
                qos_class: Some("Burstable".to_string()),
                container_statuses: Some(vec![ContainerStatus {
                    name: "main".to_string(),
                    ready: true,
                    restart_count: 3,
                    ..Default::default()
                }]),
                ..Default::default()
            }),
        };

        let info = pod_to_info(pod).unwrap();
        assert_eq!(info.name, "my-pod");
        assert_eq!(info.namespace, "kube-system");
        assert_eq!(info.phase.as_deref(), Some("Running"));
        assert!(info.ready);
        assert_eq!(info.restarts, 3);
        assert_eq!(info.ready_containers, 1);
        assert_eq!(info.total_containers, 1);
        assert_eq!(info.node.as_deref(), Some("node-1"));
        assert_eq!(info.pod_ip.as_deref(), Some("10.1.2.3"));
        assert_eq!(info.qos_class.as_deref(), Some("Burstable"));
        assert_eq!(info.containers.len(), 1);
        assert_eq!(info.containers[0].image.as_deref(), Some("nginx:1.27"));
        assert_eq!(info.labels.get("app").map(String::as_str), Some("my"));
    }

    /// A pod with a native sidecar, as kubectl prints it (#653): two app
    /// containers, a plain init container that ran to completion and a
    /// sidecar (`restartPolicy: Always`) whose status lives in
    /// `initContainerStatuses`. `sidecar_ready` sets the sidecar's readiness.
    fn sidecar_pod(sidecar_ready: bool) -> k8s_openapi::api::core::v1::Pod {
        serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api-0", "namespace": "default" },
            "spec": {
                "containers": [
                    { "name": "api", "image": "ghcr.io/x/api:2.1" },
                    { "name": "worker", "image": "ghcr.io/x/worker:2.1" }
                ],
                "initContainers": [
                    { "name": "migrate", "image": "ghcr.io/x/migrate:2.1" },
                    { "name": "mesh", "image": "ghcr.io/x/mesh:1.0",
                      "restartPolicy": "Always",
                      "resources": {
                          "requests": { "cpu": "50m", "memory": "64Mi" },
                          "limits": { "memory": "128Mi" }
                      } }
                ]
            },
            "status": {
                "phase": "Running",
                "initContainerStatuses": [
                    { "name": "migrate", "image": "ghcr.io/x/migrate:2.1", "imageID": "",
                      "ready": false, "restartCount": 4, "started": false,
                      "state": { "terminated": { "exitCode": 0, "reason": "Completed" } } },
                    { "name": "mesh", "image": "ghcr.io/x/mesh:1.0", "imageID": "",
                      "ready": sidecar_ready, "restartCount": 2, "started": true,
                      "state": { "running": {} } }
                ],
                "containerStatuses": [
                    { "name": "api", "image": "ghcr.io/x/api:2.1", "imageID": "",
                      "ready": true, "restartCount": 1, "state": { "running": {} } },
                    { "name": "worker", "image": "ghcr.io/x/worker:2.1", "imageID": "",
                      "ready": true, "restartCount": 0, "state": { "running": {} } }
                ]
            }
        }))
        .unwrap()
    }

    #[test]
    fn pod_to_info_lists_native_sidecars_after_app_containers_and_leaves_plain_init_out() {
        let info = pod_to_info(sidecar_pod(true)).unwrap();
        let names: Vec<_> = info
            .containers
            .iter()
            .map(|c| (c.name.as_str(), c.sidecar))
            .collect();
        assert_eq!(
            names,
            vec![("api", false), ("worker", false), ("mesh", true)]
        );
        let mesh = &info.containers[2];
        assert_eq!(mesh.image.as_deref(), Some("ghcr.io/x/mesh:1.0"));
        assert!(mesh.ready, "readiness comes from initContainerStatuses");
        assert_eq!(
            mesh.resources.cpu.request.as_ref().map(|q| q.text.as_str()),
            Some("50m")
        );
        assert_eq!(
            mesh.resources.memory.limit.as_ref().map(|q| q.amount),
            Some(Some(134_217_728.0))
        );
    }

    #[test]
    fn pod_to_info_counts_a_native_sidecar_as_kubectl_get_pods_does() {
        // kubectl READY: app containers plus restartable init containers;
        // a started sidecar counts when ready. RESTARTS once initialized:
        // app containers plus sidecars, not the completed plain init.
        let ready = pod_to_info(sidecar_pod(true)).unwrap();
        assert_eq!((ready.ready_containers, ready.total_containers), (3, 3));
        assert!(ready.ready);
        assert_eq!(ready.restarts, 3);

        let not_ready = pod_to_info(sidecar_pod(false)).unwrap();
        assert_eq!(
            (not_ready.ready_containers, not_ready.total_containers),
            (2, 3)
        );
        assert!(!not_ready.ready, "a pod waits for its sidecar's readiness");
        assert!(!not_ready.containers[2].ready);
    }

    #[test]
    fn pod_to_info_no_name_returns_none() {
        let pod = k8s_openapi::api::core::v1::Pod::default();
        assert!(pod_to_info(pod).is_none());
    }

    /// A pod named `name`, with the `pod-template-hash` label when `hash` is
    /// set, controlled by `owner` (`(kind, name)`) when it is set.
    fn owned_pod(
        name: &str,
        hash: Option<&str>,
        owner: Option<(&str, &str)>,
    ) -> k8s_openapi::api::core::v1::Pod {
        let mut metadata = serde_json::json!({ "name": name, "namespace": "default" });
        if let Some(hash) = hash {
            metadata["labels"] = serde_json::json!({ "app": "api", "pod-template-hash": hash });
        }
        if let Some((kind, owner)) = owner {
            metadata["ownerReferences"] = serde_json::json!([{
                "apiVersion": "apps/v1",
                "kind": kind,
                "name": owner,
                "uid": "00000000-0000-0000-0000-000000000001",
                "controller": true
            }]);
        }
        serde_json::from_value(serde_json::json!({
            "metadata": metadata,
            "spec": { "containers": [{ "name": "api" }] }
        }))
        .unwrap()
    }

    #[test]
    fn pod_info_names_the_deployment_its_replicaset_belongs_to() {
        let pod = owned_pod(
            "api-6d4cf56db6-x2k4p",
            Some("6d4cf56db6"),
            Some(("ReplicaSet", "api-6d4cf56db6")),
        );
        let info = pod_to_info(pod).unwrap();
        assert_eq!(info.deployment.as_deref(), Some("api"));

        // A deployment name with dashes of its own keeps them.
        let pod = owned_pod(
            "orders-api-v2-7f9c6d5b8-abcde",
            Some("7f9c6d5b8"),
            Some(("ReplicaSet", "orders-api-v2-7f9c6d5b8")),
        );
        let info = pod_to_info(pod).unwrap();
        assert_eq!(info.deployment.as_deref(), Some("orders-api-v2"));
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(v["deployment"], "orders-api-v2");
    }

    #[test]
    fn a_pod_of_a_statefulset_a_job_or_no_owner_has_no_deployment() {
        for pod in [
            // Named like a ReplicaSet of the hash: the kind still decides.
            owned_pod(
                "db-0",
                Some("6d4cf56db6"),
                Some(("StatefulSet", "db-6d4cf56db6")),
            ),
            owned_pod("migrate-x2k4p", None, Some(("Job", "migrate"))),
            owned_pod("debug", None, None),
            // A ReplicaSet controller but no hash label: not a Deployment's.
            owned_pod("api-x2k4p", None, Some(("ReplicaSet", "api-6d4cf56db6"))),
        ] {
            let name = pod.metadata.name.clone();
            let info = pod_to_info(pod).unwrap();
            assert_eq!(info.deployment, None, "{name:?}");
        }
    }

    #[test]
    fn pod_info_says_whether_a_controller_would_create_the_pod_again() {
        for kind in ["ReplicaSet", "StatefulSet", "Job", "DaemonSet", "Rollout"] {
            let info = pod_to_info(owned_pod("api-0", None, Some((kind, "api")))).unwrap();
            assert!(info.has_controller, "{kind}");
        }
        let bare = pod_to_info(owned_pod("debug", None, None)).unwrap();
        assert!(!bare.has_controller);
        assert_eq!(
            serde_json::to_value(&bare).unwrap()["has_controller"],
            false
        );

        // An owner that is not the controller only has the pod collected with it.
        let mut owned = owned_pod("debug", None, Some(("ConfigMap", "app")));
        for owner in owned.metadata.owner_references.iter_mut().flatten() {
            owner.controller = None;
        }
        assert!(!pod_to_info(owned).unwrap().has_controller);
    }

    #[test]
    fn a_replicaset_name_that_does_not_end_with_the_hash_gives_none() {
        for (hash, replica_set) in [
            ("0000000000", "api-6d4cf56db6"),
            ("6d4cf56db6", "api6d4cf56db6"),
            // Nothing before the hash: no deployment name.
            ("6d4cf56db6", "-6d4cf56db6"),
        ] {
            let pod = owned_pod("api-x2k4p", Some(hash), Some(("ReplicaSet", replica_set)));
            let info = pod_to_info(pod).unwrap();
            assert_eq!(info.deployment, None, "{replica_set} / {hash}");
        }
    }

    #[test]
    fn an_owner_that_is_not_the_controller_names_no_deployment() {
        let mut pod = owned_pod(
            "api-6d4cf56db6-x2k4p",
            Some("6d4cf56db6"),
            Some(("ReplicaSet", "api-6d4cf56db6")),
        );
        if let Some(refs) = pod.metadata.owner_references.as_mut() {
            refs[0].controller = None;
        }
        let info = pod_to_info(pod).unwrap();
        assert_eq!(info.deployment, None);
    }

    #[test]
    fn namespace_to_info_conversion() {
        use k8s_openapi::api::core::v1::{Namespace, NamespaceStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let ns = Namespace {
            metadata: ObjectMeta {
                name: Some("production".to_string()),
                ..Default::default()
            },
            status: Some(NamespaceStatus {
                phase: Some("Active".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };

        let info = namespace_to_info(ns).unwrap();
        assert_eq!(info.name, "production");
        assert_eq!(info.phase.as_deref(), Some("Active"));
    }

    #[test]
    fn service_to_info_conversion() {
        use k8s_openapi::api::core::v1::{
            LoadBalancerIngress, LoadBalancerStatus, Service, ServicePort, ServiceSpec,
            ServiceStatus,
        };
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let svc = Service {
            metadata: ObjectMeta {
                name: Some("web".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(ServiceSpec {
                type_: Some("LoadBalancer".to_string()),
                cluster_ip: Some("10.0.0.1".to_string()),
                ports: Some(vec![
                    ServicePort {
                        port: 80,
                        ..Default::default()
                    },
                    ServicePort {
                        port: 443,
                        node_port: Some(30443),
                        protocol: Some("TCP".to_string()),
                        ..Default::default()
                    },
                ]),
                ..Default::default()
            }),
            status: Some(ServiceStatus {
                load_balancer: Some(LoadBalancerStatus {
                    ingress: Some(vec![LoadBalancerIngress {
                        ip: Some("203.0.113.9".to_string()),
                        ..Default::default()
                    }]),
                }),
                ..Default::default()
            }),
        };

        let info = service_to_info(svc).unwrap();
        assert_eq!(info.name, "web");
        assert_eq!(info.service_type.as_deref(), Some("LoadBalancer"));
        assert_eq!(info.cluster_ip.as_deref(), Some("10.0.0.1"));
        assert_eq!(info.external_ips, vec!["203.0.113.9"]);
        assert_eq!(info.ports, vec!["80/TCP", "443:30443/TCP"]);
    }

    #[test]
    fn ingress_to_info_conversion() {
        use k8s_openapi::api::networking::v1::{Ingress, IngressRule, IngressSpec, IngressTLS};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let ing = Ingress {
            metadata: ObjectMeta {
                name: Some("web".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(IngressSpec {
                ingress_class_name: Some("nginx".to_string()),
                rules: Some(vec![IngressRule {
                    host: Some("app.example.com".to_string()),
                    ..Default::default()
                }]),
                tls: Some(vec![IngressTLS::default()]),
                ..Default::default()
            }),
            status: None,
        };

        let info = ingress_to_info(ing).unwrap();
        assert_eq!(info.class.as_deref(), Some("nginx"));
        assert_eq!(info.hosts, vec!["app.example.com"]);
        assert!(info.tls);
        assert!(info.addresses.is_empty());
    }

    #[test]
    fn a_secret_watch_error_does_not_quote_what_it_could_not_read() {
        let unreadable = || {
            kube::Error::SerdeError(
                serde_json::from_str::<k8s_openapi::api::core::v1::Secret>(
                    r#"{"data": "hunter2-in-the-answer"}"#,
                )
                .expect_err("data is not a map"),
            )
        };
        for error in [
            watcher::Error::InitialListFailed(unreadable()),
            watcher::Error::WatchStartFailed(unreadable()),
            watcher::Error::WatchFailed(unreadable()),
        ] {
            assert!(
                error.to_string().contains("hunter2"),
                "the reader quotes it"
            );
            let event = map_event::<k8s_openapi::api::core::v1::Secret, _, _, _>(
                Err(secret_watch_error(error)),
                secret_to_info,
                ResourceInfo::Secret,
            );
            let text = serde_json::to_string(&event).expect("json");
            assert!(!text.contains("hunter2"), "{text}");
            assert!(text.contains("Secrets"), "{text}");
        }
        // Anything else keeps its message.
        let other = secret_watch_error(watcher::Error::NoResourceVersion);
        assert!(other.to_string().contains("resourceVersion"));
    }

    #[test]
    fn secret_to_info_measures_each_value_and_keeps_none() {
        use k8s_openapi::api::core::v1::Secret;
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
        use k8s_openapi::ByteString;
        use std::collections::BTreeMap;

        let secret = Secret {
            metadata: ObjectMeta {
                name: Some("creds".to_string()),
                namespace: Some("default".to_string()),
                resource_version: Some("7".to_string()),
                ..Default::default()
            },
            type_: Some("Opaque".to_string()),
            data: Some(BTreeMap::from([
                ("password".to_string(), ByteString(b"hunter2".to_vec())),
                ("cert".to_string(), ByteString(vec![0xff, 0xfe])),
            ])),
            ..Default::default()
        };

        let info = secret_to_info(secret).unwrap();
        assert_eq!(info.secret_type.as_deref(), Some("Opaque"));
        assert_eq!(info.resource_version.as_deref(), Some("7"));
        assert!(!info.helm_release);
        assert_eq!(
            info.keys,
            vec![
                SecretKeyInfo {
                    key: "cert".to_string(),
                    size: 2,
                    binary: true
                },
                SecretKeyInfo {
                    key: "password".to_string(),
                    size: 7,
                    binary: false
                },
            ]
        );
        assert!(!serde_json::to_string(&info).unwrap().contains("hunter2"));
    }

    #[test]
    fn job_to_info_conversion() {
        use k8s_openapi::api::batch::v1::{Job, JobSpec, JobStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let j = Job {
            metadata: ObjectMeta {
                name: Some("migrate".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(JobSpec {
                completions: Some(2),
                ..Default::default()
            }),
            status: Some(JobStatus {
                succeeded: Some(1),
                active: Some(1),
                ..Default::default()
            }),
        };
        let info = job_to_info(j).unwrap();
        assert_eq!(info.completions, 2);
        assert_eq!(info.succeeded, 1);
        assert_eq!(info.active, 1);
        assert_eq!(info.failed, 0);
    }

    #[test]
    fn cronjob_to_info_conversion() {
        use k8s_openapi::api::batch::v1::{CronJob, CronJobSpec, CronJobStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let cj = CronJob {
            metadata: ObjectMeta {
                name: Some("backup".to_string()),
                namespace: Some("ops".to_string()),
                ..Default::default()
            },
            spec: Some(CronJobSpec {
                schedule: "0 3 * * *".to_string(),
                suspend: Some(true),
                ..Default::default()
            }),
            status: Some(CronJobStatus::default()),
        };
        let info = cronjob_to_info(cj).unwrap();
        assert_eq!(info.schedule, "0 3 * * *");
        assert!(info.suspend);
        assert_eq!(info.active, 0);
    }

    #[test]
    fn statefulset_to_info_conversion() {
        use k8s_openapi::api::apps::v1::{StatefulSet, StatefulSetSpec, StatefulSetStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let ss = StatefulSet {
            metadata: ObjectMeta {
                name: Some("db".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(StatefulSetSpec {
                replicas: Some(3),
                ..Default::default()
            }),
            status: Some(StatefulSetStatus {
                ready_replicas: Some(2),
                ..Default::default()
            }),
        };
        let info = statefulset_to_info(ss).unwrap();
        assert_eq!(info.replicas, 3);
        assert_eq!(info.ready_replicas, 2);
    }

    #[test]
    fn node_to_info_conversion() {
        use k8s_openapi::api::core::v1::{Node, NodeCondition, NodeStatus, NodeSystemInfo};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
        use std::collections::BTreeMap;

        let n = Node {
            metadata: ObjectMeta {
                name: Some("node-1".to_string()),
                labels: Some(BTreeMap::from([(
                    "node-role.kubernetes.io/control-plane".to_string(),
                    "".to_string(),
                )])),
                ..Default::default()
            },
            status: Some(NodeStatus {
                conditions: Some(vec![NodeCondition {
                    type_: "Ready".to_string(),
                    status: "True".to_string(),
                    ..Default::default()
                }]),
                node_info: Some(NodeSystemInfo {
                    kubelet_version: "v1.30.2".to_string(),
                    ..Default::default()
                }),
                ..Default::default()
            }),
            ..Default::default()
        };
        let info = node_to_info(n).unwrap();
        assert_eq!(info.status, "Ready");
        assert_eq!(info.roles, vec!["control-plane"]);
        assert_eq!(info.version.as_deref(), Some("v1.30.2"));
    }

    #[test]
    fn pvc_to_info_conversion() {
        use k8s_openapi::api::core::v1::{
            PersistentVolumeClaim, PersistentVolumeClaimSpec, PersistentVolumeClaimStatus,
        };
        use k8s_openapi::apimachinery::pkg::api::resource::Quantity;
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
        use std::collections::BTreeMap;

        let pvc = PersistentVolumeClaim {
            metadata: ObjectMeta {
                name: Some("data".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(PersistentVolumeClaimSpec {
                storage_class_name: Some("fast".to_string()),
                volume_name: Some("pv-1".to_string()),
                ..Default::default()
            }),
            status: Some(PersistentVolumeClaimStatus {
                phase: Some("Bound".to_string()),
                access_modes: Some(vec!["ReadWriteOnce".to_string()]),
                capacity: Some(BTreeMap::from([(
                    "storage".to_string(),
                    Quantity("10Gi".to_string()),
                )])),
                ..Default::default()
            }),
        };
        let info = pvc_to_info(pvc).unwrap();
        assert_eq!(info.status.as_deref(), Some("Bound"));
        assert_eq!(info.capacity.as_deref(), Some("10Gi"));
        assert_eq!(info.access_modes, vec!["ReadWriteOnce"]);
        assert_eq!(info.storage_class.as_deref(), Some("fast"));
    }

    #[test]
    fn deployment_to_info_conversion() {
        use k8s_openapi::api::apps::v1::{Deployment, DeploymentSpec, DeploymentStatus};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;

        let d = Deployment {
            metadata: ObjectMeta {
                name: Some("my-app".to_string()),
                namespace: Some("staging".to_string()),
                ..Default::default()
            },
            spec: Some(DeploymentSpec {
                replicas: Some(3),
                ..Default::default()
            }),
            status: Some(DeploymentStatus {
                ready_replicas: Some(2),
                ..Default::default()
            }),
        };

        let info = deployment_to_info(d).unwrap();
        assert_eq!(info.name, "my-app");
        assert_eq!(info.namespace, "staging");
        assert_eq!(info.replicas, 3);
        assert_eq!(info.ready_replicas, 2);
    }

    #[test]
    fn deployment_to_info_carries_the_rollout_counts_and_generations() {
        // A rolling update with a surge (#660): two new pods, two old ones
        // still ready, the controller has seen the change.
        let d: Deployment = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api", "namespace": "shop", "generation": 7 },
            "spec": { "replicas": 2, "selector": { "matchLabels": { "app": "api" } },
                      "template": { "spec": { "containers": [] } } },
            "status": {
                "observedGeneration": 7,
                "replicas": 4,
                "updatedReplicas": 2,
                "readyReplicas": 2,
                "availableReplicas": 2,
                "unavailableReplicas": 2
            }
        }))
        .unwrap();

        let info = deployment_to_info(d).unwrap();
        assert_eq!(info.replicas, 2);
        assert_eq!(info.total_replicas, 4);
        assert_eq!(info.updated_replicas, 2);
        assert_eq!(info.ready_replicas, 2);
        assert_eq!(info.available_replicas, 2);
        assert_eq!(info.unavailable_replicas, 2);
        assert_eq!(info.generation, 7);
        assert_eq!(info.observed_generation, 7);
    }

    #[test]
    fn deployment_to_info_reads_absent_counts_and_generations_as_zero() {
        // The API omits a zero count; a new object has no status yet.
        let d: Deployment = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api", "namespace": "shop" },
            "spec": { "replicas": 2, "selector": { "matchLabels": { "app": "api" } },
                      "template": { "spec": { "containers": [] } } },
            "status": { "replicas": 2 }
        }))
        .unwrap();
        let info = deployment_to_info(d).unwrap();
        assert_eq!(info.total_replicas, 2);
        assert_eq!(info.updated_replicas, 0);
        assert_eq!(info.available_replicas, 0);
        assert_eq!(info.unavailable_replicas, 0);
        assert_eq!(info.generation, 0);
        assert_eq!(info.observed_generation, 0);

        let bare: Deployment = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api", "namespace": "shop", "generation": 1 },
            "spec": { "replicas": 2, "selector": {}, "template": {} }
        }))
        .unwrap();
        let info = deployment_to_info(bare).unwrap();
        assert_eq!(info.generation, 1);
        assert_eq!(info.observed_generation, 0);
        assert_eq!(info.total_replicas, 0);
    }

    #[test]
    fn deployment_to_info_enriched_fields() {
        use k8s_openapi::api::apps::v1::{
            Deployment, DeploymentCondition, DeploymentSpec, DeploymentStatus, DeploymentStrategy,
        };
        use k8s_openapi::api::core::v1::{Container, PodTemplateSpec};
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::{LabelSelector, ObjectMeta};
        use std::collections::BTreeMap;

        let d = Deployment {
            metadata: ObjectMeta {
                name: Some("api".to_string()),
                namespace: Some("default".to_string()),
                ..Default::default()
            },
            spec: Some(DeploymentSpec {
                replicas: Some(2),
                selector: LabelSelector {
                    match_labels: Some(BTreeMap::from([("app".to_string(), "api".to_string())])),
                    ..Default::default()
                },
                strategy: Some(DeploymentStrategy {
                    type_: Some("RollingUpdate".to_string()),
                    ..Default::default()
                }),
                template: PodTemplateSpec {
                    spec: Some(k8s_openapi::api::core::v1::PodSpec {
                        containers: vec![Container {
                            name: "api".to_string(),
                            image: Some("ghcr.io/x/api:2.1".to_string()),
                            ..Default::default()
                        }],
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                ..Default::default()
            }),
            status: Some(DeploymentStatus {
                ready_replicas: Some(2),
                conditions: Some(vec![DeploymentCondition {
                    type_: "Available".to_string(),
                    status: "True".to_string(),
                    reason: Some("MinimumReplicasAvailable".to_string()),
                    ..Default::default()
                }]),
                ..Default::default()
            }),
        };

        let info = deployment_to_info(d).unwrap();
        assert_eq!(info.images, vec!["ghcr.io/x/api:2.1"]);
        assert_eq!(info.selector.get("app").map(String::as_str), Some("api"));
        assert_eq!(info.strategy.as_deref(), Some("RollingUpdate"));
        assert_eq!(info.conditions.len(), 1);
        assert_eq!(info.conditions[0].condition_type, "Available");
        assert_eq!(info.conditions[0].status, "True");
    }

    #[test]
    fn pod_to_info_carries_container_resources() {
        let pod: k8s_openapi::api::core::v1::Pod = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api-0", "namespace": "default" },
            "spec": { "containers": [
                { "name": "api", "resources": {
                    "requests": { "cpu": "250m", "memory": "256Mi" },
                    "limits": { "cpu": "500m", "memory": "512Mi" }
                } },
                { "name": "envoy", "resources": { "requests": { "cpu": "100m" } } }
            ] }
        }))
        .unwrap();

        let info = pod_to_info(pod).unwrap();
        let api = &info.containers[0].resources;
        assert_eq!(
            api.cpu.request,
            Some(QuantityInfo {
                text: "250m".into(),
                amount: Some(250.0)
            })
        );
        assert_eq!(
            api.cpu.limit,
            Some(QuantityInfo {
                text: "500m".into(),
                amount: Some(500.0)
            })
        );
        assert_eq!(
            api.memory.limit,
            Some(QuantityInfo {
                text: "512Mi".into(),
                amount: Some(536_870_912.0)
            })
        );
        let envoy = &info.containers[1].resources;
        assert_eq!(
            envoy.cpu.request.as_ref().map(|q| q.amount),
            Some(Some(100.0))
        );
        assert_eq!(envoy.cpu.limit, None);
        assert_eq!(envoy.memory, ResourcePairInfo::default());
    }

    #[test]
    fn deployment_to_info_lists_template_containers_and_native_sidecars() {
        let deployment: Deployment = serde_json::from_value(serde_json::json!({
            "metadata": { "name": "api", "namespace": "default" },
            "spec": {
                "selector": { "matchLabels": { "app": "api" } },
                "template": { "spec": {
                    "containers": [
                        { "name": "api", "image": "ghcr.io/x/api:2.1",
                          "resources": { "limits": { "memory": "1Gi" } } },
                        { "name": "worker", "image": "ghcr.io/x/worker:2.1" }
                    ],
                    "initContainers": [
                        { "name": "migrate", "image": "ghcr.io/x/migrate:2.1" },
                        { "name": "mesh", "image": "ghcr.io/x/mesh:1.0",
                          "restartPolicy": "Always",
                          "resources": { "requests": { "cpu": "50m" } } }
                    ]
                } }
            }
        }))
        .unwrap();

        let info = deployment_to_info(deployment).unwrap();
        let names: Vec<_> = info
            .containers
            .iter()
            .map(|c| (c.name.as_str(), c.sidecar))
            .collect();
        assert_eq!(
            names,
            vec![("api", false), ("worker", false), ("mesh", true)]
        );
        assert_eq!(
            info.containers[0]
                .resources
                .memory
                .limit
                .as_ref()
                .map(|q| q.amount),
            Some(Some(1_073_741_824.0))
        );
        assert_eq!(
            info.containers[1].resources,
            ContainerResourcesInfo::default()
        );
        assert_eq!(
            info.containers[2]
                .resources
                .cpu
                .request
                .as_ref()
                .map(|q| q.amount),
            Some(Some(50.0))
        );
        assert_eq!(
            info.containers[2].image.as_deref(),
            Some("ghcr.io/x/mesh:1.0")
        );
        assert_eq!(info.images.len(), 2); // unchanged: regular containers only
    }

    /// A deployment of `api` (memory limit `memory_limit`) with these labels
    /// and annotations.
    fn labelled_deployment(
        labels: serde_json::Value,
        annotations: serde_json::Value,
        memory_limit: &str,
    ) -> Deployment {
        serde_json::from_value(serde_json::json!({
            "metadata": {
                "name": "api", "namespace": "default",
                "labels": labels, "annotations": annotations
            },
            "spec": {
                "selector": { "matchLabels": { "app": "api" } },
                "template": { "spec": { "containers": [
                    { "name": "api", "resources": {
                        "requests": { "cpu": "250m", "memory": "256Mi" },
                        "limits": { "cpu": "500m", "memory": memory_limit }
                    } }
                ] } }
            }
        }))
        .unwrap()
    }

    const API_MARK: &str = r#"{"v":1,"at":"2026-11-13T11:20:00Z","containers":{"api":{"original":{"cpu":{"request":"250m","limit":"500m"},"memory":{"request":"256Mi","limit":"512Mi"}},"applied":{"cpu":{"request":"250m","limit":"500m"},"memory":{"request":"256Mi","limit":"768Mi"}}}}}"#;

    #[test]
    fn deployment_info_carries_the_manager_and_the_active_override() {
        use crate::limits::{ManagerInfo, ManagerKind, OVERRIDE_ANNOTATION};
        let d = labelled_deployment(
            serde_json::json!({ "app.kubernetes.io/managed-by": "Helm" }),
            serde_json::json!({
                "meta.helm.sh/release-name": "orders",
                OVERRIDE_ANNOTATION: API_MARK
            }),
            "768Mi",
        );
        let info = deployment_to_info(d).unwrap();
        assert_eq!(
            info.manager,
            ManagerInfo {
                kind: ManagerKind::Helm,
                release: Some("orders".into())
            }
        );
        let mark = info.resources_override.expect("an active mark");
        assert_eq!(mark.at, "2026-11-13T11:20:00Z");
        assert_eq!(mark.containers[0].name, "api");
        assert_eq!(
            mark.containers[0].original.memory.limit.as_deref(),
            Some("512Mi")
        );
        // Labels and annotations are not shipped whole.
        let v = serde_json::to_value(deployment_to_info(labelled_deployment(
            serde_json::json!({}),
            serde_json::json!({}),
            "768Mi",
        )))
        .unwrap();
        assert!(v.get("labels").is_none() && v.get("annotations").is_none());
        assert_eq!(v["manager"]["kind"], "none");
        assert!(v["resources_override"].is_null());
    }

    #[test]
    fn deployment_info_carries_the_revision_number() {
        let numbered = labelled_deployment(
            serde_json::json!({}),
            serde_json::json!({ "deployment.kubernetes.io/revision": "7" }),
            "768Mi",
        );
        assert_eq!(deployment_to_info(numbered).unwrap().revision, Some(7));
        // Not synced yet, or not a number: unknown.
        for annotations in [
            serde_json::json!({}),
            serde_json::json!({ "deployment.kubernetes.io/revision": "x" }),
        ] {
            let d = labelled_deployment(serde_json::json!({}), annotations, "768Mi");
            assert_eq!(deployment_to_info(d).unwrap().revision, None);
        }
    }

    #[test]
    fn deployment_info_drops_a_stale_override() {
        use crate::limits::OVERRIDE_ANNOTATION;
        // The fix arrived from git with 1Gi: the mark says 768Mi.
        let d = labelled_deployment(
            serde_json::json!({}),
            serde_json::json!({ OVERRIDE_ANNOTATION: API_MARK }),
            "1Gi",
        );
        assert_eq!(deployment_to_info(d).unwrap().resources_override, None);
        // A value the app did not write is no mark.
        let garbage = labelled_deployment(
            serde_json::json!({}),
            serde_json::json!({ OVERRIDE_ANNOTATION: "{" }),
            "768Mi",
        );
        assert_eq!(
            deployment_to_info(garbage).unwrap().resources_override,
            None
        );
    }

    #[test]
    fn container_resources_keeps_the_text_of_a_quantity_it_cannot_parse() {
        let c: k8s_openapi::api::core::v1::Container = serde_json::from_value(serde_json::json!({
            "name": "api",
            "resources": { "limits": { "memory": "1Xi" } }
        }))
        .unwrap();

        let r = container_resources(&c);
        assert_eq!(
            r.memory.limit,
            Some(QuantityInfo {
                text: "1Xi".into(),
                amount: None
            })
        );
        assert_eq!(r.memory.request, None);
    }

    /// Pod with an app container (crash-looping), a native sidecar init
    /// container and a plain init container — the handoff example pod.
    fn multi_container_pod() -> k8s_openapi::api::core::v1::Pod {
        use k8s_openapi::api::core::v1::{
            Container, ContainerState, ContainerStateRunning, ContainerStateTerminated,
            ContainerStateWaiting, ContainerStatus, Pod, PodSpec, PodStatus,
        };
        use k8s_openapi::apimachinery::pkg::apis::meta::v1::Time;

        let finished = Time(
            "2026-07-15T10:00:00Z"
                .parse::<k8s_openapi::jiff::Timestamp>()
                .expect("valid ts"),
        );

        Pod {
            spec: Some(PodSpec {
                containers: vec![Container {
                    name: "worker".into(),
                    ..Default::default()
                }],
                init_containers: Some(vec![
                    Container {
                        name: "envoy".into(),
                        restart_policy: Some("Always".into()),
                        ..Default::default()
                    },
                    Container {
                        name: "init-migrate".into(),
                        ..Default::default()
                    },
                ]),
                ..Default::default()
            }),
            status: Some(PodStatus {
                container_statuses: Some(vec![ContainerStatus {
                    name: "worker".into(),
                    ready: false,
                    restart_count: 7,
                    state: Some(ContainerState {
                        waiting: Some(ContainerStateWaiting {
                            reason: Some("CrashLoopBackOff".into()),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }),
                    last_state: Some(ContainerState {
                        terminated: Some(ContainerStateTerminated {
                            reason: Some("OOMKilled".into()),
                            finished_at: Some(finished),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }),
                    ..Default::default()
                }]),
                init_container_statuses: Some(vec![
                    ContainerStatus {
                        name: "envoy".into(),
                        ready: true,
                        restart_count: 0,
                        state: Some(ContainerState {
                            running: Some(ContainerStateRunning::default()),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                    ContainerStatus {
                        name: "init-migrate".into(),
                        ready: false,
                        restart_count: 0,
                        state: Some(ContainerState {
                            terminated: Some(ContainerStateTerminated {
                                reason: Some("Completed".into()),
                                ..Default::default()
                            }),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                ]),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn container_details_orders_app_sidecar_then_init() {
        let details = pod_to_container_details(&multi_container_pod());
        let names: Vec<_> = details.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["worker", "envoy", "init-migrate"]);
    }

    #[test]
    fn container_details_flags_sidecar_and_init() {
        let details = pod_to_container_details(&multi_container_pod());
        let envoy = &details[1];
        assert!(envoy.sidecar);
        assert!(!envoy.init);
        assert_eq!(envoy.state, "running");
        let init = &details[2];
        assert!(init.init);
        assert!(!init.sidecar);
        assert_eq!(init.state, "terminated");
        assert_eq!(init.state_reason.as_deref(), Some("Completed"));
    }

    #[test]
    fn container_details_maps_state_restarts_and_last_termination() {
        let details = pod_to_container_details(&multi_container_pod());
        let worker = &details[0];
        assert_eq!(worker.restarts, 7);
        assert_eq!(worker.state, "waiting");
        assert_eq!(worker.state_reason.as_deref(), Some("CrashLoopBackOff"));
        assert_eq!(worker.last_terminated_reason.as_deref(), Some("OOMKilled"));
        assert_eq!(
            worker.last_terminated_at.as_deref(),
            Some("2026-07-15T10:00:00Z")
        );
    }

    #[test]
    fn container_details_missing_status_defaults_to_waiting() {
        use k8s_openapi::api::core::v1::{Container, Pod, PodSpec};
        let pod = Pod {
            spec: Some(PodSpec {
                containers: vec![Container {
                    name: "app".into(),
                    ..Default::default()
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let details = pod_to_container_details(&pod);
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].state, "waiting");
        assert_eq!(details[0].restarts, 0);
        assert!(!details[0].ready);
    }
}
