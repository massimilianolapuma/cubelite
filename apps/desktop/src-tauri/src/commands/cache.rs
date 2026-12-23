//! Open integration connections per (kubeconfig, context), reused while the
//! endpoint is unchanged (an in-cluster connection may hold a port-forward),
//! and the port-forwards to in-cluster web UIs (Kibana, Grafana).
//!
//! The same path and context can mean another cluster once the file is
//! written again, and another cluster can take a local address. So each entry
//! keeps the client it was opened through, and is used again only when that
//! still goes to the same cluster ([`Opened::still`]). The kubeconfig watcher
//! could evict entries too, but it answers late (it waits for the writes to
//! settle), may not run at all, and sees nothing of the second case.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use cubelite_core::integration::{self, ServiceRef, ServiceTunnel, TunnelError};
use cubelite_core::{Cluster, KubeClient, NoUid, Reached, SameCluster};
use tokio::sync::Mutex;

use super::elastic::kube;

/// Cache key: the same context name can exist in two kubeconfig files.
pub(crate) type ConnKey = (String, String);

/// Said instead of waiting again for a cluster that did not answer once.
const NO_ANSWER: &str = "The cluster did not answer: timed out after 15 s";

/// What a connection was opened through.
#[derive(Clone)]
pub(crate) enum Opened {
    /// Nothing a kubeconfig changes: an external URL.
    External,
    /// This client. It is kept to ask the cluster which one it is: another
    /// client would run the user's exec plugin again.
    Cluster(Arc<KubeClient>),
}

/// What `kube` found out about its cluster; an error when it did not answer,
/// as what comes next would only wait again.
async fn answered(kube: &KubeClient) -> Result<&Cluster, String> {
    let cluster = kube.cluster().await;
    match cluster.no_uid {
        Some(NoUid::TimedOut) => Err(NO_ANSWER.to_string()),
        _ => Ok(cluster),
    }
}

/// The cluster `kube` goes to now. Asked only where another one can have
/// taken the address; elsewhere the certificate tells it.
async fn asked_again(kube: &KubeClient) -> Result<Cluster, String> {
    if !kube.reached().can_change_hands() {
        return Ok(kube.cluster().await.clone());
    }
    let cluster = kube.ask_cluster().await;
    match cluster.no_uid {
        Some(NoUid::TimedOut) => Err(NO_ANSWER.to_string()),
        _ => Ok(cluster),
    }
}

async fn reached_now((kubeconfig, context): &ConnKey) -> Result<Reached, String> {
    Reached::now(kubeconfig, Some(context))
        .await
        .map_err(|e| e.to_string())
}

impl Opened {
    /// A connection about to be opened through `kube`; none is external.
    pub(crate) async fn through(kube: Option<Arc<KubeClient>>) -> Result<Self, String> {
        let Some(kube) = kube else {
            return Ok(Self::External);
        };
        answered(&kube).await?;
        Ok(Self::Cluster(kube))
    }

    /// Whether this still goes where `key` means: `No` when the kubeconfig
    /// says another way, or another cluster answers.
    async fn still(&self, key: &ConnKey) -> Result<SameCluster, String> {
        let Self::Cluster(kube) = self else {
            return Ok(SameCluster::Yes);
        };
        if *kube.reached() != reached_now(key).await? {
            return Ok(SameCluster::No);
        }
        let now = asked_again(kube).await?;
        Ok(kube.cluster().await.identity.same_as(&now.identity))
    }

    /// Whether both were opened to one cluster in one way.
    async fn same_as(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::External, Self::External) => true,
            (Self::Cluster(a), Self::Cluster(b)) => {
                let same = a
                    .cluster()
                    .await
                    .identity
                    .same_as(&b.cluster().await.identity);
                a.reached() == b.reached() && same == SameCluster::Yes
            }
            _ => false,
        }
    }
}

struct Cached<E, C> {
    endpoint: E,
    opened: Opened,
    conn: Arc<C>,
}

