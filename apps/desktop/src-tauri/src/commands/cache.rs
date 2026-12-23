//! Open integration connections per (kubeconfig, context), reused while the
//! endpoint is unchanged (an in-cluster connection may hold a port-forward),
//! and the port-forwards to in-cluster web UIs (Kibana, Grafana).
//!
//! The same path and context can mean another cluster once the file is
//! written again. So each entry remembers the cluster it was opened to
//! ([`ClusterIdentity`]), compared with what the kubeconfig says at every
//! reuse: an entry of another cluster is closed, never used. The kubeconfig
//! watcher could evict them too, but it answers late (it waits for the writes
//! to settle) and may not run at all.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use cubelite_core::integration::{self, ServiceRef, ServiceTunnel, Target, TunnelError};
use cubelite_core::{ClusterIdentity, IdentityError, KubeClient};
use tokio::sync::Mutex;

use super::elastic::kube;

/// Cache key: the same context name can exist in two kubeconfig files.
pub(crate) type ConnKey = (String, String);

/// What an endpoint is reached through.
#[derive(Clone, Debug)]
pub(crate) enum Through {
    /// Nothing a kubeconfig changes: an external URL.
    External,
    /// This cluster.
    Cluster(ClusterIdentity),
    /// A cluster that cannot be told from another one: its API server is not
    /// verified and does not give its UID.
    Unknown,
}

impl Through {
    /// Whether what was opened through `self` can be used through `now`.
    fn reaches(&self, now: &Self) -> bool {
        match (self, now) {
            (Self::External, Self::External) => true,
            (Self::Cluster(opened), Self::Cluster(now)) => opened == now,
            _ => false,
        }
    }
}

/// What `target` would be reached through now. Only an API server that is
/// not verified is asked anything.
pub(crate) async fn through(key: &ConnKey, target: &Target) -> Result<Through, String> {
    match target {
        Target::External { .. } => Ok(Through::External),
        Target::InCluster { .. } => match KubeClient::identity_of(&key.0, Some(&key.1)).await {
            Ok(cluster) => Ok(Through::Cluster(cluster)),
            Err(IdentityError::NoUid(_)) => Ok(Through::Unknown),
            Err(IdentityError::Kubeconfig(e)) => Err(e.to_string()),
        },
    }
}

/// What a connection carried by `client` goes through; none is external.
pub(crate) async fn through_client(client: Option<&KubeClient>) -> Through {
    match client {
        None => Through::External,
        Some(client) => client
            .identity()
            .await
            .map_or(Through::Unknown, Through::Cluster),
    }
}

