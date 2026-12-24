/**
 * One log-panel session: container choice, stream lifecycle, bounded ring
 * buffer with batched flush (FLUSH_MS pattern from logs.svelte.ts).
 * Stream lifecycle (connect, tag, reconnect-on-drop with exponential
 * backoff, teardown) lives in ContainerStream; this class aggregates over
 * its sub-streams — exactly one in single-container mode, one per pod
 * container (init included) when `container === ALL_CONTAINERS`.
 */
import { SvelteSet } from "svelte/reactivity";
import { getPodContainers, type ContainerDetail, type LogLine } from "#lib/tauri.ts";
import { LOG_SESSION_BYTES, lineBytes } from "#lib/log-budget.ts";
import { errorMessage } from "#lib/errors.ts";
import { app } from "./app.svelte";
import { LogRing } from "./logRing.svelte";
import { FLUSH_MS } from "./logs.svelte";
import { ContainerStream, type StreamParams, type StreamStatus } from "./containerStream.svelte";
import type { KeyedLogLine } from "./logs.svelte";
import { HISTORY_ID_BASE, LogHistory } from "./logHistory.svelte";

export const RING_CAP = 5000;
export const DEFAULT_TAIL = 500;

/** Most that waits for the flush timer; the ring has the rest of the session's bytes. */
const PENDING_BYTES = LOG_SESSION_BYTES / 8;

/** Sentinel container value: merged stream of every container in the pod. */
export const ALL_CONTAINERS = "*";

export type SessionStatus = StreamStatus; // unchanged union, re-exported for callers

/** One-shot state handoff for the pop-out window (#298): ring contents plus
 * the stream settings the receiving side must adopt before opening. */
export type SessionSeed = {
  lines: KeyedLogLine[];
  previous: boolean;
  tailLines: number;
  following: boolean;
};

/** Newest seeded timestamp per container and overall. Lines are in arrival
 * order, so the last one seen for a container is its newest. */
function seedSinceTimes(lines: KeyedLogLine[]): {
  latest?: string;
  byContainer: Map<string, string>;
} {
  const timed = lines.filter((l) => l.time);
  const byContainer = new Map(
    timed.flatMap((l) => (l.container ? [[l.container, l.time as string] as const] : [])),
  );
  return { latest: timed.at(-1)?.time ?? undefined, byContainer };
}

export class LogSession {
  readonly key: string;
  readonly namespace: string;
  readonly pod: string;

  containers = $state<ContainerDetail[]>([]);
  container = $state<string | null>(null);
  /** Merged "all containers" mode: one ContainerStream per pod container. */
  merged = $derived(this.container === ALL_CONTAINERS);
  previous = $state(false);
  following = $state(true);
  tailLines = $state(DEFAULT_TAIL);
  seenCount = $state(0);
  ring = new LogRing(RING_CAP, LOG_SESSION_BYTES - PENDING_BYTES);
  /** Line ids (KeyedLogLine.id) whose JSON view is expanded. */
  expanded = new SvelteSet<number>();
  /** What the panel shows: the live stream or Elasticsearch history (#501).
   * The live stream keeps running (and buffering) while History is shown. */
  source = $state<"live" | "history">("live");
  /** Elasticsearch history of this pod; queries the selected container. */
  readonly history: LogHistory;

  /** Lines of the active source (render, search, export). */
  get lines(): KeyedLogLine[] {
    return this.source === "history" ? this.history.lines : this.ring.lines;
  }

  /** Switches the source; the first switch to History loads a page. */
  setSource(source: "live" | "history"): void {
    this.source = source;
    if (source === "history" && !this.history.started) void this.history.reload();
  }

  #streams = $state<ContainerStream[]>([]);
  #openError = $state<string | null>(null);
  #pending: LogLine[] = [];
  #pendingBytes = 0;
  #flushTimer: ReturnType<typeof setInterval> | null = null;
  /** Bumped on every (re)start/close so a superseded #start() can't clobber a newer one's streams. */
  #generation = 0;
  /** sinceTime for the first stream start, set once from the seed: the newest
   * seeded timestamp per container (merged mode) plus the newest overall. */
  #initialSince: { latest?: string; byContainer: Map<string, string> } | undefined;

