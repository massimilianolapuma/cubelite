//! Local TCP port-forwarding to a pod via the Kubernetes port-forward API.
//!
//! [`forward_pod_port`] binds a local listener (`0` = OS-assigned port) and
//! relays every accepted connection through its own port-forward stream, so
//! one broken connection never takes down the session.

use std::future::Future;
use std::time::Duration;

use k8s_openapi::api::core::v1::Pod;
use kube::{Api, Client};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

/// Binds the local listener for a forward session on 127.0.0.1.
///
/// `local_port == 0` lets the OS pick a free ephemeral port. A port
/// already in use surfaces as `AddrInUse` here, before any cluster I/O.
pub async fn bind_local(local_port: u16) -> std::io::Result<TcpListener> {
    TcpListener::bind(("127.0.0.1", local_port)).await
}

/// Pause after an accept that failed: long enough not to spin while the
/// cause lasts, short enough for the client that waits.
const ACCEPT_RETRY: Duration = Duration::from_millis(250);

/// The next connection. A failed accept (no file descriptor left, a client
/// gone before it was accepted) is tried again after [`ACCEPT_RETRY`], never
/// final: ending the forward would free its port for any other process, while
/// a connection that sends credentials may still point at it. Logs the first
/// failure of a row only.
async fn next_connection<T, F>(mut accept: impl FnMut() -> F) -> T
where
    F: Future<Output = std::io::Result<T>>,
{
    let mut failing = false;
    loop {
        match accept().await {
            Ok(connection) => return connection,
            Err(e) => {
                if !failing {
                    eprintln!("port-forward: could not accept a connection, trying again: {e}");
                }
                failing = true;
                tokio::time::sleep(ACCEPT_RETRY).await;
            }
        }
    }
}

/// Starts forwarding `127.0.0.1:<local>` → `<pod>:<remote_port>`.
///
/// Returns the actually-bound local port and the accept-loop task handle.
/// The loop runs, and the port stays bound, until the handle is aborted.
/// Aborting the handle stops accepting new connections and drops the
/// listener; connections already established keep relaying until either
/// side closes.
///
/// A namespace or pod name that is not valid is refused
/// ([`std::io::ErrorKind::InvalidInput`]) before anything is bound (#671).
pub async fn forward_pod_port(
    client: Client,
    namespace: String,
    pod: String,
    local_port: u16,
    remote_port: u16,
) -> std::io::Result<(u16, JoinHandle<()>)> {
    crate::names::check_object(&namespace, &pod)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e.to_string()))?;
    let listener = bind_local(local_port).await?;
    let bound = listener.local_addr()?.port();

    let handle = tokio::spawn(async move {
        let api: Api<Pod> = Api::namespaced(client, &namespace);
        loop {
            let (mut conn, _) = next_connection(|| listener.accept()).await;
            let api = api.clone();
            let pod = pod.clone();
            tokio::spawn(async move {
                let Ok(mut forwarder) = api.portforward(&pod, &[remote_port]).await else {
                    return;
                };
                let Some(mut upstream) = forwarder.take_stream(remote_port) else {
                    return;
                };
                let _ = tokio::io::copy_bidirectional(&mut conn, &mut upstream).await;
            });
        }
    });

    Ok((bound, handle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bind_local_zero_assigns_ephemeral_port() {
        let listener = bind_local(0).await.expect("bind should succeed");
        assert_ne!(listener.local_addr().unwrap().port(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_accept_is_tried_again_after_a_pause() {
        let start = tokio::time::Instant::now();
        let mut tries = 0;
        let connection = next_connection(|| {
            tries += 1;
            let result = if tries <= 3 {
                Err(std::io::Error::other("no descriptor left"))
            } else {
                Ok("connection")
            };
            async move { result }
        })
        .await;
        assert_eq!((connection, tries), ("connection", 4));
        assert_eq!(start.elapsed(), 3 * ACCEPT_RETRY);
    }

    #[tokio::test]
    async fn bind_local_taken_port_fails_with_addr_in_use() {
        let first = bind_local(0).await.expect("first bind should succeed");
        let port = first.local_addr().unwrap().port();

        let second = bind_local(port).await;

        assert_eq!(
            second.expect_err("second bind must fail").kind(),
            std::io::ErrorKind::AddrInUse
        );
    }
}
