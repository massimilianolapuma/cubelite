//! Per-context cluster settings (#662), kept by the backend in
//! `cluster-access.json` in the app config directory, never in the webview.
//!
//! Each context has an environment label (detected from its name or set by
//! hand) and an access: read-only or writable. The access is decided the
//! first time a context is seen (read-only when its label is in
//! `read_only_from_start`, writable otherwise) and never changes with the
//! label afterwards. Both are kept for a context on a server ([`ClusterKey`],
//! #809): when the kubeconfig gives the name another server, that one is seen
//! for the first time, and what was set for the first waits for it to come
//! back. A record written before servers were kept takes the first server its
//! context is seen on. A read-only context can be made writable for a while: the
//! end of that unlock is kept in memory only, by the wall clock, so it never
//! survives a restart and never outlasts a machine's sleep. Every field of the
//! file defaults, and fields this version does not know are kept as they
//! were, so a file written by either version reads, and survives a save, in
//! the other.
//!
//! Several instances of the app may run at once: before each change, before
//! each write check and before answering, the file is read again when it
//! changed on disk (its modification time or length), and the one change is
//! applied to what was read. A change holds an exclusive lock across
//! processes (`cluster-access.json.lock`) from that read to its write, so two
//! instances changing at once never overwrite each other. Without the lock,
//! which it waits two seconds for, nothing is written: the change is refused
//! ("try again"), but "make read-only" and the first-sight accesses, which are
//! kept in memory and saved by the tick once the lock is free, or by one short
//! last try when the app exits. Only where the file system has no locks does a
//! change go ahead without one ([`Lock::Unavailable`]).
//! On Unix only the user can read what is written. Writes are
//! atomic: a temp file of a unique name, synced, renamed over the old one.
//! "Make read-only" holds for the session even when it cannot be saved; "make
//! writable" fails then. A file that cannot be read is set aside
//! as `cluster-access.json.bad` (a later one gets a timestamp, never
//! overwriting an earlier one) and replaced by defaults; the next answer says
//! so once. A file deleted or broken while the app runs leaves the settings in
//! memory as they were, so a read-only context stays read-only.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cubelite_core::environment::{detect, validate_variants, Environment, Variants};
use cubelite_core::{server_key, ExpectedCluster, Moved, CA_UNREADABLE};
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::nodes::stop_locked_drains;

/// The settings file's name in the app config directory.
pub const FILE_NAME: &str = "cluster-access.json";

/// Emitted to every window after a change, payload `()`.
pub const CLUSTER_SETTINGS_CHANGED: &str = "cluster-settings-changed";

/// The version written in a new file.
const VERSION: u32 = 1;

/// What the settings of a cluster are kept under: the context's name and its
/// server, since the kubeconfig can give the same name to another one (#809).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ClusterKey {
    /// The context's name.
    pub name: String,
    /// Its server; `None` when the kubeconfig gives none that can be reached.
    /// Nothing is recorded or allowed then.
    server: Option<Server>,
    /// It has no `server` because its CA cannot be read: which one it is is not
    /// known.
    ca_unreadable: bool,
}

/// A server as the settings know it: two at one URL with two CAs are two
/// clusters.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Server {
    /// [`server_key`].
    url: String,
    /// The digest of its CA, when it is checked against one.
    ca: Option<String>,
}

impl Server {
    /// As the key of [`ContextRecord::other_servers`]: no space is in a URL.
    fn to_text(&self) -> String {
        match &self.ca {
            Some(ca) => format!("{} {ca}", self.url),
            None => self.url.clone(),
        }
    }

    fn of_text(text: &str) -> Self {
        let (url, ca) = text
            .split_once(' ')
            .map_or((text, None), |(url, ca)| (url, Some(ca.to_string())));
        let url = url.to_string();
        Server { url, ca }
    }
}

impl ClusterKey {
    /// The context `name` on the server at `url`, checked against the CA of
    /// this digest ([`cubelite_core::ContextInfo::cluster_ca`]).
    pub fn new(name: &str, url: Option<&str>, ca: Option<&str>) -> Self {
        let ca_unreadable = ca == Some(CA_UNREADABLE);
        let url = url.filter(|_| !ca_unreadable);
        let server = url.and_then(|url| server_key(url, ca)).map(|url| Server {
            url,
            ca: ca.map(str::to_string),
        });
        ClusterKey {
            name: name.to_string(),
            server,
            ca_unreadable,
        }
    }

    /// Why nothing can be set for this context, when nothing can.
    fn usable(&self) -> Result<(), String> {
        let name = &self.name;
        match self.server {
            Some(_) => Ok(()),
            None if self.ca_unreadable => Err(format!("{name} {}.", Moved::CaUnreadable)),
            None => Err(format!("{name} has no server in the kubeconfig.")),
        }
    }

    /// The context `name` as the caller of a command saw it.
    pub fn expected(name: &str, expected: &ExpectedCluster) -> Self {
        let server = expected.cluster_server.as_deref();
        Self::new(name, server, expected.cluster_ca.as_deref())
    }
}

/// A context as the webview names it: with the server it has in the kubeconfig,
/// and the digest of its CA.
#[derive(Deserialize, Debug, Clone)]
pub struct ContextServer {
    name: String,
    server: Option<String>,
    #[serde(default)]
    ca: Option<String>,
}

/// The whole settings file.
///
/// Read leniently: one bad context entry reads as detected, a bad variant
/// list or item is skipped, a version that is not a number reads as ours.
/// Only a file that is not JSON, not an object, or whose `contexts` is not a
/// map is unreadable as a whole.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct SettingsFile {
    /// The format version.
    pub version: u32,
    /// One record per context name ever seen, with those of the name's other
    /// servers inside it.
    pub contexts: BTreeMap<String, ContextRecord>,
    /// The words that name each environment.
    pub variants: Variants,
    /// Ask before a context is made writable.
    pub confirm_unlock: bool,
    /// The environments whose contexts start read-only at first sight.
    pub read_only_from_start: BTreeSet<Environment>,
    /// Fields this version does not know (a newer one's), written back as read.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for SettingsFile {
    fn default() -> Self {
        SettingsFile {
            version: VERSION,
            contexts: BTreeMap::new(),
            variants: Variants::default(),
            confirm_unlock: true,
            read_only_from_start: default_read_only_from_start(),
            extra: Map::new(),
        }
    }
}

/// Production only.
fn default_read_only_from_start() -> BTreeSet<Environment> {
    BTreeSet::from([Environment::Production])
}

/// A list of environments as read from the file: a value that is not a list
/// reads as the default, an item this version does not know is skipped.
fn lenient_environments(value: &Value) -> BTreeSet<Environment> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .filter_map(Environment::parse)
            .collect(),
        _ => default_read_only_from_start(),
    }
}

impl<'de> Deserialize<'de> for SettingsFile {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let Value::Object(mut map) = Value::deserialize(deserializer)? else {
            return Err(D::Error::custom("the settings are not an object"));
        };
        let version = map
            .remove("version")
            .map_or(VERSION, |v| lenient_version(&v));
        let contexts = match map.remove("contexts") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(Value::Object(entries)) => entries
                .into_iter()
                .map(|(name, record)| (name, ContextRecord::lenient(record)))
                .collect(),
            Some(_) => return Err(D::Error::custom("contexts is not a map")),
        };
        let variants = map
            .remove("variants")
            .and_then(|v| Variants::deserialize(v).ok())
            .unwrap_or_default();
        let confirm_unlock = map
            .remove("confirm_unlock")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let read_only_from_start = map
            .remove("read_only_from_start")
            .map_or_else(default_read_only_from_start, |v| lenient_environments(&v));
        Ok(SettingsFile {
            version,
            contexts,
            variants,
            confirm_unlock,
            read_only_from_start,
            extra: map,
        })
    }
}

/// A version written as a number or as a numeric string; anything else is ours.
fn lenient_version(value: &Value) -> u32 {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(VERSION)
}

/// What is kept for one context.
#[derive(Serialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct ContextRecord {
    /// Where its environment label comes from.
    pub environment: EnvironmentSetting,
    /// The saved access; `None` until first sight decides it (a record of
    /// the first part).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
    /// The server all this was set for ([`server_key`]); `None` in a record of
    /// a version that did not keep it, which the first server seen takes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// The digest of the CA that server is checked against. Another CA is
    /// another cluster.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ca: Option<String>,
    /// Read-only at first sight only because the name was so on the server it
    /// had before: it may be the same cluster at a new address. Until the
    /// access is set by hand.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read_only_kept: bool,
    /// The same for the other servers the name has had, by server and CA. Beside, so
    /// that a version that does not know it reads the record of the last one
    /// set, and writes these back.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub other_servers: BTreeMap<String, ContextRecord>,
    /// Fields this version does not know (a newer one's), written back as read.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ContextRecord {
    /// A record as read from the file: null reads as a new record, any other
    /// value that is not an object as read-only, a setting this version cannot
    /// read (an unknown `source`) as detected, an access it cannot read as
    /// read-only.
    fn lenient(value: Value) -> Self {
        let mut map = match value {
            Value::Object(map) => map,
            Value::Null => return ContextRecord::default(),
            _ => {
                return ContextRecord {
                    access: Some(Access::ReadOnly),
                    ..ContextRecord::default()
                }
            }
        };
        let environment = map
            .remove("environment")
            .and_then(|v| EnvironmentSetting::deserialize(v).ok())
            .unwrap_or_default();
        // A value this version does not know (a newer one's) is some kind of
        // limit until proven otherwise: the safe side.
        let access = map
            .remove("access")
            .filter(|v| !v.is_null())
            .map(|v| Access::deserialize(v).unwrap_or(Access::ReadOnly));
        // One this version cannot read is some server, and none it can name.
        let server = map
            .remove("server")
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().unwrap_or_default().to_string());
        // Likewise some CA, and none that a server has.
        let ca = map
            .remove("ca")
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().unwrap_or_default().to_string());
        let read_only_kept = map
            .remove("read_only_kept")
            .is_some_and(|v| v == Value::Bool(true));
        let other_servers = match map.remove("other_servers") {
            Some(Value::Object(records)) => records
                .into_iter()
                .map(|(server, record)| {
                    let mut record = ContextRecord::lenient(record);
                    // The key says it.
                    record.set_server(&Server::of_text(&server));
                    (server, record)
                })
                .collect(),
            _ => BTreeMap::new(),
        };
        ContextRecord {
            environment,
            access,
            server,
            ca,
            read_only_kept,
            other_servers,
            extra: map,
        }
    }

    fn server(&self) -> Option<Server> {
        self.server.clone().map(|url| {
            let ca = self.ca.clone();
            Server { url, ca }
        })
    }

    fn set_server(&mut self, server: &Server) {
        self.server = Some(server.url.clone());
        self.ca = server.ca.clone();
    }
}

/// A context's saved access. "Writable for a while" is not saved: it is a
/// read-only context with an unlock in memory.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// Every write command is refused.
    ReadOnly,
    /// No write command is refused.
    Writable,
}

impl Access {
    /// As the webview reads it.
    fn as_str(self) -> &'static str {
        match self {
            Access::ReadOnly => "read_only",
            Access::Writable => "writable",
        }
    }
}

/// The unlock durations offered, in minutes.
const DURATIONS: [u32; 3] = [5, 15, 60];

/// The refusal of any other duration.
const BAD_DURATION: &str = "5, 15 or 60 minutes, or always";

/// How long a context is made writable: JSON `5`, `15`, `60` or `"always"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnlockFor {
    /// For this many minutes (one of [`DURATIONS`]), in memory only.
    Minutes(u32),
    /// Until it is made read-only again, saved.
    Always,
}

impl<'de> Deserialize<'de> for UnlockFor {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        let parsed = match &value {
            Value::Number(n) => n
                .as_u64()
                .and_then(|m| u32::try_from(m).ok())
                .filter(|m| DURATIONS.contains(m))
                .map(UnlockFor::Minutes),
            Value::String(text) if text == "always" => Some(UnlockFor::Always),
            _ => None,
        };
        parsed.ok_or_else(|| D::Error::custom(BAD_DURATION))
    }
}

/// A context's environment: detected from its name, or chosen by hand.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
#[serde(tag = "source", rename_all = "lowercase")]
pub enum EnvironmentSetting {
    /// Read from the context name with the current variants.
    #[default]
    Detected,
    /// Chosen by hand; `None` is "Not set".
    Manual {
        /// The environment chosen, or none.
        #[serde(default, deserialize_with = "lenient_environment")]
        value: Option<Environment>,
    },
}

/// An environment this version does not know (written by a newer one) reads
/// as not set, never as an error that would discard the whole file.
fn lenient_environment<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Environment>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(Value::String(text)) => Environment::parse(&text),
        _ => None,
    })
}

/// How the settings file was found at start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadOutcome {
    /// No file yet: defaults, nothing written.
    Fresh,
    /// The file was read.
    Loaded,
    /// The file could not be read: set aside as `.bad`, defaults used.
    Recovered,
}

/// One context's environment as the webview sees it.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ContextEnvironmentView {
    pub name: String,
    pub environment: Option<Environment>,
    /// `"detected"` or `"manual"`.
    pub source: &'static str,
    /// What detection reads in the name, whatever the source: the menu's
    /// "Detect from name (Production)" shows it before it is chosen.
    pub detected: Option<Environment>,
    /// The access in force now: `"read_only"` or `"writable"` (a running
    /// timed unlock included).
    pub access: &'static str,
    /// The end of a running timed unlock, in Unix milliseconds.
    pub writable_until: Option<u64>,
    /// Read-only because the name was so on the server it had before, not
    /// because of its label. Absent when false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read_only_kept: bool,
    /// Read-only here, but the file does not say so yet: another instance has
    /// the lock, and quitting before it is saved may lose it. Absent when false.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub not_saved_yet: bool,
}

/// The answer of every cluster-settings command.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ClusterSettingsView {
    /// In the order of the names asked for.
    pub contexts: Vec<ContextEnvironmentView>,
    /// Every environment present, possibly with an empty list.
    pub variants: Variants,
    /// True once, on the first answer after the file was set aside.
    pub recovered: bool,
    /// Ask before a context is made writable.
    pub confirm_unlock: bool,
    /// The environments whose contexts start read-only, in the app's order.
    pub read_only_from_start: Vec<Environment>,
    /// Why a change kept for this session could not be saved (only "make
    /// read-only" is kept so); absent when it was saved.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_error: Option<String>,
}

/// Where the state reads the time: the wall clock, injected in tests.
type Clock = Arc<dyn Fn() -> SystemTime + Send + Sync>;

/// What tells that the file changed on disk: its modification time and length.
type Stamp = (Option<SystemTime>, u64);

