//! The drain itself (spec §5.3, §6.1): cordon the node when it is not, then
//! evict the reviewed pods through the Eviction API, so the disruption
//! budgets are honoured, and follow each pod until it is gone.
//!
//! - Whether to cordon is read from the node when the drain starts, not
//!   taken from the review: a node uncordoned since is cordoned again.
//! - Once cordoned, the node's pods are listed again: an evictable pod that
//!   was not in the review is named as arrived, left alone (the review is
//!   the safety), and keeps the drain from ending drained.
//! - Each eviction carries the pod's UID as a precondition: a namesake
//!   recreated meanwhile is not evicted.
//! - A 429 (a budget allows no disruption now) is retried every
//!   [`DrainTiming::retry`] until [`DrainTiming::timeout`], counted from the
//!   start; any other refusal is final, in the cluster's words.
//! - A pod is gone when it no longer exists or has another UID, polled every
//!   [`DrainTiming::poll`].
//! - At most [`CONCURRENCY`] requests are in flight.
//! - Its cluster may become read-only while it runs. `may_write` is asked right
//!   before the cordon and before each eviction, and a no stops the whole
//!   drain; whoever locks the cluster also presses
//!   [`DrainStop::stop_read_only`], so a drain that only waits ends at once.
//! - [`DrainStop`] stops it: no new eviction is asked, a request in flight
//!   finishes, and pods already evicted finish terminating on their own.
//!
//! Time is tokio's: the tests run on its paused clock, so they wait for
//! nothing, and the intervals are given by the caller.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use k8s_openapi::api::core::v1::{Node, Pod};
use k8s_openapi::api::policy::v1::Eviction;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::{DeleteOptions, ObjectMeta, Preconditions};
use kube::api::{Api, ListParams, PostParams};
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, Semaphore};
use tokio::time::Instant;

use super::cordon::NodeWriteError;
use super::plan::drain_group;
use crate::limits::facts::{api_message, api_status_is};
use crate::KubeClient;

/// How many requests a drain has in flight at most.
pub const CONCURRENCY: usize = 5;

/// A pod the review showed, to evict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DrainTarget {
    /// Its namespace.
    pub namespace: String,
    /// Its name.
    pub name: String,
    /// Its UID when it was reviewed.
    pub uid: String,
}

/// The intervals of a drain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DrainTiming {
    /// Between two evictions of a pod a budget held back.
    pub retry: Duration,
    /// Between two checks of an evicted pod.
    pub poll: Duration,
    /// From the start: past it, nothing more is asked.
    pub timeout: Duration,
}

impl Default for DrainTiming {
    /// Every 5 s, every 2 s, 10 minutes (spec §5.2, §11).
    fn default() -> Self {
        Self {
            retry: Duration::from_secs(5),
            poll: Duration::from_secs(2),
            timeout: Duration::from_secs(10 * 60),
        }
    }
}

/// Where one pod is in the drain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum PodDrainState {
    /// Not asked yet.
    Waiting,
    /// Its eviction is being asked.
    Evicting,
    /// A budget allows no disruption now (429): asked again after the retry interval.
    WaitingForBudget {
        /// How many times it was held back so far.
        refusals: u32,
        /// Whole seconds before the timeout.
        seconds_left: u64,
        /// The cluster's words.
        message: String,
    },
    /// Its eviction was accepted; the pod is still there.
    Terminating,
    /// It no longer exists, or a new pod has its name.
    Gone,
    /// Its eviction was refused, in the cluster's words; not asked again.
    Refused {
        /// The cluster's words.
        message: String,
    },
}

impl PodDrainState {
    /// Nothing more happens to the pod.
    fn settled(&self) -> bool {
        matches!(self, PodDrainState::Gone | PodDrainState::Refused { .. })
    }
}

/// One pod and where it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodProgress {
    /// Its namespace.
    pub namespace: String,
    /// Its name.
    pub name: String,
    /// Where it is.
    #[serde(flatten)]
    pub state: PodDrainState,
}

/// The cordon that comes first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CordonStep {
    /// The node was cordoned already: nothing is written.
    Already,
    /// Being written.
    Pending,
    /// Written.
    Done,
    /// RBAC refused it. The caller names the cluster.
    NotAllowed,
    /// Refused, in the cluster's words.
    Failed {
        /// The cluster's words.
        message: String,
    },
}

/// A pod by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PodRef {
    /// Its namespace.
    pub namespace: String,
    /// Its name.
    pub name: String,
}

/// How a drain ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrainEnd {
    /// Every pod is gone.
    Drained,
    /// Every reviewed pod is gone, but pods that arrived after the review
    /// are still there.
    Arrived,
    /// Stopped by the user.
    Stopped,
    /// Stopped because its cluster became read-only.
    ReadOnly,
    /// The timeout came with pods still there.
    TimedOut,
    /// The cordon or an eviction was refused; every other pod is gone.
    Refused,
}

/// Where a drain is: what the progress view shows, sent whole on each change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DrainProgress {
    /// The node.
    pub node: String,
    /// The cordon.
    pub cordon: CordonStep,
    /// The pods to evict, in the order given.
    pub pods: Vec<PodProgress>,
    /// Evictable pods found on the node once cordoned that the review did
    /// not show: not evicted, still there.
    pub arrived: Vec<PodRef>,
    /// How it ended; `None` while it runs.
    pub end: Option<DrainEnd>,
}

/// Stops a drain. Clones share it.
#[derive(Debug, Clone, Default)]
pub struct DrainStop(Arc<StopInner>);

#[derive(Debug, Default)]
struct StopInner {
    /// Why it was pressed, the first time: one of [`RUNNING`], [`BY_USER`],
    /// [`BY_LOCK`].
    pressed: AtomicU8,
    notify: Notify,
}

/// Not pressed.
const RUNNING: u8 = 0;
/// Pressed by the user.
const BY_USER: u8 = 1;
/// Pressed because the cluster became read-only.
const BY_LOCK: u8 = 2;

