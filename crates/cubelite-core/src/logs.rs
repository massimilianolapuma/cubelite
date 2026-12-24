//! Pod log streaming with lightweight level/timestamp parsing.
//!
//! [`stream_pod_logs`] follows a single pod's log and yields [`LogLine`]
//! items; callers aggregate multiple pods by merging streams. Lines are
//! requested with `timestamps=true` so each line carries an RFC 3339 prefix
//! that is split off into [`LogLine::time`].

use std::pin::Pin;

use futures::{AsyncBufRead, AsyncBufReadExt, Stream, StreamExt};
use k8s_openapi::api::core::v1::Pod;
use kube::{api::LogParams, Api, Client};
use serde::{Deserialize, Serialize};

use crate::lines::{LineSplitter, Piece};

/// Severity bucket for a log line (UI filter chips: DEBUG / INFO / WARN / ERROR).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    /// Verbose markers (`DEBUG`, `TRACE`).
    Debug,
    /// Informational output (default when no marker is found).
    Info,
    /// Warning markers (`WARN`, `WARNING`).
    Warn,
    /// Error markers (`ERROR`, `ERR:`, `FATAL`, `PANIC`).
    Error,
}

/// A single parsed log line from one pod.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogLine {
    /// Pod name the line came from.
    pub pod: String,
    /// Namespace of the pod.
    pub namespace: String,
    /// RFC 3339 timestamp from the kubelet prefix, when present.
    pub time: Option<String>,
    /// Detected severity.
    pub level: LogLevel,
    /// Message with the timestamp prefix stripped.
    pub message: String,
    /// Which part of a line over [`MAX_LOG_LINE_BYTES`] this is, from 1;
    /// `None`, and left out of the payload, for a whole line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<u32>,
    /// The line goes on in the next part.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub continues: bool,
}

/// Most bytes held of one log line, its timestamp included; a longer one
/// comes in parts.
pub const MAX_LOG_LINE_BYTES: usize = 256 * 1024;

/// Detect the severity of a raw message via common level markers.
pub(crate) fn detect_level(message: &str) -> LogLevel {
    let upper = message.to_uppercase();
    if ["ERROR", "ERR:", "FATAL", "PANIC"]
        .iter()
        .any(|m| upper.contains(m))
    {
        LogLevel::Error
    } else if upper.contains("WARN") {
        LogLevel::Warn
    } else if upper.contains("DEBUG") || upper.contains("TRACE") {
        LogLevel::Debug
    } else {
        LogLevel::Info
    }
}

/// Options for a single-container log stream (the log panel).
///
/// `previous` implies a non-following fetch of the prior instance's output;
/// `since_time` (RFC 3339) resumes a dropped stream without re-sending
/// history. Timestamps are always requested.
#[derive(Debug, Clone)]
pub struct LogStreamOptions {
    /// Container to read; `None` lets the API pick the single container.
    pub container: Option<String>,
    /// Read the previous instance's logs (crash-looped container).
    pub previous: bool,
    /// Follow the live stream; forced off when `previous` is set.
    pub follow: bool,
    /// History window.
    pub tail_lines: i64,
    /// RFC 3339 lower bound; invalid values are ignored.
    pub since_time: Option<String>,
}

impl Default for LogStreamOptions {
    fn default() -> Self {
        Self {
            container: None,
            previous: false,
            follow: true,
            tail_lines: 500,
            since_time: None,
        }
    }
}

/// Map [`LogStreamOptions`] to kube-rs [`LogParams`] (pure, unit-tested).
pub fn log_params(opts: &LogStreamOptions) -> LogParams {
    LogParams {
        follow: opts.follow && !opts.previous,
        previous: opts.previous,
        timestamps: true,
        tail_lines: Some(opts.tail_lines),
        container: opts.container.clone(),
        since_time: opts
            .since_time
            .as_deref()
            .and_then(|raw| raw.parse::<k8s_openapi::jiff::Timestamp>().ok()),
        ..Default::default()
    }
}

