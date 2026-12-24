//! The error of a kubeconfig that cannot be read says where and what, never
//! what the file has there: it can be a token or a password.

use cubelite_core::{KubeClient, KubeConfig};

#[tokio::test]
async fn a_kubeconfig_error_never_quotes_the_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("config");
    for (text, place) in [
        (
            "clusters:\n- name: c\n  cluster: 'http://me:s3cret@p'\n",
            "line 3",
        ),
        ("clusters: 'http://me:s3cret@p'\n", "line 1"),
        ("clusters:\n- 's3cret, expected x'\n", "line 2"),
        ("contexts: []\nusers: s3cret\n", "line 2"),
        ("s3cret\n", "expected struct"),
        ("a: 1\ncurrent-context: [s3cret]\n", "line 2"),
        ("x: {'s3cret': 1, 's3cret': 2}\n", "duplicate"),
        ("x: *s3cret\n", "line 1"),
        ("x: !!int s3cret\n", ""),
        ("x: \"\\q s3cret\"\n", "line 1"),
        (
            "clusters:\n- name: c\n  cluster: {server: https://a, insecure-skip-tls-verify: s3cret}\n",
            "line 3",
        ),
    ] {
        std::fs::write(&path, text).expect("write kubeconfig");
        let list = KubeConfig::load_from_paths(std::slice::from_ref(&path));
        let client = KubeClient::new(&path.to_string_lossy(), Some("c")).await;
        if let Err(error) = &list {
            assert!(error.to_string().contains(place), "{text}: {error}");
        }
        for error in [list.err(), client.err()].into_iter().flatten() {
            assert!(!error.to_string().contains("s3cret"), "{text}: {error}");
        }
    }
}
