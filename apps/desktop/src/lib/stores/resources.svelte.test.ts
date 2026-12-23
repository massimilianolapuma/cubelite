import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(async () => []),
  listEvents: vi.fn(async () => []),
  listPodMetrics: vi.fn(async () => {
    throw new Error("no metrics-server");
  }),
  clusterCapacity: vi.fn(async () => []),
  listServices: vi.fn(),
  listIngresses: vi.fn(async () => []),
  listConfigMaps: vi.fn(async () => []),
  listSecrets: vi.fn(async () => []),
  listHelmReleases: vi.fn(async () => []),
  listNodes: vi.fn(),
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
  listResourceTable: vi.fn(async () => ({ columns: [], rows: [] })),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import {
  clusterCapacity,
  listDeployments,
  listEvents,
  listPodMetrics,
  listNamespaces,
  listNodes,
  listPods,
  listSecrets,
  listServices,
  unwatchResources,
  watchResources,
  type NamespaceInfo,
  type PodInfo,
  type PodMetricsInfo,
  type ServiceInfo,
} from "#lib/tauri.ts";
import { listResourceTable } from "#lib/tauri.ts";
import { listen } from "@tauri-apps/api/event";
import { resources } from "./resources.svelte";
import { dynamic } from "./dynamic.svelte";
import type { View } from "./app.svelte";
import { app } from "./app.svelte";

function pod(name: string, namespace: string): PodInfo {
  return {
    name,
    namespace,
    phase: "Running",
    ready: true,
    restarts: 0,
    ready_containers: 1,
    total_containers: 1,
    node: null,
    pod_ip: null,
    qos_class: null,
    containers: [],
    labels: {},
    creation_timestamp: null,
  };
}

const namespaces: NamespaceInfo[] = ["default", "kube-system", "empty"].map((name) => ({
  name,
  phase: "Active",
}));

beforeEach(() => {
  vi.clearAllMocks();
  resources.clear();
  app.kubeconfigPath = "/home/u/.kube/config";
  app.activeCluster = "prod";
  app.namespaces = null;
  app.view = "overview";
  vi.mocked(listNamespaces).mockResolvedValue(namespaces);
});

describe("podCountsByNamespace", () => {
  it("counts every namespace (0 for empty ones) when viewing all namespaces", async () => {
    vi.mocked(listPods).mockResolvedValue([
      pod("a", "default"),
      pod("b", "default"),
      pod("c", "kube-system"),
    ]);
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 1, empty: 0 });
  });

  it("keeps the all-namespaces snapshot while a namespace filter is active", async () => {
    vi.mocked(listPods).mockResolvedValueOnce([pod("a", "default"), pod("c", "kube-system")]);
    await resources.load();

    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce([pod("a", "default"), pod("new", "default")]);
    await resources.load();
    // "default" is live (2), the others come from the earlier snapshot.
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 1, empty: 0 });
  });

  it("only knows the filtered namespace without an all-namespaces snapshot", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 1 });
  });

  it("keeps every selected namespace live, the others from the snapshot", async () => {
    vi.mocked(listPods).mockResolvedValueOnce([pod("a", "default"), pod("b", "empty"), pod("c", "kube-system")]);
    await resources.load();
    app.namespaces = ["default", "kube-system"];
    resources.pods = [pod("a", "default"), pod("new", "default")];
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 0, empty: 1 });
  });
});

describe("kindCount", () => {
  it("is null until a kind is loaded, then follows the namespace it was loaded for", async () => {
    expect(resources.kindCount("services")).toBeNull();

    vi.mocked(listServices).mockResolvedValue([
      {
        name: "api",
        namespace: "default",
        service_type: "ClusterIP",
        cluster_ip: null,
        external_ips: [],
        ports: [],
        creation_timestamp: null,
      },
    ]);
    await resources.loadKind("services");
    expect(resources.kindCount("services")).toBe(1);

    app.namespaces = ["kube-system"];
    expect(resources.kindCount("services")).toBeNull();
  });

  it("treats nodes as cluster-scoped", async () => {
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.loadKind("nodes");
    app.namespaces = ["default"];
    expect(resources.kindCount("nodes")).toBe(0);
  });

  it("says whether its list was stored: loaded, failed, or overtaken by a later load", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([]);
    expect(await resources.loadKind("nodes")).toBe("loaded");
    vi.mocked(listNodes).mockRejectedValueOnce(new Error("boom"));
    expect(await resources.loadKind("nodes")).toBe("failed");
    let answer!: (list: never[]) => void;
    vi.mocked(listNodes).mockReturnValueOnce(new Promise((res) => (answer = res)));
    const first = resources.loadKind("nodes");
    vi.mocked(listNodes).mockResolvedValueOnce([]);
    expect(await resources.loadKind("nodes")).toBe("loaded");
    answer([]);
    expect(await first).toBe("superseded");
  });

  it("forgets loaded kinds on clear()", async () => {
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.loadKind("nodes");
    resources.clear();
    expect(resources.kindCount("nodes")).toBeNull();
  });
});