fn stamp_of(path: &Path) -> Option<Stamp> {
    fs::metadata(path).ok().map(|meta| stamp_of_meta(&meta))
}

fn stamp_of_meta(meta: &fs::Metadata) -> Stamp {
    (meta.modified().ok(), meta.len())
}

/// The access of a context on a server never seen.
#[derive(Clone, Copy)]
struct FirstSight {
    access: Access,
    /// [`ContextRecord::read_only_kept`].
    kept: bool,
}

struct Inner {
    file: SettingsFile,
    /// `None`: kept in memory only (no config directory).
    path: Option<PathBuf>,
    recovered_pending: bool,
    /// The file as last read or written; `None` when there was none.
    stamp: Option<Stamp>,
    /// The end of each running timed unlock, by the wall clock. Never saved.
    unlocks: HashMap<ClusterKey, SystemTime>,
    /// The settings were read again from a file another instance wrote, or a
    /// read-only that waited was saved, and [`ClusterAccessState::tick`] has
    /// not told the webview yet.
    untold: bool,
    /// Contexts made read-only whose save failed: read-only for the life of
    /// this process whatever the file says, until made writable here.
    session_read_only: HashSet<ClusterKey>,
    /// Of those, the contexts that wait for another instance's lock:
    /// [`ClusterAccessState::tick`] saves them once it is free.
    unconfirmed: HashSet<ClusterKey>,
    /// The first-sight accesses not saved yet, decided once: a change another
    /// instance makes to the labels meanwhile does not decide them again.
    first_seen: HashMap<ClusterKey, FirstSight>,
    /// By context, the server that takes a record of no server, until that is
    /// saved: another server of the name does not inherit it meanwhile.
    adopted: HashMap<String, Server>,
    /// Contexts being made read-only, one entry per change under way: they are
    /// read-only from the moment it is asked, while it waits for its turn.
    closing: Vec<ClusterKey>,
}

/// The managed state: the settings in memory, where they are saved, and the
/// timed unlocks.
///
/// A change takes its turn first ([`ClusterAccessState::turn`]), which may wait
/// for another instance, and only then `inner`, for as long as a read and a
/// save last: a write check never waits for another instance. Nothing takes a
/// turn while it holds `inner`.
pub struct ClusterAccessState {
    inner: Mutex<Inner>,
    /// Held for the whole of a change: when this instance last let the lock
    /// across instances go.
    changing: Mutex<Option<Instant>>,
    /// [`LOCK_WAIT`], shorter in tests.
    lock_wait: Duration,
    clock: Clock,
}

impl ClusterAccessState {
    /// Read the settings from `path`, setting an unreadable file aside.
    pub fn load(path: PathBuf) -> (Self, LoadOutcome) {
        match read_file(&path) {
            Ok(None) => (
                Self::with(SettingsFile::default(), Some(path), false),
                LoadOutcome::Fresh,
            ),
            Ok(Some((file, stamp))) => {
                let state = Self::with(file, Some(path), false);
                state.lock().stamp = stamp;
                (state, LoadOutcome::Loaded)
            }
            Err(reason) => {
                set_aside(&path, &reason);
                (
                    Self::with(SettingsFile::default(), Some(path), true),
                    LoadOutcome::Recovered,
                )
            }
        }
    }

    /// Settings that are never saved, when there is no config directory.
    pub fn in_memory() -> Self {
        Self::with(SettingsFile::default(), None, false)
    }

    fn with(file: SettingsFile, path: Option<PathBuf>, recovered_pending: bool) -> Self {
        ClusterAccessState {
            inner: Mutex::new(Inner {
                file,
                path,
                recovered_pending,
                stamp: None,
                unlocks: HashMap::new(),
                untold: false,
                session_read_only: HashSet::new(),
                unconfirmed: HashSet::new(),
                first_seen: HashMap::new(),
                adopted: HashMap::new(),
                closing: Vec::new(),
            }),
            changing: Mutex::new(None),
            lock_wait: LOCK_WAIT,
            clock: Arc::new(SystemTime::now),
        }
    }

    /// The same state reading the time from `clock`.
    #[cfg(test)]
    pub(crate) fn with_clock(
        mut self,
        clock: impl Fn() -> SystemTime + Send + Sync + 'static,
    ) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    /// The same state waiting this long for another instance's lock.
    #[cfg(test)]
    fn with_lock_wait(mut self, wait: Duration) -> Self {
        self.lock_wait = wait;
        self
    }

    fn now(&self) -> SystemTime {
        (self.clock)()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves plain data behind: keep it.
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// This instance's next change: waits for the one under way here, then for
    /// the lock across instances, at most [`LOCK_WAIT`].
    /// Without it nothing is written ([`Inner::commit`]).
    fn turn(&self) -> Turn<'_> {
        let unlocked_at = self
            .changing
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let path = self.lock().path.clone();
        let lock = match path {
            Some(path) => {
                // After a change just made, the others get their turn: one that
                // waits only looks now and then.
                if let Some(rest) = unlocked_at.and_then(|at| LOCK_TURN.checked_sub(at.elapsed())) {
                    std::thread::sleep(rest);
                }
                lock_across_instances(&path, self.lock_wait)
            }
            None => Lock::NotNeeded,
        };
        Turn { lock, unlocked_at }
    }

    /// Decide the first-sight access of those of `keys` that have none, and
    /// save it when the lock is free right now; else, or when the save fails,
    /// the decision is kept in memory and [`Self::tick`] saves it. Never waits
    /// for another instance: the write guard comes through here.
    fn see(&self, keys: &[ClusterKey]) -> MutexGuard<'_, Inner> {
        let mut inner = self.lock();
        inner.refresh();
        if inner.decide(keys) {
            if let Err(NotSaved::Failed(e)) = inner.save_pending() {
                eprintln!("cluster settings: could not save: {e}");
            }
        }
        inner
    }

    /// The saved settings as they are on disk now: read again when another
    /// instance changed the file since this one last read or wrote it. The
    /// write guard of the read-only state reads through this.
    pub fn with_fresh<R>(&self, read: impl FnOnce(&SettingsFile) -> R) -> R {
        let mut inner = self.lock();
        inner.refresh();
        read(&inner.file)
    }

    /// The view for `keys`, the contexts as the kubeconfig has them now,
    /// recording every one not seen before (first sight, one save for all of
    /// them). A timed unlock of one of them on another server ends: its time
    /// was given to a cluster the name no longer means.
    ///
    /// A failed save is logged, not returned: the labels are still answered,
    /// and the records are written later.
    pub fn settings(&self, keys: &[ClusterKey]) -> ClusterSettingsView {
        let mut inner = self.see(keys);
        inner.end_unlocks_elsewhere(keys);
        let now = self.now();
        let recovered = std::mem::take(&mut inner.recovered_pending);
        inner.view(keys, recovered, now)
    }

    /// Set the environment of `key`; answers the view for that context.
    /// A context not seen before gets its access from the label it had
    /// before this change: a label change never changes access.
    pub fn set_environment(
        &self,
        key: &ClusterKey,
        setting: EnvironmentSetting,
    ) -> Result<ClusterSettingsView, String> {
        key.usable()?;
        let turn = self.turn();
        let mut inner = self.lock();
        let now = self.now();
        inner.refresh();
        inner.decide(std::slice::from_ref(key));
        let saved = inner.commit(&turn.lock, false, |file| {
            // Only the environment: the rest of the record is kept.
            record_mut(file, key).environment = setting;
        });
        saved.map_err(|e| e.to_string())?;
        Ok(inner.view(std::slice::from_ref(key), false, now))
    }

    /// Whether a write to `key` may run now. Never one to no server. Reads the file again when
    /// it changed on disk, decides a context not seen before (first sight),
    /// then: saved writable → yes; saved read-only → only while a
    /// timed unlock runs. An ended unlock is left for [`Self::tick`] to
    /// remove, so the end is always told to the webview. It never waits for
    /// another instance.
    pub fn write_allowed(&self, key: &ClusterKey) -> bool {
        if key.server.is_none() {
            return false;
        }
        let inner = self.see(std::slice::from_ref(key));
        // Read last: no wait comes between the time and the answer.
        inner.effective(key, self.now()).0 == Access::Writable
    }

    /// Make `key` writable: `Always` saves it writable; a number of
    /// minutes saves it read-only and unlocks it in memory until now plus
    /// that time (choosing again restarts the time from now). Nothing
    /// changes when it cannot be saved, or another instance keeps the lock:
    /// the safe side.
    pub fn make_writable(
        &self,
        key: &ClusterKey,
        how: UnlockFor,
    ) -> Result<ClusterSettingsView, String> {
        key.usable()?;
        let until = match how {
            UnlockFor::Always => None,
            UnlockFor::Minutes(m) if DURATIONS.contains(&m) => {
                Some(Duration::from_secs(u64::from(m) * 60))
            }
            UnlockFor::Minutes(_) => return Err(BAD_DURATION.to_string()),
        };
        let turn = self.turn();
        let mut inner = self.lock();
        let now = self.now();
        let saved = match until {
            None => Access::Writable,
            Some(_) => Access::ReadOnly,
        };
        // Read-only for this session only: the file may already say what
        // is asked, but nothing is unlocked until a save succeeds.
        let force = inner.session_read_only.contains(key);
        inner
            .commit(&turn.lock, force, |file| set_access(file, key, saved))
            .map_err(|e| e.to_string())?;
        // What is saved now counts, not what waited to be.
        inner.release(key);
        match until {
            None => {
                inner.unlocks.remove(key);
            }
            Some(duration) => {
                // An end past what the clock can hold is no unlock at all.
                let end = now.checked_add(duration).unwrap_or(now);
                inner.unlocks.insert(key.clone(), end);
            }
        }
        Ok(inner.view(std::slice::from_ref(key), false, now))
    }

    /// Make `key` read-only (saved), ending any timed unlock. No write to
    /// it is allowed from the moment this is called, also while it waits for
    /// another instance's change.
    ///
    /// When the file cannot be saved the context is still read-only, for the
    /// life of this process, even if another instance saves it writable
    /// meanwhile: the answer then carries the reason in `save_error`, so the
    /// webview can say it was not saved.
    ///
    /// When another instance keeps the lock too long nothing is written, which
    /// its save could undo, or which could undo its save: the context is held
    /// read-only in memory until [`Self::tick`] saves it, and its view says
    /// `not_saved_yet` unless the file says read-only already.
    pub fn make_read_only(&self, key: &ClusterKey) -> Result<ClusterSettingsView, String> {
        key.usable()?;
        self.lock().closing.push(key.clone());
        let turn = self.turn();
        let mut inner = self.lock();
        let now = self.now();
        let saved = inner.commit(&turn.lock, false, |file| {
            set_access(file, key, Access::ReadOnly);
        });
        inner.unlocks.remove(key);
        let mut save_error = None;
        match saved {
            Ok(()) => inner.release(key),
            Err(NotSaved::HeldElsewhere) => {
                inner.session_read_only.insert(key.clone());
                inner.unconfirmed.insert(key.clone());
            }
            // Memory keeps what is on disk, so the next "make read-only"
            // tries the save again.
            Err(NotSaved::Failed(e)) => {
                eprintln!(
                    "cluster settings: could not save {} read-only: {e}",
                    key.name
                );
                inner.session_read_only.insert(key.clone());
                save_error = Some(e.to_string());
            }
        }
        // Recorded by now, one way or the other.
        if let Some(at) = inner.closing.iter().position(|closing| closing == key) {
            inner.closing.swap_remove(at);
        }
        let mut view = inner.view(std::slice::from_ref(key), false, now);
        view.save_error = save_error;
        Ok(view)
    }

    /// Change the access preferences; `None` keeps a value. Answers the view
    /// with no contexts.
    pub fn set_access_preferences(
        &self,
        confirm_unlock: Option<bool>,
        read_only_from_start: Option<Vec<Environment>>,
    ) -> Result<ClusterSettingsView, String> {
        let turn = self.turn();
        let mut inner = self.lock();
        let now = self.now();
        let saved = inner.commit(&turn.lock, false, |file| {
            if let Some(confirm) = confirm_unlock {
                file.confirm_unlock = confirm;
            }
            if let Some(environments) = &read_only_from_start {
                file.read_only_from_start = environments.iter().copied().collect();
            }
        });
        saved.map_err(|e| e.to_string())?;
        Ok(inner.view(&[], false, now))
    }

    /// Called every second: ends the timed unlocks whose time has come and
    /// notices a file another instance changed, whether this tick read it or
    /// an earlier read did (a write check, an answer). It also saves
    /// what waits for another instance's lock, once that is free. True when
    /// an unlock ended, the file changed or a read-only that waited was saved,
    /// so the webview is told.
    pub fn tick(&self) -> bool {
        let now = self.now();
        let mut inner = self.lock();
        let running = inner.unlocks.len();
        inner.unlocks.retain(|_, end| *end > now);
        let ended = inner.unlocks.len() != running;
        inner.refresh();
        // Not saved: kept in memory, and tried again at the next tick.
        let _ = inner.save_pending();
        let untold = std::mem::take(&mut inner.untold);
        ended || untold
    }

    /// The app exits: one last try, at most `wait`, to save what waits for
    /// another instance's lock.
    pub fn save_before_exit(&self, wait: Duration) {
        let start = Instant::now();
        loop {
            // Let go between two tries: a change under way needs it.
            let saved = self.lock().save_pending();
            match saved {
                Ok(()) => return,
                Err(NotSaved::HeldElsewhere) if start.elapsed() < wait => {
                    std::thread::sleep(LOCK_PAUSE);
                }
                Err(e) => {
                    eprintln!("cluster settings: not saved before the exit: {e}");
                    return;
                }
            }
        }
    }

    /// Replace the variants after validating them; answers what was saved.
    pub fn set_variants(&self, variants: &Variants) -> Result<Variants, String> {
        let valid = validate_variants(variants).map_err(|e| e.to_string())?;
        let turn = self.turn();
        let mut inner = self.lock();
        let saved = inner.commit(&turn.lock, false, |file| file.variants = valid.clone());
        saved.map_err(|e| e.to_string())?;
        Ok(valid)
    }
}