impl DrainStop {
    /// A stop not pressed yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Stop the drain: no new eviction is asked.
    pub fn stop(&self) {
        self.press(BY_USER);
    }

    /// Press it for `why`; the first reason is kept.
    fn press(&self, why: u8) {
        let _ = self
            .0
            .pressed
            .compare_exchange(RUNNING, why, Ordering::SeqCst, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }

    /// Stop the drain because its cluster became read-only: no new eviction
    /// is asked, and it ends [`DrainEnd::ReadOnly`].
    pub fn stop_read_only(&self) {
        self.press(BY_LOCK);
    }

    /// It was pressed.
    pub fn is_stopped(&self) -> bool {
        self.reason().is_some()
    }

    /// How the drain ends for it, once it was pressed.
    fn reason(&self) -> Option<DrainEnd> {
        match self.0.pressed.load(Ordering::SeqCst) {
            BY_USER => Some(DrainEnd::Stopped),
            BY_LOCK => Some(DrainEnd::ReadOnly),
            _ => None,
        }
    }

    /// Resolves once it is pressed.
    pub async fn stopped(&self) {
        loop {
            let notified = self.0.notify.notified();
            tokio::pin!(notified);
            // Registered before the flag is read: a stop in between still wakes it.
            notified.as_mut().enable();
            if self.is_stopped() {
                return;
            }
            notified.await;
        }
    }
}

/// The cordon step of a refused cordon.
fn cordon_step(error: NodeWriteError) -> CordonStep {
    match error {
        NodeWriteError::NotAllowed => CordonStep::NotAllowed,
        NodeWriteError::Failed(message) => CordonStep::Failed { message },
    }
}

/// The Eviction of one reviewed pod: `policy/v1`, with its UID as a
/// precondition, so a namesake created since is not evicted.
fn eviction(target: &DrainTarget) -> Eviction {
    Eviction {
        metadata: ObjectMeta {
            name: Some(target.name.clone()),
            namespace: Some(target.namespace.clone()),
            ..ObjectMeta::default()
        },
        delete_options: Some(DeleteOptions {
            preconditions: Some(Preconditions {
                uid: Some(target.uid.clone()),
                resource_version: None,
            }),
            ..DeleteOptions::default()
        }),
    }
}

/// A refused eviction that means the reviewed pod is no longer there: it
/// was deleted, or its precondition failed because a namesake took its name.
fn already_gone(error: &kube::Error) -> bool {
    api_status_is(error, 404, "NotFound")
        || (api_status_is(error, 409, "Conflict")
            && api_message(error)
                .to_ascii_lowercase()
                .contains("precondition"))
}

/// The progress of a running drain, shared by its pods: each change is
/// reported whole, under the lock, so the reports keep their order.
struct Tracker<'a, F: Fn(&DrainProgress)> {
    progress: Mutex<DrainProgress>,
    report: &'a F,
}

impl<F: Fn(&DrainProgress)> Tracker<'_, F> {
    fn update(&self, change: impl FnOnce(&mut DrainProgress)) {
        let mut progress = self.progress.lock().unwrap_or_else(PoisonError::into_inner);
        change(&mut progress);
        (self.report)(&progress);
    }

    fn set(&self, pod: usize, state: PodDrainState) {
        self.update(|p| {
            if let Some(entry) = p.pods.get_mut(pod) {
                entry.state = state;
            }
        });
    }

    fn snapshot(&self) -> DrainProgress {
        self.progress
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

/// What a pod's part of the drain shares with the others.
struct Run<'a, F: Fn(&DrainProgress)> {
    client: &'a KubeClient,
    timing: DrainTiming,
    deadline: Instant,
    stop: &'a DrainStop,
    may_write: &'a (dyn Fn() -> bool + Send + Sync),
    slots: Semaphore,
    tracker: Tracker<'a, F>,
}

impl<F: Fn(&DrainProgress)> Run<'_, F> {
    /// Whether the cluster may be written now. A no stops the whole drain.
    fn still_writable(&self) -> bool {
        if (self.may_write)() {
            return true;
        }
        self.stop.stop_read_only();
        false
    }

    /// Evict one pod, asking again while a budget holds it back, then follow
    /// it until it is gone. Returns at the stop or the timeout.
    async fn pod(&self, index: usize, target: &DrainTarget) {
        if let Err(e) = crate::names::check_object(&target.namespace, &target.name) {
            self.tracker.set(
                index,
                PodDrainState::Refused {
                    message: e.to_string(),
                },
            );
            return;
        }
        let api: Api<Pod> = Api::namespaced(self.client.client(), &target.namespace);
        let body = eviction(target);
        let mut refusals = 0;
        loop {
            let slot = tokio::select! {
                biased;
                () = self.stop.stopped() => return,
                () = tokio::time::sleep_until(self.deadline) => return,
                slot = self.slots.acquire() => slot,
            };
            // The semaphore is never closed.
            let Ok(slot) = slot else { return };
            // Asked last, with nothing to wait for between it and the request.
            if !self.still_writable() {
                return;
            }
            self.tracker.set(index, PodDrainState::Evicting);
            // Pressed since the check: nothing was sent, and the pod says so.
            if self.stop.is_stopped() {
                self.tracker.set(index, PodDrainState::Waiting);
                return;
            }
            // Neither Stop nor the timeout waits for an API call that hangs.
            let params = PostParams::default();
            let evict = api.create_subresource::<_, serde_json::Value>(
                "eviction",
                &target.name,
                &params,
                &body,
            );
            let answer = tokio::select! {
                biased;
                () = self.stop.stopped() => return,
                () = tokio::time::sleep_until(self.deadline) => return,
                answer = evict => answer,
            };
            drop(slot);
            match answer {
                Ok(_) => break,
                Err(e) if already_gone(&e) => {
                    self.tracker.set(index, PodDrainState::Gone);
                    return;
                }
                Err(e) if api_status_is(&e, 429, "TooManyRequests") => {
                    refusals += 1;
                    let left = self.deadline.saturating_duration_since(Instant::now());
                    self.tracker.set(
                        index,
                        PodDrainState::WaitingForBudget {
                            refusals,
                            seconds_left: left.as_secs(),
                            message: api_message(&e),
                        },
                    );
                    tokio::select! {
                        biased;
                        () = self.stop.stopped() => return,
                        () = tokio::time::sleep_until(self.deadline) => return,
                        () = tokio::time::sleep(self.timing.retry) => {}
                    }
                }
                Err(e) => {
                    self.tracker.set(
                        index,
                        PodDrainState::Refused {
                            message: api_message(&e),
                        },
                    );
                    return;
                }
            }
        }
        self.tracker.set(index, PodDrainState::Terminating);
        loop {
            tokio::select! {
                biased;
                () = self.stop.stopped() => return,
                () = tokio::time::sleep_until(self.deadline) => return,
                () = tokio::time::sleep(self.timing.poll) => {}
            }
            let read = {
                let Ok(_slot) = self.slots.acquire().await else {
                    return;
                };
                tokio::select! {
                    biased;
                    () = self.stop.stopped() => return,
                    () = tokio::time::sleep_until(self.deadline) => return,
                    read = api.get_opt(&target.name) => read,
                }
            };
            match read {
                Ok(None) => break,
                Ok(Some(pod)) if pod.metadata.uid.as_deref() != Some(target.uid.as_str()) => break,
                // Still there, or a read that failed: asked again at the next poll.
                Ok(Some(_)) | Err(_) => {}
            }
        }
        self.tracker.set(index, PodDrainState::Gone);
    }
}

