//! A port-forward outlives an accept error: the port stays bound, so no other
//! process can take it while a connection still sends requests there.
//!
//! One test in a binary of its own: it lowers the process's file limit.
#![cfg(unix)]

use std::fs::File;
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

use cubelite_core::integration::http_builder;
use cubelite_core::portforward::forward_pod_port;

/// Opens files until the process has no descriptor left.
fn use_every_descriptor() -> Vec<File> {
    let mut files = Vec::new();
    loop {
        match File::open("/dev/null") {
            Ok(file) => files.push(file),
            Err(e) => {
                assert_eq!(e.raw_os_error(), Some(libc::EMFILE), "{e}");
                return files;
            }
        }
    }
}

#[tokio::test]
async fn an_accept_error_neither_ends_the_forward_nor_frees_the_port() {
    // Installs the crypto provider the client needs.
    let _ = http_builder(false);
    let api = "http://127.0.0.1:1".parse().expect("uri");
    let client = kube::Client::try_from(kube::Config::new(api)).expect("client");
    let (port, handle) = forward_pod_port(client, "default".into(), "p".into(), 0, 80)
        .await
        .expect("forward");
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: both calls get a pointer to a live, initialised `rlimit`.
    unsafe {
        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        limit.rlim_cur = 256;
        assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &limit), 0);
    }

    let mut files = use_every_descriptor();
    // The client's socket takes the last descriptor: the accept has none.
    files.pop();
    let waiting = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(files);
    drop(waiting);

    assert!(!handle.is_finished(), "the forward ended");
    let taken = TcpListener::bind(("127.0.0.1", port)).expect_err("the port was freed");
    assert_eq!(taken.kind(), std::io::ErrorKind::AddrInUse);
    // It still accepts: a connection gets the forward's answer (no pod
    // behind the test's client, so it is closed), not a refusal.
    let client = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    let closed = async {
        let mut buf = [0u8; 1];
        client.readable().await.expect("readable");
        client.try_read(&mut buf)
    };
    let closed = tokio::time::timeout(Duration::from_secs(10), closed)
        .await
        .expect("the forward accepts again");
    assert!(!matches!(closed, Ok(n) if n > 0));

    handle.abort();
    assert!(handle.await.expect_err("aborted").is_cancelled());
    TcpListener::bind(("127.0.0.1", port)).expect("an aborted forward frees its port");
}
