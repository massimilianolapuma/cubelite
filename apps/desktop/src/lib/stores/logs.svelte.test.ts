import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  streamLogs: vi.fn(async () => "1"),
  stopLogs: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { streamLogs, type LogLine } from "#lib/tauri.ts";
import { LOG_SESSION_BYTES, lineBytes } from "#lib/log-budget.ts";
import { logs, FLUSH_MS } from "./logs.svelte";
import { app } from "./app.svelte";

function line(overrides: Partial<LogLine> = {}): LogLine {
  return {
    pod: "api-0",
    namespace: "default",
    time: "2026-07-11T10:00:00Z",
    level: "info",
    message: "listening on :8080",
    ...overrides,
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  await logs.stop();
  logs.clear();
  logs.level = "all";
  logs.textFilter = "";
  logs.following = true;
  app.kubeconfigPath = "/home/u/.kube/config";
  app.activeCluster = "prod";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("logs batching", () => {
  it("does not touch lines until the flush interval elapses", () => {
    for (let i = 0; i < 50; i++) logs.push(line({ message: `l${i}` }));
    expect(logs.lines).toHaveLength(0);
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(50);
  });

  it("coalesces many pushes into one batch per interval", () => {
    logs.push(line({ message: "a" }));
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(1);
    for (let i = 0; i < 10; i++) logs.push(line({ message: `b${i}` }));
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(11);
  });

  it("assigns monotonic unique ids across flushes", () => {
    logs.push(line({ message: "a" }));
    vi.advanceTimersByTime(FLUSH_MS);
    logs.push(line({ message: "b" }));
    vi.advanceTimersByTime(FLUSH_MS);
    const ids = logs.lines.map((l) => l.id);
    expect(ids[1]).toBeGreaterThan(ids[0]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("logs buffer", () => {
  it("holds at most 32 MiB, paused or not", () => {
    const held = (lines: { message: string }[]) => lines.reduce((sum, l) => sum + lineBytes(l), 0);
    const most = "x".repeat(256 * 1024);
    for (let i = 0; i < 100; i++) logs.push(line({ message: most }));
    vi.advanceTimersByTime(FLUSH_MS);
    const shown = held(logs.lines);
    expect(logs.lines.at(-1)?.message).toBe(most);
    logs.toggleFollow();
    for (let i = 0; i < 100; i++) logs.push(line({ message: most }));
    // What waits is as much as comes in once following again.
    const waiting = logs.bufferedWhilePaused * lineBytes(line({ message: most }));
    expect(logs.bufferedWhilePaused).toBeGreaterThan(20);
    expect(shown + waiting).toBeLessThanOrEqual(LOG_SESSION_BYTES);
    // Small lines come back as soon as the large ones have left.
    logs.toggleFollow();
    for (let i = 0; i < 180; i++) logs.push(line());
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(180);
  });

  it("caps the buffer at 180 lines", () => {
    for (let i = 0; i < 200; i++) logs.push(line({ message: `m${i}` }));
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(180);
    expect(logs.lines[0].message).toBe("m20");
    expect(logs.lines.at(-1)?.message).toBe("m199");
  });

  it("while paused: no flush, counter grows; resume flushes immediately", () => {
    logs.toggleFollow();
    expect(logs.following).toBe(false);
    logs.push(line());
    logs.push(line());
    vi.advanceTimersByTime(FLUSH_MS * 3);
    expect(logs.lines).toHaveLength(0);
    expect(logs.bufferedWhilePaused).toBe(2);
    logs.toggleFollow();
    expect(logs.bufferedWhilePaused).toBe(0);
    expect(logs.lines).toHaveLength(2);
  });

  it("clear empties buffer, pending queue, and paused counter", () => {
    logs.push(line());
    logs.toggleFollow();
    logs.push(line());
    logs.clear();
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(0);
    expect(logs.bufferedWhilePaused).toBe(0);
  });
});

describe("logs filters", () => {
  it("filters by level", () => {
    logs.push(line({ level: "info" }));
    logs.push(line({ level: "error", message: "boom" }));
    vi.advanceTimersByTime(FLUSH_MS);
    logs.level = "error";
    expect(logs.filtered).toHaveLength(1);
    expect(logs.filtered[0].message).toBe("boom");
  });

  it("filters by text across pod and message", () => {
    logs.push(line({ pod: "api-0", message: "hello" }));
    logs.push(line({ pod: "worker-1", message: "crunching" }));
    vi.advanceTimersByTime(FLUSH_MS);
    logs.textFilter = "worker";
    expect(logs.filtered).toHaveLength(1);
    expect(logs.filtered[0].pod).toBe("worker-1");
  });
});

describe("start/stop", () => {
  it("start clears lines from the previous scope, even with no pods to stream", async () => {
    logs.push(line({ pod: "ingress-nginx-1", message: "old scope" }));
    vi.advanceTimersByTime(FLUSH_MS);
    expect(logs.lines).toHaveLength(1);

    await logs.start([]);

    expect(logs.lines).toHaveLength(0);
    expect(logs.bufferedWhilePaused).toBe(0);
  });

  it("start with pods also begins from an empty buffer", async () => {
    logs.push(line({ message: "stale" }));
    vi.advanceTimersByTime(FLUSH_MS);

    await logs.start([{ namespace: "default", name: "api-0" }]);

    expect(logs.lines).toHaveLength(0);
  });

  it("starts a stream with the given pods", async () => {
    await logs.start([{ namespace: "default", name: "api-0" }]);
    expect(streamLogs).toHaveBeenCalledWith(
      "/home/u/.kube/config",
      [{ namespace: "default", name: "api-0" }],
      "prod",
    );
    expect(logs.streaming).toBe(true);
    await logs.stop();
    expect(logs.streaming).toBe(false);
  });

  it("does not start with no pods", async () => {
    await logs.start([]);
    expect(streamLogs).not.toHaveBeenCalled();
  });
});

describe("JSON view (#461)", () => {
  beforeEach(() => {
    window.localStorage.removeItem("cubelite.logs.viewMode");
    logs.viewMode = "raw";
  });

  it("viewMode defaults to raw and persists under its own key", () => {
    expect(logs.viewMode).toBe("raw");
    logs.viewMode = "ecs";
    expect(window.localStorage.getItem("cubelite.logs.viewMode")).toBe('"ecs"');
    expect(window.localStorage.getItem("cubelite.logPanel.viewMode")).toBeNull();
  });

  it("seeds viewMode from the pre-#492 jsonView toggle", async () => {
    window.localStorage.removeItem("cubelite.logs.viewMode");
    window.localStorage.setItem("cubelite.logs.jsonView", "true");
    vi.resetModules();
    const fresh = await import("./logs.svelte");
    expect(fresh.logs.viewMode).toBe("json");
    window.localStorage.removeItem("cubelite.logs.jsonView");
  });

  it("toggleExpanded flips a line id; clear() and start() drop every expansion", async () => {
    logs.push(line());
    vi.advanceTimersByTime(FLUSH_MS);
    const id = logs.lines[0]!.id;
    logs.toggleExpanded(id);
    expect(logs.expanded.has(id)).toBe(true);
    logs.toggleExpanded(id);
    expect(logs.expanded.has(id)).toBe(false);

    logs.toggleExpanded(id);
    logs.clear();
    expect(logs.expanded.size).toBe(0);

    logs.toggleExpanded(7);
    app.activeCluster = "prod";
    app.kubeconfigPath = "/home/u/.kube/config";
    await logs.start([{ namespace: "default", name: "api-0" }]);
    expect(logs.expanded.size).toBe(0);
  });
});
