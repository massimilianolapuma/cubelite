//! Helm v3 release discovery via release secrets.
//!
//! Helm stores each release revision in a Secret of type
//! `helm.sh/release.v1` labelled `owner=helm`, with the payload in
//! `data.release`: base64 text wrapping a gzip-compressed JSON document.
//! [`parse_release_secret`] reads the cheap metadata from labels and
//! decodes the payload for chart/app-version/updated details.
//!
//! Anyone who can write a Secret chooses that payload, and gzip makes a
//! gigabyte of a Secret's 1 MiB: the document is read as a stream, up to
//! [`MAX_RELEASE_BYTES`], and only the four texts shown are kept of it.

use std::collections::BTreeMap;
use std::fmt;
use std::io::{self, BufReader, Read};
use std::sync::{Mutex, PoisonError};

use base64::Engine;
use k8s_openapi::api::core::v1::Secret;
use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};

/// Most JSON read of one release. The largest releases that fit a Secret
/// inflate to under 10 MiB.
///
/// This is not what reading takes. An ordinary release takes about 100 KiB,
/// but a single text, key or run of brackets is held in a buffer until it
/// ends: made to fill the limit, a release takes 48 MiB while it is read
/// (`tests/helm_memory.rs` measures it). A list reads its releases one by one.
pub const MAX_RELEASE_BYTES: u64 = 32 * 1024 * 1024;

/// Longest text kept of a release: a chart name, a version, a time.
const MAX_TEXT_BYTES: usize = 1024;

/// Lightweight representation of a Helm release (latest revision).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct HelmReleaseInfo {
    /// Release name.
    pub name: String,
    /// Namespace the release is installed into.
    pub namespace: String,
    /// Revision number.
    pub revision: i32,
    /// Release status (e.g. `"deployed"`, `"pending-upgrade"`, `"failed"`).
    pub status: Option<String>,
    /// Chart `name-version` (e.g. `"nginx-15.1.2"`), when decodable.
    pub chart: Option<String>,
    /// Chart appVersion, when decodable.
    pub app_version: Option<String>,
    /// RFC 3339 last-deployed timestamp (falls back to secret creation).
    pub updated: Option<String>,
    /// The release's data is over [`MAX_RELEASE_BYTES`]: its chart was not read.
    #[serde(default)]
    pub too_large: bool,
}

/// What a release's document says of itself, as far as the lists show it.
#[derive(Debug, Default, PartialEq, Eq)]
struct ReleaseTexts {
    chart_name: Option<String>,
    chart_version: Option<String>,
    app_version: Option<String>,
    last_deployed: Option<String>,
}

/// The release's document is over the limit.
#[derive(Debug, PartialEq, Eq)]
struct TooLarge;

/// A place in the release's document that leads to a text the lists show.
#[derive(Debug, Clone, Copy)]
enum Place {
    Root,
    Chart,
    Metadata,
    Info,
    ChartName,
    ChartVersion,
    AppVersion,
    LastDeployed,
}

impl Place {
    fn child(self, key: &str) -> Option<Place> {
        match (self, key) {
            (Place::Root, "chart") => Some(Place::Chart),
            (Place::Root, "info") => Some(Place::Info),
            (Place::Chart, "metadata") => Some(Place::Metadata),
            (Place::Metadata, "name") => Some(Place::ChartName),
            (Place::Metadata, "version") => Some(Place::ChartVersion),
            (Place::Metadata, "appVersion") => Some(Place::AppVersion),
            (Place::Info, "last_deployed") => Some(Place::LastDeployed),
            _ => None,
        }
    }
}

/// Reads the value at `place` into `texts`. Whatever else is there, a value
/// of another type included, is read past and not kept.
struct ReadInto<'a> {
    place: Place,
    texts: &'a mut ReleaseTexts,
}

impl<'de> DeserializeSeed<'de> for ReadInto<'_> {
    type Value = ();

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ReadInto<'_> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        while let Some(child) = map.next_key_seed(ChildOf(self.place))? {
            match child {
                Some(place) => map.next_value_seed(ReadInto {
                    place,
                    texts: &mut *self.texts,
                })?,
                None => {
                    map.next_value::<IgnoredAny>()?;
                }
            }
        }
        Ok(())
    }

    fn visit_str<E>(self, text: &str) -> Result<(), E> {
        let slot = match self.place {
            Place::ChartName => &mut self.texts.chart_name,
            Place::ChartVersion => &mut self.texts.chart_version,
            Place::AppVersion => &mut self.texts.app_version,
            Place::LastDeployed => &mut self.texts.last_deployed,
            Place::Root | Place::Chart | Place::Metadata | Place::Info => return Ok(()),
        };
        *slot = (text.len() <= MAX_TEXT_BYTES).then(|| text.to_string());
        Ok(())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }

    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }

    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }

    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