describe("loadOverviewExtras", () => {
  const forbidden = new Error(
    'kubernetes client error: ApiError: secrets is forbidden: User "dev" cannot list resource "secrets" (Forbidden)',
  );

  it("loads every kind the overview grid summarizes", async () => {
    vi.mocked(listServices).mockResolvedValue([]);
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.loadOverviewExtras();
    for (const kind of ["services", "ingresses", "configmaps", "secrets", "helm", "nodes"] as const) {
      expect(resources.kindCount(kind)).toBe(0);
    }
    expect(resources.forbiddenKinds.size).toBe(0);
  });

  it("records RBAC denials and keeps the other kinds", async () => {
    vi.mocked(listServices).mockResolvedValue([]);
    vi.mocked(listNodes).mockResolvedValue([]);
    vi.mocked(listSecrets).mockRejectedValueOnce(forbidden);
    await resources.loadOverviewExtras();
    expect([...resources.forbiddenKinds]).toEqual(["secrets"]);
    expect(resources.kindCount("secrets")).toBeNull();
    expect(resources.kindCount("services")).toBe(0);
  });

  it("treats other failures as best-effort, not forbidden", async () => {
    vi.mocked(listServices).mockRejectedValueOnce(new Error("connection reset"));
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.loadOverviewExtras();
    expect(resources.forbiddenKinds.size).toBe(0);
    expect(resources.kindCount("services")).toBeNull();
  });

  it("clears a denial once the kind loads again", async () => {
    vi.mocked(listServices).mockResolvedValue([]);
    vi.mocked(listNodes).mockResolvedValue([]);
    vi.mocked(listSecrets).mockRejectedValueOnce(forbidden);
    await resources.loadOverviewExtras();
    await resources.loadOverviewExtras();
    expect(resources.forbiddenKinds.size).toBe(0);
  });

  it("drops a superseded load", async () => {
    let resolveFirst: (v: never[]) => void = () => {};
    vi.mocked(listServices)
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockResolvedValueOnce([]);
    vi.mocked(listNodes).mockResolvedValue([]);
    const first = resources.loadOverviewExtras();
    resources.clear();
    resolveFirst([]);
    await first;
    expect(resources.kindCount("services")).toBeNull();
  });

  it("runs with the auto-refresh load() while the overview is open", async () => {
    vi.mocked(listPods).mockResolvedValue([]);
    vi.mocked(listServices).mockResolvedValue([]);
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.load();
    await vi.waitFor(() => expect(resources.kindCount("services")).toBe(0));
  });

  it("marks a forbidden kind from loadKind too, and clear() forgets it", async () => {
    vi.mocked(listSecrets).mockRejectedValueOnce(forbidden);
    await resources.loadKind("secrets");
    expect(resources.forbiddenKinds.has("secrets")).toBe(true);
    resources.clear();
    expect(resources.forbiddenKinds.size).toBe(0);
  });
});

describe("generic kinds (resource-kinds phase 2)", () => {
  it("a refresh reloads the open generic list, and clear drops its table", async () => {
    vi.mocked(listPods).mockResolvedValue([]);
    app.view = "roles" as View;
    await resources.load();
    await vi.waitFor(() => expect(dynamic.count("roles")).toBe(0));
    expect(listResourceTable).toHaveBeenCalledWith(
      "/home/u/.kube/config",
      expect.objectContaining({ plural: "roles" }),
      undefined,
      "prod",
    );
    resources.clear();
    expect(dynamic.count("roles")).toBeNull();
  });
});