/// Parse a raw kubelet log line (with `timestamps=true` prefix) into a
/// [`LogLine`], splitting the RFC 3339 prefix when present.
pub fn parse_log_line(pod: &str, namespace: &str, raw: &str) -> LogLine {
    let (time, message) = match raw.split_once(' ') {
        Some((first, rest)) if first.parse::<k8s_openapi::jiff::Timestamp>().is_ok() => {
            (Some(first.to_string()), rest)
        }
        _ => (None, raw),
    };

    LogLine {
        pod: pod.to_string(),
        namespace: namespace.to_string(),
        time,
        level: detect_level(message),
        message: message.to_string(),
        part: None,
        continues: false,
    }
}

/// A line of our own about a stream that could not be opened.
fn failure(pod: String, namespace: String, message: String) -> LogLine {
    LogLine {
        pod,
        namespace,
        time: None,
        level: LogLevel::Error,
        message,
        part: None,
        continues: false,
    }
}

/// Turns the pieces of a raw log into [`LogLine`]s. Only the first part of a
/// cut line has the timestamp and says the level: the others take them over.
struct LogReader<R> {
    reader: R,
    pod: String,
    namespace: String,
    splitter: LineSplitter,
    cut: Option<(Option<String>, LogLevel)>,
}

impl<R: AsyncBufRead + Unpin> LogReader<R> {
    /// The next line; `None` when the log ends. A log that breaks off drops
    /// the line it was in: a stream that resumes sends it again whole.
    async fn next(&mut self) -> Option<LogLine> {
        loop {
            let chunk = self.reader.fill_buf().await.ok()?;
            if chunk.is_empty() {
                let last = self.splitter.finish()?;
                return Some(self.line(last));
            }
            let mut rest = chunk;
            let piece = self.splitter.next(&mut rest);
            let read = chunk.len() - rest.len();
            self.reader.consume_unpin(read);
            if let Some(piece) = piece {
                return Some(self.line(piece));
            }
        }
    }

    fn line(&mut self, piece: Piece) -> LogLine {
        let mut line = match self.cut.take() {
            Some((time, level)) => LogLine {
                time,
                level,
                message: piece.text,
                pod: self.pod.clone(),
                namespace: self.namespace.clone(),
                part: None,
                continues: false,
            },
            None => parse_log_line(&self.pod, &self.namespace, &piece.text),
        };
        line.part = piece.part;
        line.continues = piece.continues;
        if piece.continues {
            self.cut = Some((line.time.clone(), line.level));
        }
        line
    }
}

/// The lines of a container's raw log, as they arrive.
fn log_lines<R: AsyncBufRead + Send + Unpin>(
    reader: R,
    pod: String,
    namespace: String,
) -> impl Stream<Item = LogLine> + Send {
    let log = LogReader {
        reader,
        pod,
        namespace,
        splitter: LineSplitter::new(MAX_LOG_LINE_BYTES),
        cut: None,
    };
    futures::stream::unfold(log, |mut log| async move {
        let line = log.next().await?;
        Some((line, log))
    })
}

/// Follow one pod's logs as a stream of parsed [`LogLine`] items.
///
/// The stream opens the connection lazily; a failure to open yields a single
/// [`LogLevel::Error`] line describing the problem, then ends. Read errors
/// end the stream silently (the pod likely terminated).
pub fn stream_pod_logs(
    client: Client,
    namespace: String,
    pod: String,
    tail_lines: i64,
) -> Pin<Box<dyn Stream<Item = LogLine> + Send>> {
    stream_pod_logs_opts(
        client,
        namespace,
        pod,
        LogStreamOptions {
            tail_lines,
            ..Default::default()
        },
    )
}