/// Reads an object's key as the place it leads to, without keeping the key.
struct ChildOf(Place);

impl<'de> DeserializeSeed<'de> for ChildOf {
    type Value = Option<Place>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl Visitor<'_> for ChildOf {
    type Value = Option<Place>;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a key")
    }

    fn visit_str<E>(self, key: &str) -> Result<Self::Value, E> {
        Ok(self.0.child(key))
    }
}

/// Gives at most `left` bytes of `inner`, then fails; `over` says that this,
/// and not the end of the data, is why it stopped.
struct Capped<R> {
    inner: R,
    left: u64,
    over: bool,
}

impl<R: Read> Read for Capped<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.left == 0 {
            // Asked again after the failure, the answer stays the same.
            self.over = self.over || self.inner.read(&mut [0])? > 0;
            return if self.over {
                Err(io::Error::other("over the limit"))
            } else {
                Ok(0)
            };
        }
        let most = usize::try_from(self.left).map_or(buf.len(), |left| left.min(buf.len()));
        let read = self.inner.read(&mut buf[..most])?;
        self.left -= read as u64;
        Ok(read)
    }
}

/// Decode the double-encoded Helm payload (base64 text → gzip → JSON),
/// reading at most `cap` bytes of JSON. A payload that cannot be read gives
/// the texts found before the fault.
fn decode_release_payload(raw: &[u8], cap: u64) -> Result<ReleaseTexts, TooLarge> {
    let mut texts = ReleaseTexts::default();
    let Ok(compressed) =
        base64::engine::general_purpose::STANDARD.decode(raw.strip_suffix(b"\n").unwrap_or(raw))
    else {
        return Ok(texts);
    };
    let mut json = Capped {
        inner: flate2::read::GzDecoder::new(compressed.as_slice()),
        left: cap,
        over: false,
    };
    let root = ReadInto {
        place: Place::Root,
        texts: &mut texts,
    };
    // A fault is not an error of the list: the row shows what its labels say.
    let _ = root.deserialize(&mut serde_json::Deserializer::from_reader(BufReader::new(
        &mut json,
    )));
    if json.over {
        Err(TooLarge)
    } else {
        Ok(texts)
    }
}

/// The release Secrets found over the limit, as uid and resourceVersion: the
/// Overview loads the releases again at every change of the cluster, and each
/// of these costs the reading of [`MAX_RELEASE_BYTES`] to say the same.
#[derive(Default)]
struct OverLimit(BTreeMap<String, String>);

impl OverLimit {
    fn contains(&self, uid: &str, version: &str) -> bool {
        self.0.get(uid).is_some_and(|known| known == version)
    }

    fn insert(&mut self, uid: &str, version: &str) {
        if self.0.len() >= MAX_REMEMBERED {
            self.0.clear();
        }
        self.0.insert(uid.to_string(), version.to_string());
    }
}

/// Most Secrets remembered in [`OverLimit`].
const MAX_REMEMBERED: usize = 1024;

static OVER_LIMIT: Mutex<OverLimit> = Mutex::new(OverLimit(BTreeMap::new()));

/// The texts of a release Secret's payload; one known to be over the limit is
/// not read again until it changes.
fn read_release(secret: &Secret) -> Result<ReleaseTexts, TooLarge> {
    let Some(payload) = secret.data.as_ref().and_then(|d| d.get("release")) else {
        return Ok(ReleaseTexts::default());
    };
    let meta = &secret.metadata;
    let object = meta.uid.as_deref().zip(meta.resource_version.as_deref());
    let known = || OVER_LIMIT.lock().unwrap_or_else(PoisonError::into_inner);
    if object.is_some_and(|(uid, version)| known().contains(uid, version)) {
        return Err(TooLarge);
    }
    let read = decode_release_payload(&payload.0, MAX_RELEASE_BYTES);
    if let (Err(TooLarge), Some((uid, version))) = (&read, object) {
        known().insert(uid, version);
    }
    read
}

/// Parse a Helm release secret into a [`HelmReleaseInfo`].
///
/// Returns `None` when the secret is not a Helm release secret (missing
/// the `name` label or the `release` payload key).
pub fn parse_release_secret(secret: &Secret) -> Option<HelmReleaseInfo> {
    let labels: &BTreeMap<String, String> = secret.metadata.labels.as_ref()?;
    let name = labels.get("name")?.clone();
    let namespace = secret.metadata.namespace.clone().unwrap_or_default();
    let revision = revision_of(secret);
    let status = labels.get("status").cloned();

    let read = read_release(secret);
    let too_large = read.is_err();
    let texts = read.unwrap_or_default();

    let chart = match (texts.chart_name, texts.chart_version) {
        (Some(n), Some(v)) => Some(format!("{n}-{v}")),
        (name, _) => name,
    };

    let updated = texts.last_deployed.or_else(|| {
        secret
            .metadata
            .creation_timestamp
            .as_ref()
            .map(|t| t.0.to_string())
    });

    Some(HelmReleaseInfo {
        name,
        namespace,
        revision,
        status,
        chart,
        app_version: texts.app_version,
        updated,
        too_large,
    })
}