impl Inner {
    /// Read the file again if it changed on disk since it was last read or
    /// written. A file that vanished leaves the settings in memory as they
    /// are; one that became unreadable is set aside, memory kept. Either
    /// change is noted for the next [`ClusterAccessState::tick`].
    fn refresh(&mut self) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let now = stamp_of(&path);
        if now.is_none() || now == self.stamp {
            return;
        }
        match read_file(&path) {
            Ok(Some((file, stamp))) => {
                self.file = file;
                self.stamp = stamp;
                self.untold = true;
            }
            Ok(None) => self.stamp = None,
            Err(reason) => {
                set_aside(&path, &reason);
                self.recovered_pending = true;
                self.stamp = None;
                self.untold = true;
            }
        }
    }

    /// Decide in memory the first-sight access of those of `keys` that have
    /// none, and who takes a record of no server; true when there was one of
    /// either.
    fn decide(&mut self, keys: &[ClusterKey]) -> bool {
        let mut decided = false;
        for key in keys {
            let Some(server) = &key.server else {
                continue;
            };
            let of_no_server = |r: &ContextRecord| r.server.is_none();
            if self.file.contexts.get(&key.name).is_some_and(of_no_server)
                && !self.adopted.contains_key(&key.name)
            {
                self.adopted.insert(key.name.clone(), server.clone());
                decided = true;
            }
            let access = self.record(key).and_then(|r| r.access);
            if access.is_none() && !self.first_seen.contains_key(key) {
                let first = self.first_sight(key);
                self.first_seen.insert(key.clone(), first);
                decided = true;
            }
        }
        decided
    }

    /// What is kept for `key`: a record of no server is that of the server
    /// that took it, or of the first to ask.
    fn record(&self, key: &ClusterKey) -> Option<&ContextRecord> {
        let taken = self
            .adopted
            .get(&key.name)
            .is_some_and(|server| key.server.as_ref() != Some(server));
        let last = self.file.contexts.get(&key.name)?;
        if last.server.is_none() && key.server.is_some() && taken {
            return None;
        }
        record_of(&self.file, key)
    }

    /// The label setting of `key`.
    fn environment(&self, key: &ClusterKey) -> EnvironmentSetting {
        self.record(key).map(|r| r.environment).unwrap_or_default()
    }

    /// The access first sight gives `key`: read-only when its current label is
    /// in `read_only_from_start`, or when the name is read-only, or has such a
    /// label by hand, on any other server: this may be that one at a new
    /// address, also when the name has meant a third one since. Writable
    /// otherwise.
    fn first_sight(&self, key: &ClusterKey) -> FirstSight {
        let (file, name) = (&self.file, &key.name);
        let from_start = |setting| {
            label_of(name, setting, &file.variants)
                .is_some_and(|env| file.read_only_from_start.contains(&env))
        };
        let by_label = from_start(self.environment(key));
        // One of no server whose label is by hand: it may be another server's.
        let last = file.contexts.get(name);
        let others = last.into_iter().flat_map(|r| r.other_servers.values());
        let before = last
            .into_iter()
            .chain(others)
            .any(|r| r.access == Some(Access::ReadOnly) || from_start(r.environment));
        let kept = !by_label && (before || self.held_read_only(name));
        let access = if by_label || kept {
            Access::ReadOnly
        } else {
            Access::Writable
        };
        FirstSight { access, kept }
    }

    /// Whether `name` is read-only on some server in memory only, not saved
    /// yet.
    fn held_read_only(&self, name: &str) -> bool {
        let made = self.session_read_only.iter().chain(&self.closing);
        let seen = self.first_seen.iter();
        made.chain(
            seen.filter(|(_, f)| f.access == Access::ReadOnly)
                .map(|(key, _)| key),
        )
        .any(|key| key.name == name)
    }

    /// End the timed unlocks of the contexts in `keys` on any other server;
    /// told at the next [`ClusterAccessState::tick`], which stops their drains.
    fn end_unlocks_elsewhere(&mut self, keys: &[ClusterKey]) {
        let running = self.unlocks.len();
        self.unlocks.retain(|unlocked, _| {
            !keys
                .iter()
                .any(|key| key.name == unlocked.name && key.server.is_some() && key != unlocked)
        });
        self.untold |= self.unlocks.len() != running;
    }

    /// One change: `edit` applied to the settings as they are on disk now,
    /// then saved under `lock`, with the first-sight accesses not saved yet.
    /// Memory follows once it is saved. Nothing is written when nothing
    /// changes, unless `force`, nor while another instance has the lock: it has
    /// read the file and is about to save it.
    ///
    /// The file may change between the read and the save all the same: where
    /// there are no locks, or by a version of the app that takes none. `edit`
    /// is then applied again to what is there, up to [`TRIES`] times, and never
    /// saved over what was not read.
    fn commit(
        &mut self,
        lock: &Lock,
        force: bool,
        mut edit: impl FnMut(&mut SettingsFile),
    ) -> Result<(), NotSaved> {
        if matches!(lock, Lock::HeldElsewhere) {
            return Err(NotSaved::HeldElsewhere);
        }
        for _ in 0..TRIES {
            self.refresh();
            let mut next = self.file.clone();
            for (name, server) in &self.adopted {
                let record = next.contexts.get_mut(name);
                if let Some(record) = record.filter(|r| r.server.is_none()) {
                    record.set_server(server);
                }
            }
            for (key, first) in &self.first_seen {
                if record_of(&next, key).is_none_or(|r| r.access.is_none()) {
                    set_access(&mut next, key, first.access);
                    record_mut(&mut next, key).read_only_kept = first.kept;
                }
            }
            edit(&mut next);
            if (next == self.file && !force) || self.save(&next)? {
                self.file = next;
                self.first_seen.clear();
                self.adopted.clear();
                return Ok(());
            }
        }
        Err(NotSaved::HeldElsewhere)
    }

    /// Save `file` unless the one on disk is no longer the one last read.
    /// Answers whether it was written.
    fn save(&mut self, file: &SettingsFile) -> io::Result<bool> {
        let Some(path) = &self.path else {
            return Ok(true);
        };
        let saved = save_over(path, file, self.stamp)?;
        if saved.is_some() {
            self.stamp = saved;
        }
        Ok(saved.is_some())
    }

    /// `key` is saved: nothing is held for it in memory any more.
    fn release(&mut self, key: &ClusterKey) {
        self.session_read_only.remove(key);
        self.unconfirmed.remove(key);
    }

    /// Save what waits in memory for the lock, if that is free right now: the
    /// contexts made read-only (those still being made so included) and the
    /// first-sight decisions. What is not saved stays as it is.
    fn save_pending(&mut self) -> Result<(), NotSaved> {
        let read_only: Vec<ClusterKey> = self
            .unconfirmed
            .iter()
            .chain(&self.closing)
            .cloned()
            .collect();
        if read_only.is_empty() && self.first_seen.is_empty() && self.adopted.is_empty() {
            return Ok(());
        }
        let lock = match self.path.as_deref() {
            Some(path) => lock_across_instances(path, Duration::ZERO),
            None => Lock::NotNeeded,
        };
        self.commit(&lock, false, |file| {
            for key in &read_only {
                set_access(file, key, Access::ReadOnly);
            }
        })?;
        self.untold |= !self.unconfirmed.is_empty();
        for key in std::mem::take(&mut self.unconfirmed) {
            self.session_read_only.remove(&key);
        }
        Ok(())
    }

    /// The access of `key` in force at `now`, and the end of its unlock
    /// while one runs. A context without a decided access reads as first
    /// sight would decide it; one made read-only but not saved is read-only,
    /// and so is one being made read-only, whatever unlock it has.
    fn effective(&self, key: &ClusterKey, now: SystemTime) -> (Access, Option<SystemTime>) {
        if self.closing.contains(key) {
            return (Access::ReadOnly, None);
        }
        let saved = if self.session_read_only.contains(key) {
            Access::ReadOnly
        } else {
            self.record(key)
                .and_then(|r| r.access)
                .or_else(|| self.first_seen.get(key).map(|first| first.access))
                .unwrap_or_else(|| self.first_sight(key).access)
        };
        match (saved, self.unlocks.get(key)) {
            (Access::ReadOnly, Some(end)) if *end > now => (Access::Writable, Some(*end)),
            (Access::ReadOnly, _) => (Access::ReadOnly, None),
            (Access::Writable, _) => (Access::Writable, None),
        }
    }

    fn view(&self, keys: &[ClusterKey], recovered: bool, now: SystemTime) -> ClusterSettingsView {
        let variants = &self.file.variants;
        ClusterSettingsView {
            contexts: keys
                .iter()
                .map(|key| {
                    let setting = self.environment(key);
                    let access = self.effective(key, now);
                    let mut view = view_of(&key.name, setting, variants, access);
                    let record = self.record(key).filter(|r| r.access.is_some());
                    let kept = record.map_or_else(
                        || self.first_seen.get(key).is_some_and(|first| first.kept),
                        |r| r.read_only_kept,
                    );
                    view.read_only_kept = kept && access.0 == Access::ReadOnly;
                    view.not_saved_yet = self.unconfirmed.contains(key)
                        && self.record(key).and_then(|r| r.access) != Some(Access::ReadOnly);
                    view
                })
                .collect(),
            variants: complete(variants),
            recovered,
            confirm_unlock: self.file.confirm_unlock,
            read_only_from_start: self.file.read_only_from_start.iter().copied().collect(),
            save_error: None,
        }
    }
}

/// Create the app's config directory when it is not there, and what is missing
/// above it: on Unix only the user can open it.
pub fn create_config_dir(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// Close to everyone else what an earlier version, or another umask, left
/// open: the app's config directory (0700), the settings and the lock file
/// (0600). Best effort, once at start. A link is left alone, and nothing is
/// looked for behind a directory that is one: what it points to is not the
/// app's to change.
#[cfg(unix)]
pub fn close_to_others(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let close = |path: &Path, mode: u32| {
        if let Err(e) = fs::set_permissions(path, fs::Permissions::from_mode(mode)) {
            eprintln!(
                "cluster settings: could not protect {} ({e})",
                path.display()
            );
        }
    };
    // Of the entry itself, never of what a link points to.
    let is = |path: &Path, kind: fn(&fs::FileType) -> bool| {
        fs::symlink_metadata(path).is_ok_and(|meta| kind(&meta.file_type()))
    };
    if !is(dir, fs::FileType::is_dir) {
        return;
    }
    // The directory first: from then on nobody else can swap a file for a link.
    close(dir, 0o700);
    for name in [FILE_NAME.to_string(), format!("{FILE_NAME}.lock")] {
        let path = dir.join(name);
        if is(&path, fs::FileType::is_file) {
            close(&path, 0o600);
        }
    }
}

/// What `file` keeps for `key`. A record of no server is anyone's, and a key of
/// no server reads the last one set.
fn record_of<'a>(file: &'a SettingsFile, key: &ClusterKey) -> Option<&'a ContextRecord> {
    let last = file.contexts.get(&key.name)?;
    match (&key.server, last.server()) {
        (None, _) | (_, None) => Some(last),
        (Some(asked), Some(server)) if *asked == server => Some(last),
        (Some(asked), _) => last.other_servers.get(&asked.to_text()),
    }
}

/// The record of `key` in `file`, to change it: made when there is none, and
/// put first among those of its name, where a version that knows no servers
/// looks.
fn record_mut<'a>(file: &'a mut SettingsFile, key: &ClusterKey) -> &'a mut ContextRecord {
    let record = file.contexts.entry(key.name.clone()).or_default();
    let Some(asked) = &key.server else {
        return record;
    };
    if let Some(last) = record.server().filter(|last| last != asked) {
        let mut others = std::mem::take(&mut record.other_servers);
        let mine = others.remove(&asked.to_text()).unwrap_or_default();
        others.insert(last.to_text(), std::mem::replace(record, mine));
        record.other_servers = others;
    }
    record.set_server(asked);
    record
}

/// Save `access` for `key`.
fn set_access(file: &mut SettingsFile, key: &ClusterKey, access: Access) {
    let record = record_mut(file, key);
    record.access = Some(access);
    record.read_only_kept = false;
}

/// Why a change is not saved.
#[derive(Debug)]
enum NotSaved {
    /// Another instance has the lock, or keeps changing the file.
    HeldElsewhere,
    /// The file could not be written.
    Failed(io::Error),
}

impl From<io::Error> for NotSaved {
    fn from(e: io::Error) -> Self {
        NotSaved::Failed(e)
    }
}

impl std::fmt::Display for NotSaved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            NotSaved::HeldElsewhere => {
                f.write_str(
                    "Another CubeLite is saving its settings: try again, or quit it if it does not respond.",
                )
            }
            NotSaved::Failed(e) => e.fmt(f),
        }
    }
}

/// One change's turn: no other change of this instance runs meanwhile, and
/// those of the others wait for its lock, when it has it.
struct Turn<'a> {
    lock: Lock,
    /// When this instance last let the lock go.
    unlocked_at: MutexGuard<'a, Option<Instant>>,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        if let Lock::Held(handle) = std::mem::replace(&mut self.lock, Lock::NotNeeded) {
            drop(handle);
            *self.unlocked_at = Some(Instant::now());
        }
    }
}

/// How long a change waits for another instance's: far more than a read and a
/// synced save take, short enough for the click that waits.
const LOCK_WAIT: Duration = Duration::from_secs(2);

/// Between two tries of the lock.
const LOCK_PAUSE: Duration = Duration::from_millis(2);

/// How long an instance leaves the lock free between two changes of its own:
/// several [`LOCK_PAUSE`]s, so an instance that waits finds it free.
const LOCK_TURN: Duration = Duration::from_millis(15);

/// How many times a change is applied to a file that keeps changing before it
/// is given up.
const TRIES: u32 = 5;

/// The lock across instances, as a change got it.
enum Lock {
    /// Held until dropped.
    Held(fs::File),
    /// Settings kept in memory only: nothing to lock.
    NotNeeded,
    /// Another process kept it for the whole wait: nothing is written.
    HeldElsewhere,
    /// It cannot be taken here (no such directory, no locks on this file
    /// system, as on some network folders): a change goes ahead without it.
    /// Not guaranteed then: two instances that save in the same instant, one
    /// between the other's last look at the file and its rename, lose one of
    /// the two changes, a "make read-only" included.
    Unavailable,
}

/// The lock that keeps two instances' changes apart: an exclusive advisory
/// lock on `cluster-access.json.lock` beside the file, held from the read
/// to the write and let go when the handle drops. When it cannot be taken
/// within `wait` the answer says why, logged. With no `wait` it is tried once,
/// and nothing is logged.
///
/// `File::try_lock` is newer (Rust 1.89) than the `msrv` in `.clippy.toml`
/// (1.82). This crate does not take the workspace's `rust-version` and is
/// built with the stable toolchain only; std's lock spares a locking crate.
#[allow(clippy::incompatible_msrv)]
fn lock_across_instances(path: &Path, wait: Duration) -> Lock {
    let lock = path.with_file_name(format!("{FILE_NAME}.lock"));
    let failed = |reason: String, then: &str| {
        if !wait.is_zero() {
            let lock = lock.display();
            eprintln!("cluster settings: could not lock {lock} ({reason}); {then}");
        }
    };
    let unavailable = |e: io::Error| {
        failed(e.to_string(), "changing without it");
        Lock::Unavailable
    };
    let handle = match private_file()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock)
    {
        Ok(handle) => handle,
        Err(e) => return unavailable(e),
    };
    let start = Instant::now();
    loop {
        match handle.try_lock() {
            Ok(()) => return Lock::Held(handle),
            Err(fs::TryLockError::WouldBlock) => {
                if start.elapsed() >= wait {
                    failed("held by another process".to_string(), "nothing written");
                    return Lock::HeldElsewhere;
                }
                std::thread::sleep(LOCK_PAUSE);
            }
            Err(fs::TryLockError::Error(e)) => return unavailable(e),
        }
    }
}