pub(crate) struct ConnCache<E, C> {
    map: Mutex<HashMap<ConnKey, Cached<E, C>>>,
    /// Bumped by `forget`/`clear` (credentials saved, disconnect): a
    /// connection opened before is never cached (#528).
    generation: AtomicU64,
}

impl<E, C> Default for ConnCache<E, C> {
    fn default() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }
}

impl<E: Clone + PartialEq, C> ConnCache<E, C> {
    /// The cached connection for `key` and `endpoint`, or a new one from
    /// `connect`, which also says what it was opened through. A connection
    /// that goes to another cluster is closed; one whose cluster cannot be
    /// told is not used, and stays until another takes its place. The lock is
    /// never held while asking or connecting (port-forward, kube API calls,
    /// keychain), so one slow cluster cannot block others. A connection
    /// opened across a `forget`/`clear` (its credentials may be stale) is
    /// dropped and opened again, once.
    pub(crate) async fn get_or_connect<F, Fut>(
        &self,
        key: &ConnKey,
        endpoint: &E,
        connect: F,
    ) -> Result<Arc<C>, String>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = Result<(Opened, C), String>>,
    {
        for _ in 0..2 {
            let cached = {
                let map = self.map.lock().await;
                map.get(key)
                    .filter(|c| &c.endpoint == endpoint)
                    .map(|c| (c.opened.clone(), c.conn.clone()))
            };
            if let Some((opened, conn)) = cached {
                match opened.still(key).await? {
                    SameCluster::Yes => {
                        let map = self.map.lock().await;
                        // Not when it was dropped meanwhile.
                        if map.get(key).is_some_and(|c| Arc::ptr_eq(&c.conn, &conn)) {
                            return Ok(conn);
                        }
                    }
                    SameCluster::No => self.invalidate(key, &conn).await,
                    SameCluster::Unknown => {}
                }
            }
            let generation = self.generation.load(Ordering::SeqCst);
            let (opened, conn) = connect().await?;
            let fresh = Arc::new(conn);
            let mut map = self.map.lock().await;
            if self.generation.load(Ordering::SeqCst) != generation {
                // Credentials saved or a disconnect meanwhile: start over.
                continue;
            }
            // Another call may have connected meanwhile: keep the first one.
            // Both clusters were asked: nothing is waited for here.
            if let Some(c) = map.get(key).filter(|c| &c.endpoint == endpoint) {
                if c.opened.same_as(&opened).await {
                    return Ok(c.conn.clone());
                }
            }
            map.insert(
                key.clone(),
                Cached {
                    endpoint: endpoint.clone(),
                    opened,
                    conn: fresh.clone(),
                },
            );
            return Ok(fresh);
        }
        Err("The integration settings changed while connecting; try again".to_string())
    }

    /// Drops `conn` (a dead port-forward or network change) so the next call
    /// reconnects, unless another call already replaced it.
    pub(crate) async fn invalidate(&self, key: &ConnKey, conn: &Arc<C>) {
        let mut map = self.map.lock().await;
        if map.get(key).is_some_and(|c| Arc::ptr_eq(&c.conn, conn)) {
            map.remove(key);
        }
    }

    /// Drops every cached connection of `context` (any kubeconfig).
    pub(crate) async fn forget(&self, context: &str) {
        let mut map = self.map.lock().await;
        self.generation.fetch_add(1, Ordering::SeqCst);
        map.retain(|(_, c), _| c != context);
    }

    /// Drops every cached connection (the default endpoint's credentials
    /// changed, #528).
    pub(crate) async fn clear(&self) {
        let mut map = self.map.lock().await;
        self.generation.fetch_add(1, Ordering::SeqCst);
        map.clear();
    }
}

/// How many forwards to one service stay open while the cluster cannot be
/// told: each click opens one.
const MOST_KEPT: usize = 5;

