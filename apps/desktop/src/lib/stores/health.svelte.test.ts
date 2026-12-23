import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  probeCluster: vi.fn(),
  listContexts: vi.fn(),
  setContext: vi.fn(),
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(),
  listEvents: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  clusterCapacity: vi.fn(async () => []),
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { probeCluster } from "#lib/tauri.ts";
import { health } from "./health.svelte";
import { flushSync } from "svelte";
import { app } from "./app.svelte";
import { clusters } from "./clusters.svelte";
import { openedContexts } from "./opened-contexts.svelte";
import { settings } from "./settings.svelte";
import { installLocalStorageMock } from "./storage-mock";

beforeEach(() => {
  vi.clearAllMocks();
  installLocalStorageMock();
  settings.lastSeen.value = {};
  health.byContext = {};
  app.kubeconfigPath = "/home/u/.kube/config";
  clusters.contexts = [
    { name: "prod", cluster_server: "https://prod:6443", namespace: "default", is_active: true },
    { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
  ];
  // Both opened before: what the probe says of them is what these tests are about.
  for (const c of clusters.contexts) openedContexts.record(c);
  app.activeCluster = null;
  app.connecting = null;
  clusters.connectionState = "unknown";
});

describe("which contexts are probed", () => {
  const up = (context: string) => ({
    context,
    reachable: true,
    version: "v1.30.2",
    node_count: 1,
    pod_count: 1,
    issue_pod_count: 0,
    capacity: null,
    error: null,
  });
  /** A context of a file dropped in ~/.kube, never opened. */
  const dropped = { name: "dropped", cluster_server: "https://dropped:6443", namespace: "default", is_active: false };
  const probed = () => vi.mocked(probeCluster).mock.calls.map(([, name]) => name);

  beforeEach(() => {
    vi.mocked(probeCluster).mockImplementation(async (_kc, context) => up(context));
    clusters.contexts = [...clusters.contexts, dropped];
  });

  it("the opened ones, not one never opened: it stays unknown", async () => {
    await health.probeAll();
    expect(probed()).toEqual(["prod", "staging"]);
    expect(health.for("dropped").state).toBe("unknown");
    expect(clusters.contexts.map((c) => health.watches(c))).toEqual([true, true, false]);
    expect(settings.lastSeen.value.dropped).toBeUndefined();
  });

  it("one named like an object's own member is unknown as any other", () => {
    expect(health.for("constructor")).toMatchObject({ state: "unknown", version: null, lastSeen: null });
  });

  it("the active one is no exception: only as it was opened", async () => {
    app.activeCluster = "dropped";
    clusters.connectionState = "connected";
    health.start();
    flushSync();
    await vi.waitFor(() => expect(health.for("prod").version).toBe("v1.30.2"));
    health.stop();
    expect(probed()).not.toContain("dropped");
    expect(health.watches(dropped)).toBe(false);
    const opened = { ...dropped, name: "clicked" };
    openedContexts.record(opened);
    expect(health.watches(opened)).toBe(true);
    app.activeCluster = opened.name;
    expect(health.watches({ ...opened, user_source: "/k/other.yaml" })).toBe(false);
  });

  it("one just connected is not asked twice when the round is asking it", async () => {
    app.activeCluster = "prod";
    clusters.connectionState = "connected";
    health.start();
    flushSync();
    await vi.waitFor(() => expect(health.for("prod").version).toBe("v1.30.2"));
    health.stop();
    expect(probed()).toEqual(["prod", "staging"]);
  });

  it("not one opened by the same name on another server", async () => {
    clusters.contexts = [{ ...clusters.contexts[1], cluster_server: "https://elsewhere:6443" }];
    await health.probeAll();
    expect(probed()).toEqual([]);
  });

  it("one just opened is probed once it is connected, not a minute later", async () => {
    health.start();
    await vi.waitFor(() => expect(health.for("prod").version).toBe("v1.30.2"));
    vi.mocked(probeCluster).mockClear();
    openedContexts.record(dropped);
    app.activeCluster = "dropped";
    app.connecting = "dropped";
    flushSync();
    expect(probed()).toEqual([]);
    app.connecting = null;
    clusters.connectionState = "connected";
    await vi.waitFor(() => expect(health.for("dropped").version).toBe("v1.30.2"));
    expect(probed()).toEqual(["dropped"]);
    expect(health.for("prod").version).toBe("v1.30.2");
    // Known by now: going back to it asks nothing.
    app.activeCluster = "prod";
    flushSync();
    expect(probed()).toEqual(["dropped"]);
    health.stop();
  });
});

describe("health.probeAll", () => {
  it("an answer of the server a context was before a reload is not one of the new server", async () => {
    let answer!: () => void;
    vi.mocked(probeCluster).mockImplementation(
      (_kc, context) =>
        new Promise((resolve) => {
          const info = { context, reachable: true, version: "v1.30.2", node_count: 1, pod_count: 1, issue_pod_count: 0, capacity: null, error: null };
          if (context === "prod") answer = () => resolve(info);
          else resolve(info);
        }),
    );
    const round = health.probeAll();
    app.repointed(["prod"]);
    answer();
    await round;
    expect(health.for("prod").state).toBe("unknown");
    expect(Object.keys(settings.lastSeen.value)).toEqual(["staging"]);
  });

  it("a cluster that refuses the probe with a 403 answered: connected, with no version (#764)", async () => {
    vi.mocked(probeCluster).mockImplementation(async (_kc, context) => ({
      context,
      reachable: false,
      version: null,
      node_count: null,
      pod_count: null,
      issue_pod_count: null,
      capacity: null,
      error:
        context === "prod"
          ? 'ApiError: forbidden: User "dev" cannot get path "/version" (Status { status: Some(Failure), code: 403, message: "forbidden" })'
          : 'ApiError: Unauthorized (Status { status: Some(Failure), code: 401, message: "Unauthorized" })',
    }));
    await health.probeAll();
    expect(health.for("prod")).toMatchObject({ state: "connected", version: null, reason: null });
    expect(health.for("prod").lastSeen).not.toBeNull();
    expect(health.for("staging").state).toBe("unreachable");
  });

  it("what a probe said of a context is not said of the server a kubeconfig reload made of it", async () => {
    vi.mocked(probeCluster).mockImplementation(async (_kc, context) => ({
      context,
      reachable: true,
      version: "v1.30.2",
      node_count: 3,
      pod_count: 42,
      issue_pod_count: 1,
      capacity: null,
      error: null,
    }));
    await health.probeAll();
    app.repointed(["prod"]);
    expect(health.for("prod")).toMatchObject({ state: "unknown", version: null, podCount: null });
    expect(health.for("staging").version).toBe("v1.30.2");
    // Nor what a probe that was running then answers.
    const probing = health.probeAll();
    app.repointed(["prod"]);
    await probing;
    expect(health.for("prod").state).toBe("unknown");
    await health.probeAll();
    expect(health.for("prod").state).toBe("connected");
  });

  it("records reachable clusters with version/node count and persists lastSeen", async () => {
    vi.mocked(probeCluster).mockImplementation(async (_kc, context) =>
      context === "prod"
        ? {
            context,
            reachable: true,
            version: "v1.30.2",
            node_count: 3,
            pod_count: 42,
            issue_pod_count: 1,
            capacity: {
              cpu_used_millis: 100,
              cpu_allocatable_millis: 1000,
              memory_used_bytes: 1,
              memory_allocatable_bytes: 2,
            },
            error: null,
          }
        : {
            context,
            reachable: false,
            version: null,
            node_count: null,
            pod_count: null,
            issue_pod_count: null,
            capacity: null,
            error: "connection timed out",
          },
    );

    await health.probeAll();

    expect(health.for("prod")).toMatchObject({
      state: "connected",
      version: "v1.30.2",
      nodeCount: 3,
      podCount: 42,
      issuePodCount: 1,
    });
    expect(health.for("prod").capacity?.cpu_allocatable_millis).toBe(1000);
    expect(probeCluster).toHaveBeenCalledWith("/home/u/.kube/config", "prod", { summary: true });
    expect(health.for("prod").lastSeen).not.toBeNull();
    expect(settings.lastSeen.value.prod).toBeDefined();

    expect(health.for("staging")).toMatchObject({
      state: "unreachable",
      reason: "connection timed out",
      lastSeen: null,
    });
  });

  it("keeps the previous lastSeen when a cluster goes down", async () => {
    settings.lastSeen.value = { staging: "2026-07-10T08:00:00Z" };
    vi.mocked(probeCluster).mockResolvedValue({
      context: "staging",
      reachable: false,
      version: null,
      node_count: null,
      pod_count: null,
      issue_pod_count: null,
      capacity: null,
      error: "timeout",
    });
    clusters.contexts = [
      { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
    ];

    await health.probeAll();

    expect(health.for("staging").lastSeen).toBe("2026-07-10T08:00:00Z");
  });

  it("falls back to unknown with persisted lastSeen before any probe", () => {
    settings.lastSeen.value = { prod: "2026-07-09T00:00:00Z" };
    expect(health.for("prod")).toMatchObject({
      state: "unknown",
      lastSeen: "2026-07-09T00:00:00Z",
    });
  });
});
