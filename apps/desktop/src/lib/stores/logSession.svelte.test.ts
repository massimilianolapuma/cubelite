import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerDetail, LogLine } from "#lib/tauri.ts";
import type { KeyedLogLine } from "./logs.svelte";

const listeners = new Map<string, (event: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    listeners.set(name, cb);
    return () => listeners.delete(name);
  }),
}));

vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("#lib/tauri.ts")>();
  return {
    ...original,
    streamPodLog: vi.fn(async () => "7"),
    stopLogs: vi.fn(async () => {}),
    getPodContainers: vi.fn(async () => [
      { name: "worker", init: false, sidecar: false, restarts: 0, ready: true, state: "running", state_reason: null, last_terminated_reason: null, last_terminated_at: null },
      { name: "istio-init", init: true, sidecar: false, restarts: 2, ready: true, state: "terminated", state_reason: null, last_terminated_reason: null, last_terminated_at: null },
    ]),
  };
});

import { getPodContainers, streamPodLog, stopLogs } from "#lib/tauri.ts";
import { LOG_SESSION_BYTES, lineBytes } from "#lib/log-budget.ts";
import { app } from "./app.svelte";
import { ALL_CONTAINERS, LogSession, RING_CAP } from "./logSession.svelte";

function emitLine(streamId: string, message: string, time = "2026-08-04T10:00:00Z") {
  const payload: LogLine = { pod: "api-0", namespace: "default", time, level: "info", message };
  listeners.get(`pod-log-line:${streamId}`)?.({ payload });
}

describe("LogSession", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    vi.clearAllMocks();
    app.kubeconfigPath = "/tmp/kubeconfig";
    app.activeCluster = "prod";
  });
  afterEach(() => vi.useRealTimers());

  it("open() loads containers, defaults to first non-init, streams with tail 500", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    expect(getPodContainers).toHaveBeenCalledWith("/tmp/kubeconfig", "default", "api-0", "prod");
    expect(s.container).toBe("worker");
    expect(streamPodLog).toHaveBeenCalledWith(
      "/tmp/kubeconfig", "default", "api-0",
      { container: "worker", previous: false, tailLines: 500, sinceTime: undefined },
      "prod",
    );
    expect(s.status).toBe("streaming");
  });

  it("closed while it still asks for the containers: no stream starts", async () => {
    let answer!: (containers: ContainerDetail[]) => void;
    vi.mocked(getPodContainers).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const s = new LogSession("default", "api-0");
    const opening = s.open();
    await s.close();
    answer([]);
    await opening;
    expect(streamPodLog).not.toHaveBeenCalled();
  });

  it("batches incoming lines into the ring on the flush interval", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    emitLine("7", "one");
    emitLine("7", "two");
    expect(s.ring.lines).toHaveLength(0); // not flushed yet
    await vi.advanceTimersByTimeAsync(130);
    expect(s.ring.lines.map((l) => l.message)).toEqual(["one", "two"]);
  });

  it("holds at most 32 MiB, the lines not shown yet included", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    const most = "x".repeat(256 * 1024);
    // More than the limit between two flushes, as when the window is throttled.
    for (let i = 0; i < 100; i++) emitLine("7", most);
    expect(s.ring.totalAppended).toBeGreaterThan(80);
    await vi.advanceTimersByTimeAsync(130);
    expect(s.ring.totalAppended).toBe(100);
    const held = s.ring.lines.reduce((sum, l) => sum + lineBytes(l), 0);
    expect(held).toBeLessThanOrEqual(LOG_SESSION_BYTES);
    expect(s.ring.lines.length).toBeGreaterThan(40);
    expect(s.ring.lines.at(-1)?.id).toBe(99);
  });

  it("switchContainer restarts the stream with the new container and clears the buffer", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    emitLine("7", "old");
    await vi.advanceTimersByTimeAsync(130);
    await s.switchContainer("istio-init");
    expect(stopLogs).toHaveBeenCalledWith("7");
    expect(s.ring.lines).toHaveLength(0);
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]).toMatchObject({ container: "istio-init" });
  });

  it("previous fetch does not follow and ends as 'ended' on pod-log-end", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    await s.setPrevious(true);
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]).toMatchObject({ previous: true });
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("ended");
  });

  it("toggling follow back on after a drop-while-paused restarts the stream", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    s.toggleFollow(); // pause
    expect(s.following).toBe(false);
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("ended");

    vi.mocked(streamPodLog).mockClear();
    s.toggleFollow(); // resume
    await vi.advanceTimersByTimeAsync(1);
    expect(streamPodLog).toHaveBeenCalledTimes(1);
    expect(s.status).toBe("streaming");
  });

  it("close() stops the stream and detaches listeners", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    await s.close();
    expect(stopLogs).toHaveBeenCalledWith("7");
    expect(listeners.size).toBe(0);
  });
});