/// Options for a file only the user can read, on Unix; elsewhere the profile
/// folder's own access list applies.
fn private_file() -> fs::OpenOptions {
    #[allow(unused_mut)]
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

/// The label `name` has under `setting`.
fn label_of(name: &str, setting: EnvironmentSetting, variants: &Variants) -> Option<Environment> {
    match setting {
        EnvironmentSetting::Detected => detect(name, variants),
        EnvironmentSetting::Manual { value } => value,
    }
}

/// `time` in Unix milliseconds.
fn unix_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// The file at `path` and its stamp; `None` when there is no file.
fn read_file(path: &Path) -> Result<Option<(SettingsFile, Option<Stamp>)>, String> {
    let stamp = stamp_of(path);
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice::<SettingsFile>(&bytes)
            .map(|file| Some((file, stamp)))
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Move an unreadable file out of the way, never over an earlier one.
fn set_aside(path: &Path, reason: &str) {
    let bad = bad_path(path);
    eprintln!(
        "cluster settings: {} could not be read ({reason}); set aside as {}",
        path.display(),
        bad.display()
    );
    if let Err(e) = fs::rename(path, &bad) {
        eprintln!("cluster settings: could not set the file aside: {e}");
    }
}

/// `cluster-access.json.bad` when free, else the same with a timestamp (and a
/// counter if that is taken too).
fn bad_path(path: &Path) -> PathBuf {
    let first = path.with_file_name(format!("{FILE_NAME}.bad"));
    if !first.exists() {
        return first;
    }
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (0..u32::MAX)
        .map(|n| match n {
            0 => path.with_file_name(format!("{FILE_NAME}.bad.{secs}")),
            n => path.with_file_name(format!("{FILE_NAME}.bad.{secs}-{n}")),
        })
        .find(|candidate| !candidate.exists())
        .unwrap_or(first)
}

/// Distinguishes the temp files of one process's saves.
static SAVES: AtomicU64 = AtomicU64::new(0);

/// Write `file` to `path` atomically: a temp file of a name no other save
/// uses (process id and a counter), synced to disk, renamed over the old one.
/// Answers the stamp of the file written, taken from the temp file before
/// the rename (which keeps it): a stamp read from `path` after the rename
/// could be another instance's, renamed in between.
///
/// Nothing is written and the answer is `None` when the file at `path` is no
/// longer the one of the stamp `read` (one that is gone counts as unchanged).
/// Only the rename follows that check.
fn save_over(path: &Path, file: &SettingsFile, read: Option<Stamp>) -> io::Result<Option<Stamp>> {
    let text = serde_json::to_vec_pretty(file).map_err(io::Error::other)?;
    let n = SAVES.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{FILE_NAME}.{}.{n}.tmp", std::process::id()));
    let written = (|| {
        let mut out = private_file().write(true).create_new(true).open(&tmp)?;
        out.write_all(&text)?;
        out.sync_all()?;
        let stamp = stamp_of_meta(&out.metadata()?);
        let now = stamp_of(path);
        if now.is_some() && read != now {
            return Ok(None);
        }
        fs::rename(&tmp, path)?;
        Ok(Some(stamp))
    })();
    if !matches!(written, Ok(Some(_))) {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// The context `name` under `setting`, with its access in force.
fn view_of(
    name: &str,
    setting: EnvironmentSetting,
    variants: &Variants,
    (access, until): (Access, Option<SystemTime>),
) -> ContextEnvironmentView {
    let source = match setting {
        EnvironmentSetting::Detected => "detected",
        EnvironmentSetting::Manual { .. } => "manual",
    };
    ContextEnvironmentView {
        name: name.to_string(),
        environment: label_of(name, setting, variants),
        source,
        detected: detect(name, variants),
        access: access.as_str(),
        writable_until: until.map(unix_ms),
        read_only_kept: false,
        not_saved_yet: false,
    }
}

/// `variants` with every environment present.
fn complete(variants: &Variants) -> Variants {
    Variants(
        Environment::ALL
            .into_iter()
            .map(|env| (env, variants.of(env).to_vec()))
            .collect(),
    )
}

/// The settings changed: a cluster that is read-only now has its drains
/// stopped, then every window is told.
fn changed<R: Runtime>(app: &AppHandle<R>) {
    stop_locked_drains(app);
    // A closed window cannot be told; nothing else to do.
    let _ = app.emit(CLUSTER_SETTINGS_CHANGED, ());
}

/// The environment and the access of each context in `contexts`, recording the ones seen for
/// the first time, and the variants.
#[tauri::command]
pub async fn cluster_settings(
    state: tauri::State<'_, ClusterAccessState>,
    contexts: Vec<ContextServer>,
) -> Result<ClusterSettingsView, String> {
    let keys: Vec<ClusterKey> = contexts
        .iter()
        .map(|c| ClusterKey::new(&c.name, c.server.as_deref(), c.ca.as_deref()))
        .collect();
    Ok(state.settings(&keys))
}

/// Set the environment of a context on `server` by hand, or back to detection.
#[tauri::command]
pub async fn set_cluster_environment(
    app: AppHandle,
    state: tauri::State<'_, ClusterAccessState>,
    context: String,
    server: Option<String>,
    ca: Option<String>,
    setting: EnvironmentSetting,
) -> Result<ClusterSettingsView, String> {
    let view = state.set_environment(
        &ClusterKey::new(&context, server.as_deref(), ca.as_deref()),
        setting,
    )?;
    changed(&app);
    Ok(view)
}

/// Replace the environment variants; the error text says which word is wrong.
#[tauri::command]
pub async fn set_environment_variants(
    app: AppHandle,
    state: tauri::State<'_, ClusterAccessState>,
    variants: Variants,
) -> Result<Variants, String> {
    let saved = state.set_variants(&variants)?;
    changed(&app);
    Ok(saved)
}

/// Make a context on `server` writable for 5, 15 or 60 minutes, or `"always"`.
#[tauri::command]
pub async fn make_cluster_writable(
    app: AppHandle,
    state: tauri::State<'_, ClusterAccessState>,
    context: String,
    server: Option<String>,
    ca: Option<String>,
    duration: UnlockFor,
) -> Result<ClusterSettingsView, String> {
    let view = state.make_writable(
        &ClusterKey::new(&context, server.as_deref(), ca.as_deref()),
        duration,
    )?;
    changed(&app);
    Ok(view)
}

/// Make a context on `server` read-only, ending any timed unlock.
#[tauri::command]
pub async fn make_cluster_read_only<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, ClusterAccessState>,
    context: String,
    server: Option<String>,
    ca: Option<String>,
) -> Result<ClusterSettingsView, String> {
    let view =
        state.make_read_only(&ClusterKey::new(&context, server.as_deref(), ca.as_deref()))?;
    changed(&app);
    Ok(view)
}

/// Change the confirmation before an unlock and the environments that start
/// read-only; a value left out is kept.
#[tauri::command]
pub async fn set_cluster_access_preferences(
    app: AppHandle,
    state: tauri::State<'_, ClusterAccessState>,
    confirm_unlock: Option<bool>,
    read_only_from_start: Option<Vec<Environment>>,
) -> Result<ClusterSettingsView, String> {
    let view = state.set_access_preferences(confirm_unlock, read_only_from_start)?;
    changed(&app);
    Ok(view)
}

/// Once a second for the life of the app: ends the timed unlocks by the wall
/// clock (a tick late after a sleep ends them at once) and notices changes
/// another instance made to the file; tells every window when either
/// happened. The drains of a cluster found read-only are stopped.
pub async fn run_ticker<R: Runtime>(app: AppHandle<R>) {
    let mut every = tokio::time::interval(Duration::from_secs(1));
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        every.tick().await;
        tick_once(&app);
    }
}

/// One second of [`run_ticker`].
pub(crate) fn tick_once<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<ClusterAccessState>() else {
        return;
    };
    // Also true when a write check read another instance's lock since the last
    // tick: its drains are stopped here, not there.
    if state.tick() {
        changed(app);
    }
}

/// A clock a test sets by hand.
#[cfg(test)]
#[derive(Clone)]
pub(crate) struct TestClock(Arc<Mutex<SystemTime>>);

#[cfg(test)]
impl TestClock {
    /// A clock at `unix_secs`.
    pub(crate) fn at(unix_secs: u64) -> Self {
        TestClock(Arc::new(Mutex::new(
            UNIX_EPOCH + Duration::from_secs(unix_secs),
        )))
    }

    pub(crate) fn now(&self) -> SystemTime {
        *self.0.lock().expect("clock")
    }

    pub(crate) fn set(&self, time: SystemTime) {
        *self.0.lock().expect("clock") = time;
    }

    /// What the state calls to read the time.
    pub(crate) fn reader(&self) -> impl Fn() -> SystemTime + Send + Sync + 'static {
        let clock = self.clone();
        move || clock.now()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Environment::{Development, Production};

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|w| (*w).to_string()).collect()
    }

    /// The context `name` on a server of its own.
    fn on(name: &str) -> ClusterKey {
        ClusterKey::new(
            name,
            Some(&format!("https://{}:6443", name.replace(' ', "-"))),
            None,
        )
    }

    fn names(list: &[&str]) -> Vec<ClusterKey> {
        list.iter().map(|n| on(n)).collect()
    }

    fn file_in(dir: &tempfile::TempDir) -> PathBuf {
        dir.path().join(FILE_NAME)
    }

    fn one(view: &ClusterSettingsView, name: &str) -> (Option<Environment>, &'static str) {
        let found = view
            .contexts
            .iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("{name} in view"));
        (found.environment, found.source)
    }

    fn manual(value: Option<Environment>) -> EnvironmentSetting {
        EnvironmentSetting::Manual { value }
    }

    #[test]
    fn fresh_dir_starts_with_defaults_and_writes_nothing_until_needed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, outcome) = ClusterAccessState::load(path.clone());
        assert_eq!(outcome, LoadOutcome::Fresh);
        let view = state.settings(&[]);
        assert_eq!(view.variants, Variants::default());
        assert!(!view.recovered);
        assert!(!path.exists(), "nothing to record, nothing written");
        state.settings(&names(&["minikube"]));
        assert!(path.exists(), "a new context is recorded");
    }

    #[test]
    fn first_sight_records_detected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let view = state.settings(&names(&["aks-prod-01-web", "minikube"]));
        assert_eq!(
            one(&view, "aks-prod-01-web"),
            (Some(Production), "detected")
        );
        assert_eq!(one(&view, "minikube"), (None, "detected"));
        assert_eq!(view.contexts[0].name, "aks-prod-01-web", "order asked");

        let (again, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        let recorded = &again.lock().file.contexts;
        assert_eq!(
            recorded.get("aks-prod-01-web").map(|r| r.environment),
            Some(EnvironmentSetting::Detected)
        );
        assert!(recorded.contains_key("minikube"));
    }

    #[test]
    fn manual_survives_variant_change() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&["minikube", "kube-dev"]));
        state
            .set_environment(&on("minikube"), manual(Some(Development)))
            .expect("set");
        let mut variants = Variants::default();
        variants.0.insert(Development, words(&["svil", "sviluppo"]));
        state.set_variants(&variants).expect("variants");

        let view = state.settings(&names(&["minikube", "kube-dev"]));
        assert_eq!(one(&view, "minikube"), (Some(Development), "manual"));
        assert_eq!(one(&view, "kube-dev"), (None, "detected"));

        let (reloaded, _) = ClusterAccessState::load(file_in(&dir));
        let view = reloaded.settings(&names(&["minikube"]));
        assert_eq!(one(&view, "minikube"), (Some(Development), "manual"));
        assert_eq!(view.variants.of(Development), words(&["svil", "sviluppo"]));
    }

    #[test]
    fn detect_from_name_returns_to_detection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let view = state
            .set_environment(&on("aks-prod-01-web"), manual(Some(Development)))
            .expect("manual");
        assert_eq!(one(&view, "aks-prod-01-web"), (Some(Development), "manual"));
        assert_eq!(view.contexts.len(), 1, "the one context");
        let view = state
            .set_environment(&on("aks-prod-01-web"), EnvironmentSetting::Detected)
            .expect("detected");
        assert_eq!(
            one(&view, "aks-prod-01-web"),
            (Some(Production), "detected")
        );
    }

    #[test]
    fn manual_none_is_not_set() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let view = state
            .set_environment(&on("aks-prod-01-web"), manual(None))
            .expect("not set");
        assert_eq!(one(&view, "aks-prod-01-web"), (None, "manual"));
        let view = state.settings(&names(&["aks-prod-01-web"]));
        assert_eq!(one(&view, "aks-prod-01-web"), (None, "manual"));
    }

    #[test]
    fn case_differing_names_are_separate() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&["Prod", "prod"]));
        state
            .set_environment(&on("Prod"), manual(Some(Development)))
            .expect("set");
        let view = state.settings(&names(&["Prod", "prod"]));
        assert_eq!(view.contexts.len(), 2);
        assert_eq!(one(&view, "Prod"), (Some(Development), "manual"));
        assert_eq!(one(&view, "prod"), (Some(Production), "detected"));
        assert_eq!(state.lock().file.contexts.len(), 2);
    }

    #[test]
    fn round_trip_and_atomic_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["aks-test-01-web"]));
        state
            .set_environment(&on("minikube"), manual(Some(Development)))
            .expect("set");
        let mut leftovers: Vec<_> = fs::read_dir(dir.path())
            .expect("read dir")
            .map(|e| e.expect("entry").file_name())
            .collect();
        leftovers.sort();
        // The file and the lock kept beside it, no temp file.
        assert_eq!(
            leftovers,
            vec![
                std::ffi::OsString::from(FILE_NAME),
                std::ffi::OsString::from(format!("{FILE_NAME}.lock"))
            ]
        );
        let text = fs::read_to_string(&path).expect("read");
        let parsed: SettingsFile = serde_json::from_str(&text).expect("parses");
        assert_eq!(parsed, state.lock().file);
        assert_eq!(parsed.version, 1);
    }

    #[test]
    fn unreadable_file_is_set_aside() {
        for bytes in [&b"{\"contexts\": "[..], &b""[..]] {
            let dir = tempfile::tempdir().expect("tempdir");
            let path = file_in(&dir);
            fs::write(&path, bytes).expect("write");
            let (state, outcome) = ClusterAccessState::load(path.clone());
            assert_eq!(outcome, LoadOutcome::Recovered);
            let bad = dir.path().join("cluster-access.json.bad");
            assert_eq!(fs::read(&bad).expect("bad kept"), bytes);
            assert!(!path.exists(), "moved aside");
            assert_eq!(state.lock().file, SettingsFile::default());
            assert!(state.settings(&[]).recovered, "first answer says so");
            assert!(!state.settings(&[]).recovered, "only once");
        }
    }

    #[test]
    fn unknown_environment_reads_as_not_set() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"version":1,"contexts":{"a":{"environment":{"source":"manual","value":"qa-env"}}}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        assert_eq!(
            state.lock().file.contexts.get("a").map(|r| r.environment),
            Some(manual(None))
        );
        assert_eq!(
            state.lock().file.variants,
            Variants::default(),
            "missing → default"
        );
    }

    #[test]
    fn unknown_source_reads_as_detected() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"contexts":{"a":{"environment":{"source":"guessed"}}},"variants":{"production":["live"],"sandbox":["sbx"]}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        assert_eq!(
            state.lock().file.contexts.get("a").map(|r| r.environment),
            Some(EnvironmentSetting::Detected)
        );
        let view = state.settings(&names(&["eu-live"]));
        assert_eq!(one(&view, "eu-live"), (Some(Production), "detected"));
        assert_eq!(view.variants.0.len(), 4, "every environment in the view");
    }

    #[test]
    fn unknown_fields_are_ignored() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"version":2,"confirm_unlock":false,"contexts":{"a":{"access":"read_only","environment":{"source":"detected"}}}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        assert!(state.lock().file.contexts.contains_key("a"));
    }

    #[test]
    fn variants_validation_error_text() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let mut variants = Variants::default();
        variants
            .0
            .insert(Environment::Test, words(&["test", "PROD"]));
        variants.0.insert(Production, words(&["prod"]));
        assert_eq!(
            state.set_variants(&variants),
            Err("\"prod\" is already in Test".to_string())
        );
        assert_eq!(state.lock().file.variants, Variants::default(), "unchanged");
        assert!(!path.exists(), "nothing saved");

        let mut variants = Variants::default();
        variants
            .0
            .insert(Production, words(&[" Prod ", "", "LIVE"]));
        let saved = state.set_variants(&variants).expect("normalised");
        assert_eq!(saved.of(Production), words(&["prod", "live"]));
        assert_eq!(saved.0.len(), 4);
    }

    #[test]
    fn two_instances_keep_each_others_changes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, _) = ClusterAccessState::load(file_in(&dir));
        let (b, _) = ClusterAccessState::load(file_in(&dir));
        a.settings(&names(&["minikube"]));
        a.set_environment(&on("minikube"), manual(Some(Development)))
            .expect("a sets");
        // B, started before A's change, records a context of its own.
        let view = b.settings(&names(&["new-ctx", "minikube"]));
        assert_eq!(
            one(&view, "minikube"),
            (Some(Development), "manual"),
            "B reads A's change"
        );
        let mut variants = Variants::default();
        variants.0.insert(Production, words(&["prod", "live"]));
        b.set_variants(&variants).expect("b saves");
        a.set_environment(&on("other"), manual(None))
            .expect("a again");

        let (reloaded, _) = ClusterAccessState::load(file_in(&dir));
        let file = reloaded.lock().file.clone();
        assert_eq!(
            file.contexts.get("minikube").map(|r| r.environment),
            Some(manual(Some(Development)))
        );
        assert!(file.contexts.contains_key("new-ctx"));
        assert!(file.contexts.contains_key("other"));
        assert_eq!(file.variants.of(Production), words(&["prod", "live"]));
    }

    #[test]
    fn with_fresh_reads_another_instances_change() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, _) = ClusterAccessState::load(file_in(&dir));
        let (b, _) = ClusterAccessState::load(file_in(&dir));
        a.set_environment(&on("aks-prod-01-web"), manual(None))
            .expect("a sets");
        let seen = b.with_fresh(|file| file.contexts.get("aks-prod-01-web").map(|r| r.environment));
        assert_eq!(seen, Some(manual(None)));
    }

    #[test]
    fn unknown_fields_survive_a_save() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"version":1,"confirm_unlock":false,"read_only_from_start":["production"],
               "contexts":{"aks-prod-01-web":{"access":"read_only","environment":{"source":"detected"}}}}"#,
        )
        .expect("write");
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["new-ctx"]));
        state
            .set_environment(&on("aks-prod-01-web"), manual(Some(Production)))
            .expect("set");
        let on_disk: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("read")).expect("json");
        assert_eq!(on_disk["confirm_unlock"], serde_json::json!(false));
        assert_eq!(
            on_disk["read_only_from_start"],
            serde_json::json!(["production"])
        );
        assert_eq!(
            on_disk["contexts"]["aks-prod-01-web"]["access"],
            serde_json::json!("read_only")
        );
        assert_eq!(
            on_disk["contexts"]["aks-prod-01-web"]["environment"],
            serde_json::json!({"source": "manual", "value": "production"})
        );
        assert!(on_disk["contexts"]["new-ctx"].is_object());
    }

    #[test]
    fn a_leftover_temp_name_does_not_block_a_save() {
        let dir = tempfile::tempdir().expect("tempdir");
        // Another writer's temp file (or one left by a crash) under the old fixed name.
        fs::create_dir(dir.path().join(format!("{FILE_NAME}.tmp"))).expect("dir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state
            .set_environment(&on("minikube"), manual(Some(Development)))
            .expect("saved beside it");
        let leftovers = fs::read_dir(dir.path())
            .expect("read dir")
            .filter(|e| {
                let name = e.as_ref().expect("entry").file_name();
                let name = name.to_string_lossy();
                name.ends_with(".tmp") && name != format!("{FILE_NAME}.tmp")
            })
            .count();
        assert_eq!(leftovers, 0, "no temp file of ours left");
    }

    #[test]
    fn second_recovery_keeps_the_first_bad_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(&path, b"first").expect("write");
        ClusterAccessState::load(path.clone());
        fs::write(&path, b"second").expect("write");
        ClusterAccessState::load(path.clone());
        let mut kept: Vec<Vec<u8>> = fs::read_dir(dir.path())
            .expect("read dir")
            .map(|e| e.expect("entry").path())
            .filter(|p| p.to_string_lossy().contains(".bad"))
            .map(|p| fs::read(p).expect("read bad"))
            .collect();
        kept.sort();
        assert_eq!(kept, vec![b"first".to_vec(), b"second".to_vec()]);
        assert_eq!(
            fs::read(dir.path().join(format!("{FILE_NAME}.bad"))).expect("first"),
            b"first"
        );
    }

    #[test]
    fn bad_entries_are_read_one_by_one() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"version":"2","contexts":{"a":null,"b":{"environment":{"source":"manual","value":"test"}},"c":7},
               "variants":{"production":["prod",1,"live"],"test":"qa"}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        let file = state.lock().file.clone();
        assert_eq!(file.version, 2);
        assert_eq!(
            file.contexts.get("a").map(|r| r.environment),
            Some(EnvironmentSetting::Detected)
        );
        assert_eq!(
            file.contexts.get("b").map(|r| r.environment),
            Some(manual(Some(Environment::Test)))
        );
        assert_eq!(
            file.contexts.get("c").map(|r| r.environment),
            Some(EnvironmentSetting::Detected)
        );
        assert_eq!(file.variants.of(Production), words(&["prod", "live"]));
        assert!(file.variants.of(Environment::Test).is_empty());
    }

    #[test]
    fn a_version_that_is_not_a_number_reads_as_ours() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(&path, r#"{"version":"next","contexts":{}}"#).expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        assert_eq!(state.lock().file.version, 1);
    }

    #[test]
    fn contexts_that_are_not_a_map_set_the_file_aside() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(&path, r#"{"contexts":["a","b"]}"#).expect("write");
        let (_, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Recovered);
    }

    #[test]
    fn view_keeps_the_order_asked() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let view = state.settings(&names(&["b", "a", "c"]));
        let order: Vec<_> = view.contexts.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(order, ["b", "a", "c"]);
    }

    #[test]
    fn in_memory_never_saves() {
        let state = ClusterAccessState::in_memory();
        let view = state.settings(&names(&["aks-prod-01-web"]));
        assert_eq!(
            one(&view, "aks-prod-01-web"),
            (Some(Production), "detected")
        );
        state
            .set_environment(&on("aks-prod-01-web"), manual(None))
            .expect("kept in memory");
    }

    #[test]
    fn setting_serialises_as_the_webview_sends_it() {
        let detected: EnvironmentSetting =
            serde_json::from_str(r#"{"source":"detected"}"#).expect("detected");
        assert_eq!(detected, EnvironmentSetting::Detected);
        let manual_test: EnvironmentSetting =
            serde_json::from_str(r#"{"source":"manual","value":"test"}"#).expect("manual");
        assert_eq!(manual_test, manual(Some(Environment::Test)));
        let not_set: EnvironmentSetting =
            serde_json::from_str(r#"{"source":"manual","value":null}"#).expect("null");
        assert_eq!(not_set, manual(None));
        let view = ContextEnvironmentView {
            name: "a".to_string(),
            environment: Some(Production),
            source: "manual",
            detected: None,
            access: "read_only",
            writable_until: None,
            read_only_kept: false,
            not_saved_yet: false,
        };
        assert_eq!(
            serde_json::to_string(&view).expect("json"),
            r#"{"name":"a","environment":"production","source":"manual","detected":null,"access":"read_only","writable_until":null}"#
        );
    }

    #[test]
    fn view_says_what_detection_reads_even_when_set_by_hand() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let view = state
            .set_environment(&on("aks-prod-01-web"), manual(Some(Development)))
            .expect("manual");
        assert_eq!(view.contexts[0].detected, Some(Production));
        let view = state.settings(&names(&["minikube", "aks-prod-01-web"]));
        assert_eq!(view.contexts[0].detected, None);
        assert_eq!(view.contexts[1].detected, Some(Production));
    }

    // Access (#662, part 2).

    const PROD: &str = "aks-prod-01-web";

    /// The effective access of `name` in `view` and the end of its unlock.
    fn access(view: &ClusterSettingsView, name: &str) -> (&'static str, Option<u64>) {
        let found = view
            .contexts
            .iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("{name} in view"));
        (found.access, found.writable_until)
    }

    /// The access saved on disk for `name`.
    fn saved_access(path: &Path, name: &str) -> Value {
        let on_disk: Value = serde_json::from_slice(&fs::read(path).expect("read")).expect("json");
        on_disk["contexts"][name]["access"].clone()
    }

    fn ms(time: SystemTime) -> u64 {
        u64::try_from(
            time.duration_since(UNIX_EPOCH)
                .expect("after epoch")
                .as_millis(),
        )
        .expect("fits")
    }

    const MINUTE: Duration = Duration::from_secs(60);

    #[test]
    fn first_sight_production_read_only_others_writable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let view = state.settings(&names(&[PROD, "aks-test-01-web", "minikube"]));
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert_eq!(access(&view, "aks-test-01-web"), ("writable", None));
        assert_eq!(access(&view, "minikube"), ("writable", None));
        assert_eq!(saved_access(&path, PROD), serde_json::json!("read_only"));
        assert_eq!(
            saved_access(&path, "aks-test-01-web"),
            serde_json::json!("writable")
        );
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("writable")
        );
    }

    #[test]
    fn pr1_record_without_access_is_first_sight() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"version":1,"contexts":{"aks-prod-01-web":{"environment":{"source":"detected"}}}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path.clone());
        assert_eq!(outcome, LoadOutcome::Loaded);
        let view = state.settings(&names(&[PROD]));
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert_eq!(saved_access(&path, PROD), serde_json::json!("read_only"));
    }

    #[test]
    fn unknown_access_value_reads_as_read_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"contexts":{"aks-prod-01-web":{"access":"sealed"},"minikube":{"access":7},"kind-dev":{"access":null}}}"#,
        )
        .expect("write");
        let (state, outcome) = ClusterAccessState::load(path);
        assert_eq!(outcome, LoadOutcome::Loaded);
        let view = state.settings(&names(&[PROD, "minikube", "kind-dev"]));
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert_eq!(access(&view, "minikube"), ("read_only", None));
        assert_eq!(
            access(&view, "kind-dev"),
            ("writable", None),
            "none: first sight decides"
        );
        assert!(!state.write_allowed(&on("minikube")));
    }

    #[test]
    fn vanished_context_keeps_its_record() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&["minikube"]));
        state.make_read_only(&on("minikube")).expect("read-only");
        state.settings(&names(&["aks-test-01-web"]));
        let view = state.settings(&names(&["minikube"]));
        assert_eq!(access(&view, "minikube"), ("read_only", None));
    }

    #[test]
    fn label_change_never_changes_access() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&[PROD, "kube-dev"]));
        let view = state
            .set_environment(&on(PROD), manual(Some(Environment::Test)))
            .expect("test");
        assert_eq!(access(&view, PROD), ("read_only", None));
        let view = state
            .set_environment(&on("kube-dev"), manual(Some(Production)))
            .expect("production");
        assert_eq!(access(&view, "kube-dev"), ("writable", None));
        let view = state.settings(&names(&[PROD, "kube-dev"]));
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert_eq!(access(&view, "kube-dev"), ("writable", None));
    }

    #[test]
    fn first_label_set_by_hand_on_an_unseen_context_keeps_first_sight() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        // Never listed: first sight reads the detected label, before the change.
        let view = state
            .set_environment(&on(PROD), manual(Some(Environment::Test)))
            .expect("test");
        assert_eq!(access(&view, PROD), ("read_only", None));
    }

    #[test]
    fn read_only_from_start_applies_to_new_contexts_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&["aks-test-01-web"]));
        let view = state
            .set_access_preferences(None, Some(vec![Environment::Test]))
            .expect("preferences");
        assert!(view.contexts.is_empty(), "no contexts in the answer");
        assert_eq!(view.read_only_from_start, vec![Environment::Test]);
        let view = state.settings(&names(&["aks-test-01-web", "qa-02", PROD]));
        assert_eq!(access(&view, "aks-test-01-web"), ("writable", None));
        assert_eq!(access(&view, "qa-02"), ("read_only", None));
        assert_eq!(
            access(&view, PROD),
            ("writable", None),
            "no longer in the set"
        );
    }

    #[test]
    fn timed_unlock_ends_by_clock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock = TestClock::at(1_800_000_000);
        let t = clock.now();
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let state = state.with_clock(clock.reader());
        state.settings(&names(&[PROD]));
        assert!(!state.write_allowed(&on(PROD)));

        let view = state
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("unlock");
        assert_eq!(access(&view, PROD), ("writable", Some(ms(t + 5 * MINUTE))));

        clock.set(t + 5 * MINUTE - Duration::from_secs(1));
        assert!(state.write_allowed(&on(PROD)), "before the end");
        assert!(!state.tick(), "nothing ended yet");
        clock.set(t + 5 * MINUTE);
        assert!(!state.write_allowed(&on(PROD)), "at the end");
        assert!(state.tick(), "the end is told");
        assert!(!state.tick(), "only once");
        let view = state.settings(&names(&[PROD]));
        assert_eq!(access(&view, PROD), ("read_only", None));
    }

    #[test]
    fn view_shows_an_ended_unlock_as_read_only_before_the_tick() {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock = TestClock::at(1_800_000_000);
        let t = clock.now();
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let state = state.with_clock(clock.reader());
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("unlock");
        clock.set(t + 6 * MINUTE);
        let view = state.settings(&names(&[PROD]));
        assert_eq!(access(&view, PROD), ("read_only", None));
    }

    #[test]
    fn duration_again_restarts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock = TestClock::at(1_800_000_000);
        let t = clock.now();
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let state = state.with_clock(clock.reader());
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(15))
            .expect("15");
        clock.set(t + 10 * MINUTE);
        let view = state
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("5");
        assert_eq!(access(&view, PROD), ("writable", Some(ms(t + 15 * MINUTE))));
        clock.set(t + 15 * MINUTE - Duration::from_secs(1));
        assert!(state.write_allowed(&on(PROD)));
        clock.set(t + 15 * MINUTE);
        assert!(!state.write_allowed(&on(PROD)));
    }

    #[test]
    fn timed_unlock_is_not_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&[PROD]));
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(15))
            .expect("unlock");
        assert!(state.write_allowed(&on(PROD)));
        assert_eq!(saved_access(&path, PROD), serde_json::json!("read_only"));
        let (fresh, _) = ClusterAccessState::load(path);
        assert!(!fresh.write_allowed(&on(PROD)));
        let view = fresh.settings(&names(&[PROD]));
        assert_eq!(access(&view, PROD), ("read_only", None));
    }

    #[test]
    fn always_is_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&[PROD]));
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("timed");
        let view = state
            .make_writable(&on(PROD), UnlockFor::Always)
            .expect("always");
        assert_eq!(access(&view, PROD), ("writable", None), "the timer is gone");
        assert_eq!(saved_access(&path, PROD), serde_json::json!("writable"));
        let (fresh, _) = ClusterAccessState::load(path.clone());
        assert!(fresh.write_allowed(&on(PROD)));
        // The timer is gone, not just hidden: read-only again from another
        // instance means read-only here too.
        fresh
            .make_read_only(&on(PROD))
            .expect("other instance locks");
        assert!(!state.write_allowed(&on(PROD)));
    }

    #[test]
    fn make_read_only_drops_unlock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(60))
            .expect("unlock");
        let view = state.make_read_only(&on(PROD)).expect("read-only");
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert!(!state.write_allowed(&on(PROD)));

        state
            .make_writable(&on("minikube"), UnlockFor::Always)
            .expect("always");
        state.make_read_only(&on("minikube")).expect("read-only");
        assert!(!state.write_allowed(&on("minikube")));
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
    }

    #[test]
    fn bad_duration_refused() {
        // Review Focus 3.
        for bad in [
            serde_json::json!(0),
            serde_json::json!(7),
            serde_json::json!(-5),
            serde_json::json!(5.5),
            serde_json::json!("forever"),
            serde_json::json!("5"),
            serde_json::json!(null),
            serde_json::json!({}),
        ] {
            let err = serde_json::from_value::<UnlockFor>(bad.clone())
                .expect_err(&format!("{bad} refused"));
            assert_eq!(err.to_string(), "5, 15 or 60 minutes, or always");
        }
        for (good, want) in [
            (serde_json::json!(5), UnlockFor::Minutes(5)),
            (serde_json::json!(15), UnlockFor::Minutes(15)),
            (serde_json::json!(60), UnlockFor::Minutes(60)),
            (serde_json::json!("always"), UnlockFor::Always),
        ] {
            assert_eq!(
                serde_json::from_value::<UnlockFor>(good).expect("accepted"),
                want
            );
        }
    }

    #[test]
    fn preferences_round_trip_and_lenient() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let view = state.settings(&[]);
        assert!(view.confirm_unlock);
        assert_eq!(view.read_only_from_start, vec![Production]);

        let view = state
            .set_access_preferences(
                Some(false),
                Some(vec![Production, Environment::Staging, Production]),
            )
            .expect("set");
        assert!(!view.confirm_unlock);
        assert_eq!(
            view.read_only_from_start,
            vec![Environment::Staging, Production]
        );
        let view = state
            .set_access_preferences(None, None)
            .expect("nothing changes");
        assert!(!view.confirm_unlock, "None keeps the value");

        let (reloaded, _) = ClusterAccessState::load(path.clone());
        let view = reloaded.settings(&[]);
        assert!(!view.confirm_unlock);
        assert_eq!(
            view.read_only_from_start,
            vec![Environment::Staging, Production]
        );

        fs::write(
            &path,
            r#"{"confirm_unlock":"yes","read_only_from_start":["production","nope",3]}"#,
        )
        .expect("write");
        let (lenient, outcome) = ClusterAccessState::load(path.clone());
        assert_eq!(outcome, LoadOutcome::Loaded);
        let view = lenient.settings(&[]);
        assert!(view.confirm_unlock, "a bad value reads as the default");
        assert_eq!(view.read_only_from_start, vec![Production]);

        fs::write(&path, r#"{"read_only_from_start":"production"}"#).expect("write");
        let (lenient, _) = ClusterAccessState::load(path);
        assert_eq!(
            lenient.settings(&[]).read_only_from_start,
            vec![Production],
            "not a list reads as the default"
        );
    }

    #[test]
    fn other_instance_change_seen_at_next_write() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, _) = ClusterAccessState::load(file_in(&dir));
        let (b, _) = ClusterAccessState::load(file_in(&dir));
        a.settings(&names(&["x"]));
        assert!(a.write_allowed(&on("x")));
        assert!(!a.tick(), "its own save is not a change");
        b.make_read_only(&on("x")).expect("b locks");
        assert!(!a.write_allowed(&on("x")), "A reads B's change");
        let (c, _) = ClusterAccessState::load(file_in(&dir));
        c.make_writable(&on("x"), UnlockFor::Always)
            .expect("c unlocks");
        assert!(a.tick(), "A notices the file changed");
        assert!(!a.tick(), "once");
    }

    #[test]
    fn a_change_read_by_a_write_check_is_still_told() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, _) = ClusterAccessState::load(file_in(&dir));
        let (b, _) = ClusterAccessState::load(file_in(&dir));
        a.settings(&names(&["x"]));
        assert!(!a.tick(), "its own save is not a change");
        b.make_read_only(&on("x")).expect("b locks");
        // A guarded write reads B's change before the ticker does.
        assert!(!a.write_allowed(&on("x")), "A reads B's change");
        assert!(a.tick(), "the webview is still told");
        assert!(!a.tick(), "once");
    }

    /// Two instances, each with its own changes, none lost and each as asked.
    fn two_instances_changing_at_once(lock_wait: Duration) {
        let dir = tempfile::tempdir().expect("tempdir");
        let load = || {
            ClusterAccessState::load(file_in(&dir))
                .0
                .with_lock_wait(lock_wait)
        };
        let (a, b) = (load(), load());
        const EACH: usize = 60;
        let refused = AtomicU64::new(0);
        let not_yet = AtomicU64::new(0);
        // As the user does when told to try again.
        let retried = |change: &dyn Fn() -> Result<ClusterSettingsView, String>| {
            while let Err(e) = change() {
                assert_eq!(e, NotSaved::HeldElsewhere.to_string());
                refused.fetch_add(1, Ordering::Relaxed);
            }
        };
        std::thread::scope(|scope| {
            for (state, prefix) in [(&a, "a"), (&b, "b")] {
                let (retried, not_yet) = (&retried, &not_yet);
                scope.spawn(move || {
                    for i in 0..EACH {
                        let name = format!("{prefix}-{i}");
                        match i % 3 {
                            0 => {
                                let view = state.make_read_only(&on(&name)).expect("read-only");
                                not_yet.fetch_add(waits(&view, &name).into(), Ordering::Relaxed);
                            }
                            1 => retried(&|| state.make_writable(&on(&name), UnlockFor::Always)),
                            _ => retried(&|| {
                                state.set_environment(&on(&name), manual(Some(Development)))
                            }),
                        }
                    }
                    state.save_before_exit(Duration::from_secs(30));
                });
            }
        });
        println!("refused {refused:?}, not saved yet {not_yet:?}");
        let (reloaded, _) = ClusterAccessState::load(file_in(&dir));
        let file = reloaded.lock().file.clone();
        let wrong: Vec<_> = ["a", "b"]
            .iter()
            .flat_map(|prefix| (0..EACH).map(move |i| (i, format!("{prefix}-{i}"))))
            .filter(|(i, name)| {
                let found = file.contexts.get(name).map(|r| (r.access, r.environment));
                let expected = match i % 3 {
                    0 => (Access::ReadOnly, EnvironmentSetting::Detected),
                    1 => (Access::Writable, EnvironmentSetting::Detected),
                    _ => (Access::Writable, manual(Some(Development))),
                };
                found != Some((Some(expected.0), expected.1))
            })
            .collect();
        assert!(wrong.is_empty(), "changes lost: {wrong:?}");
    }

    #[test]
    fn two_instances_changing_at_once_lose_nothing() {
        two_instances_changing_at_once(LOCK_WAIT);
    }

    #[test]
    fn two_instances_that_wait_hardly_at_all_lose_nothing() {
        two_instances_changing_at_once(Duration::from_millis(40));
    }

    /// No wait: each change that finds the lock taken is refused, or waits in
    /// memory, so what follows a refusal is exercised on any machine.
    #[test]
    fn two_instances_that_do_not_wait_lose_nothing() {
        two_instances_changing_at_once(Duration::ZERO);
    }

    /// Save `file` whatever is at `path`, as another instance does.
    fn save(path: &Path, file: &SettingsFile) -> io::Result<()> {
        save_over(path, file, stamp_of(path)).map(|_| ())
    }

    /// The lock file, held as another instance holds it.
    fn held_elsewhere(dir: &tempfile::TempDir) -> fs::File {
        let lock = fs::File::create(dir.path().join(format!("{FILE_NAME}.lock"))).expect("lock");
        lock.lock().expect("held");
        lock
    }

    /// Ticks until nothing waits to be saved any more; whether one of them had
    /// something to tell. One tick is not enough in a test: a child process
    /// that another test is starting holds, for a moment, a copy of every open
    /// file, so a lock just let go can still be taken. The app's next tick
    /// tries again too.
    fn tick_until_saved(state: &ClusterAccessState) -> bool {
        let mut told = false;
        for _ in 0..200 {
            told |= state.tick();
            let inner = state.lock();
            if inner.unconfirmed.is_empty() && inner.first_seen.is_empty() {
                return told;
            }
            drop(inner);
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("still not saved");
    }

    /// Let the lock go at once: a process another test starts at this moment
    /// has a copy of the handle, and a drop alone leaves that one locked.
    #[allow(clippy::incompatible_msrv)] // As `lock_across_instances`.
    fn let_go(held: fs::File) {
        held.unlock().expect("let go");
    }

    #[test]
    fn a_change_that_waits_for_the_lock_holds_no_write_check_up_and_is_read_only_at_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        state.settings(&names(&["minikube", "kind-dev", PROD]));
        state
            .make_writable(&on(PROD), UnlockFor::Minutes(5))
            .expect("unlock");
        let held = held_elsewhere(&dir);
        std::thread::scope(|scope| {
            let state = &state;
            let changes = [
                scope.spawn(|| state.make_read_only(&on("minikube"))),
                scope.spawn(|| state.make_read_only(&on(PROD))),
            ];
            let start = Instant::now();
            // Read-only as soon as it is asked for, its unlock included.
            while state.write_allowed(&on("minikube")) || state.write_allowed(&on(PROD)) {
                assert!(start.elapsed() < Duration::from_secs(1), "still writable");
                std::thread::sleep(Duration::from_millis(1));
            }
            let asked = Instant::now();
            assert!(state.write_allowed(&on("kind-dev")), "another cluster");
            state.tick();
            assert!(asked.elapsed() < Duration::from_millis(500));
            assert!(
                changes.iter().all(|change| !change.is_finished()),
                "the lock is still waited for"
            );
            let_go(held);
            for change in changes {
                let view = change.join().expect("no panic").expect("made read-only");
                assert_eq!(view.contexts[0].access, "read_only");
            }
        });
        for name in ["minikube", PROD] {
            assert!(!state.write_allowed(&on(name)), "{name}");
            assert_eq!(
                saved_access(&file_in(&dir), name),
                serde_json::json!("read_only")
            );
        }
        // What was held meanwhile is let go: it can be made writable again.
        state
            .make_writable(&on("minikube"), UnlockFor::Always)
            .expect("writable");
        assert!(state.write_allowed(&on("minikube")));
    }

    #[test]
    fn a_record_that_is_no_record_reads_as_read_only() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        fs::write(
            &path,
            r#"{"contexts":{"text":"sealed","number":7,"yes":true,"list":[],"none":null}}"#,
        )
        .expect("write");
        let (state, _) = ClusterAccessState::load(path);
        for name in ["text", "number", "yes", "list"] {
            assert!(!state.write_allowed(&on(name)), "{name}");
        }
        assert!(
            state.write_allowed(&on("none")),
            "none: first sight decides"
        );
    }

    #[test]
    fn read_only_that_waits_for_the_lock_outlasts_the_save_of_its_holder() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["minikube"]));
        // Another instance has read the file and is about to save it.
        let held = held_elsewhere(&dir);
        let read_before = state.lock().file.clone();
        let view = state.make_read_only(&on("minikube")).expect("in memory");
        assert_eq!(access(&view, "minikube"), ("read_only", None));
        assert!(waits(&view, "minikube"), "and says so");
        assert_eq!(view.save_error, None);
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("writable"),
            "nothing written while it is held"
        );
        save(&path, &read_before).expect("the other instance saves");
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("writable")
        );

        assert!(
            !state.write_allowed(&on("minikube")),
            "read-only all the same"
        );
        state.tick();
        assert!(!state.write_allowed(&on("minikube")));
        let_go(held);
        tick_until_saved(&state);
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only"),
            "saved again once the lock is free"
        );

        // From then on another instance's change counts, as ever.
        let (other, _) = ClusterAccessState::load(path);
        other
            .make_writable(&on("minikube"), UnlockFor::Always)
            .expect("writable elsewhere");
        assert!(state.write_allowed(&on("minikube")));
    }

    /// What the webview reads of `name`: is its read-only still to be saved?
    fn waits(view: &ClusterSettingsView, name: &str) -> bool {
        let json = serde_json::to_value(view).expect("json");
        let contexts = json["contexts"].as_array().expect("contexts");
        let found = contexts.iter().find(|c| c["name"] == name);
        found.expect("in view")["not_saved_yet"] == serde_json::json!(true)
    }

    #[test]
    fn a_read_only_saved_later_is_told_once_whoever_saves_it() {
        // By the tick, or by a write check that records another cluster.
        for by_a_write_check in [false, true] {
            let dir = tempfile::tempdir().expect("tempdir");
            let (state, _) = ClusterAccessState::load(file_in(&dir));
            let state = state.with_lock_wait(Duration::from_millis(40));
            state.settings(&names(&["minikube", "kind-dev"]));
            assert!(!state.tick());
            let held = held_elsewhere(&dir);
            let view = state.make_read_only(&on("minikube")).expect("in memory");
            assert!(waits(&view, "minikube"));
            let all = names(&["minikube", "kind-dev"]);
            assert!(waits(&state.settings(&all), "minikube"));
            assert!(!waits(&state.settings(&all), "kind-dev"));
            assert!(!state.tick(), "nothing to tell while it waits");
            let_go(held);
            if by_a_write_check {
                state.write_allowed(&on("never-seen"));
            }
            assert!(tick_until_saved(&state), "saved: told");
            assert!(!state.tick(), "once");
            assert!(!waits(&state.settings(&all), "minikube"));
        }
    }

    #[test]
    fn a_timed_unlock_ended_early_is_saved_already_and_does_not_say_otherwise() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let state = state.with_lock_wait(Duration::from_millis(40));
        state
            .make_writable(&on("minikube"), UnlockFor::Minutes(5))
            .expect("unlock");
        let held = held_elsewhere(&dir);
        let view = state.make_read_only(&on("minikube")).expect("in memory");
        assert_eq!(access(&view, "minikube"), ("read_only", None));
        assert!(!waits(&view, "minikube"), "the file says read-only");
        // Kept all the same: the holder may be about to save it writable.
        let mut theirs = state.lock().file.clone();
        set_access(&mut theirs, &on("minikube"), Access::Writable);
        save(&path, &theirs).expect("the other instance saves");
        assert!(!state.write_allowed(&on("minikube")));
        let_go(held);
        tick_until_saved(&state);
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
    }

    #[test]
    fn a_timed_unlock_ends_at_once_while_another_instance_keeps_the_lock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let clock = TestClock::at(1_800_000_000);
        let (state, _) = ClusterAccessState::load(path.clone());
        let state = state.with_clock(clock.reader());
        state
            .make_writable(&on("minikube"), UnlockFor::Minutes(5))
            .expect("unlock");
        let _held = held_elsewhere(&dir);
        assert!(state.write_allowed(&on("minikube")));
        clock.set(clock.now() + Duration::from_secs(5 * 60));
        assert!(!state.write_allowed(&on("minikube")));
        assert!(state.tick(), "told");
        // Saved read-only when it was unlocked: nothing is left to save.
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
        state.lock().save_pending().expect("nothing waits");
    }

    #[test]
    fn what_waits_for_the_lock_is_saved_at_exit_when_it_comes_free() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let state = state.with_lock_wait(Duration::from_millis(40));
        state.settings(&names(&["minikube"]));
        let held = held_elsewhere(&dir);
        state.make_read_only(&on("minikube")).expect("in memory");
        assert!(state.write_allowed(&on("kind-dev")));
        // Still held: the exit does not wait for ever, and writes nothing.
        let start = Instant::now();
        state.save_before_exit(Duration::from_millis(50));
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("writable")
        );
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(50));
                let_go(held);
            });
            state.save_before_exit(Duration::from_secs(10));
        });
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
        assert_eq!(
            saved_access(&path, "kind-dev"),
            serde_json::json!("writable")
        );
    }

    #[test]
    fn a_read_only_still_waiting_for_its_turn_is_saved_at_exit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["minikube"]));
        state.lock().closing.push(on("minikube"));
        state.save_before_exit(Duration::ZERO);
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
    }

    #[test]
    fn a_change_keeps_what_is_saved_without_the_lock_meanwhile() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["minikube", "kind-dev"]));
        let turn = state.turn();
        let mut inner = state.lock();
        let mut others = Some(inner.file.clone());
        inner
            .commit(&turn.lock, false, |file| {
                // Between this instance's read and its save.
                if let Some(mut theirs) = others.take() {
                    set_access(&mut theirs, &on("minikube"), Access::ReadOnly);
                    save(&path, &theirs).expect("the other instance saves");
                }
                set_access(file, &on("kind-dev"), Access::ReadOnly);
            })
            .expect("saved");
        for name in ["minikube", "kind-dev"] {
            assert_eq!(
                saved_access(&path, name),
                serde_json::json!("read_only"),
                "{name}"
            );
        }
    }

    /// B saves a read-only between each of A's reads and its save, as an
    /// instance does whose lock A could not wait for (or that takes none).
    #[test]
    fn a_change_never_overwrites_what_it_has_not_read() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (a, _) = ClusterAccessState::load(path.clone());
        a.settings(&names(&["minikube", "kind-dev"]));
        let (b, _) = ClusterAccessState::load(path.clone());
        let mut n = 0;
        let turn = a.turn();
        let mut inner = a.lock();
        let saved = inner.commit(&turn.lock, false, |file| {
            n += 1;
            let mut theirs = b.lock().file.clone();
            // Another length each time, whatever the clock's resolution.
            set_access(&mut theirs, &on(&"x".repeat(n)), Access::Writable);
            set_access(&mut theirs, &on("minikube"), Access::ReadOnly);
            save(&path, &theirs).expect("B saves");
            set_access(file, &on("kind-dev"), Access::ReadOnly);
        });
        assert!(matches!(saved, Err(NotSaved::HeldElsewhere)), "{saved:?}");
        assert_eq!(n, TRIES as usize);
        drop(inner);
        drop(turn);
        for _ in 0..2 {
            for state in [&a, &b] {
                assert!(!state.write_allowed(&on("minikube")));
                state.tick();
            }
        }
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
    }

    #[test]
    fn a_change_that_cannot_have_the_lock_changes_nothing_and_asks_to_try_again() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["minikube", PROD]));
        let before = fs::read(&path).expect("saved");
        let held = held_elsewhere(&dir);
        let env = manual(Some(Development));
        let mut variants = Variants::default();
        variants.0.insert(Development, vec!["sandbox".to_string()]);
        let refused = [
            state.make_writable(&on(PROD), UnlockFor::Always).err(),
            state.make_writable(&on(PROD), UnlockFor::Minutes(5)).err(),
            state.set_environment(&on("minikube"), env).err(),
            state.set_access_preferences(Some(false), None).err(),
            state.set_variants(&variants).err(),
        ];
        for (i, error) in refused.iter().enumerate() {
            let text = "Another CubeLite is saving its settings: try again, or quit it if it does not respond.";
            assert_eq!(error.as_deref(), Some(text), "change {i}");
        }
        let_go(held);
        tick_until_saved(&state);
        assert!(!state.write_allowed(&on(PROD)));
        let view = state.settings(&names(&["minikube"]));
        assert_eq!(one(&view, "minikube"), (None, "detected"));
        assert!(view.confirm_unlock);
        assert_eq!(fs::read(&path).expect("there"), before, "nothing written");
    }

    #[test]
    fn a_write_check_of_a_context_never_seen_does_not_wait_for_the_lock() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = file_in(&dir);
        let (state, _) = ClusterAccessState::load(path.clone());
        let held = held_elsewhere(&dir);
        let start = Instant::now();
        assert!(state.write_allowed(&on("minikube")));
        assert!(!state.write_allowed(&on(PROD)));
        let view = state.settings(&names(&["minikube", PROD]));
        assert_eq!(access(&view, PROD), ("read_only", None));
        assert!(start.elapsed() < Duration::from_millis(500));
        assert!(!path.exists(), "nothing written while it is held");
        // Decided once: what another instance changes meanwhile does not decide again.
        let mut theirs = SettingsFile::default();
        theirs.read_only_from_start.clear();
        save(&path, &theirs).expect("the other instance saves");
        assert!(
            !state.write_allowed(&on(PROD)),
            "still what first sight said"
        );
        let_go(held);
        tick_until_saved(&state);
        assert_eq!(saved_access(&path, PROD), serde_json::json!("read_only"));
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("writable")
        );
    }

    #[cfg(unix)]
    #[test]
    fn what_the_app_creates_is_the_user_s_alone() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| {
            let meta = fs::metadata(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            meta.permissions().mode() & 0o777
        };
        let dir = tempfile::tempdir().expect("tempdir");
        let config = dir.path().join("Application Support").join("app");
        create_config_dir(&config).expect("created");
        create_config_dir(&config).expect("there already");
        assert_eq!(mode(&config), 0o700);
        let path = config.join(FILE_NAME);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.make_read_only(&on("minikube")).expect("saved");
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&config.join(format!("{FILE_NAME}.lock"))), 0o600);
    }

    /// A state whose file cannot be saved any more: its directory is gone.
    fn unsaveable(dir: &tempfile::TempDir) -> (ClusterAccessState, PathBuf) {
        let sub = dir.path().join("config");
        fs::create_dir(&sub).expect("dir");
        let path = sub.join(FILE_NAME);
        let (state, _) = ClusterAccessState::load(path.clone());
        state.settings(&names(&["minikube"]));
        assert!(state.write_allowed(&on("minikube")));
        fs::remove_dir_all(&sub).expect("remove");
        (state, path)
    }

    #[test]
    fn make_read_only_holds_when_the_file_cannot_be_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = unsaveable(&dir);
        let view = state
            .make_read_only(&on("minikube"))
            .expect("applied for this session");
        assert_eq!(access(&view, "minikube"), ("read_only", None));
        let json = serde_json::to_value(&view).expect("json");
        assert!(
            json["save_error"].as_str().is_some_and(|e| !e.is_empty()),
            "the failure is told: {json}"
        );
        assert!(!state.write_allowed(&on("minikube")));
    }

    #[test]
    fn make_writable_fails_when_the_file_cannot_be_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = unsaveable(&dir);
        state
            .make_read_only(&on("minikube"))
            .expect("for this session");
        assert!(state
            .make_writable(&on("minikube"), UnlockFor::Always)
            .is_err());
        assert!(!state.write_allowed(&on("minikube")), "still read-only");
    }

    #[test]
    fn make_read_only_again_saves_once_it_can() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, path) = unsaveable(&dir);
        state
            .make_read_only(&on("minikube"))
            .expect("for this session");
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        let view = state.make_read_only(&on("minikube")).expect("saved now");
        assert_eq!(view.save_error, None);
        assert_eq!(
            saved_access(&path, "minikube"),
            serde_json::json!("read_only")
        );
    }

    #[test]
    fn read_only_for_this_session_outlasts_another_instances_save() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, path) = unsaveable(&dir);
        state
            .make_read_only(&on("minikube"))
            .expect("for this session");
        // The directory comes back and another instance saves a file in
        // which minikube is still writable.
        fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        let (other, _) = ClusterAccessState::load(path.clone());
        other
            .make_writable(&on("minikube"), UnlockFor::Always)
            .expect("other saves");
        assert!(
            !state.write_allowed(&on("minikube")),
            "read-only for this session"
        );
        let view = state.settings(&names(&["minikube"]));
        assert_eq!(access(&view, "minikube"), ("read_only", None));
        // Made writable here, it is writable again.
        state
            .make_writable(&on("minikube"), UnlockFor::Always)
            .expect("saved now");
        assert!(state.write_allowed(&on("minikube")));
    }

    #[test]
    fn view_serialises_access() {
        let view = ContextEnvironmentView {
            name: "a".to_string(),
            environment: None,
            source: "detected",
            detected: None,
            access: "writable",
            writable_until: Some(1_800_000_300_000),
            read_only_kept: false,
            not_saved_yet: false,
        };
        assert_eq!(
            serde_json::to_string(&view).expect("json"),
            r#"{"name":"a","environment":null,"source":"detected","detected":null,"access":"writable","writable_until":1800000300000}"#
        );
        let dir = tempfile::tempdir().expect("tempdir");
        let (state, _) = ClusterAccessState::load(file_in(&dir));
        let json = serde_json::to_value(state.settings(&[])).expect("json");
        assert_eq!(json["confirm_unlock"], serde_json::json!(true));
        assert_eq!(
            json["read_only_from_start"],
            serde_json::json!(["production"])
        );
    }

    #[test]
    fn in_memory_access_works_without_a_file() {
        let state = ClusterAccessState::in_memory();
        assert!(!state.write_allowed(&on(PROD)));
        state
            .make_writable(&on(PROD), UnlockFor::Always)
            .expect("kept in memory");
        assert!(state.write_allowed(&on(PROD)));
    }
}