describe("list load state (#606)", () => {
  it("mainLoaded is false until pods, deployments and events have loaded once", async () => {
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    expect(resources.mainLoaded).toBe(false);
    const pending = resources.load();
    expect(resources.mainLoaded).toBe(false);
    await pending;
    expect(resources.mainLoaded).toBe(true);
  });

  it("mainLoaded stays true during a refresh of the same namespace", async () => {
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    await resources.load();
    const pending = resources.load();
    expect(resources.mainLoaded).toBe(true);
    await pending;
  });

  it("mainLoaded drops when the namespace changes, until that namespace has loaded", async () => {
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    await resources.load();
    app.namespaces = ["default"];
    expect(resources.mainLoaded).toBe(false);
    await resources.load();
    expect(resources.mainLoaded).toBe(true);
    resources.clear();
    expect(resources.mainLoaded).toBe(false);
  });

  it("keeps the error of a failed load while the retry is in flight, and clears it on success", async () => {
    vi.mocked(listPods).mockRejectedValueOnce(new Error("connection reset"));
    expect(await resources.load()).toBe(false);
    expect(resources.error).toBe("connection reset");

    vi.mocked(listPods).mockResolvedValue([]);
    const retry = resources.load();
    expect(resources.error).toBe("connection reset");
    await retry;
    expect(resources.error).toBeNull();
  });

  it("kindLoaded follows the namespace a kind was loaded for", async () => {
    vi.mocked(listServices).mockResolvedValue([]);
    expect(resources.kindLoaded("services")).toBe(false);
    await resources.loadKind("services");
    expect(resources.kindLoaded("services")).toBe(true);
    app.namespaces = ["default"];
    expect(resources.kindLoaded("services")).toBe(false);
  });

  it("kindError belongs to the kind that failed", async () => {
    vi.mocked(listServices).mockRejectedValueOnce(new Error("boom"));
    await resources.loadKind("services");
    expect(resources.kindError("services")).toBe("boom");
    expect(resources.kindError("secrets")).toBeNull();
  });

  it("keeps a kind's error while it reloads, and drops it when the reload succeeds", async () => {
    vi.mocked(listServices).mockRejectedValueOnce(new Error("boom"));
    await resources.loadKind("services");
    vi.mocked(listServices).mockResolvedValue([]);
    const retry = resources.loadKind("services");
    expect(resources.kindError("services")).toBe("boom");
    await retry;
    expect(resources.kindError("services")).toBeNull();
  });
});