/// A port-forward to a web UI.
struct Forward {
    key: ConnKey,
    service: ServiceRef,
    kube: Arc<KubeClient>,
    tunnel: ServiceTunnel,
}

/// Port-forwards to in-cluster web UIs (Kibana #505, Grafana #525), owned by
/// the backend: one per (kubeconfig, context, service), shared by every
/// window, reused while its pod is ready; stopped on drop.
///
/// More than one when it cannot be told that they go to one cluster: a new
/// one is opened then, and those before stay, as a browser tab may be using
/// them, up to [`MOST_KEPT`]. The newest is last.
#[derive(Default)]
pub(crate) struct ServiceForwards {
    list: Mutex<Vec<Forward>>,
}

impl ServiceForwards {
    /// Local port (on 127.0.0.1) of the forward to `service`, opened when
    /// there is none or its pod was replaced (rollout, eviction). Forwards of
    /// this context known to go to another cluster are closed.
    pub(crate) async fn port(
        &self,
        kubeconfig_path: String,
        context: String,
        service: ServiceRef,
    ) -> Result<u16, String> {
        integration::check_target(&service.target())?;
        let key: ConnKey = (kubeconfig_path, context);
        let reached = reached_now(&key).await?;
        // A client that goes where the kubeconfig says is asked, once for all
        // the forwards: a new one would run the user's exec plugin.
        let known = {
            let list = self.list.lock().await;
            let mut forwards = list.iter().rev().filter(|f| f.key == key);
            forwards
                .find(|f| *f.kube.reached() == reached)
                .map(|f| f.kube.clone())
        };
        let now = match known {
            Some(kube) => Some(asked_again(&kube).await?),
            None => None,
        };
        // Held while connecting: a double click or a second window waits for
        // the first forward instead of starting another one.
        let mut list = self.list.lock().await;
        if let Some(now) = &now {
            close_others(&mut list, &key, now).await;
            let mut found = None;
            for (i, f) in list.iter().enumerate().rev() {
                if f.key == key && f.service == service && *f.kube.reached() == reached {
                    let opened = &f.kube.cluster().await.identity;
                    if opened.same_as(&now.identity) == SameCluster::Yes {
                        found = Some(i);
                        break;
                    }
                }
            }
            if let Some(i) = found {
                let Forward { kube, tunnel, .. } = &list[i];
                if tunnel.is_running()
                    && integration::pod_ready(&kube.client(), &service.namespace, &tunnel.pod).await
                {
                    return Ok(tunnel.local_port);
                }
                list.remove(i);
            }
        }
        let kube = Arc::new(kube(&key.0, &key.1).await?);
        close_others(&mut list, &key, answered(&kube).await?).await;
        let tunnel = integration::open_service_tunnel(
            &kube.client(),
            &service.namespace,
            &service.service,
            service.port,
        )
        .await
        .map_err(|e| match e {
            TunnelError::Config(t) | TunnelError::Connect(t) => t,
        })?;
        let port = tunnel.local_port;
        let same = |f: &Forward| f.key == key && f.service == service;
        while list.iter().filter(|f| same(f)).count() >= MOST_KEPT {
            if let Some(oldest) = list.iter().position(same) {
                list.remove(oldest);
            }
        }
        list.push(Forward {
            key,
            service,
            kube,
            tunnel,
        });
        Ok(port)
    }

    /// Closes every forward of `context` (any kubeconfig).
    pub(crate) async fn forget(&self, context: &str) {
        self.list.lock().await.retain(|f| f.key.1 != context);
    }
}