/// The releases of `secrets`, latest revision each, sorted by namespace and
/// name. The revision is a label, so only the payloads shown are decoded.
pub fn latest_releases<'a>(secrets: impl IntoIterator<Item = &'a Secret>) -> Vec<HelmReleaseInfo> {
    let mut latest: BTreeMap<(&str, &str), (i32, &Secret)> = BTreeMap::new();
    for secret in secrets {
        let Some(name) = secret.metadata.labels.as_ref().and_then(|l| l.get("name")) else {
            continue;
        };
        let namespace = secret.metadata.namespace.as_deref().unwrap_or_default();
        let revision = revision_of(secret);
        match latest.get(&(namespace, name.as_str())) {
            Some((newest, _)) if *newest >= revision => {}
            _ => {
                latest.insert((namespace, name), (revision, secret));
            }
        }
    }
    latest
        .into_values()
        .filter_map(|(_, secret)| parse_release_secret(secret))
        .collect()
}

/// The revision a release Secret's `version` label gives, 0 without one.
fn revision_of(secret: &Secret) -> i32 {
    let labels = secret.metadata.labels.as_ref();
    labels
        .and_then(|l| l.get("version"))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use k8s_openapi::apimachinery::pkg::apis::meta::v1::ObjectMeta;
    use k8s_openapi::ByteString;
    use std::io::Write;

    fn helm_secret(name: &str, revision: &str, status: &str, payload: Option<&str>) -> Secret {
        let mut data = BTreeMap::new();
        if let Some(json) = payload {
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            gz.write_all(json.as_bytes()).expect("gzip write");
            let compressed = gz.finish().expect("gzip finish");
            let encoded = base64::engine::general_purpose::STANDARD.encode(compressed);
            data.insert("release".to_string(), ByteString(encoded.into_bytes()));
        }
        Secret {
            metadata: ObjectMeta {
                name: Some(format!("sh.helm.release.v1.{name}.v{revision}")),
                namespace: Some("default".to_string()),
                labels: Some(BTreeMap::from([
                    ("owner".to_string(), "helm".to_string()),
                    ("name".to_string(), name.to_string()),
                    ("version".to_string(), revision.to_string()),
                    ("status".to_string(), status.to_string()),
                ])),
                ..Default::default()
            },
            type_: Some("helm.sh/release.v1".to_string()),
            data: Some(data),
            ..Default::default()
        }
    }

    #[test]
    fn parses_labels_and_decoded_payload() {
        let payload = r#"{
            "chart": { "metadata": { "name": "nginx", "version": "15.1.2", "appVersion": "1.27" } },
            "info": { "last_deployed": "2026-07-10T09:00:00Z" }
        }"#;
        let secret = helm_secret("web", "3", "deployed", Some(payload));
        let info = parse_release_secret(&secret).expect("parse");
        assert_eq!(info.name, "web");
        assert_eq!(info.revision, 3);
        assert_eq!(info.status.as_deref(), Some("deployed"));
        assert_eq!(info.chart.as_deref(), Some("nginx-15.1.2"));
        assert_eq!(info.app_version.as_deref(), Some("1.27"));
        assert_eq!(info.updated.as_deref(), Some("2026-07-10T09:00:00Z"));
    }

    #[test]
    fn survives_undecodable_payload() {
        let mut secret = helm_secret("web", "1", "failed", None);
        secret.data = Some(BTreeMap::from([(
            "release".to_string(),
            ByteString(b"not-base64!!".to_vec()),
        )]));
        let info = parse_release_secret(&secret).expect("parse");
        assert_eq!(info.status.as_deref(), Some("failed"));
        assert!(info.chart.is_none());
    }

    #[test]
    fn ignores_non_helm_secrets() {
        let secret = Secret::default();
        assert!(parse_release_secret(&secret).is_none());
    }

    #[test]
    fn latest_releases_keeps_max_revision_per_release() {
        let secrets = [("web", "1"), ("web", "10"), ("db", "2"), ("web", "9")]
            .map(|(name, revision)| helm_secret(name, revision, "deployed", None));
        let out = latest_releases(&secrets);
        let shown: Vec<_> = out.iter().map(|r| (r.name.as_str(), r.revision)).collect();
        assert_eq!(shown, [("db", 2), ("web", 10)]);
    }

    /// The payload of a release Secret whose JSON is `json`.
    fn payload(json: &str) -> Vec<u8> {
        let secret = helm_secret("web", "1", "deployed", Some(json));
        secret.data.expect("data")["release"].0.clone()
    }

    #[test]
    fn releases_of_one_name_in_two_namespaces_are_two() {
        let mut other = helm_secret("web", "7", "failed", None);
        other.metadata.namespace = Some("shop".to_string());
        let secrets = [helm_secret("web", "9", "deployed", None), other];
        let out = latest_releases(&secrets);
        let shown: Vec<_> = out
            .iter()
            .map(|r| (r.namespace.as_str(), r.name.as_str(), r.revision))
            .collect();
        assert_eq!(shown, [("default", "web", 9), ("shop", "web", 7)]);
    }

    #[test]
    fn a_release_over_the_limit_is_read_once_until_it_changes() {
        let small = r#"{"chart":{"metadata":{"name":"nginx"}}}"#;
        let large = format!(r#"{{"pad":"{}"}}"#, "a".repeat(MAX_RELEASE_BYTES as usize));
        let secret = |uid: &str, version: &str, json: &str| {
            let mut secret = helm_secret("web", "1", "deployed", Some(json));
            secret.metadata.uid = Some(uid.to_string());
            secret.metadata.resource_version = Some(version.to_string());
            parse_release_secret(&secret).expect("a release")
        };
        assert!(secret("read-once", "1", &large).too_large);
        // The same object is not read: what it holds here would be shown.
        let again = secret("read-once", "1", small);
        assert!(again.too_large && again.chart.is_none());
        // Another version of it, or another object, is.
        for (uid, version) in [("read-once", "2"), ("another", "1")] {
            let read = secret(uid, version, small);
            assert!(!read.too_large, "{uid} {version}");
            assert_eq!(read.chart.as_deref(), Some("nginx"));
        }
        // One read whole is read again: only the limit is remembered.
        assert_eq!(secret("another", "1", "{}").chart, None);
    }

    #[test]
    fn what_is_remembered_is_bounded() {
        let mut seen = OverLimit::default();
        for i in 0..=MAX_REMEMBERED {
            seen.insert(&i.to_string(), "1");
        }
        assert!(seen.0.len() <= MAX_REMEMBERED);
        assert!(seen.contains(&MAX_REMEMBERED.to_string(), "1"));
    }

    #[test]
    fn a_field_of_another_type_loses_only_itself() {
        let texts = |json: &str| decode_release_payload(&payload(json), 4096).expect("small");
        for odd in ["7", "-7", "1.5", "true", "null", "[[1],{}]", r#"{"a":[1]}"#] {
            let read = texts(&format!(
                r#"{{"info":{{"last_deployed":"then"}},
                    "chart":{{"metadata":{{"appVersion":{odd},"name":"nginx","version":"1.0.0"}}}}}}"#
            ));
            assert_eq!(read.app_version, None, "{odd}");
            assert_eq!(read.chart_name.as_deref(), Some("nginx"), "{odd}");
            assert_eq!(read.chart_version.as_deref(), Some("1.0.0"), "{odd}");
            assert_eq!(read.last_deployed.as_deref(), Some("then"), "{odd}");
            // A whole branch of another type.
            let read = texts(&format!(
                r#"{{"chart":{odd},"info":{{"last_deployed":"then"}}}}"#
            ));
            assert_eq!(read.last_deployed.as_deref(), Some("then"), "{odd}");
        }
    }

    #[test]
    fn a_text_over_1_kib_is_dropped() {
        let read = |len: usize| {
            let json = format!(
                r#"{{"chart":{{"metadata":{{"name":"{}","version":"1.0.0"}}}}}}"#,
                "n".repeat(len)
            );
            decode_release_payload(&payload(&json), 4096).expect("small")
        };
        assert_eq!(read(1024).chart_name.map(|n| n.len()), Some(1024));
        assert_eq!(read(1025).chart_name, None);
        assert_eq!(read(1025).chart_version.as_deref(), Some("1.0.0"));
    }

    #[test]
    fn the_limit_is_on_the_inflated_document() {
        let json = r#"{"chart":{"metadata":{"name":"nginx"}},"pad":"aaaaaaaaaaaaaaaaaaaa"}"#;
        let len = json.len() as u64;
        let whole = decode_release_payload(&payload(json), len).expect("exactly the limit");
        assert_eq!(whole.chart_name.as_deref(), Some("nginx"));
        assert_eq!(
            decode_release_payload(&payload(json), len - 1),
            Err(TooLarge)
        );
    }

    #[test]
    fn nesting_costs_no_stack() {
        let deep = format!(
            r#"{{"pad":{}{}}}"#,
            "[".repeat(200_000),
            "]".repeat(200_000)
        );
        assert_eq!(
            decode_release_payload(&payload(&deep), MAX_RELEASE_BYTES),
            Ok(ReleaseTexts::default())
        );
    }
}