impl KubeClient {
    /// Drain the node `node`: cordon it first unless it is cordoned now,
    /// name the evictable pods that arrived after the review, then evict
    /// `targets` (the reviewed pods), each with its UID as a precondition,
    /// and follow each until it is gone. `may_write` says whether the cluster
    /// may be written now: it is asked before the cordon and before each
    /// eviction, and must not take long. `report` is called with the whole
    /// progress on every change, the first time before any request; the last
    /// progress is returned, with its end.
    pub async fn drain(
        &self,
        node: &str,
        targets: Vec<DrainTarget>,
        timing: DrainTiming,
        stop: &DrainStop,
        may_write: impl Fn() -> bool + Send + Sync,
        report: impl Fn(&DrainProgress) + Send + Sync,
    ) -> DrainProgress {
        let deadline = Instant::now() + timing.timeout;
        let run = Run {
            client: self,
            timing,
            deadline,
            stop,
            may_write: &may_write,
            slots: Semaphore::new(CONCURRENCY),
            tracker: Tracker {
                progress: Mutex::new(DrainProgress {
                    node: node.to_string(),
                    cordon: CordonStep::Pending,
                    pods: targets
                        .iter()
                        .map(|t| PodProgress {
                            namespace: t.namespace.clone(),
                            name: t.name.clone(),
                            state: PodDrainState::Waiting,
                        })
                        .collect(),
                    arrived: Vec::new(),
                    end: None,
                }),
                report: &report,
            },
        };
        run.tracker.update(|_| {});

        // The node as it is now: one uncordoned since the review is cordoned
        // again. A node that cannot be read is cordoned all the same.
        let nodes: Api<Node> = Api::all(self.client());
        let cordoned = matches!(
            nodes.get_opt(node).await,
            Ok(Some(n)) if n.spec.as_ref().and_then(|s| s.unschedulable).unwrap_or(false)
        );
        if cordoned {
            run.tracker.update(|p| p.cordon = CordonStep::Already);
        } else if !run.still_writable() {
            run.tracker.update(|p| p.end = Some(DrainEnd::ReadOnly));
            return run.tracker.snapshot();
        } else {
            let step = match self.set_node_schedulable(node, false).await {
                Ok(()) => CordonStep::Done,
                Err(e) => cordon_step(e),
            };
            let refused = step != CordonStep::Done;
            run.tracker.update(|p| {
                p.cordon = step;
                // Without the cordon, evicted pods could land here again.
                if refused {
                    p.end = Some(DrainEnd::Refused);
                }
            });
            if refused {
                return run.tracker.snapshot();
            }
        }

        let arrived = self.arrived(node, &targets).await;
        if !arrived.is_empty() {
            run.tracker.update(|p| p.arrived = arrived);
        }

        futures::future::join_all(
            targets
                .iter()
                .enumerate()
                .map(|(index, target)| run.pod(index, target)),
        )
        .await;

        run.tracker.update(|p| {
            let all_gone = p.pods.iter().all(|p| p.state == PodDrainState::Gone);
            let settled = p.pods.iter().all(|p| p.state.settled());
            p.end = Some(if all_gone && p.arrived.is_empty() {
                DrainEnd::Drained
            } else if let Some(why) = stop.reason() {
                why
            } else if all_gone {
                DrainEnd::Arrived
            } else if settled {
                DrainEnd::Refused
            } else {
                DrainEnd::TimedOut
            });
        });
        run.tracker.snapshot()
    }