  /** Aggregate over sub-streams (single mode: exactly one). Order matters. */
  status = $derived.by((): SessionStatus => {
    if (this.#openError !== null) return "error";
    const st = this.#streams.map((s) => s.status);
    if (st.length === 0) return "connecting";
    if (st.includes("streaming")) return "streaming";
    if (st.includes("connecting")) return "connecting";
    if (st.includes("reconnecting")) return "reconnecting";
    if (st.every((s) => s === "error")) return "error";
    return "ended";
  });
  error = $derived(this.#openError ?? this.#streams.find((s) => s.error)?.error ?? null);
  nextRetryAt = $derived.by(() => {
    const ts = this.#streams.map((s) => s.nextRetryAt).filter((t): t is number => t !== null);
    return ts.length ? Math.min(...ts) : null;
  });
  reconnectAttempt = $derived(Math.max(0, ...this.#streams.map((s) => s.reconnectAttempt)));

  constructor(
    namespace: string,
    pod: string,
    initialContainer: string | null = null,
    seed?: SessionSeed,
  ) {
    this.namespace = namespace;
    this.pod = pod;
    this.key = `${namespace}/${pod}`;
    this.container = initialContainer;
    this.history = new LogHistory(
      namespace,
      pod,
      () => (this.container === ALL_CONTAINERS ? null : this.container),
      // A reload replaces every history line: drop their expansions.
      () => {
        for (const id of this.expanded) if (id >= HISTORY_ID_BASE) this.expanded.delete(id);
      },
    );
    if (seed) {
      this.previous = seed.previous;
      this.tailLines = seed.tailLines;
      this.following = seed.following;
      this.ring.append(seed.lines);
      this.seenCount = this.ring.totalAppended;
      this.#initialSince = seedSinceTimes(seed.lines);
    }
  }

  async open(): Promise<void> {
    const kc = app.kubeconfigPath;
    const ctx = app.activeCluster ?? undefined;
    const generation = this.#generation;
    try {
      const containers = await getPodContainers(kc, this.namespace, this.pod, ctx);
      // Closed meanwhile: a stream started now would belong to nobody.
      if (generation !== this.#generation) return;
      this.containers = containers;
      if (
        this.container !== ALL_CONTAINERS &&
        (!this.container || !this.containers.some((c) => c.name === this.container))
      ) {
        this.container =
          this.containers.find((c) => !c.init)?.name ?? this.containers[0]?.name ?? null;
      }
    } catch (e) {
      this.#openError = errorMessage(e);
      return;
    }
    await this.#start();
  }

  #receive = (lines: LogLine[]): void => {
    for (const line of lines) {
      const bytes = lineBytes(line);
      // The timer is late (a window in the background) or the lines are huge.
      if (this.#pendingBytes + bytes > PENDING_BYTES) this.#flush();
      this.#pending.push(line);
      this.#pendingBytes += bytes;
    }
    this.#scheduleFlush();
  };

  #streamParams = (): StreamParams => ({
    previous: this.previous,
    tailLines: this.tailLines,
    autoReconnect: !this.previous && this.following,
  });

  async #start(): Promise<void> {
    const generation = ++this.#generation;
    this.#openError = null;
    await this.#stopStreams();
    if (generation !== this.#generation) return;
    const targets = this.merged ? this.containers.map((c) => c.name) : [this.container];
    const initialSince = this.#initialSince;
    this.#initialSince = undefined;
    const streams = targets.map(
      (name) =>
        new ContainerStream(
          this.namespace,
          this.pod,
          name,
          this.#receive,
          this.#streamParams,
          () => this.#flush(),
          // Each container resumes from its own last line; one without seeded
          // lines falls back to the newest overall (#351).
          (name && initialSince?.byContainer.get(name)) || initialSince?.latest,
        ),
    );
    this.#streams = streams;
    await Promise.all(streams.map((s) => s.start()));
    if (generation !== this.#generation) {
      // Superseded mid-flight by a newer #start()/close(): stop what we just created.
      if (this.#streams === streams) this.#streams = [];
      await Promise.all(streams.map((s) => s.stop()));
    }
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setInterval(() => {
      if (this.#pending.length === 0) {
        this.#stopFlushTimer();
        return;
      }
      this.#flush();
    }, FLUSH_MS);
  }

  #stopFlushTimer(): void {
    if (this.#flushTimer !== null) {
      clearInterval(this.#flushTimer);
      this.#flushTimer = null;
    }
  }

  #flush(): void {
    if (this.#pending.length === 0) return;
    this.ring.append(this.#pending);
    this.#dropPending();
    if (this.following) this.seenCount = this.ring.totalAppended;
  }

  #dropPending(): void {
    this.#pending = [];
    this.#pendingBytes = 0;
  }

  async switchContainer(name: string): Promise<void> {
    if (name === this.container) return;
    if (name === ALL_CONTAINERS) this.previous = false; // previous-instance has no meaning on a merged stream
    this.container = name;
    this.#resetBuffer();
    await this.#start();
  }

  async setPrevious(on: boolean): Promise<void> {
    if (this.merged) return; // previous-instance has no meaning on a merged stream
    if (on === this.previous) return;
    this.previous = on;
    this.#resetBuffer();
    await this.#start();
  }

  async setTail(n: number): Promise<void> {
    if (n === this.tailLines) return;
    this.tailLines = n;
    this.#resetBuffer();
    await this.#start();
  }

  /** Spec: loading history pauses follow. */
  async loadEarlier(): Promise<void> {
    this.following = false;
    this.tailLines = Math.min(RING_CAP, this.tailLines + 500);
    this.#resetBuffer();
    await this.#start();
  }

  toggleFollow(): void {
    this.following = !this.following;
    if (this.following) {
      this.markSeen();
      // Any sub-stream that ended while paused (not a previous-instance
      // fetch) should resume streaming, not sit dead — even if other
      // sub-streams kept the aggregate status "streaming" (merged mode).
      if (!this.previous) {
        for (const s of this.#streams) {
          if (s.status === "ended") void s.start();
        }
      }
    }
  }

  markSeen(): void {
    this.seenCount = this.ring.totalAppended;
  }

  /** Reconnect immediately instead of waiting out the backoff. */
  retryNow(): void {
    for (const s of this.#streams) s.retryNow();
  }

  toggleExpanded(id: number): void {
    if (this.expanded.has(id)) this.expanded.delete(id);
    else this.expanded.add(id);
  }

  clear(): void {
    this.ring.clear();
    this.#dropPending();
    this.expanded.clear();
  }

  #resetBuffer(): void {
    this.ring.clear();
    this.#dropPending();
    this.seenCount = 0;
    this.expanded.clear();
  }

  async #stopStreams(): Promise<void> {
    this.#flush();
    this.#stopFlushTimer();
    const streams = this.#streams;
    this.#streams = [];
    await Promise.all(streams.map((s) => s.stop()));
  }

  async close(): Promise<void> {
    this.#generation++;
    this.history.close();
    await this.#stopStreams();
  }
}