/// Closes the forwards of `key` that are known to go to another cluster than
/// `now`, and those that ended.
async fn close_others(list: &mut Vec<Forward>, key: &ConnKey, now: &Cluster) {
    let mut i = 0;
    while i < list.len() {
        let f = &list[i];
        // Asked before the forward was opened: no request here.
        let same = f.kube.cluster().await.identity.same_as(&now.identity);
        if f.key == *key && (same == SameCluster::No || !f.tunnel.is_running()) {
            list.remove(i);
        } else {
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_cluster::{ApiServer, KubeconfigFile, CA_A, CA_B};
    use super::*;
    use std::sync::atomic::AtomicU32;
    use tokio::sync::Notify;

    fn key() -> ConnKey {
        ("/k".to_string(), "prod".to_string())
    }

    fn web() -> ServiceRef {
        ServiceRef {
            namespace: "logging".into(),
            service: "web".into(),
            port: 80,
            https: false,
        }
    }

    async fn is_open(port: u16) -> bool {
        // A closed forward is gone once its task ran.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
    }

    const ASKED: &str = "/api/v1/namespaces/kube-system";

    /// What a reused forward asks: the cluster (the stub is not verified),
    /// and whether its pod is still ready.
    const REUSED: [&str; 2] = [ASKED, "/api/v1/namespaces/logging/pods/web-0"];

    #[tokio::test]
    async fn web_ui_forwards_never_outlive_their_cluster() {
        let (old, new) = (ApiServer::start().await, ApiServer::start().await);
        let file = KubeconfigFile::new("forwards", &old.url, CA_A);
        let forwards = ServiceForwards::default();
        let port = || forwards.port(file.path(), "forwards".into(), web());

        let first = port().await.expect("forward");
        old.requests();
        // The same cluster written again: the forward is kept.
        file.write(&old.url, CA_B);
        assert_eq!(port().await, Ok(first));
        assert_eq!(old.requests(), REUSED);

        // Another cluster in the file.
        file.write(&new.url, CA_B);
        let second = port().await.expect("forward");
        assert!(old.requests().is_empty() && !is_open(first).await);
        assert_eq!(forwards.list.lock().await.len(), 1);
        new.requests();

        // Another cluster at the same address, the file untouched.
        new.set_uid(Some("another"));
        let third = port().await.expect("forward");
        assert_ne!(new.requests(), REUSED, "the old forward was reused");
        assert!(!is_open(second).await);
        assert_eq!(port().await, Ok(third));
        assert_eq!(new.requests(), REUSED);
    }

    #[tokio::test]
    async fn a_forward_stays_open_while_its_cluster_cannot_be_told() {
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("forwards", &server.url, CA_A);
        let forwards = ServiceForwards::default();
        let port = || forwards.port(file.path(), "forwards".into(), web());
        let first = port().await.expect("forward");

        server.set_uid(None);
        let second = port().await.expect("forward");
        let third = port().await.expect("forward");
        assert!(first != second && second != third, "none is reused");
        assert!(is_open(first).await && is_open(second).await && is_open(third).await);

        // Told again: the first is used, and nothing was closed.
        server.set_uid(Some(&server.url));
        assert_eq!(port().await, Ok(first));
        // Known to be another: closed.
        server.set_uid(Some("another"));
        port().await.expect("forward");
        assert!(!is_open(first).await);

        forwards.forget("forwards").await;
        assert!(!is_open(second).await && !is_open(third).await);
    }

    #[tokio::test]
    async fn at_most_five_forwards_stay_open_while_the_cluster_cannot_be_told() {
        let server = ApiServer::start().await;
        server.set_uid(None);
        let file = KubeconfigFile::new("forwards", &server.url, CA_A);
        let forwards = ServiceForwards::default();
        let port = || forwards.port(file.path(), "forwards".into(), web());
        let mut ports = Vec::new();
        for _ in 0..7 {
            ports.push(port().await.expect("forward"));
        }
        let mut open = Vec::new();
        for port in ports {
            open.push(is_open(port).await);
        }
        assert_eq!(open, [false, false, true, true, true, true, true]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_reused_forward_runs_no_exec_plugin() {
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("forwards", &server.url, CA_A);
        let runs = file.use_exec_plugin();
        let forwards = ServiceForwards::default();
        let port = || forwards.port(file.path(), "forwards".into(), web());
        let first = port().await.expect("forward");
        let (opened, _) = (runs(), server.requests());
        assert!(opened > 0);
        for _ in 0..3 {
            assert_eq!(port().await, Ok(first));
            assert_eq!(server.requests(), REUSED);
        }
        assert_eq!(runs(), opened);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_verified_remote_cluster_is_not_asked_at_a_reuse() {
        // Loopback in a spelling no kubeconfig has, so it counts as remote.
        // The stub speaks no TLS: it sees each connection, and the UID stays
        // unknown.
        let server = ApiServer::start().await;
        let url = server
            .url
            .replace("http://127.0.0.1", "https://[::ffff:127.0.0.1]");
        let file = KubeconfigFile::new("remote", &url, CA_A);
        let runs = file.use_exec_plugin();
        let key = file.key();
        let client = Arc::new(kube(&key.0, &key.1).await.expect("client"));
        let opened = Opened::through(Some(client)).await.expect("opened");
        assert!(!server.requests().is_empty(), "asked when opened");
        let before = runs();
        for _ in 0..3 {
            assert_eq!(opened.still(&key).await, Ok(SameCluster::Yes));
        }
        assert!(server.requests().is_empty());
        assert_eq!(runs(), before);
    }

    #[tokio::test]
    async fn a_cluster_that_does_not_answer_is_waited_for_once() {
        let server = ApiServer::start().await;
        let file = KubeconfigFile::new("forwards", &server.url, CA_A);
        let forwards = ServiceForwards::default();
        let port = || forwards.port(file.path(), "forwards".into(), web());
        let first = port().await.expect("forward");
        server.hang();
        let start = std::time::Instant::now();
        assert_eq!(port().await, Err(NO_ANSWER.to_string()));
        assert!(start.elapsed().as_secs() < 20, "{:?}", start.elapsed());
        assert!(is_open(first).await);
    }

    #[tokio::test]
    async fn a_connection_opened_across_a_clear_is_not_cached() {
        let cache = Arc::new(ConnCache::<String, u32>::default());
        let connects = Arc::new(AtomicU32::new(0));
        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let task = {
            let (cache, connects, started, release) = (
                cache.clone(),
                connects.clone(),
                started.clone(),
                release.clone(),
            );
            tokio::spawn(async move {
                cache
                    .get_or_connect(&key(), &"e".to_string(), || {
                        let (connects, started, release) =
                            (connects.clone(), started.clone(), release.clone());
                        async move {
                            let n = connects.fetch_add(1, Ordering::SeqCst) + 1;
                            if n == 1 {
                                // The first connect is still in flight when
                                // the credentials change.
                                started.notify_one();
                                release.notified().await;
                            }
                            Ok((Opened::External, n))
                        }
                    })
                    .await
            })
        };
        started.notified().await;
        cache.clear().await;
        release.notify_one();
        let conn = task.await.expect("task").expect("connection");
        assert_eq!(
            *conn, 2,
            "the stale connection was dropped and opened again"
        );
        let cached = cache
            .get_or_connect(&key(), &"e".to_string(), || async {
                Ok((Opened::External, 99))
            })
            .await
            .expect("cached");
        assert_eq!(*cached, 2);
    }

    #[tokio::test]
    async fn forget_also_drops_connections_in_flight() {
        let cache = ConnCache::<String, u32>::default();
        let cache = &cache;
        let conn = cache
            .get_or_connect(&key(), &"e".to_string(), || async {
                // A disconnect lands while connecting, every time.
                cache.forget("prod").await;
                Ok((Opened::External, 1))
            })
            .await;
        assert!(conn.is_err());
        let fresh = cache
            .get_or_connect(&key(), &"e".to_string(), || async {
                Ok((Opened::External, 2))
            })
            .await
            .expect("connection");
        assert_eq!(*fresh, 2);
    }
}