describe("LogSession reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    vi.clearAllMocks();
    app.kubeconfigPath = "/tmp/kubeconfig";
    app.activeCluster = "prod";
  });
  afterEach(() => vi.useRealTimers());

  it("server drop while following → reconnecting with 1s backoff, resumes from last timestamp", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    emitLine("7", "one", "2026-08-04T10:00:05Z");
    await vi.advanceTimersByTimeAsync(130);
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("reconnecting");
    expect(s.reconnectAttempt).toBe(1);
    expect(s.nextRetryAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]).toMatchObject({
      sinceTime: "2026-08-04T10:00:05Z",
    });
    expect(s.status).toBe("streaming");
  });

  it("backoff doubles per attempt and caps at 30s", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    for (let attempt = 1; attempt <= 7; attempt++) {
      listeners.get("pod-log-end:7")?.({ payload: undefined });
      await vi.advanceTimersByTimeAsync(1);
      expect(s.reconnectAttempt).toBe(attempt);
      const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      await vi.advanceTimersByTimeAsync(delay);
      expect(s.status).toBe("streaming");
    }
  });

  it("a received line resets the attempt counter", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1001);
    expect(s.reconnectAttempt).toBe(1);
    emitLine("7", "back");
    expect(s.reconnectAttempt).toBe(0);
  });

  it("retryNow() short-circuits the backoff", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    // second drop arrives before restart: still one scheduled retry
    s.retryNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("streaming");
  });

  it("close() during backoff cancels the scheduled retry", async () => {
    const s = new LogSession("default", "api-0");
    await s.open();
    listeners.get("pod-log-end:7")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    await s.close();
    vi.clearAllMocks();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streamPodLog).not.toHaveBeenCalled();
  });
});

describe("merged all-containers mode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    vi.clearAllMocks();
    app.kubeconfigPath = "/tmp/kubeconfig";
    app.activeCluster = "prod";
    let nextId = 0;
    vi.mocked(streamPodLog).mockImplementation(async () => String(++nextId));
    vi.mocked(getPodContainers).mockResolvedValue([
      { name: "worker", init: false, sidecar: false, restarts: 0, ready: true, state: "running", state_reason: null, last_terminated_reason: null, last_terminated_at: null },
      { name: "envoy", init: false, sidecar: true, restarts: 0, ready: true, state: "running", state_reason: null, last_terminated_reason: null, last_terminated_at: null },
      { name: "init-migrate", init: true, sidecar: false, restarts: 0, ready: true, state: "terminated", state_reason: null, last_terminated_reason: null, last_terminated_at: null },
    ]);
  });
  afterEach(() => vi.useRealTimers());

  it("opens one stream per container, init included", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    expect(streamPodLog).toHaveBeenCalledTimes(3);
    const containersArg = vi.mocked(streamPodLog).mock.calls.map((c) => c[3]!.container);
    expect(containersArg).toEqual(["worker", "envoy", "init-migrate"]);
  });

  it("interleaves tagged lines into one ring by receive order", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    emitLine("1", "from worker");
    emitLine("2", "from envoy");
    emitLine("1", "worker again");
    await vi.advanceTimersByTimeAsync(130);
    expect(s.ring.lines.map((l) => l.container)).toEqual(["worker", "envoy", "worker"]);
  });

  it("stays streaming when one stream drops, reconnecting when all drop", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    listeners.get("pod-log-end:1")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("streaming"); // envoy + init-migrate still live
    listeners.get("pod-log-end:2")?.({ payload: undefined });
    listeners.get("pod-log-end:3")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(s.status).toBe("reconnecting");
  });

  it("retryNow fans out to every waiting stream", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    vi.mocked(streamPodLog).mockClear();
    listeners.get("pod-log-end:1")?.({ payload: undefined });
    listeners.get("pod-log-end:2")?.({ payload: undefined });
    listeners.get("pod-log-end:3")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);
    s.retryNow();
    await vi.waitFor(() => expect(streamPodLog).toHaveBeenCalledTimes(3));
  });

  it("toggling follow back on restarts only the sub-stream that ended while paused", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    s.toggleFollow(); // pause
    expect(s.following).toBe(false);

    // worker's sub-stream ends while paused; envoy and init-migrate keep streaming.
    listeners.get("pod-log-end:1")?.({ payload: undefined });
    await vi.advanceTimersByTimeAsync(1);

    vi.mocked(streamPodLog).mockClear();
    s.toggleFollow(); // resume
    await vi.advanceTimersByTimeAsync(1);

    expect(streamPodLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]).toMatchObject({ container: "worker" });
  });

  it("setPrevious is a no-op in merged mode", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    await s.setPrevious(true);
    expect(s.previous).toBe(false);
  });

  it("bounds the ring at RING_CAP across 3 merged streams (6000 lines > 5000 cap)", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    for (let i = 0; i < 2000; i++) {
      emitLine("1", `worker-${i}`);
      emitLine("2", `envoy-${i}`);
      emitLine("3", `init-migrate-${i}`);
    }
    await vi.advanceTimersByTimeAsync(130);
    expect(s.ring.lines).toHaveLength(RING_CAP);
    expect(s.ring.totalAppended).toBe(6000);
    // Ring keeps the tail: the last-emitted line survives the eviction.
    expect(s.ring.lines.at(-1)?.message).toBe("init-migrate-1999");
  });

  it("does not drop lines below the cap (1500 per stream x 3 = 4500)", async () => {
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    await s.open();
    for (let i = 0; i < 1500; i++) {
      emitLine("1", `worker-${i}`);
      emitLine("2", `envoy-${i}`);
      emitLine("3", `init-migrate-${i}`);
    }
    await vi.advanceTimersByTimeAsync(130);
    expect(s.ring.lines).toHaveLength(4500);
    expect(s.ring.totalAppended).toBe(4500);
  });
});