/// A context name is not a cluster: what is set for one server is not another's
/// (#809).
#[cfg(test)]
mod server_tests {
    use super::*;
    use serde_json::json;
    use Environment::Production;

    const A: &str = "https://a.example:6443";
    const B: &str = "https://b.example:6443";
    const PROD: &str = "aks-prod-01-web";

    fn at(name: &str, url: &str) -> ClusterKey {
        ClusterKey::new(name, Some(url), None)
    }

    /// The same, checked against the CA of this digest.
    fn with_ca(name: &str, url: &str, ca: &str) -> ClusterKey {
        ClusterKey::new(name, Some(url), Some(ca))
    }

    fn state_in(dir: &tempfile::TempDir) -> ClusterAccessState {
        ClusterAccessState::load(dir.path().join(FILE_NAME)).0
    }

    fn saved(dir: &tempfile::TempDir) -> Value {
        let text = fs::read(dir.path().join(FILE_NAME)).expect("file");
        serde_json::from_slice(&text).expect("json")
    }

    fn write(dir: &tempfile::TempDir, contexts: Value) {
        let text = json!({ "version": 1, "contexts": contexts }).to_string();
        fs::write(dir.path().join(FILE_NAME), text).expect("file");
    }

    fn seen(state: &ClusterAccessState, key: ClusterKey) -> ContextEnvironmentView {
        state.settings(&[key]).contexts.remove(0)
    }

