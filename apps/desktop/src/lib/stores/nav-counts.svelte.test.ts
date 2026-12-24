import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  listPods: vi.fn(async () => ({ items: [], failed: [] })),
  listDeployments: vi.fn(async () => ({ items: [], failed: [] })),
  listEvents: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  listNamespaces: vi.fn(async () => []),
  clusterCapacity: vi.fn(async () => []),
  discoverResourceKinds: vi.fn(async () => []),
  listResourceTable: vi.fn(async () => ({
    columns: [],
    failed: [],
    items: [{ name: "a", namespace: "x", creation_timestamp: null, cells: [] }],
  })),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { countFor } from "./nav-counts.svelte";
import { app } from "./app.svelte";
import { resources } from "./resources.svelte";
import { dynamic } from "./dynamic.svelte";
import { lists } from "./lists.svelte";
import { listDeployments, listEvents, listPods, type PodInfo } from "#lib/tauri.ts";

const pod = (ready: boolean): PodInfo => ({
  name: "p",
  namespace: "default",
  phase: ready ? "Running" : "Pending",
  ready,
  restarts: 0,
  ready_containers: 1,
  total_containers: 1,
  node: null,
  pod_ip: null,
  qos_class: null,
  has_controller: true,
  containers: [],
  labels: {},
  creation_timestamp: null,
});

beforeEach(() => {
  app.kubeconfigPath = "/k";
  app.activeCluster = "counts";
  app.namespaces = null;
  resources.clear();
});

describe("countFor", () => {
  it.each(["pods", "deployments", "events"] as const)("no number for %s that failed everywhere, for mixed reasons (#704)", async (view) => {
    app.namespaces = ["a", "b"];
    const failed = [
      { namespace: "a", message: "no", forbidden: true },
      { namespace: "b", message: "timeout", forbidden: false },
    ];
    vi.mocked({ pods: listPods, deployments: listDeployments, events: listEvents }[view] as typeof listPods).mockResolvedValueOnce({
      items: [],
      failed,
    });
    await resources.load();
    expect(countFor(view)).toBeNull();
    await resources.load();
    expect(countFor(view)).toEqual({ value: 0, attention: null });
  });

  it("counts pods with a separate attention badge", async () => {
    resources.pods = [pod(true), pod(false)];
    const count = countFor("pods")!;
    expect(count.value).toBe(2);
    expect(count.attention).toMatchObject({ value: 1, label: "1 pod needs attention", tone: "err" });
    count.attention!.open();
    expect(app.view).toBe("pods");
    expect(lists.pressed("pods")).toEqual(["err", "warn"]);
  });

  it("shows a ★ kind only once loaded for the current namespace", async () => {
    expect(countFor("roles")).toBeNull();
    await dynamic.load("roles");
    expect(countFor("roles")).toEqual({ value: 1, attention: null });
    app.namespaces = ["other"];
    expect(countFor("roles")).toBeNull();
  });

  it("counts nothing with no cluster open: its lists are empty because nobody asked", () => {
    app.activeCluster = null;
    expect((["pods", "deployments", "events"] as const).map(countFor)).toEqual([null, null, null]);
  });

  it("is null for views without a list", () => {
    expect(countFor("logs")).toBeNull();
    expect(countFor("overview")).toBeNull();
  });
});
