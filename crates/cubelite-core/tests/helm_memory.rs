//! What reading a Helm release costs in memory, measured with an allocator
//! that counts. Alone in its file: the count is of the whole process, so
//! nothing else may run beside it.

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};

use base64::Engine;
use cubelite_core::helm::parse_release_secret;
use k8s_openapi::api::core::v1::Secret;
use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
use k8s_openapi::ByteString;

const MIB: usize = 1024 * 1024;

/// Most a release may take at its worst: a buffer of 32 MiB, and the one of
/// 16 MiB it was copied from.
const MOST: usize = 50 * MIB;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

struct Counting;

// SAFETY: every call goes to the system allocator with the arguments it was
// given; the counters allocate nothing.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let live = LIVE.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
        PEAK.fetch_max(live, Ordering::Relaxed);
        // SAFETY: the caller upholds the contract of `alloc`.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        // SAFETY: `ptr` came from `alloc` above with this layout.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// A release Secret whose JSON is `head`, `pad` repeated up to `size` bytes, `tail`.
fn release(head: &str, pad: &str, size: usize, tail: &str) -> Secret {
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let block = pad.repeat(64 * 1024 / pad.len());
    gz.write_all(head.as_bytes()).expect("gzip head");
    for _ in 0..size.div_ceil(block.len()) {
        gz.write_all(block.as_bytes()).expect("gzip pad");
    }
    gz.write_all(tail.as_bytes()).expect("gzip tail");
    let encoded =
        base64::engine::general_purpose::STANDARD.encode(gz.finish().expect("gzip finish"));
    Secret {
        metadata: ObjectMeta {
            namespace: Some("default".into()),
            labels: Some(BTreeMap::from([
                ("name".into(), "web".into()),
                ("version".into(), "1".into()),
                ("status".into(), "deployed".into()),
            ])),
            ..Default::default()
        },
        type_: Some("helm.sh/release.v1".into()),
        data: Some(BTreeMap::from([(
            "release".into(),
            ByteString(encoded.into_bytes()),
        )])),
        ..Default::default()
    }
}

/// The release as the window gets it, the peak of memory reading it took,
/// and the size of the Secret's value.
fn measure(secret: &Secret) -> (serde_json::Value, usize) {
    let before = LIVE.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    let started = std::time::Instant::now();
    let info = parse_release_secret(secret).expect("a release");
    let peak = PEAK.load(Ordering::Relaxed) - before;
    println!("peak {} KiB in {:?}", peak / 1024, started.elapsed());
    (serde_json::to_value(info).expect("json"), peak)
}

const HEAD: &str = r#"{"chart":{"metadata":{"name":"nginx","version":"1.0.0"}},"info":{},"pad":"#;

#[test]
fn a_release_costs_far_less_than_its_document() {
    // Under the limit: 8 MiB of an array nobody reads.
    let (info, peak) = measure(&release(&format!("{HEAD}[0"), ",0", 8 * MIB, "]}"));
    assert_eq!(info["chart"], "nginx-1.0.0");
    assert!(peak < MIB, "peak {} KiB for 8 MiB of array", peak / 1024);

    // Over it, in the shapes that make a reader hold what it reads. A text or
    // a key is held up to the limit, in a buffer that doubles as it grows.
    let name = r#"{"chart":{"metadata":{"name":""#;
    for (shape, head, pad, most) in [
        ("a text not shown", format!("{HEAD}\""), "a", MIB),
        ("an array", format!("{HEAD}[0"), ",0", MIB),
        ("nesting", HEAD.to_string(), "[", MOST),
        ("one key", "{\"".to_string(), "k", MOST),
        ("a text that is shown", name.to_string(), "n", MOST),
    ] {
        print!("{shape}: ");
        let (info, peak) = measure(&release(&head, pad, 40 * MIB, ""));
        assert_eq!(info["status"], "deployed", "{shape}");
        assert_eq!(info["chart"], serde_json::Value::Null, "{shape}");
        assert_eq!(info["too_large"], true, "{shape}");
        assert!(peak < most, "{shape}: peak {} MiB", peak / MIB);
    }
}