describe("LogSession seeding (#298 pop-out)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    listeners.clear();
    vi.clearAllMocks();
    app.kubeconfigPath = "/tmp/kubeconfig";
    app.activeCluster = "prod";
  });
  afterEach(() => vi.useRealTimers());

  const seedLines = (n: number, lastTime = "2026-08-19T10:00:05Z"): KeyedLogLine[] =>
    Array.from({ length: n }, (_, i) => ({
      id: i,
      pod: "api-0",
      namespace: "default",
      time: i === n - 1 ? lastTime : "2026-08-19T10:00:00Z",
      level: "info" as const,
      message: `seeded ${i}`,
    }));

  it("pre-populates the ring before open() and keeps it on open()", async () => {
    const session = new LogSession("default", "api-0", "worker", {
      lines: seedLines(3),
      previous: false,
      tailLines: 500,
      following: true,
    });
    expect(session.ring.lines).toHaveLength(3);
    await session.open();
    // open() must NOT reset the seeded buffer
    expect(session.ring.lines).toHaveLength(3);
    expect(session.ring.lines[0]?.message).toBe("seeded 0");
  });

  it("adopts previous/tailLines/following from the seed", () => {
    const session = new LogSession("default", "api-0", "worker", {
      lines: seedLines(1),
      previous: false,
      tailLines: 1000,
      following: false,
    });
    expect(session.tailLines).toBe(1000);
    expect(session.following).toBe(false);
    expect(session.seenCount).toBe(session.ring.totalAppended);
  });

  it("starts its stream with sinceTime = last seeded line's time", async () => {
    const session = new LogSession("default", "api-0", "worker", {
      lines: seedLines(3, "2026-08-19T10:00:05Z"),
      previous: false,
      tailLines: 500,
      following: true,
    });
    await session.open();
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]).toMatchObject({
      sinceTime: "2026-08-19T10:00:05Z",
    });
  });

  it("merged mode resumes each container from its own last seeded line (#351)", async () => {
    const container = (name: string): ContainerDetail => ({
      name, init: false, sidecar: false, restarts: 0, ready: true, state: "running",
      state_reason: null, last_terminated_reason: null, last_terminated_at: null,
    });
    vi.mocked(getPodContainers).mockResolvedValueOnce([
      container("worker"), container("envoy"), container("quiet"),
    ]);
    const line = (id: number, c: string, time: string): KeyedLogLine => ({
      id, pod: "api-0", namespace: "default", container: c, time, level: "info", message: `${c} ${id}`,
    });
    const session = new LogSession("default", "api-0", ALL_CONTAINERS, {
      lines: [
        line(0, "envoy", "2026-08-19T10:00:01Z"),
        line(1, "worker", "2026-08-19T10:00:02Z"),
        line(2, "envoy", "2026-08-19T10:00:03Z"),
        line(3, "worker", "2026-08-19T10:00:09Z"),
      ],
      previous: false,
      tailLines: 500,
      following: true,
    });
    await session.open();
    const since = Object.fromEntries(
      vi.mocked(streamPodLog).mock.calls.map((c) => [c[3]!.container, c[3]!.sinceTime]),
    );
    expect(since).toEqual({
      worker: "2026-08-19T10:00:09Z",
      envoy: "2026-08-19T10:00:03Z",
      // No seeded lines of its own: falls back to the newest overall.
      quiet: "2026-08-19T10:00:09Z",
    });
  });

  it("unseeded session behaves as before (no sinceTime on first start)", async () => {
    const session = new LogSession("default", "api-0", "worker");
    await session.open();
    expect(vi.mocked(streamPodLog).mock.lastCall?.[3]?.sinceTime).toBeUndefined();
  });
});

describe("expanded lines (#454)", () => {
  it("toggles ids on and off", () => {
    const s = new LogSession("default", "api-0");
    s.toggleExpanded(3);
    expect(s.expanded.has(3)).toBe(true);
    s.toggleExpanded(3);
    expect(s.expanded.has(3)).toBe(false);
  });
  it("is cleared with the buffer", () => {
    const s = new LogSession("default", "api-0");
    s.toggleExpanded(1);
    s.clear();
    expect(s.expanded.size).toBe(0);
  });
});