    /// The evictable pods on `node` that the review did not show (by UID).
    /// A list that fails names none: the reviewed pods are drained as shown.
    async fn arrived(&self, node: &str, targets: &[DrainTarget]) -> Vec<PodRef> {
        let pods: Api<Pod> = Api::all(self.client());
        let params = ListParams::default().fields(&format!("spec.nodeName={node}"));
        let Ok(list) = pods.list(&params).await else {
            return Vec::new();
        };
        list.items
            .iter()
            .filter(|p| drain_group(p).evicted())
            .filter(|p| {
                let uid = p.metadata.uid.as_deref().unwrap_or_default();
                !targets.iter().any(|t| t.uid == uid)
            })
            .map(|p| PodRef {
                namespace: p.metadata.namespace.clone().unwrap_or_default(),
                name: p.metadata.name.clone().unwrap_or_default(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::AtomicBool;

    use http::{Method, StatusCode};
    use serde_json::{json, Value};

    use super::*;
    use crate::test_support::{mock_client, mock_client_or_hang, requests, Seen};

    fn status(code: u16, reason: &str, message: &str) -> Value {
        json!({ "kind": "Status", "apiVersion": "v1", "status": "Failure",
                "message": message, "reason": reason, "code": code })
    }

    const BUDGET: &str = "Cannot evict pod as it would violate the pod's disruption budget.";

    fn budget_refusal() -> (StatusCode, Value) {
        (
            StatusCode::TOO_MANY_REQUESTS,
            status(429, "TooManyRequests", BUDGET),
        )
    }

    fn accepted() -> (StatusCode, Value) {
        (
            StatusCode::CREATED,
            json!({ "kind": "Status", "apiVersion": "v1", "status": "Success", "code": 201 }),
        )
    }

    fn running(name: &str, uid: &str) -> (StatusCode, Value) {
        (
            StatusCode::OK,
            json!({ "metadata": { "name": name, "namespace": "default", "uid": uid } }),
        )
    }

    fn not_found(name: &str) -> (StatusCode, Value) {
        (
            StatusCode::NOT_FOUND,
            status(404, "NotFound", &format!("pods \"{name}\" not found")),
        )
    }

    fn target(name: &str) -> DrainTarget {
        DrainTarget {
            namespace: "default".into(),
            name: name.into(),
            uid: format!("uid-{name}"),
        }
    }

    /// A cluster where each pod answers its evictions in turn from `script`
    /// (the last answer repeats) and, once an eviction was accepted, is
    /// still there for `polls_left` reads and then gone. Every request is
    /// stamped with the paused clock's time since the start.
    #[derive(Default)]
    struct Cluster {
        /// The node is not cordoned when the drain starts: it asks for the cordon.
        schedulable: bool,
        /// What a list of the node's pods answers after the cordon.
        on_node: Vec<Value>,
        evictions: HashMap<String, Vec<(StatusCode, Value)>>,
        polls_left: HashMap<String, u32>,
        /// After the eviction, a namesake with another UID answers the reads.
        replaced: Vec<String>,
        /// Requests ("METHOD /path") never answered: an API call that hangs.
        hang: Vec<String>,
        evicted: Vec<String>,
        times: Vec<(String, Duration)>,
    }

    type Shared = Arc<Mutex<Cluster>>;

    fn serve(
        shared: Shared,
        start: Instant,
    ) -> impl Fn(&Method, &str) -> Option<(StatusCode, Value)> + Send + 'static {
        move |method, uri| {
            let path = uri.split('?').next().unwrap_or_default();
            let hangs = shared
                .lock()
                .expect("cluster")
                .hang
                .contains(&format!("{method} {path}"));
            (!hangs).then(|| answer(&shared, start, method, uri))
        }
    }

    fn answer(shared: &Shared, start: Instant, method: &Method, uri: &str) -> (StatusCode, Value) {
        {
            let mut c = shared.lock().expect("cluster");
            c.times.push((format!("{method} {uri}"), start.elapsed()));
            let path = uri.split('?').next().unwrap_or_default();
            if path.starts_with("/api/v1/nodes/") {
                if *method == Method::PATCH {
                    c.schedulable = false;
                }
                return (
                    StatusCode::OK,
                    json!({ "metadata": { "name": "aks-pool1-1" },
                            "spec": { "unschedulable": !c.schedulable } }),
                );
            }
            if path == "/api/v1/pods" {
                let items = Value::Array(c.on_node.clone());
                return (
                    StatusCode::OK,
                    json!({ "kind": "PodList", "apiVersion": "v1", "metadata": {}, "items": items }),
                );
            }
            let Some(rest) = path.strip_prefix("/api/v1/namespaces/default/pods/") else {
                return (StatusCode::NOT_FOUND, status(404, "NotFound", "unexpected"));
            };
            if let Some(name) = rest.strip_suffix("/eviction") {
                let name = name.to_string();
                let script = c.evictions.entry(name.clone()).or_default();
                let answer = if script.len() > 1 {
                    script.remove(0)
                } else {
                    script.first().cloned().unwrap_or_else(accepted)
                };
                if answer.0 == StatusCode::CREATED {
                    c.evicted.push(name);
                }
                return answer;
            }
            let name = rest.to_string();
            if !c.evicted.contains(&name) {
                return running(&name, &format!("uid-{name}"));
            }
            if c.replaced.contains(&name) {
                return running(&name, "uid-of-a-namesake");
            }
            let left = c.polls_left.entry(name.clone()).or_insert(0);
            if *left == 0 {
                return not_found(&name);
            }
            *left -= 1;
            running(&name, &format!("uid-{name}"))
        }
    }

    /// Presses Stop when a report matches.
    type StopWhen = Box<dyn Fn(&DrainProgress) -> bool + Send + Sync>;

    struct Run {
        last: DrainProgress,
        reports: Vec<DrainProgress>,
        seen: Vec<Seen>,
        times: Vec<(String, Duration)>,
        took: Duration,
    }

    /// A node that is not cordoned yet.
    fn schedulable() -> Cluster {
        Cluster {
            schedulable: true,
            ..Cluster::default()
        }
    }

    async fn run(
        cluster: Cluster,
        targets: Vec<DrainTarget>,
        stop: DrainStop,
        stop_after: Option<StopWhen>,
    ) -> Run {
        let stopper = stop.clone();
        run_locked(
            cluster,
            targets,
            stop,
            || true,
            move |p| {
                if stop_after.as_ref().is_some_and(|f| f(p)) {
                    stopper.stop();
                }
            },
        )
        .await
    }

    /// The same, asking `may_write` as the access of its cluster, with
    /// `on_report` called at each report.
    async fn run_locked(
        cluster: Cluster,
        targets: Vec<DrainTarget>,
        stop: DrainStop,
        may_write: impl Fn() -> bool + Send + Sync,
        on_report: impl Fn(&DrainProgress) + Send + Sync,
    ) -> Run {
        let start = Instant::now();
        let shared: Shared = Arc::new(Mutex::new(cluster));
        let (client, server) = mock_client_or_hang(serve(shared.clone(), start));
        let reports = Mutex::new(Vec::new());
        let last = client
            .drain(
                "aks-pool1-1",
                targets,
                DrainTiming::default(),
                &stop,
                may_write,
                |p| {
                    reports.lock().expect("reports").push(p.clone());
                    on_report(p);
                },
            )
            .await;
        let took = start.elapsed();
        let seen = requests(client, server).await;
        let times = shared.lock().expect("cluster").times.clone();
        Run {
            last,
            reports: reports.into_inner().expect("reports"),
            seen,
            times,
            took,
        }
    }

    fn states(p: &DrainProgress) -> Vec<(&str, &PodDrainState)> {
        p.pods.iter().map(|p| (p.name.as_str(), &p.state)).collect()
    }

    fn evictions(seen: &[Seen]) -> Vec<&Seen> {
        seen.iter()
            .filter(|s| s.method == Method::POST && s.uri.contains("/eviction"))
            .collect()
    }

    #[tokio::test(start_paused = true)]
    async fn an_eviction_is_a_policy_v1_eviction_with_the_pod_s_uid() {
        let r = run(
            Cluster::default(),
            vec![target("api")],
            DrainStop::new(),
            None,
        )
        .await;
        let posts = evictions(&r.seen);
        assert_eq!(posts.len(), 1);
        assert!(
            posts[0]
                .uri
                .starts_with("/api/v1/namespaces/default/pods/api/eviction"),
            "{}",
            posts[0].uri
        );
        assert_eq!(posts[0].content_type.as_deref(), Some("application/json"));
        assert_eq!(
            posts[0].body,
            json!({
                "apiVersion": "policy/v1",
                "kind": "Eviction",
                "metadata": { "name": "api", "namespace": "default" },
                "deleteOptions": { "preconditions": { "uid": "uid-api" } },
            })
        );
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
        assert_eq!(r.last.cordon, CordonStep::Already);
        assert_eq!(states(&r.last), [("api", &PodDrainState::Gone)]);
        // No cordon was asked for: nothing but the eviction and the reads.
        assert!(r.seen.iter().all(|s| s.method != Method::PATCH));
    }

    #[tokio::test(start_paused = true)]
    async fn the_node_is_cordoned_before_any_eviction() {
        let r = run(schedulable(), vec![target("api")], DrainStop::new(), None).await;
        // The node as it is now decides, not as it was in the review.
        assert_eq!(r.seen[0].method, Method::GET);
        assert!(r.seen[0].uri.starts_with("/api/v1/nodes/aks-pool1-1"));
        assert_eq!(r.seen[1].method, Method::PATCH);
        assert!(r.seen[1].uri.starts_with("/api/v1/nodes/aks-pool1-1"));
        assert_eq!(r.seen[1].body, json!({ "spec": { "unschedulable": true } }));
        assert_eq!(r.reports[0].cordon, CordonStep::Pending);
        assert_eq!(
            states(&r.reports[0]),
            [("api", &PodDrainState::Waiting)],
            "the first report comes before any request"
        );
        assert_eq!(r.last.cordon, CordonStep::Done);
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_cordon_evicts_nothing() {
        // The mock answers the PATCH as any other node path: make it refuse.
        let start = Instant::now();
        let shared: Shared = Arc::new(Mutex::new(schedulable()));
        let (client, server) = mock_client(move |method, uri| {
            if *method == Method::PATCH {
                (
                    StatusCode::FORBIDDEN,
                    status(403, "Forbidden", "nodes \"aks-pool1-1\" is forbidden: User \"dev\" cannot patch resource \"nodes\""),
                )
            } else {
                answer(&shared, start, method, uri)
            }
        });
        let last = client
            .drain(
                "aks-pool1-1",
                vec![target("api")],
                DrainTiming::default(),
                &DrainStop::new(),
                || true,
                |_| {},
            )
            .await;
        let seen = requests(client, server).await;
        assert_eq!(last.cordon, CordonStep::NotAllowed);
        assert_eq!(last.end, Some(DrainEnd::Refused));
        assert_eq!(states(&last), [("api", &PodDrainState::Waiting)]);
        assert!(evictions(&seen).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_budget_that_refuses_is_asked_again_every_5_s_and_the_pod_goes() {
        let mut cluster = Cluster::default();
        cluster.evictions.insert(
            "worker".into(),
            vec![budget_refusal(), budget_refusal(), accepted()],
        );
        cluster.polls_left.insert("worker".into(), 2);
        let r = run(cluster, vec![target("worker")], DrainStop::new(), None).await;

        let posts: Vec<Duration> = r
            .times
            .iter()
            .filter(|(what, _)| what.starts_with("POST"))
            .map(|(_, at)| *at)
            .collect();
        assert_eq!(posts.len(), 3);
        assert_eq!(posts[1] - posts[0], Duration::from_secs(5));
        assert_eq!(posts[2] - posts[1], Duration::from_secs(5));

        let seen_states: Vec<PodDrainState> =
            r.reports.iter().map(|p| p.pods[0].state.clone()).collect();
        let waiting = |refusals: u32, seconds_left: u64| PodDrainState::WaitingForBudget {
            refusals,
            seconds_left,
            message: BUDGET.into(),
        };
        assert!(seen_states.contains(&waiting(1, 600)), "{seen_states:?}");
        assert!(seen_states.contains(&waiting(2, 595)), "{seen_states:?}");
        assert!(seen_states.contains(&PodDrainState::Terminating));
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
        // Gone at the third read, 2 s apart, after the eviction at 10 s.
        assert_eq!(r.took, Duration::from_secs(16));
    }

    #[tokio::test(start_paused = true)]
    async fn a_new_uid_under_the_name_is_gone() {
        let mut cluster = Cluster::default();
        cluster.replaced.push("web-0".into());
        let r = run(cluster, vec![target("web-0")], DrainStop::new(), None).await;
        assert_eq!(states(&r.last), [("web-0", &PodDrainState::Gone)]);
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
    }

    #[tokio::test(start_paused = true)]
    async fn a_pod_already_gone_or_replaced_when_asked_is_gone() {
        let mut cluster = Cluster::default();
        cluster
            .evictions
            .insert("gone".into(), vec![not_found("gone")]);
        cluster.evictions.insert(
            "replaced".into(),
            vec![(
                StatusCode::CONFLICT,
                status(
                    409,
                    "Conflict",
                    "Operation cannot be fulfilled on Pod \"replaced\": Precondition failed: UID in precondition: uid-replaced, UID in object meta: other",
                ),
            )],
        );
        let r = run(
            cluster,
            vec![target("gone"), target("replaced")],
            DrainStop::new(),
            None,
        )
        .await;
        assert_eq!(
            states(&r.last),
            [
                ("gone", &PodDrainState::Gone),
                ("replaced", &PodDrainState::Gone)
            ]
        );
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
    }

    #[tokio::test(start_paused = true)]
    async fn any_other_refusal_is_final_and_the_others_go_on() {
        let words = "admission webhook \"deny-evict\" denied the request: cache-1 is protected";
        let mut cluster = Cluster::default();
        cluster.evictions.insert(
            "cache-1".into(),
            vec![(StatusCode::FORBIDDEN, status(403, "Forbidden", words))],
        );
        let r = run(
            cluster,
            vec![target("cache-1"), target("api")],
            DrainStop::new(),
            None,
        )
        .await;
        assert_eq!(
            states(&r.last),
            [
                (
                    "cache-1",
                    &PodDrainState::Refused {
                        message: words.into()
                    }
                ),
                ("api", &PodDrainState::Gone),
            ]
        );
        assert_eq!(r.last.end, Some(DrainEnd::Refused));
        assert_eq!(evictions(&r.seen).len(), 2, "a refusal is not asked again");
    }

    #[tokio::test(start_paused = true)]
    async fn a_budget_that_never_allows_times_out_after_10_minutes() {
        let mut cluster = Cluster::default();
        cluster
            .evictions
            .insert("worker".into(), vec![budget_refusal()]);
        let r = run(cluster, vec![target("worker")], DrainStop::new(), None).await;
        assert_eq!(r.last.end, Some(DrainEnd::TimedOut));
        assert!(
            matches!(
                r.last.pods[0].state,
                PodDrainState::WaitingForBudget { refusals: 120, .. }
            ),
            "{:?}",
            r.last.pods[0].state
        );
        // Asked at 0, 5, …, 595 s; not after the timeout.
        assert_eq!(evictions(&r.seen).len(), 120);
        assert_eq!(r.took, Duration::from_secs(600));
    }

    #[tokio::test(start_paused = true)]
    async fn a_pod_that_never_goes_times_out_terminating() {
        let mut cluster = Cluster::default();
        cluster.polls_left.insert("stuck".into(), u32::MAX);
        let r = run(cluster, vec![target("stuck")], DrainStop::new(), None).await;
        assert_eq!(r.last.end, Some(DrainEnd::TimedOut));
        assert_eq!(states(&r.last), [("stuck", &PodDrainState::Terminating)]);
        assert_eq!(r.took, Duration::from_secs(600));
    }

    #[tokio::test(start_paused = true)]
    async fn stop_asks_for_nothing_more() {
        let mut cluster = Cluster::default();
        cluster
            .evictions
            .insert("worker".into(), vec![budget_refusal()]);
        // Stopped as soon as the budget held the pod back once.
        let r = run(
            cluster,
            vec![target("worker")],
            DrainStop::new(),
            Some(Box::new(|p| {
                matches!(p.pods[0].state, PodDrainState::WaitingForBudget { .. })
            })),
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::Stopped));
        assert_eq!(evictions(&r.seen).len(), 1);
        assert_eq!(r.took, Duration::ZERO, "it does not wait for the retry");
        assert!(matches!(
            r.last.pods[0].state,
            PodDrainState::WaitingForBudget { refusals: 1, .. }
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn stop_does_not_wait_for_pods_already_evicted() {
        let mut cluster = Cluster::default();
        cluster.polls_left.insert("slow".into(), u32::MAX);
        let r = run(
            cluster,
            vec![target("slow"), target("next")],
            DrainStop::new(),
            Some(Box::new(|p| p.pods[0].state == PodDrainState::Terminating)),
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::Stopped));
        assert_eq!(r.last.pods[0].state, PodDrainState::Terminating);
        assert!(r.took < Duration::from_secs(5), "{:?}", r.took);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cluster_found_read_only_is_asked_for_no_further_eviction() {
        // Locked by another instance while a budget holds the pod back: nobody
        // presses Stop, the drain finds out when it is about to ask again.
        let mut cluster = Cluster::default();
        cluster
            .evictions
            .insert("worker".into(), vec![budget_refusal()]);
        let writable = AtomicBool::new(true);
        let r = run_locked(
            cluster,
            vec![target("worker")],
            DrainStop::new(),
            || writable.load(Ordering::SeqCst),
            |p| {
                if matches!(p.pods[0].state, PodDrainState::WaitingForBudget { .. }) {
                    writable.store(false, Ordering::SeqCst);
                }
            },
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::ReadOnly));
        assert_eq!(evictions(&r.seen).len(), 1, "the one before the lock");
        assert_eq!(r.took, Duration::from_secs(5), "found at the retry");
    }

    #[tokio::test(start_paused = true)]
    async fn one_check_that_fails_stops_every_pod_of_the_drain() {
        let targets: Vec<DrainTarget> = (0..12).map(|i| target(&format!("p{i}"))).collect();
        let mut cluster = Cluster::default();
        for t in &targets {
            cluster.polls_left.insert(t.name.clone(), u32::MAX);
        }
        let checks = std::sync::atomic::AtomicUsize::new(0);
        let r = run_locked(
            cluster,
            targets,
            DrainStop::new(),
            || checks.fetch_add(1, Ordering::SeqCst) < 7,
            |_| {},
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::ReadOnly));
        let asked = evictions(&r.seen).len();
        assert!(asked <= 7, "{asked} evictions for 7 checks passed");
        assert!(r.took < Duration::from_secs(5), "{:?}", r.took);
        let waiting = |p: &&PodProgress| p.state == PodDrainState::Waiting;
        assert!(r.last.pods.iter().filter(waiting).count() >= 5);
    }

    #[tokio::test(start_paused = true)]
    async fn a_lock_that_lands_between_the_check_and_the_eviction_sends_nothing() {
        // During the check itself, which has read "writable" already.
        let stop = DrainStop::new();
        let locks = stop.clone();
        let r = run_locked(
            Cluster::default(),
            vec![target("api")],
            stop,
            || {
                locks.stop_read_only();
                true
            },
            |_| {},
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::ReadOnly));
        assert!(evictions(&r.seen).is_empty(), "{:?}", r.times);
        assert_eq!(states(&r.last), [("api", &PodDrainState::Waiting)]);

        // After the check, when the pod is already said to be evicting.
        let stop = DrainStop::new();
        let locks = stop.clone();
        let r = run_locked(
            Cluster::default(),
            vec![target("api")],
            stop,
            || true,
            |p| {
                if p.pods[0].state == PodDrainState::Evicting {
                    locks.stop_read_only();
                }
            },
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::ReadOnly));
        assert!(evictions(&r.seen).is_empty(), "{:?}", r.times);
        assert_eq!(
            states(&r.last),
            [("api", &PodDrainState::Waiting)],
            "it was not asked: it does not read as an eviction without an answer"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_cluster_read_only_before_the_cordon_is_not_written_at_all() {
        let r = run_locked(
            schedulable(),
            vec![target("api")],
            DrainStop::new(),
            || false,
            |_| {},
        )
        .await;
        assert_eq!(r.last.end, Some(DrainEnd::ReadOnly));
        assert_eq!(r.last.cordon, CordonStep::Pending);
        assert_eq!(states(&r.last), [("api", &PodDrainState::Waiting)]);
        assert!(r.seen.iter().all(|s| s.method == Method::GET));
    }

    #[test]
    fn the_first_reason_to_stop_is_the_one_told() {
        let stop = DrainStop::new();
        assert_eq!(stop.reason(), None);
        stop.stop();
        stop.stop_read_only();
        assert_eq!(stop.reason(), Some(DrainEnd::Stopped));
        let stop = DrainStop::new();
        stop.stop_read_only();
        stop.stop();
        assert_eq!(stop.reason(), Some(DrainEnd::ReadOnly));
        assert!(stop.is_stopped());
    }

    #[tokio::test(start_paused = true)]
    async fn at_most_5_requests_are_in_flight() {
        let targets: Vec<DrainTarget> = (0..12).map(|i| target(&format!("p{i}"))).collect();
        let r = run(Cluster::default(), targets, DrainStop::new(), None).await;
        let most = r
            .reports
            .iter()
            .map(|p| {
                p.pods
                    .iter()
                    .filter(|p| p.state == PodDrainState::Evicting)
                    .count()
            })
            .max()
            .unwrap_or(0);
        assert_eq!(most, CONCURRENCY);
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
        assert_eq!(evictions(&r.seen).len(), 12);
    }

    #[tokio::test(start_paused = true)]
    async fn a_crafted_name_is_refused_without_a_request() {
        let bad = DrainTarget {
            namespace: "default".into(),
            name: "../../nodes/x".into(),
            uid: "u".into(),
        };
        let r = run(Cluster::default(), vec![bad], DrainStop::new(), None).await;
        assert!(
            matches!(&r.last.pods[0].state, PodDrainState::Refused { message } if message.starts_with("Invalid name"))
        );
        // Only the node and its pods are read: nothing goes to the crafted path.
        assert!(
            r.seen.iter().all(|s| s.method == Method::GET),
            "{:?}",
            r.seen.iter().map(|s| &s.uri).collect::<Vec<_>>()
        );
        assert!(r.seen.iter().all(|s| !s.uri.contains("nodes/x")));
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_to_evict_only_cordons() {
        let r = run(schedulable(), vec![], DrainStop::new(), None).await;
        assert_eq!(r.last.end, Some(DrainEnd::Drained));
        assert_eq!(r.last.cordon, CordonStep::Done);
        let writes: Vec<&Method> = r
            .seen
            .iter()
            .map(|s| &s.method)
            .filter(|m| **m != Method::GET)
            .collect();
        assert_eq!(writes, [Method::PATCH]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_node_cordoned_already_is_not_written() {
        let r = run(
            Cluster::default(),
            vec![target("api")],
            DrainStop::new(),
            None,
        )
        .await;
        assert_eq!(r.seen[0].method, Method::GET);
        assert!(r.seen[0].uri.starts_with("/api/v1/nodes/aks-pool1-1"));
        assert!(r.seen.iter().all(|s| s.method != Method::PATCH));
        assert_eq!(r.last.cordon, CordonStep::Already);
    }

    #[tokio::test(start_paused = true)]
    async fn a_node_that_cannot_be_read_is_cordoned_all_the_same() {
        let start = Instant::now();
        let shared: Shared = Arc::new(Mutex::new(Cluster::default()));
        let (client, server) = mock_client(move |method, uri| {
            if *method == Method::GET && uri.starts_with("/api/v1/nodes/") {
                (
                    StatusCode::FORBIDDEN,
                    status(403, "Forbidden", "nodes is forbidden"),
                )
            } else {
                answer(&shared, start, method, uri)
            }
        });
        let last = client
            .drain(
                "aks-pool1-1",
                vec![],
                DrainTiming::default(),
                &DrainStop::new(),
                || true,
                |_| {},
            )
            .await;
        let seen = requests(client, server).await;
        assert_eq!(seen[1].method, Method::PATCH);
        assert_eq!(last.cordon, CordonStep::Done);
    }

    fn on_node(name: &str, owner: Option<&str>, uid: &str) -> Value {
        let owners = match owner {
            Some(kind) => {
                json!([{ "apiVersion": "apps/v1", "kind": kind, "name": "o", "uid": "o", "controller": true }])
            }
            None => json!([]),
        };
        json!({ "metadata": { "name": name, "namespace": "default", "uid": uid, "ownerReferences": owners },
                "spec": { "nodeName": "aks-pool1-1", "containers": [{ "name": "c" }] },
                "status": { "phase": "Running" } })
    }

    #[tokio::test(start_paused = true)]
    async fn pods_that_arrived_after_the_review_are_named_left_alone_and_keep_it_from_drained() {
        let mut cluster = schedulable();
        cluster.on_node = vec![
            on_node("api", Some("ReplicaSet"), "uid-api"),
            on_node("agent", Some("DaemonSet"), "uid-agent"),
            on_node("late", Some("ReplicaSet"), "uid-late"),
            // A namesake of a reviewed pod with another UID arrived too.
            on_node("api-2", None, "uid-api-2-new"),
        ];
        let r = run(
            cluster,
            vec![target("api"), target("api-2")],
            DrainStop::new(),
            None,
        )
        .await;
        let arrived: Vec<(&str, &str)> = r
            .last
            .arrived
            .iter()
            .map(|p| (p.namespace.as_str(), p.name.as_str()))
            .collect();
        assert_eq!(arrived, [("default", "late"), ("default", "api-2")]);
        assert!(
            r.seen.iter().all(|s| !s.uri.contains("/late/")),
            "an arrival is not evicted"
        );
        assert_eq!(r.last.end, Some(DrainEnd::Arrived));
        // The list comes after the cordon, across namespaces, by node.
        let list = r
            .seen
            .iter()
            .position(|s| s.uri.starts_with("/api/v1/pods?"))
            .expect("listed");
        assert!(r.seen[list]
            .uri
            .contains("fieldSelector=spec.nodeName%3Daks-pool1-1"));
        let patch = r
            .seen
            .iter()
            .position(|s| s.method == Method::PATCH)
            .expect("cordoned");
        assert!(patch < list);
    }

    #[tokio::test(start_paused = true)]
    async fn a_hung_eviction_holds_neither_stop_nor_the_timeout() {
        let mut cluster = Cluster::default();
        cluster
            .hang
            .push("POST /api/v1/namespaces/default/pods/api/eviction".into());
        let stop = DrainStop::new();
        let stopper = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            stopper.stop();
        });
        let r = tokio::time::timeout(
            Duration::from_secs(3600),
            run(cluster, vec![target("api")], stop, None),
        )
        .await
        .expect("Stop ends it");
        assert_eq!(r.last.end, Some(DrainEnd::Stopped));
        assert_eq!(r.took, Duration::from_secs(3));
        assert_eq!(states(&r.last), [("api", &PodDrainState::Evicting)]);

        let mut cluster = Cluster::default();
        cluster
            .hang
            .push("POST /api/v1/namespaces/default/pods/api/eviction".into());
        let r = tokio::time::timeout(
            Duration::from_secs(3600),
            run(cluster, vec![target("api")], DrainStop::new(), None),
        )
        .await
        .expect("the timeout ends it");
        assert_eq!(r.last.end, Some(DrainEnd::TimedOut));
        assert_eq!(r.took, Duration::from_secs(600));
    }

    #[tokio::test(start_paused = true)]
    async fn a_hung_read_holds_neither_stop_nor_the_timeout() {
        let mut cluster = Cluster::default();
        cluster
            .hang
            .push("GET /api/v1/namespaces/default/pods/api".into());
        let stop = DrainStop::new();
        let stopper = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            stopper.stop();
        });
        let r = tokio::time::timeout(
            Duration::from_secs(3600),
            run(cluster, vec![target("api")], stop, None),
        )
        .await
        .expect("Stop ends it");
        assert_eq!(r.last.end, Some(DrainEnd::Stopped));
        assert_eq!(r.took, Duration::from_secs(3));
        assert_eq!(states(&r.last), [("api", &PodDrainState::Terminating)]);

        let mut cluster = Cluster::default();
        cluster
            .hang
            .push("GET /api/v1/namespaces/default/pods/api".into());
        let r = tokio::time::timeout(
            Duration::from_secs(3600),
            run(cluster, vec![target("api")], DrainStop::new(), None),
        )
        .await
        .expect("the timeout ends it");
        assert_eq!(r.last.end, Some(DrainEnd::TimedOut));
        assert_eq!(r.took, Duration::from_secs(600));
    }

    #[test]
    fn the_progress_is_sent_as_the_webview_reads_it() {
        let p = DrainProgress {
            node: "aks-pool1-1".into(),
            cordon: CordonStep::Failed {
                message: "m".into(),
            },
            pods: vec![
                PodProgress {
                    namespace: "default".into(),
                    name: "worker".into(),
                    state: PodDrainState::WaitingForBudget {
                        refusals: 2,
                        seconds_left: 590,
                        message: "b".into(),
                    },
                },
                PodProgress {
                    namespace: "default".into(),
                    name: "api".into(),
                    state: PodDrainState::Gone,
                },
            ],
            arrived: vec![PodRef {
                namespace: "default".into(),
                name: "late".into(),
            }],
            end: Some(DrainEnd::TimedOut),
        };
        assert_eq!(
            serde_json::to_value(&p).expect("json"),
            json!({
                "node": "aks-pool1-1",
                "cordon": { "state": "failed", "message": "m" },
                "pods": [
                    { "namespace": "default", "name": "worker", "state": "waiting_for_budget",
                      "refusals": 2, "seconds_left": 590, "message": "b" },
                    { "namespace": "default", "name": "api", "state": "gone" },
                ],
                "arrived": [{ "namespace": "default", "name": "late" }],
                "end": "timed_out",
            })
        );
    }

    #[test]
    fn a_node_write_error_is_a_cordon_step() {
        assert_eq!(
            cordon_step(NodeWriteError::NotAllowed),
            CordonStep::NotAllowed
        );
        assert_eq!(
            cordon_step(NodeWriteError::Failed("x".into())),
            CordonStep::Failed {
                message: "x".into()
            }
        );
    }
}