struct Cached<E, C> {
    endpoint: E,
    through: Through,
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
    /// `connect`, which also says the cluster it went through. `now` is the
    /// cluster it would go through now: a connection through another one is
    /// closed. The lock is never held while connecting (port-forward,
    /// kube API calls, keychain), so one slow cluster cannot block others.
    /// A connection opened across a `forget`/`clear` (its credentials may
    /// be stale) is dropped and opened again, once.
    pub(crate) async fn get_or_connect<N, NFut, F, Fut>(
        &self,
        key: &ConnKey,
        endpoint: &E,
        now: N,
        connect: F,
    ) -> Result<Arc<C>, String>
    where
        N: Fn() -> NFut,
        NFut: Future<Output = Result<Through, String>>,
        F: Fn() -> Fut,
        Fut: Future<Output = Result<(Through, C), String>>,
    {
        for _ in 0..2 {
            let is_cached = {
                let map = self.map.lock().await;
                map.get(key).is_some_and(|c| &c.endpoint == endpoint)
            };
            // Asked only when there is something to reuse.
            let current = if is_cached { Some(now().await?) } else { None };
            let generation = {
                let mut map = self.map.lock().await;
                if let Some(cached) = map.get(key).filter(|c| &c.endpoint == endpoint) {
                    match &current {
                        Some(now) if cached.through.reaches(now) => return Ok(cached.conn.clone()),
                        Some(_) => {
                            map.remove(key);
                        }
                        // Opened by another call a moment ago: compared below.
                        None => {}
                    }
                }
                self.generation.load(Ordering::SeqCst)
            };
            let (through, conn) = connect().await?;
            let fresh = Arc::new(conn);
            let mut map = self.map.lock().await;
            if self.generation.load(Ordering::SeqCst) != generation {
                // Credentials saved or a disconnect meanwhile: start over.
                continue;
            }
            // Another call may have connected meanwhile: keep the first one.
            return match map.get(key) {
                Some(c) if &c.endpoint == endpoint && c.through.reaches(&through) => {
                    Ok(c.conn.clone())
                }
                _ => {
                    map.insert(
                        key.clone(),
                        Cached {
                            endpoint: endpoint.clone(),
                            through,
                            conn: fresh.clone(),
                        },
                    );
                    Ok(fresh)
                }
            };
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

/// (kubeconfig, context, service).
type ForwardKey = (String, String, ServiceRef);

/// Port-forwards to in-cluster web UIs (Kibana #505, Grafana #525), owned by
/// the backend: one per (kubeconfig, context, service), shared by every
/// window, reused while its pod is ready; stopped on drop.
#[derive(Default)]
pub(crate) struct ServiceForwards {
    map: Mutex<HashMap<ForwardKey, (Through, ServiceTunnel)>>,
}

impl ServiceForwards {
    /// Local port (on 127.0.0.1) of the forward to `service`, opened when
    /// there is none or its pod was replaced (rollout, eviction). Forwards of
    /// this context to another cluster are closed.
    pub(crate) async fn port(
        &self,
        kubeconfig_path: String,
        context: String,
        service: ServiceRef,
    ) -> Result<u16, String> {
        integration::check_target(&service.target())?;
        let kube = kube(&kubeconfig_path, &context).await?;
        let client = kube.client();
        let now = through_client(Some(&kube)).await;
        // Held while connecting: a double click or a second window waits for
        // the first forward instead of starting another one.
        let mut forwards = self.map.lock().await;
        forwards.retain(|(path, name, _), (opened, _)| {
            (path, name) != (&kubeconfig_path, &context) || opened.reaches(&now)
        });
        let key = (kubeconfig_path, context, service.clone());
        if let Some((_, tunnel)) = forwards.get(&key) {
            if tunnel.is_running()
                && integration::pod_ready(&client, &service.namespace, &tunnel.pod).await
            {
                return Ok(tunnel.local_port);
            }
            forwards.remove(&key);
        }
        let tunnel = integration::open_service_tunnel(
            &client,
            &service.namespace,
            &service.service,
            service.port,
        )
        .await
        .map_err(|e| match e {
            TunnelError::Config(t) | TunnelError::Connect(t) => t,
        })?;
        let port = tunnel.local_port;
        forwards.insert(key, (now, tunnel));
        Ok(port)
    }

    /// Closes every forward of `context` (any kubeconfig).
    pub(crate) async fn forget(&self, context: &str) {
        self.map.lock().await.retain(|(_, c, _), _| c != context);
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

    async fn external() -> Result<Through, String> {
        Ok(Through::External)
    }

    #[tokio::test]
    async fn web_ui_forwards_never_outlive_their_cluster() {
        let (old, new) = (ApiServer::start().await, ApiServer::start().await);
        let file = KubeconfigFile::new("forwards", &old.url, CA_A);
        let forwards = ServiceForwards::default();
        let web = ServiceRef {
            namespace: "logging".into(),
            service: "web".into(),
            port: 80,
            https: false,
        };
        let port = || forwards.port(file.path(), "forwards".into(), web.clone());
        // What a reused forward asks: the cluster (the stub is not verified),
        // and whether its pod is still ready.
        let reused = [
            "/api/v1/namespaces/kube-system",
            "/api/v1/namespaces/logging/pods/web-0",
        ];

        let first = port().await.expect("forward");
        old.requests();
        // The same cluster written again: the forward is kept.
        file.write(&old.url, CA_A);
        assert_eq!(port().await, Ok(first));
        assert_eq!(old.requests(), reused);

        // The same server with another CA is another cluster.
        file.write(&old.url, CA_B);
        port().await.expect("forward");
        assert_ne!(old.requests(), reused, "the old forward was reused");

        file.write(&new.url, CA_B);
        port().await.expect("forward");
        assert!(old.requests().is_empty());
        assert_ne!(new.requests(), reused, "the old forward was reused");
        assert_eq!(forwards.map.lock().await.len(), 1);

        // Another cluster at the same address, the file untouched.
        new.set_uid(Some("another"));
        port().await.expect("forward");
        assert_ne!(new.requests(), reused, "the old forward was reused");
        port().await.expect("forward");
        assert_eq!(new.requests(), reused);
        // One that cannot be told: still opened, never reused.
        new.set_uid(None);
        port().await.expect("forward");
        new.requests();
        port().await.expect("forward");
        assert_ne!(
            new.requests(),
            reused,
            "a forward to an unknown cluster was reused"
        );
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
                    .get_or_connect(&key(), &"e".to_string(), external, || {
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
                            Ok((Through::External, n))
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
            .get_or_connect(&key(), &"e".to_string(), external, || async {
                Ok((Through::External, 99))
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
            .get_or_connect(&key(), &"e".to_string(), external, || async {
                // A disconnect lands while connecting, every time.
                cache.forget("prod").await;
                Ok((Through::External, 1))
            })
            .await;
        assert!(conn.is_err());
        let fresh = cache
            .get_or_connect(&key(), &"e".to_string(), external, || async {
                Ok((Through::External, 2))
            })
            .await
            .expect("connection");
        assert_eq!(*fresh, 2);
    }
}