describe("each main list reports its own failure (#606)", () => {
  const refused = (what: string) => new Error(`${what} is forbidden: User "dev" cannot list`);

  beforeEach(() => {
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    vi.mocked(listDeployments).mockResolvedValue([]);
    vi.mocked(listEvents).mockResolvedValue([]);
  });

  it("a failed events load is an error of the events list only", async () => {
    vi.mocked(listEvents).mockRejectedValueOnce(refused("events"));
    expect(await resources.load()).toBe(true);
    expect(resources.listError("events")).toContain("events is forbidden");
    expect(resources.listError("pods")).toBeNull();
    expect(resources.pods).toHaveLength(1);
    expect(resources.mainLoaded).toBe(true);
  });

  it("a failed deployments load in one namespace does not fail pods", async () => {
    app.namespaces = ["default"];
    vi.mocked(listDeployments).mockRejectedValueOnce(refused("deployments.apps"));
    expect(await resources.load()).toBe(true);
    expect(resources.listError("deployments")).toContain("deployments.apps is forbidden");
    expect(resources.listError("pods")).toBeNull();
    expect(resources.pods).toHaveLength(1);
  });

  it("deployments refused in every namespace is a failed list, not an empty one", async () => {
    vi.mocked(listDeployments).mockRejectedValue(refused("deployments.apps"));
    expect(await resources.load()).toBe(true);
    expect(resources.listError("deployments")).toContain("deployments.apps is forbidden");
  });

  it("deployments refused in some namespaces keeps the rows of the others", async () => {
    vi.mocked(listDeployments).mockRejectedValueOnce(refused("deployments.apps"));
    expect(await resources.load()).toBe(true);
    expect(resources.listError("deployments")).toBeNull();
  });

  it("a failed pods load fails the load but keeps what the other lists answered", async () => {
    vi.mocked(listPods).mockRejectedValueOnce(new Error("connection reset"));
    vi.mocked(listEvents).mockResolvedValueOnce([
      { event_type: "Normal", reason: "x", object: "Pod/a", message: null, namespace: "default", count: 1, last_timestamp: null },
    ]);
    expect(await resources.load()).toBe(false);
    expect(resources.error).toBe("connection reset");
    expect(resources.listError("pods")).toBe("connection reset");
    expect(resources.listError("events")).toBeNull();
    expect(resources.events).toHaveLength(1);
  });

  it("an error belongs to the namespace it was loaded for", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockRejectedValueOnce(refused("pods"));
    await resources.load();
    expect(resources.listError("pods")).toContain("forbidden");
    app.namespaces = ["kube-system"];
    expect(resources.listError("pods")).toBeNull();
    expect(resources.mainLoaded).toBe(false);
  });

  it("a kind's error belongs to the namespace it was loaded for; nodes are cluster-scoped", async () => {
    app.namespaces = ["default"];
    vi.mocked(listServices).mockRejectedValueOnce(refused("services"));
    vi.mocked(listNodes).mockRejectedValueOnce(refused("nodes"));
    await resources.loadKind("services");
    expect(resources.kindError("services")).toContain("forbidden");
    app.namespaces = ["kube-system"];
    expect(resources.kindError("services")).toBeNull();
    await resources.loadKind("nodes");
    app.namespaces = ["default"];
    expect(resources.kindError("nodes")).toContain("forbidden");
  });

  it("an overview batch that answers after a namespace change does not replace the new namespace's kinds", async () => {
    let answer: (rows: never[]) => void = () => {};
    vi.mocked(listServices).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const batch = resources.loadOverviewExtras();
    app.namespaces = ["default"];
    vi.mocked(listServices).mockResolvedValueOnce([]);
    await resources.loadKind("services");
    expect(resources.kindLoaded("services")).toBe(true);
    answer([]);
    await batch;
    expect(resources.kindLoaded("services")).toBe(true);
  });
});

describe("metrics", () => {
  const usage = { name: "a", namespace: "default", cpu_millis: 120, memory_bytes: 1024, containers: [] };

  async function loadAndSettle() {
    vi.mocked(listPods).mockResolvedValue([pod("a", "default")]);
    await resources.load();
    await vi.waitFor(() => expect(resources.metricsKnown).toBe(true));
  }

  it("keeps the pod metrics when node capacity is refused (a user who may not list nodes)", async () => {
    vi.mocked(listPodMetrics).mockResolvedValueOnce([usage]);
    vi.mocked(clusterCapacity).mockRejectedValueOnce(new Error("nodes is forbidden"));
    await loadAndSettle();
    expect(resources.metricsFor("default", "a")).toEqual(usage);
    expect(resources.podMetricsAvailable).toBe(true);
    // Node figures need both: they stay unavailable.
    expect(resources.metricsAvailable).toBe(false);
    expect(resources.nodes).toEqual([]);
  });

  it("has neither when metrics-server does not answer for pods", async () => {
    vi.mocked(listPodMetrics).mockRejectedValueOnce(new Error("no metrics-server"));
    vi.mocked(clusterCapacity).mockResolvedValueOnce([
      { name: "n1", cpu_used_millis: 1, cpu_allocatable_millis: 2, memory_used_bytes: 1, memory_allocatable_bytes: 2 },
    ]);
    await loadAndSettle();
    expect(resources.metricsFor("default", "a")).toBeNull();
    expect(resources.podMetricsAvailable).toBe(false);
    expect(resources.metricsAvailable).toBe(false);
  });

  it("has both when both answer, and forgets them on clear", async () => {
    vi.mocked(listPodMetrics).mockResolvedValueOnce([usage]);
    await loadAndSettle();
    expect(resources.podMetricsAvailable).toBe(true);
    expect(resources.metricsAvailable).toBe(true);
    resources.clear();
    expect(resources.podMetricsAvailable).toBe(false);
  });
});