/// Follow (or statically fetch, for `previous`) one container's logs as a
/// stream of parsed [`LogLine`] items, honoring [`LogStreamOptions`].
///
/// Same error semantics as [`stream_pod_logs`]; a namespace or pod name that
/// is not valid yields its error line without a request (#671).
pub fn stream_pod_logs_opts(
    client: Client,
    namespace: String,
    pod: String,
    opts: LogStreamOptions,
) -> Pin<Box<dyn Stream<Item = LogLine> + Send>> {
    if let Err(invalid) = crate::names::check_object(&namespace, &pod) {
        return Box::pin(futures::stream::once(async move {
            failure(pod, namespace, invalid.to_string())
        }));
    }
    Box::pin(
        futures::stream::once(async move {
            let api: Api<Pod> = Api::namespaced(client, &namespace);
            let params = log_params(&opts);

            match api.log_stream(&pod, &params).await {
                Ok(reader) => log_lines(reader, pod, namespace).boxed(),
                Err(e) => futures::stream::once(async move {
                    failure(pod, namespace, format!("failed to stream logs: {e}"))
                })
                .boxed(),
            }
        })
        .flatten(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::TryStreamExt;

    #[test]
    fn parse_strips_rfc3339_prefix() {
        let line = parse_log_line(
            "api-0",
            "default",
            "2026-07-11T10:00:00.123456789Z listening on :8080",
        );
        assert_eq!(line.time.as_deref(), Some("2026-07-11T10:00:00.123456789Z"));
        assert_eq!(line.message, "listening on :8080");
        assert_eq!(line.level, LogLevel::Info);
        assert_eq!(line.pod, "api-0");
    }

    #[test]
    fn parse_without_timestamp_keeps_message() {
        let line = parse_log_line("api-0", "default", "plain output");
        assert!(line.time.is_none());
        assert_eq!(line.message, "plain output");
    }

    #[test]
    fn detects_levels_case_insensitively() {
        assert_eq!(detect_level("some ERROR happened"), LogLevel::Error);
        assert_eq!(detect_level("panic: index out of range"), LogLevel::Error);
        assert_eq!(detect_level("warning: deprecated flag"), LogLevel::Warn);
        assert_eq!(detect_level("all good"), LogLevel::Info);
        assert_eq!(detect_level("DEBUG verbose dump"), LogLevel::Debug);
        assert_eq!(detect_level("trace: enter handler"), LogLevel::Debug);
    }

    #[test]
    fn log_params_defaults_follow_with_timestamps_and_tail() {
        let params = log_params(&LogStreamOptions::default());
        assert!(params.follow);
        assert!(params.timestamps);
        assert!(!params.previous);
        assert_eq!(params.tail_lines, Some(500));
        assert_eq!(params.container, None);
        assert_eq!(params.since_time, None);
    }

    #[test]
    fn log_params_previous_forces_non_follow() {
        let params = log_params(&LogStreamOptions {
            previous: true,
            ..Default::default()
        });
        assert!(!params.follow);
        assert!(params.previous);
        assert!(params.timestamps);
    }

    #[test]
    fn log_params_passes_container_and_valid_since_time() {
        let params = log_params(&LogStreamOptions {
            container: Some("envoy".into()),
            since_time: Some("2026-07-15T10:00:00Z".into()),
            ..Default::default()
        });
        assert_eq!(params.container.as_deref(), Some("envoy"));
        assert!(params.since_time.is_some());
    }

    #[test]
    fn log_params_normalizes_offset_and_fractional_since_time_to_utc() {
        let params = log_params(&LogStreamOptions {
            since_time: Some("2026-07-15T12:00:00.123456789+02:00".into()),
            ..Default::default()
        });
        assert_eq!(
            params.since_time.map(|t| t.to_string()).as_deref(),
            Some("2026-07-15T10:00:00.123456789Z")
        );
    }

    #[test]
    fn parse_log_line_splits_nanosecond_kubelet_timestamps() {
        let line = parse_log_line("p", "ns", "2026-07-15T10:00:00.123456789Z hello world");
        assert_eq!(line.time.as_deref(), Some("2026-07-15T10:00:00.123456789Z"));
        assert_eq!(line.message, "hello world");
    }

    #[test]
    fn log_params_ignores_invalid_since_time() {
        let params = log_params(&LogStreamOptions {
            since_time: Some("not-a-date".into()),
            ..Default::default()
        });
        assert_eq!(params.since_time, None);
    }

    #[test]
    fn log_level_serializes_lowercase() {
        assert_eq!(
            serde_json::to_string(&LogLevel::Warn).expect("serialize"),
            "\"warn\""
        );
        let line = parse_log_line("p", "ns", "ERROR boom");
        let json = serde_json::to_value(&line).expect("serialize");
        assert_eq!(json["level"], "error");
        assert_eq!(json["pod"], "p");
    }

    const PREFIX: &str = "2026-07-15T10:00:00.123456789Z ";

    /// What a log made of `chunks` gives; with `open`, the container has not
    /// ended its last line and the stream stays open.
    async fn read(chunks: Vec<Vec<u8>>, open: bool) -> Vec<LogLine> {
        let sent = futures::stream::iter(chunks.into_iter().map(std::io::Result::Ok));
        let rest = if open {
            futures::stream::pending().boxed()
        } else {
            futures::stream::empty().boxed()
        };
        let reader = sent.chain(rest).into_async_read();
        let mut lines = Box::pin(log_lines(reader, "api-0".into(), "default".into()));
        let mut out = Vec::new();
        // Nothing here waits for time to pass: an answer that is not ready is none.
        while let Some(Some(line)) = futures::FutureExt::now_or_never(lines.next()) {
            out.push(line);
        }
        out
    }

    /// `text` in chunks of 10 000 bytes, as from a socket.
    fn chunks(text: &[u8]) -> Vec<Vec<u8>> {
        text.chunks(10_000).map(<[u8]>::to_vec).collect()
    }

    #[tokio::test]
    async fn a_line_without_an_end_is_shown_in_parts_as_it_grows() {
        let text = format!("{PREFIX}ERROR {}", "x".repeat(600 * 1024));
        let lines = read(chunks(text.as_bytes()), true).await;
        assert_eq!(lines.len(), 2);
        for (line, part) in lines.iter().zip(1..) {
            assert!(line.message.len() <= MAX_LOG_LINE_BYTES);
            assert_eq!(line.time.as_deref(), Some(PREFIX.trim_end()));
            assert_eq!(line.level, LogLevel::Error);
            assert_eq!((line.part, line.continues), (Some(part), true));
        }
    }

    #[tokio::test]
    async fn the_parts_of_a_line_join_to_its_text() {
        // Three-byte characters, so the cap falls inside one.
        let message = "\u{20ac}".repeat(200_000);
        let text = format!("{PREFIX}{message}\n{PREFIX}next\n");
        let lines = read(chunks(text.as_bytes()), false).await;
        let marks: Vec<_> = lines.iter().map(|l| (l.part, l.continues)).collect();
        assert_eq!(
            marks,
            [
                (Some(1), true),
                (Some(2), true),
                (Some(3), false),
                (None, false)
            ]
        );
        let joined: String = lines[..3].iter().map(|l| l.message.as_str()).collect();
        assert!(joined == message, "the parts do not join to the text");
        assert_eq!(lines[3].message, "next");
    }

    #[tokio::test]
    async fn a_line_of_exactly_the_cap_is_one_line() {
        let message = "x".repeat(MAX_LOG_LINE_BYTES - PREFIX.len());
        for ending in ["\n", "\r\n", ""] {
            let text = format!("{PREFIX}{message}{ending}");
            let lines = read(chunks(text.as_bytes()), false).await;
            assert_eq!(lines.len(), 1, "{ending:?}");
            assert_eq!(lines[0].message.len(), message.len());
            assert_eq!(lines[0].part, None);
        }
    }

    #[tokio::test]
    async fn a_line_that_is_not_utf8_is_shown() {
        let text = [
            PREFIX.as_bytes(),
            b"caf\xe9 open\n",
            PREFIX.as_bytes(),
            b"next\n",
        ]
        .concat();
        let lines = read(chunks(&text), false).await;
        let shown: Vec<_> = lines.iter().map(|l| l.message.as_str()).collect();
        assert_eq!(shown, ["caf\u{fffd} open", "next"]);
    }

    #[tokio::test]
    async fn a_broken_connection_drops_the_line_it_was_in() {
        let broken = futures::stream::iter([
            Ok(format!("{PREFIX}one\n{PREFIX}tw").into_bytes()),
            Err(std::io::Error::other("reset")),
        ]);
        let lines: Vec<_> = log_lines(broken.into_async_read(), "p".into(), "ns".into())
            .collect()
            .await;
        let shown: Vec<_> = lines.iter().map(|l| l.message.as_str()).collect();
        assert_eq!(shown, ["one"]);
    }

    #[test]
    fn only_a_part_says_so_in_the_payload() {
        let mut line = parse_log_line("p", "ns", "x");
        let json = serde_json::to_value(&line).expect("serialize");
        assert!(json.get("part").is_none() && json.get("continues").is_none());
        line.part = Some(1);
        line.continues = true;
        let json = serde_json::to_value(&line).expect("serialize");
        assert_eq!(
            (&json["part"], &json["continues"]),
            (&1.into(), &true.into())
        );
    }
}