    #[test]
    fn another_server_of_a_name_starts_as_one_never_seen() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        state.settings(&[at(PROD, A), at("lab", A)]);
        state
            .make_writable(&at(PROD, A), UnlockFor::Always)
            .expect("by hand");

        // Asked by the guard before any window tells the change.
        assert!(!state.write_allowed(&at(PROD, B)), "not A's Always");
        assert!(state.write_allowed(&at("lab", B)));
        let b = seen(&state, at(PROD, B));
        assert_eq!((b.access, b.read_only_kept), ("read_only", false));
        assert_eq!(seen(&state, at("lab", B)).access, "writable");
        state.make_read_only(&at("lab", B)).expect("by hand");

        // A comes back, also after a restart, as it was left.
        for state in [&state, &state_in(&dir)] {
            assert!(state.write_allowed(&at(PROD, A)));
            assert!(state.write_allowed(&at("lab", A)));
            assert!(!state.write_allowed(&at("lab", B)));
            assert!(!state.write_allowed(&at(PROD, B)));
        }
    }

    #[test]
    fn a_name_that_is_read_only_stays_so_on_another_server_and_says_why() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        state.make_read_only(&at("lab", A)).expect("by hand");
        state
            .make_writable(&at("dev", A), UnlockFor::Minutes(5))
            .expect("unlock");
        for state in [&state, &state_in(&dir)] {
            for name in ["lab", "dev"] {
                let b = seen(state, at(name, B));
                assert_eq!((b.access, b.read_only_kept), ("read_only", true));
                let a = seen(state, at(name, A));
                assert!(!a.read_only_kept, "by hand there");
            }
        }
        // The user's own word then counts, and what follows it.
        let b = at("lab", B);
        state.make_writable(&b, UnlockFor::Minutes(5)).expect("for");
        assert!(!seen(&state, b.clone()).read_only_kept);
        let locked = state.make_read_only(&b).expect("by hand");
        assert!(!locked.contexts[0].read_only_kept);
    }

    #[test]
    fn a_server_never_seen_starts_read_only_when_any_other_of_the_name_is_protected() {
        let production = EnvironmentSetting::Manual {
            value: Some(Production),
        };
        const C: &str = "https://c.example";
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        state.make_read_only(&at("lab", A)).expect("by hand");
        state.settings(&[at("dev", A)]);
        state.set_environment(&at("dev", A), production).expect("a");
        for name in ["lab", "dev"] {
            state
                .make_writable(&at(name, B), UnlockFor::Always)
                .expect("the last one set");
        }
        for state in [&state, &state_in(&dir)] {
            for name in ["lab", "dev"] {
                // A, at a new address or not, is as protected as it was left.
                assert!(!state.write_allowed(&at(name, C)), "{name}");
                assert!(seen(state, at(name, C)).read_only_kept, "{name}");
                assert!(state.write_allowed(&at(name, B)), "{name}: its own");
            }
        }
        assert!(state.write_allowed(&at("dev", A)), "its own");

        state.settings(&[at("free", A), at("free", B)]);
        assert!(state.write_allowed(&at("free", C)), "none is protected");
    }

    #[test]
    fn a_ca_that_cannot_be_read_is_not_none() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        let known = with_ca(PROD, A, "one");
        state
            .make_writable(&known, UnlockFor::Minutes(5))
            .expect("unlock");
        state
            .make_writable(&at("lab", A), UnlockFor::Always)
            .expect("with no CA");
        let before = saved(&dir);
        for name in [PROD, "lab", "new"] {
            let unread = with_ca(name, A, "unreadable");
            assert!(!state.write_allowed(&unread), "{name}");
            seen(&state, unread.clone());
            let said = Some(format!(
                "{name} has a certificate authority that cannot be read, in its file or in the kubeconfig."
            ));
            assert_eq!(state.make_writable(&unread, UnlockFor::Always).err(), said);
            assert_eq!(state.make_read_only(&unread).err(), said);
            let set = state.set_environment(&unread, EnvironmentSetting::Detected);
            assert_eq!(set.err(), said);
        }
        assert_eq!(saved(&dir), before, "nothing is recorded for it");
        assert!(state.write_allowed(&known), "the unlock goes on");
        assert!(seen(&state, known).writable_until.is_some());
    }

    #[test]
    fn a_name_read_only_in_memory_only_stays_so_on_another_server() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir).with_lock_wait(Duration::ZERO);
        state.settings(&[at("lab", A)]);
        let other = lock_across_instances(&dir.path().join(FILE_NAME), Duration::ZERO);
        state.make_read_only(&at("lab", A)).expect("in memory");
        assert!(!state.write_allowed(&at("lab", B)));
        assert!(seen(&state, at("lab", B)).read_only_kept);
        // Nor is a third one writable, whose name has it from the second.
        assert!(!state.write_allowed(&at("lab", "https://c.example")));
        drop(other);
    }

    #[test]
    fn another_ca_at_the_same_url_is_another_cluster() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        let one = with_ca(PROD, A, "one");
        state
            .make_writable(&one, UnlockFor::Always)
            .expect("by hand");
        for state in [&state, &state_in(&dir)] {
            assert!(!state.write_allowed(&with_ca(PROD, A, "two")));
            assert!(!state.write_allowed(&at(PROD, A)), "with no CA");
            assert!(state.write_allowed(&one));
        }
        state.make_read_only(&at(PROD, A)).expect("by hand");
        let record = &saved(&dir)["contexts"][PROD];
        assert_eq!(
            (&record["server"], &record["ca"]),
            (&json!(A), &Value::Null)
        );
        assert_eq!(
            record["other_servers"][format!("{A} one")],
            json!({ "environment": { "source": "detected" }, "access": "writable", "server": A, "ca": "one" })
        );
        assert!(state_in(&dir).write_allowed(&one), "from the file");
    }

    #[test]
    fn a_label_set_by_hand_is_of_its_server() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        let production = EnvironmentSetting::Manual {
            value: Some(Production),
        };
        state
            .set_environment(&at("lab", A), production)
            .expect("by hand");
        let b = seen(&state, at("lab", B));
        assert_eq!((b.environment, b.source), (None, "detected"));
        // The label does not follow, but what it says of the name does: it may
        // be the same cluster at a new address.
        assert_eq!((b.access, b.read_only_kept), ("read_only", true));
        let a = seen(&state, at("lab", A));
        assert_eq!((a.environment, a.source), (Some(Production), "manual"));
    }

    #[test]
    fn a_server_spelled_otherwise_or_local_on_another_port_is_the_same() {
        let unlocked = |one: &ClusterKey, other: &ClusterKey| {
            let state = ClusterAccessState::in_memory();
            state.make_writable(one, UnlockFor::Always).expect("unlock");
            state.write_allowed(other)
        };
        for (one, other) in [
            (A, "https://A.example:6443/"),
            ("https://a.example", "https://a.example:443"),
        ] {
            assert!(unlocked(&at(PROD, one), &at(PROD, other)), "{other}");
        }
        let (one, other) = ("https://127.0.0.1:32771", "https://127.0.0.1:49153");
        assert!(unlocked(
            &with_ca(PROD, one, "a"),
            &with_ca(PROD, other, "a")
        ));
        // Nothing says that these are one cluster.
        assert!(!unlocked(&at(PROD, one), &at(PROD, other)), "no CA");
        assert!(!unlocked(
            &with_ca(PROD, one, "a"),
            &with_ca(PROD, other, "b")
        ));
        assert!(!unlocked(&with_ca(PROD, one, "a"), &at(PROD, one)));
    }

    #[test]
    fn a_timed_unlock_ends_when_the_name_goes_to_another_server() {
        let clock = TestClock::at(1_000);
        let state = ClusterAccessState::in_memory().with_clock(clock.reader());
        for name in [PROD, "eu-prod"] {
            state
                .make_writable(&at(name, A), UnlockFor::Minutes(60))
                .expect("unlock");
        }
        assert!(!state.write_allowed(&at(PROD, B)), "B was never unlocked");
        assert!(state.write_allowed(&at(PROD, A)), "a check ends nothing");
        state.tick();

        let b = seen(&state, at(PROD, B));
        assert_eq!((b.access, b.writable_until), ("read_only", None));
        assert!(state.tick(), "told, so the drains of A stop");
        assert!(!state.write_allowed(&at(PROD, A)));
        assert_eq!(seen(&state, at(PROD, A)).access, "read_only", "nor later");
        assert!(state.write_allowed(&at("eu-prod", A)), "another name");
    }

    #[test]
    fn a_timed_unlock_goes_on_when_only_the_spelling_or_the_local_port_changes() {
        let state = ClusterAccessState::in_memory();
        state
            .make_writable(
                &with_ca(PROD, "https://127.0.0.1:1", "a"),
                UnlockFor::Minutes(5),
            )
            .expect("unlock");
        let after = seen(&state, with_ca(PROD, "https://127.0.0.1:2/", "a"));
        assert_eq!(after.access, "writable");
        assert!(after.writable_until.is_some());
    }

    #[test]
    fn a_file_without_servers_keeps_its_access_and_takes_the_first_server_seen() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(
            &dir,
            json!({
                PROD: { "environment": { "source": "detected" }, "access": "writable", "later": 1 },
                "lab": { "environment": { "source": "manual", "value": "test" }, "access": "read_only" },
            }),
        );
        let state = state_in(&dir);
        let view = state.settings(&[at(PROD, A), at("lab", A)]);
        assert_eq!(view.contexts[0].access, "writable");
        assert_eq!(view.contexts[1].access, "read_only");
        assert_eq!(view.contexts[1].source, "manual");
        assert_eq!(
            saved(&dir)["contexts"][PROD],
            json!({ "environment": { "source": "detected" }, "access": "writable", "server": A, "later": 1 })
        );
        assert!(!state.write_allowed(&at(PROD, B)));
    }

    #[test]
    fn a_record_without_a_server_is_taken_once_also_while_it_cannot_be_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(&dir, json!({ PROD: { "access": "writable" } }));
        let state = state_in(&dir);
        let lock = dir.path().join(format!("{FILE_NAME}.lock"));
        let other = lock_across_instances(&dir.path().join(FILE_NAME), Duration::ZERO);
        assert!(lock.exists());
        assert!(state.write_allowed(&at(PROD, A)));
        assert!(!state.write_allowed(&at(PROD, B)), "taken by A");
        assert_eq!(saved(&dir)["contexts"][PROD]["server"], Value::Null);
        let Lock::Held(held) = other else {
            panic!("the lock is the test's")
        };
        #[allow(clippy::incompatible_msrv)] // As `lock_across_instances`.
        held.unlock().expect("let go");
        state.tick();
        assert!(state.write_allowed(&at(PROD, A)));
        assert!(!state.write_allowed(&at(PROD, B)));
        let record = &saved(&dir)["contexts"][PROD];
        assert_eq!(record["server"], json!(B), "the last one seen first");
        assert_eq!(record["access"], "read_only");
        assert_eq!(record["other_servers"][A]["access"], "writable");
    }

    #[test]
    fn a_version_that_knows_no_servers_reads_the_last_one_set_and_keeps_the_others() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        state.settings(&[at("lab", A)]);
        state.settings(&[at("lab", B)]);
        state.make_read_only(&at("lab", A)).expect("by hand");
        let mut file = saved(&dir);
        // Where it looks: the access and the environment of the name.
        assert_eq!(file["contexts"]["lab"]["access"], "read_only");
        assert_eq!(file["contexts"]["lab"]["environment"]["source"], "detected");
        // It saves what it changed, and the rest as it read it.
        file["contexts"]["lab"]["access"] = json!("writable");
        file["contexts"]["lab"]["other_servers"][B]["access"] = json!("read_only");
        file["contexts"]["lab"]["other_servers"][B]["later"] = json!({ "x": 1 });
        write(&dir, file["contexts"].clone());
        let state = state_in(&dir);
        assert!(state.write_allowed(&at("lab", A)));
        assert!(!state.write_allowed(&at("lab", B)));
        state
            .make_writable(&at("lab", B), UnlockFor::Always)
            .expect("by hand");
        let record = &saved(&dir)["contexts"]["lab"];
        assert_eq!(record["server"], json!(B));
        assert_eq!(record["later"], json!({ "x": 1 }), "with its server");
        assert_eq!(record["other_servers"][A]["access"], "writable");
        assert!(record["other_servers"][A].get("other_servers").is_none());
    }

    #[test]
    fn a_server_that_cannot_be_read_is_none_of_those_known() {
        let dir = tempfile::tempdir().expect("tempdir");
        write(
            &dir,
            json!({
                PROD: { "access": "writable", "server": { "url": A } },
                "eu-prod": { "access": "writable", "server": B, "other_servers": 7 },
                "us-prod": { "access": "writable", "server": B, "other_servers": { A: 7 } },
                "it-prod": { "access": "writable", "server": A, "ca": 7 },
            }),
        );
        let state = state_in(&dir);
        for name in [PROD, "eu-prod", "us-prod", "it-prod"] {
            assert!(!state.write_allowed(&at(name, A)), "{name}");
        }
        assert!(state.write_allowed(&at("eu-prod", B)));
    }

    #[test]
    fn two_instances_that_give_a_name_two_servers_do_not_undo_each_other() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, b) = (state_in(&dir), state_in(&dir));
        a.settings(&[at("lab", A)]);
        b.settings(&[at("lab", B)]);
        a.make_read_only(&at("lab", A)).expect("a");
        assert_eq!(seen(&b, at("lab", B)).access, "writable");
        assert_eq!(seen(&a, at("lab", A)).access, "read_only");
        let before = saved(&dir);
        seen(&b, at("lab", B));
        assert_eq!(saved(&dir), before, "reading writes nothing");
        assert!(!b.write_allowed(&at("lab", A)));
    }

    #[test]
    fn no_password_of_a_server_url_is_saved() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        state.settings(&[at("lab", "https://user:hunter2@a.example:6443/?t=hunter2")]);
        assert_eq!(saved(&dir)["contexts"]["lab"]["server"], json!(A));
        let text = fs::read_to_string(dir.path().join(FILE_NAME)).expect("file");
        assert!(!text.contains("hunter2"));
    }

    #[test]
    fn a_context_without_a_server_is_shown_and_nothing_is_set_for_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = state_in(&dir);
        let none = ClusterKey::new("lab", None, None);
        assert_eq!(seen(&state, none.clone()).name, "lab");
        assert!(!dir.path().join(FILE_NAME).exists());
        assert!(!state.write_allowed(&none));
        let refused = Some("lab has no server in the kubeconfig.".to_string());
        assert_eq!(
            state.make_writable(&none, UnlockFor::Always).err(),
            refused.clone()
        );
        assert_eq!(state.make_read_only(&none).err(), refused.clone());
        assert_eq!(
            state
                .set_environment(&none, EnvironmentSetting::Detected)
                .err(),
            refused
        );
    }
}