describe("a start of the watches overtaken by a stop (#693)", () => {
  /** Watches the backend holds: started and not stopped yet. */
  let live: Set<string>;
  let seq = 0;

  function hold<T>(): { promise: Promise<T>; release: (value: T) => void } {
    let release!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  beforeEach(async () => {
    live = new Set();
    vi.mocked(watchResources).mockImplementation(async (_kc, kind) => {
      const id = `${kind}/${++seq}`;
      live.add(id);
      return id;
    });
    vi.mocked(unwatchResources).mockImplementation(async (id) => {
      live.delete(id);
    });
    await resources.stopWatching();
  });

  it("two starts overlapping while the first stops the old watches, then a stop: no watch is left", async () => {
    await resources.startWatching();
    const unwatch = hold<void>();
    vi.mocked(unwatchResources).mockImplementationOnce(async (id) => {
      await unwatch.promise;
      live.delete(id);
    });

    const first = resources.startWatching();
    const second = resources.startWatching();
    unwatch.release();
    await Promise.all([first, second]);
    await resources.stopWatching();

    expect([...live]).toEqual([]);
  });

  it("a stop while the event listeners register: they are removed and no watch opens", async () => {
    const registered = hold<void>();
    const unlisten = vi.fn();
    vi.mocked(listen).mockImplementation(async () => {
      await registered.promise;
      return unlisten;
    });

    const start = resources.startWatching();
    await resources.stopWatching();
    registered.release();
    await start;

    expect(unlisten).toHaveBeenCalledTimes(2);
    expect(watchResources).not.toHaveBeenCalled();
    vi.mocked(listen).mockImplementation(async () => () => {});
  });
});

describe("watch events reload the lists, at least once a second (#765)", () => {
  /** The listeners the store registered, by event name. */
  let handlers: Map<string, () => void>;

  function emit(): void {
    const handler = handlers.get("resource-updated");
    if (!handler) throw new Error("no listener for resource-updated");
    handler();
  }

  /** One watch event every 100 ms, `count` times; time ends `count * 100` ms later. */
  async function stream(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      emit();
      await vi.advanceTimersByTimeAsync(100);
    }
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    handlers = new Map();
    vi.mocked(listen).mockImplementation(async (name, handler) => {
      handlers.set(name, () => void handler({ event: name, id: 0, payload: null }));
      return () => {
        handlers.delete(name);
      };
    });
    vi.mocked(watchResources).mockResolvedValue("w");
    vi.mocked(unwatchResources).mockResolvedValue(undefined);
    vi.mocked(listPods).mockResolvedValue([]);
    await resources.startWatching();
  });

  afterEach(async () => {
    await resources.stopWatching();
    vi.useRealTimers();
    vi.mocked(listen).mockImplementation(async () => () => {});
  });

  it("a single event reloads 300 ms after it", async () => {
    emit();
    await vi.advanceTimersByTimeAsync(299);
    expect(listPods).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(listPods).toHaveBeenCalledTimes(1);
  });

  it("events every 100 ms without pause reload 1 s after the first, and every second while they last", async () => {
    await stream(9);
    expect(listPods).not.toHaveBeenCalled();
    await stream(1);
    expect(listPods).toHaveBeenCalledTimes(1);
    await stream(20);
    expect(listPods).toHaveBeenCalledTimes(3);
  });

  it("a reload still running is not overtaken by the next: the next runs once it is done", async () => {
    let release!: () => void;
    vi.mocked(listPods)
      .mockImplementationOnce(
        () => new Promise<PodInfo[]>((resolve) => (release = () => resolve([pod("a", "default")]))),
      )
      // The second reload stays unanswered: what the list shows is the first one's.
      .mockImplementationOnce(() => new Promise<PodInfo[]>(() => {}));
    await stream(10);
    expect(listPods).toHaveBeenCalledTimes(1);
    // Another second of events: the wait is over, but the first reload has not answered.
    await stream(10);
    expect(listPods).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    // The first reload is not dropped for a later one, and the waiting one runs.
    expect(resources.pods).toHaveLength(1);
    expect(listPods).toHaveBeenCalledTimes(2);
  });

  it("stopping the watches drops a pending reload, its deadline included", async () => {
    await stream(5);
    await resources.stopWatching();
    await vi.advanceTimersByTimeAsync(2000);
    expect(listPods).not.toHaveBeenCalled();

    // Watches of the next cluster or namespace: their first event waits its own 300 ms.
    await resources.startWatching();
    emit();
    await vi.advanceTimersByTimeAsync(299);
    expect(listPods).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(listPods).toHaveBeenCalledTimes(1);
  });

  it("a restart of the watches drops the deadline of the old ones", async () => {
    // The old wait would end at 1000 ms; the restart comes at 900 ms.
    await stream(9);
    await resources.startWatching();
    emit();
    await vi.advanceTimersByTimeAsync(299);
    expect(listPods).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(listPods).toHaveBeenCalledTimes(1);
  });

  it("stopping the watches while a reload runs: the one waiting behind it does not run", async () => {
    let release!: () => void;
    vi.mocked(listPods).mockImplementationOnce(
      () => new Promise<PodInfo[]>((resolve) => (release = () => resolve([]))),
    );
    await stream(20);
    expect(listPods).toHaveBeenCalledTimes(1);

    await resources.stopWatching();
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(listPods).toHaveBeenCalledTimes(1);
  });

  it("a reload of the old watches answering late does not let the new watches' reloads overlap", async () => {
    let releaseOld!: () => void;
    vi.mocked(listPods)
      .mockImplementationOnce(() => new Promise<PodInfo[]>((resolve) => (releaseOld = () => resolve([]))))
      .mockImplementationOnce(() => new Promise<PodInfo[]>(() => {}));
    await stream(10);
    expect(listPods).toHaveBeenCalledTimes(1);

    await resources.startWatching();
    emit();
    await vi.advanceTimersByTimeAsync(300);
    expect(listPods).toHaveBeenCalledTimes(2);

    releaseOld();
    await stream(20);
    // The new watches' reload is still running: the one due waits for it.
    expect(listPods).toHaveBeenCalledTimes(2);
  });

  it("a reload stalled for 10 s is overtaken; its late answer starts nothing", async () => {
    let releaseStalled!: () => void;
    let releaseNext!: () => void;
    vi.mocked(listPods)
      .mockResolvedValue([pod("new", "default")])
      .mockImplementationOnce(
        () => new Promise<PodInfo[]>((resolve) => (releaseStalled = () => resolve([pod("old", "default")]))),
      )
      .mockImplementationOnce(
        () => new Promise<PodInfo[]>((resolve) => (releaseNext = () => resolve([pod("new", "default")]))),
      );
    // First reload at 1 s; it does not answer.
    await stream(10);
    expect(listPods).toHaveBeenCalledTimes(1);
    // Events go on: up to 10 s after it started, nothing overtakes it.
    await stream(99);
    expect(listPods).toHaveBeenCalledTimes(1);
    // Once the bound has passed, the reload due runs.
    await stream(1);
    expect(listPods).toHaveBeenCalledTimes(2);

    // The stalled one answers late, while the second still runs: its answer is
    // dropped, and the second keeps the next reloads waiting.
    releaseStalled();
    await stream(20);
    expect(resources.pods).toEqual([]);
    expect(listPods).toHaveBeenCalledTimes(2);

    // The second answers: what it read shows, and the reload due behind it runs once.
    releaseNext();
    await vi.advanceTimersByTimeAsync(0);
    expect(resources.pods.map((p) => p.name)).toEqual(["new"]);
    expect(listPods).toHaveBeenCalledTimes(3);

    // Quiet, then one event: it reloads 300 ms later, as always.
    await vi.advanceTimersByTimeAsync(2000);
    const before = vi.mocked(listPods).mock.calls.length;
    emit();
    await vi.advanceTimersByTimeAsync(299);
    expect(listPods).toHaveBeenCalledTimes(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(listPods).toHaveBeenCalledTimes(before + 1);
  });

  it("clearing the lists drops a pending reload", async () => {
    await stream(5);
    resources.clear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(listPods).not.toHaveBeenCalled();
  });
});

describe("several namespaces, while a command takes one (#704)", () => {
  it("are never asked for as all: the lists fail instead, and nothing is watched", async () => {
    app.namespaces = ["default", "kube-system"];
    expect(await resources.load()).toBe(false);
    for (const list of ["pods", "deployments", "events"] as const) {
      expect(resources.listError(list)).toMatch(/2 namespaces/);
    }
    expect(resources.loading).toBe(false);
    expect(await resources.loadKind("services")).toBe("failed");
    expect(resources.kindError("services")).toMatch(/2 namespaces/);
    await resources.loadOverviewExtras();
    await resources.startWatching();
    await resources.stopWatching();
    for (const command of [listPods, listDeployments, listEvents, listServices, listSecrets, watchResources]) {
      expect(command).not.toHaveBeenCalled();
    }
  });

  it("still list what belongs to no namespace", async () => {
    app.namespaces = ["default", "kube-system"];
    vi.mocked(listNodes).mockResolvedValue([]);
    expect(await resources.loadKind("nodes")).toBe("loaded");
    expect(resources.kindCount("nodes")).toBe(0);
  });
});

describe("an answer for a selection or a cluster that is no longer shown is dropped (#704)", () => {
  function held<T>() {
    let answer!: (value: T) => void;
    const promise = new Promise<T>((resolve) => (answer = resolve));
    return { promise, answer };
  }
  const usage = (name: string, namespace: string) => ({ name, namespace, cpu_millis: 1, memory_bytes: 1 }) as PodMetricsInfo;
  const service = (name: string, namespace: string) => ({ name, namespace }) as ServiceInfo;
  const otherSelection = () => (app.namespaces = ["kube-system"]);
  const otherCluster = () => (app.activeCluster = "staging");

  beforeEach(() => {
    app.view = "pods";
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValue([]);
  });
  // A held answer nobody asked for would be the next test's.
  afterEach(() => vi.mocked(listPodMetrics).mockReset().mockRejectedValue(new Error("no metrics-server")));

  it("the main lists: nothing is stored, though no newer load runs", async () => {
    const pods = held<PodInfo[]>();
    vi.mocked(listPods).mockReturnValueOnce(pods.promise);
    const load = resources.load();
    otherSelection();
    pods.answer([pod("a", "default")]);
    expect(await load).toBe(true);
    expect(resources.pods).toEqual([]);
    expect(resources.mainLoaded).toBe(false);
    expect(resources.loading).toBe(false);
  });

  it.each([
    ["selection", otherSelection],
    ["cluster", otherCluster],
  ])("the usage of the pods, after another %s", async (_what, change) => {
    const metrics = held<PodMetricsInfo[]>();
    vi.mocked(listPodMetrics).mockReturnValueOnce(metrics.promise);
    await resources.load();
    change();
    metrics.answer([usage("a", "default")]);
    await new Promise((r) => setTimeout(r));
    expect(resources.metricsFor("default", "a")).toBeNull();
    expect(resources.metricsKnown).toBe(false);
  });

  it.each([
    ["selection", otherSelection],
    ["cluster", otherCluster],
  ])("a kind loaded on demand, after another %s", async (_what, change) => {
    const services = held<ServiceInfo[]>();
    vi.mocked(listServices).mockReturnValueOnce(services.promise);
    const load = resources.loadKind("services");
    change();
    services.answer([service("web", "default")]);
    expect(await load).toBe("superseded");
    expect(resources.services).toEqual([]);
    expect(resources.loadedKinds.services).toBeUndefined();
    expect(resources.extraLoading).toBe(false);
  });

  it("a kind's failure too", async () => {
    let refuse!: (reason: unknown) => void;
    vi.mocked(listServices).mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    const load = resources.loadKind("services");
    otherSelection();
    refuse(new Error("services is forbidden"));
    expect(await load).toBe("superseded");
    expect(resources.forbiddenKinds.size).toBe(0);
    expect(resources.extraError).toBeNull();
  });

  it("not the nodes, which belong to no namespace, unless the cluster is another", async () => {
    const first = held<never[]>();
    vi.mocked(listNodes).mockReturnValueOnce(first.promise);
    const load = resources.loadKind("nodes");
    otherSelection();
    first.answer([]);
    expect(await load).toBe("loaded");

    const second = held<never[]>();
    vi.mocked(listNodes).mockReturnValueOnce(second.promise);
    const late = resources.loadKind("nodes");
    otherCluster();
    second.answer([]);
    expect(await late).toBe("superseded");
  });

  it.each([
    ["selection", otherSelection],
    ["cluster", otherCluster],
  ])("the Overview's batch, after another %s", async (_what, change) => {
    const services = held<ServiceInfo[]>();
    vi.mocked(listServices).mockReturnValueOnce(services.promise);
    vi.mocked(listNodes).mockResolvedValue([]);
    const load = resources.loadOverviewExtras();
    change();
    services.answer([service("web", "default")]);
    await load;
    expect(resources.services).toEqual([]);
    expect(resources.loadedKinds).toEqual({});
  });
});
