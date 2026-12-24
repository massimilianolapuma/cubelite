import { describe, it, expect, afterEach, beforeEach, vi, type Mock } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(async () => ({ items: [], failed: [] })),
  listEvents: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => {
    throw new Error("no metrics-server");
  }),
  clusterCapacity: vi.fn(async () => []),
  listServices: vi.fn(async () => ({ items: [], failed: [] })),
  listIngresses: vi.fn(async () => ({ items: [], failed: [] })),
  listConfigMaps: vi.fn(async () => ({ items: [], failed: [] })),
  listSecrets: vi.fn(async () => ({ items: [], failed: [] })),
  listHelmReleases: vi.fn(async () => ({ items: [], failed: [] })),
  listNodes: vi.fn(),
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
  listResourceTable: vi.fn(async () => ({ columns: [], failed: [], items: [] })),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import {
  clusterCapacity,
  listDeployments,
  listConfigMaps,
  listEvents,
  listHelmReleases,
  listIngresses,
  listPodMetrics,
  listNamespaces,
  listNodes,
  listPods,
  listSecrets,
  listServices,
  unwatchResources,
  watchResources,
  type DeploymentInfo,
  type NamespaceInfo,
  type PodInfo,
  type PodMetricsInfo,
  type ScopedList,
  type ServiceInfo,
} from "#lib/tauri.ts";
import { listResourceTable } from "#lib/tauri.ts";
import { listen } from "@tauri-apps/api/event";
import { resources } from "./resources.svelte";
import { dynamic } from "./dynamic.svelte";
import type { View } from "./app.svelte";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";
import { scoped } from "./scoped-mock";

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
    has_controller: true,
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
    vi.mocked(listPods).mockResolvedValue(scoped([
      pod("a", "default"),
      pod("b", "default"),
      pod("c", "kube-system"),
    ]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 1, empty: 0 });
  });

  it("keeps the all-namespaces snapshot while a namespace filter is active", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("c", "kube-system")]));
    await resources.load();

    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("new", "default")]));
    await resources.load();
    // "default" is live (2), the others come from the earlier snapshot.
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 1, empty: 0 });
  });

  it("only knows the filtered namespace without an all-namespaces snapshot", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 1 });
  });

  it("keeps every selected namespace live, the others from the snapshot", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("b", "empty"), pod("c", "kube-system")]));
    await resources.load();
    app.namespaces = ["default", "kube-system"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("new", "default")]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 2, "kube-system": 0, empty: 1 });
  });

  it("a namespace created after the last look at all has no number, not a zero (#704)", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    app.namespaces = ["default"];
    vi.mocked(listNamespaces).mockResolvedValue([...namespaces, { name: "fresh", phase: "Active" }]);
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 1, "kube-system": 0, empty: 0 });
  });

  it("back to all namespaces, the others keep their number until the load answers (#704)", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("c", "kube-system")]));
    await resources.load();
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    app.namespaces = null;
    expect(resources.podCountsByNamespace).toEqual({ default: 1, "kube-system": 1, empty: 0 });
  });

  it("without a look at all, going back to them counts nothing yet (#704)", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    app.namespaces = null;
    expect(resources.podCountsByNamespace).toEqual({});
    expect(resources.allPodCount).toBeNull();
  });

  it("counts a namespace called constructor as any other (#704)", async () => {
    vi.mocked(listNamespaces).mockResolvedValue([...namespaces, { name: "constructor", phase: "Active" }]);
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.podCountsByNamespace["constructor"]).toBe(0);
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "constructor"), pod("b", "constructor")]));
    await resources.load();
    expect(resources.podCountsByNamespace["constructor"]).toBe(2);
    resources.clear();
    expect(resources.podCountsByNamespace["constructor"]).toBeUndefined();
  });

  it("the count of all is the sum of the namespaces listed, the live ones too (#704)", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("c", "kube-system")]));
    await resources.load();
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped(["a", "b", "c", "d", "e"].map((n) => pod(n, "default"))));
    await resources.load();
    expect(resources.allPodCount).toBe(6);
    // One that left the cluster is in no row: nor in the sum.
    vi.mocked(listNamespaces).mockResolvedValue(namespaces.filter((ns) => ns.name !== "kube-system"));
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.allPodCount).toBe(1);
    // One that nobody counted: no sum, it would be short of its pods.
    vi.mocked(listNamespaces).mockResolvedValue([...namespaces, { name: "fresh", phase: "Active" }]);
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.allPodCount).toBeNull();
    // Selected, it is counted.
    app.namespaces = ["fresh"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("x", "fresh")]));
    await resources.load();
    expect(resources.allPodCount).toBe(3);
  });

  it("without the namespace list, no count of all while a selected one is not counted (#704)", async () => {
    vi.mocked(listNamespaces).mockRejectedValue("namespaces is forbidden");
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.allPodCount).toBe(1);
    app.namespaces = ["typed"];
    expect(resources.allPodCount).toBeNull();
  });

  it("the count of all is the one of the last look at all (#704)", async () => {
    expect(resources.allPodCount).toBeNull();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("c", "kube-system")]));
    await resources.load();
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    expect(resources.allPodCount).toBe(2);
  });
});

describe("kindCount", () => {
  it("is null until a kind is loaded, then follows the namespace it was loaded for", async () => {
    expect(resources.kindCount("services")).toBeNull();

    vi.mocked(listServices).mockResolvedValue(scoped([
      {
        name: "api",
        namespace: "default",
        service_type: "ClusterIP",
        cluster_ip: null,
        external_ips: [],
        ports: [],
        creation_timestamp: null,
      },
    ]));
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
    vi.mocked(listServices).mockResolvedValue(scoped([]));
    vi.mocked(listNodes).mockResolvedValue([]);
    await resources.loadOverviewExtras();
    for (const kind of ["services", "ingresses", "configmaps", "secrets", "helm", "nodes"] as const) {
      expect(resources.kindCount(kind)).toBe(0);
    }
    expect(resources.forbiddenKinds.size).toBe(0);
  });

  it("records RBAC denials and keeps the other kinds", async () => {
    vi.mocked(listServices).mockResolvedValue(scoped([]));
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
    vi.mocked(listServices).mockResolvedValue(scoped([]));
    vi.mocked(listNodes).mockResolvedValue([]);
    vi.mocked(listSecrets).mockRejectedValueOnce(forbidden);
    await resources.loadOverviewExtras();
    await resources.loadOverviewExtras();
    expect(resources.forbiddenKinds.size).toBe(0);
  });

  it("drops a superseded load", async () => {
    let resolveFirst: (v: ScopedList<ServiceInfo>) => void = () => {};
    vi.mocked(listServices)
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockResolvedValueOnce(scoped([]));
    vi.mocked(listNodes).mockResolvedValue([]);
    const first = resources.loadOverviewExtras();
    resources.clear();
    resolveFirst(scoped([]));
    await first;
    expect(resources.kindCount("services")).toBeNull();
  });

  it("runs with the auto-refresh load() while the overview is open", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listServices).mockResolvedValue(scoped([]));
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
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    app.view = "roles" as View;
    await resources.load();
    await vi.waitFor(() => expect(dynamic.count("roles")).toBe(0));
    expect(listResourceTable).toHaveBeenCalledWith(
      "/home/u/.kube/config",
      expect.objectContaining({ plural: "roles" }),
      null,
      "prod",
    );
    resources.clear();
    expect(dynamic.count("roles")).toBeNull();
  });
});

describe("list load state (#606)", () => {
  it("mainLoaded is false until pods, deployments and events have loaded once", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
    expect(resources.mainLoaded).toBe(false);
    const pending = resources.load();
    expect(resources.mainLoaded).toBe(false);
    await pending;
    expect(resources.mainLoaded).toBe(true);
  });

  it("mainLoaded stays true during a refresh of the same namespace", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
    await resources.load();
    const pending = resources.load();
    expect(resources.mainLoaded).toBe(true);
    await pending;
  });

  it("mainLoaded drops when the namespace changes, until that namespace has loaded", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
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

    vi.mocked(listPods).mockResolvedValue(scoped([]));
    const retry = resources.load();
    expect(resources.error).toBe("connection reset");
    await retry;
    expect(resources.error).toBeNull();
  });

  it("kindLoaded follows the namespace a kind was loaded for", async () => {
    vi.mocked(listServices).mockResolvedValue(scoped([]));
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
    vi.mocked(listServices).mockResolvedValue(scoped([]));
    const retry = resources.loadKind("services");
    expect(resources.kindError("services")).toBe("boom");
    await retry;
    expect(resources.kindError("services")).toBeNull();
  });
});

describe("each main list reports its own failure (#606)", () => {
  const refused = (what: string) => new Error(`${what} is forbidden: User "dev" cannot list`);

  beforeEach(() => {
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(listEvents).mockResolvedValue(scoped([]));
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
    vi.mocked(listEvents).mockResolvedValueOnce(scoped([
      { event_type: "Normal", reason: "x", object: "Pod/a", message: null, namespace: "default", count: 1, last_timestamp: null },
    ]));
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
    let answer: (rows: ScopedList<ServiceInfo>) => void = () => {};
    vi.mocked(listServices).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const batch = resources.loadOverviewExtras();
    app.namespaces = ["default"];
    vi.mocked(listServices).mockResolvedValueOnce(scoped([]));
    await resources.loadKind("services");
    expect(resources.kindLoaded("services")).toBe(true);
    answer(scoped([]));
    await batch;
    expect(resources.kindLoaded("services")).toBe(true);
  });
});

describe("metrics", () => {
  const usage = { name: "a", namespace: "default", cpu_millis: 120, memory_bytes: 1024, containers: [] };

  async function loadAndSettle() {
    vi.mocked(listPods).mockResolvedValue(scoped([pod("a", "default")]));
    await resources.load();
    await vi.waitFor(() => expect(resources.metricsKnown).toBe(true));
  }

  it("keeps the pod metrics when node capacity is refused (a user who may not list nodes)", async () => {
    vi.mocked(listPodMetrics).mockResolvedValueOnce(scoped([usage]));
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
    vi.mocked(listPodMetrics).mockResolvedValueOnce(scoped([usage]));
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
    vi.mocked(listPods).mockResolvedValue(scoped([]));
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
        () => new Promise<ScopedList<PodInfo>>((resolve) => (release = () => resolve(scoped([pod("a", "default")])))),
      )
      // The second reload stays unanswered: what the list shows is the first one's.
      .mockImplementationOnce(() => new Promise<ScopedList<PodInfo>>(() => {}));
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
      () => new Promise<ScopedList<PodInfo>>((resolve) => (release = () => resolve(scoped([])))),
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
      .mockImplementationOnce(() => new Promise<ScopedList<PodInfo>>((resolve) => (releaseOld = () => resolve(scoped([])))))
      .mockImplementationOnce(() => new Promise<ScopedList<PodInfo>>(() => {}));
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

  it("a reload stalled for 35 s is overtaken; its late answer starts nothing", async () => {
    let releaseStalled!: () => void;
    let releaseNext!: () => void;
    vi.mocked(listPods)
      .mockResolvedValue(scoped([pod("new", "default")]))
      .mockImplementationOnce(
        () => new Promise<ScopedList<PodInfo>>((resolve) => (releaseStalled = () => resolve(scoped([pod("old", "default")])))),
      )
      .mockImplementationOnce(
        () => new Promise<ScopedList<PodInfo>>((resolve) => (releaseNext = () => resolve(scoped([pod("new", "default")])))),
      );
    // First reload at 1 s; it does not answer.
    await stream(10);
    expect(listPods).toHaveBeenCalledTimes(1);
    // Events go on: up to 35 s after it started, nothing overtakes it.
    await stream(349);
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

  it("a living cluster that takes 25 s to answer shows its lists, however many events come (#796)", async () => {
    vi.mocked(listPods).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(scoped([pod("a", "default")])), 25_000)),
    );
    await stream(300);
    expect(resources.pods).toHaveLength(1);
    expect(listPods).toHaveBeenCalledTimes(2);
  });

  it("the timed refresh does not overtake a reload still running, nor wait for a load of what was cleared (#796)", async () => {
    settings.refreshInterval.value = 10;
    resources.startAutoRefresh();
    try {
      vi.mocked(listPods).mockImplementation(() => new Promise(() => {}));
      emit();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listPods).toHaveBeenCalledTimes(1);
      resources.clear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listPods).toHaveBeenCalledTimes(2);
    } finally {
      resources.stopAutoRefresh();
      settings.refreshInterval.value = 0;
    }
  });

  it("the late answer of an overtaken load does not let the refresh overtake the one still running (#796)", async () => {
    settings.refreshInterval.value = 10;
    resources.startAutoRefresh();
    try {
      let releaseFirst!: () => void;
      vi.mocked(listPods)
        .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = () => resolve(scoped([])))))
        .mockImplementation(() => new Promise(() => {}));
      void resources.load();
      void resources.load();
      releaseFirst();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(listPods).toHaveBeenCalledTimes(2);
    } finally {
      resources.stopAutoRefresh();
      settings.refreshInterval.value = 0;
    }
  });

  it("clearing the lists drops a pending reload", async () => {
    await stream(5);
    resources.clear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(listPods).not.toHaveBeenCalled();
  });
});

describe("several namespaces (#704)", () => {
  const SET = ["default", "payments"];
  const refused = (namespace: string) => ({ namespace, message: `pods is forbidden in ${namespace}`, forbidden: true });
  const failed = (namespace: string, message = "connection reset") => ({ namespace, message, forbidden: false });
  const deployment = (name: string, namespace: string) => ({ name, namespace }) as DeploymentInfo;
  const service = (name: string, namespace: string) => ({ name, namespace }) as ServiceInfo;
  const MAIN = ["pods", "deployments", "events"] as const;

  beforeEach(() => {
    app.view = "pods";
    app.namespaces = SET;
    for (const list of [listPods, listDeployments, listEvents, listServices, listSecrets, listIngresses, listConfigMaps, listHelmReleases]) {
      (vi.mocked(list) as Mock).mockReset().mockResolvedValue(scoped([]));
    }
    vi.mocked(listNodes).mockReset().mockResolvedValue([]);
    vi.mocked(listNamespaces).mockResolvedValue([{ name: "default", phase: "Active" }, { name: "payments", phase: "Active" }]);
  });

  it("each list asks for the set, in one command", async () => {
    vi.mocked(listPodMetrics).mockClear();
    expect(await resources.load()).toBe(true);
    for (const list of [listPods, listDeployments, listEvents]) {
      expect(vi.mocked(list).mock.calls.map((c) => c[1])).toEqual([SET]);
    }
    expect(listPodMetrics).toHaveBeenLastCalledWith(expect.anything(), SET, "prod");
    await resources.loadKind("services");
    expect(vi.mocked(listServices).mock.calls.map((c) => c[1])).toEqual([SET]);
    vi.mocked(watchResources).mockClear().mockResolvedValue("w");
    await resources.startWatching();
    expect(vi.mocked(watchResources).mock.calls.map(([, kind, ns]) => [kind, ns])).toEqual([["pod", SET], ["deployment", SET]]);
    await resources.stopWatching();
  });

  it("some refused: the rows of the others, who is missing, and no failure", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")], [refused("payments")]));
    expect(await resources.load()).toBe(true);
    expect(resources.pods.map((p) => p.name)).toEqual(["a"]);
    expect(resources.listMissing("pods")).toEqual([refused("payments")]);
    expect([resources.listError("pods"), resources.listRefused("pods")]).toEqual([null, false]);
    // Its own list only.
    expect(resources.listMissing("events")).toEqual([]);
    // Not counted is not zero.
    expect(resources.podCountsByNamespace).toMatchObject({ default: 1 });
    expect(resources.podCountsByNamespace).not.toHaveProperty("payments");
    // Another selection's gaps are not this one's.
    app.namespaces = ["default"];
    expect(resources.listMissing("pods")).toEqual([]);
  });

  it("a namespace that stops answering takes its rows with it: the line above the list says they are not shown", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("b", "payments")]));
    await resources.load();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")], [failed("payments")]));
    expect(await resources.load()).toBe(true);
    expect(resources.pods.map((p) => p.name)).toEqual(["a"]);
  });

  it("a list covers the namespaces that answered: only there is an object not listed gone", async () => {
    expect(resources.listCovers("pods", "default")).toBe(false);
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [failed("payments")]));
    await resources.load();
    expect(resources.listCovers("pods", "default")).toBe(true);
    expect(resources.listCovers("pods", "payments")).toBe(false);
  });

  it("all refused: a refused list, and the cluster answered", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], SET.map(refused)));
    expect(await resources.load()).toBe(true);
    expect(resources.error).toBeNull();
    expect(resources.listFailure("pods")).toMatchObject({ forbidden: true });
    expect(resources.listMissing("pods")).toEqual([]);
  });

  it("one refused and one lost: the error, and still an answer of the cluster", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [refused("default"), failed("payments")]));
    expect(await resources.load()).toBe(true);
    expect(resources.error).toBeNull();
    expect(resources.listFailure("pods")).toMatchObject({ message: "connection reset", forbidden: false });
  });

  it.each([
    ["several namespaces", SET],
    ["one namespace", ["default"]],
  ])("a dead cluster with %s selected is not answering, though the command resolved", async (_what, selection) => {
    app.namespaces = selection;
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], selection.map((ns) => failed(ns))));
    vi.mocked(listNamespaces).mockRejectedValueOnce(new Error("connection reset"));
    expect(await resources.load()).toBe(false);
    expect(resources.error).toBe("connection reset");
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], selection.map((ns) => failed(ns))));
    expect(await resources.load()).toBe(false);
  });

  it("one namespace that fails keeps the rows of the last good load, under the error", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [failed("default")]));
    await resources.load();
    expect(resources.listError("pods")).toBe("connection reset");
    expect(resources.pods).toHaveLength(1);
    expect(resources.listMissing("pods")).toEqual([]);
  });

  it("one namespace chosen among all, which then fails: its rows, not everyone's", async () => {
    app.namespaces = null;
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default"), pod("b", "payments")]));
    await resources.load();
    app.namespaces = ["payments"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [failed("payments")]));
    await resources.load();
    expect(resources.pods.map((p) => p.name)).toEqual(["b"]);
    expect(resources.listUncounted("pods")).toBe(false);
  });

  it("all of them after one, and that fails: not the one's rows as if they were all", async () => {
    app.namespaces = ["default"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "default")]));
    await resources.load();
    app.namespaces = null;
    vi.mocked(listPods).mockRejectedValueOnce(new Error("timeout"));
    await resources.load();
    expect(resources.pods).toEqual([]);
    expect(resources.listUncounted("pods")).toBe(true);
  });

  it("a list that failed everywhere, for mixed reasons, is not counted", async () => {
    vi.mocked(listDeployments).mockResolvedValueOnce(scoped([], [refused("default"), failed("payments")]));
    await resources.load();
    expect(resources.listRefused("deployments")).toBe(false);
    expect(resources.listUncounted("deployments")).toBe(true);
    expect(resources.listUncounted("pods")).toBe(false);
    app.namespaces = ["default"];
    expect(resources.listUncounted("deployments")).toBe(false);
  });

  it("a list read as empty stays read when a refresh fails", async () => {
    app.namespaces = null;
    await resources.load();
    vi.mocked(listEvents).mockRejectedValueOnce(new Error("timeout"));
    await resources.load();
    expect(resources.listError("events")).toBe("timeout");
    expect(resources.listUncounted("events")).toBe(false);
    resources.clear();
    vi.mocked(listEvents).mockRejectedValueOnce(new Error("timeout"));
    await resources.load();
    expect(resources.listUncounted("events")).toBe(true);
  });

  it("the pods of a namespace that did not answer have no number, or the one of the last look at all", async () => {
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [refused("default"), failed("payments")]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({});

    app.namespaces = ["payments"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([], [failed("payments")]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({});

    app.namespaces = null;
    vi.mocked(listPods).mockRejectedValueOnce(new Error("timeout"));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({});

    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "payments"), pod("b", "payments")]));
    await resources.load();
    app.namespaces = ["default", "payments"];
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("c", "default")], [failed("payments")]));
    await resources.load();
    expect(resources.podCountsByNamespace).toEqual({ default: 1, payments: 2 });
  });

  it("usage that arrives for namespaces no longer shown is dropped", async () => {
    let answer!: (list: ScopedList<PodMetricsInfo>) => void;
    vi.mocked(listPodMetrics).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await resources.load();
    app.namespaces = ["default"];
    answer(scoped([{ name: "a", namespace: "payments" } as PodMetricsInfo]));
    await new Promise((r) => setTimeout(r));
    expect(resources.podMetrics).toEqual({});
    expect(resources.metricsKnown).toBe(false);
  });

  it("a kind loaded on demand: partial, then refused by all, then whole again", async () => {
    vi.mocked(listServices).mockResolvedValueOnce(scoped([service("web", "default")], [refused("payments")]));
    expect(await resources.loadKind("services")).toBe("loaded");
    expect(resources.kindMissing("services")).toEqual([refused("payments")]);
    expect(resources.forbiddenKinds.has("services")).toBe(false);

    vi.mocked(listServices).mockResolvedValueOnce(scoped([], SET.map(refused)));
    expect(await resources.loadKind("services")).toBe("failed");
    expect(resources.kindFailure("services")).toMatchObject({ forbidden: true });
    expect(resources.kindMissing("services")).toEqual([]);
    expect(resources.forbiddenKinds.has("services")).toBe(true);

    expect(await resources.loadKind("services")).toBe("loaded");
    expect(resources.kindMissing("services")).toEqual([]);
    expect(resources.forbiddenKinds.has("services")).toBe(false);
  });

  it("the Overview's kinds keep who is missing too, and one refused by all is forbidden", async () => {
    vi.mocked(listServices).mockResolvedValueOnce(scoped([service("web", "default")], [refused("payments")]));
    vi.mocked(listSecrets).mockResolvedValueOnce(scoped([], SET.map(refused)));
    await resources.loadOverviewExtras();
    expect(resources.kindMissing("services")).toEqual([refused("payments")]);
    expect([...resources.forbiddenKinds]).toEqual(["secrets"]);
    resources.clear();
    expect(resources.kindMissing("services")).toEqual([]);
  });

  it("pod usage is there when a namespace sent it, and not when none did", async () => {
    vi.mocked(listPodMetrics).mockResolvedValueOnce(scoped([], [failed("payments")]));
    await resources.load();
    await vi.waitFor(() => expect(resources.podMetricsAvailable).toBe(true));
    // No metrics-server: the command resolves, every namespace failed.
    vi.mocked(listPodMetrics).mockResolvedValueOnce(scoped([], SET.map((ns) => failed(ns))));
    await resources.load();
    await vi.waitFor(() => expect(resources.podMetricsAvailable).toBe(false));
    expect(resources.metricsKnown).toBe(true);
  });

  it("still list what belongs to no namespace", async () => {
    expect(await resources.loadKind("nodes")).toBe("loaded");
    expect(resources.kindCount("nodes")).toBe(0);
  });

  describe("deployments of all namespaces", () => {
    const asked = () => vi.mocked(listDeployments).mock.calls.map((c) => c[1]);
    beforeEach(() => (app.namespaces = null));

    it("are one request", async () => {
      vi.mocked(listDeployments).mockResolvedValueOnce(scoped([deployment("web", "default")]));
      await resources.load();
      expect(asked()).toEqual([null]);
      expect(resources.deployments).toHaveLength(1);
      expect(resources.listMissing("deployments")).toEqual([]);
    });

    it("refused: asked for over the namespace list, in one more, and who refuses is told", async () => {
      vi.mocked(listDeployments)
        .mockRejectedValueOnce(new Error("deployments.apps is forbidden"))
        .mockResolvedValueOnce(scoped([deployment("web", "default")], [refused("payments")]));
      expect(await resources.load()).toBe(true);
      expect(asked()).toEqual([null, SET]);
      expect(resources.deployments.map((d) => d.name)).toEqual(["web"]);
      expect(resources.listMissing("deployments")).toEqual([refused("payments")]);
      expect(resources.listError("deployments")).toBeNull();
    });

    it("read per namespace, then a refresh that does not answer: the figures stay, and who they lack", async () => {
      vi.mocked(listDeployments)
        .mockRejectedValueOnce(new Error("deployments.apps is forbidden"))
        .mockResolvedValueOnce(scoped([deployment("web", "default")], [refused("payments")]));
      await resources.load();
      vi.mocked(listDeployments).mockRejectedValueOnce(new Error("timeout"));
      await resources.load();
      expect(resources.deployments.map((d) => d.name)).toEqual(["web"]);
      expect(resources.listUncounted("deployments")).toBe(false);
      expect(resources.figuresLack("deployments")).toEqual([refused("payments")]);
      // The list itself shows its error, not rows.
      expect(resources.listMissing("deployments")).toEqual([]);
    });

    it("refused in every namespace: refused", async () => {
      vi.mocked(listDeployments)
        .mockRejectedValueOnce(new Error("deployments.apps is forbidden"))
        .mockResolvedValueOnce(scoped([], SET.map(refused)));
      await resources.load();
      expect(resources.listFailure("deployments")).toMatchObject({ forbidden: true });
      expect(resources.deployments).toEqual([]);
    });

    it("failed for another reason: not asked again namespace by namespace", async () => {
      vi.mocked(listDeployments).mockRejectedValueOnce(new Error("etcd timeout"));
      expect(await resources.load()).toBe(true);
      expect(asked()).toEqual([null]);
      expect(resources.listError("deployments")).toBe("etcd timeout");
    });

    it("over more namespaces than a set takes: in parts, one after the other, none left out", async () => {
      const names = Array.from({ length: 450 }, (_, i) => `ns-${i}`);
      vi.mocked(listNamespaces).mockResolvedValue(names.map((name) => ({ name, phase: "Active" })));
      let running = 0;
      vi.mocked(listDeployments).mockImplementation(async (_kc, part) => {
        if (part === null) throw new Error("deployments.apps is forbidden");
        expect(++running).toBe(1);
        await new Promise((r) => setTimeout(r));
        running--;
        return scoped(part.slice(1).map((ns) => deployment("web", ns)), [refused(part[0])]);
      });
      await resources.load();
      expect(asked().map((part) => part?.length ?? null)).toEqual([null, 200, 200, 50]);
      expect(resources.deployments).toHaveLength(447);
      expect(resources.listMissing("deployments").map((f) => f.namespace)).toEqual(["ns-0", "ns-200", "ns-400"]);
    });

    it("stops asking once another cluster is on screen", async () => {
      const names = Array.from({ length: 450 }, (_, i) => `ns-${i}`);
      vi.mocked(listNamespaces).mockResolvedValue(names.map((name) => ({ name, phase: "Active" })));
      vi.mocked(listDeployments).mockImplementation(async (_kc, part) => {
        if (part === null) throw new Error("deployments.apps is forbidden");
        app.activeCluster = "staging";
        return scoped([]);
      });
      await resources.load();
      expect(asked()).toHaveLength(2);
      expect(MAIN.map((list) => resources.listMissing(list))).toEqual([[], [], []]);
    });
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
    vi.mocked(listPods).mockResolvedValue(scoped([]));
  });
  // A held answer nobody asked for would be the next test's.
  afterEach(() => vi.mocked(listPodMetrics).mockReset().mockRejectedValue(new Error("no metrics-server")));

  it("the main lists: nothing is stored, though no newer load runs", async () => {
    const pods = held<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(pods.promise);
    const load = resources.load();
    otherSelection();
    pods.answer(scoped([pod("a", "default")]));
    // Not an answer about what is shown.
    expect(await load).toBeNull();
    expect(resources.pods).toEqual([]);
    expect(resources.mainLoaded).toBe(false);
    expect(resources.loading).toBe(false);
  });

  it.each([
    ["selection", otherSelection],
    ["cluster", otherCluster],
  ])("the usage of the pods, after another %s", async (_what, change) => {
    const metrics = held<ScopedList<PodMetricsInfo>>();
    vi.mocked(listPodMetrics).mockReturnValueOnce(metrics.promise);
    await resources.load();
    change();
    metrics.answer(scoped([usage("a", "default")]));
    await new Promise((r) => setTimeout(r));
    expect(resources.metricsFor("default", "a")).toBeNull();
    expect(resources.metricsKnown).toBe(false);
  });

  it.each([
    ["selection", otherSelection],
    ["cluster", otherCluster],
  ])("a kind loaded on demand, after another %s", async (_what, change) => {
    const services = held<ScopedList<ServiceInfo>>();
    vi.mocked(listServices).mockReturnValueOnce(services.promise);
    const load = resources.loadKind("services");
    change();
    services.answer(scoped([service("web", "default")]));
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
    const services = held<ScopedList<ServiceInfo>>();
    vi.mocked(listServices).mockReturnValueOnce(services.promise);
    vi.mocked(listNodes).mockResolvedValue([]);
    const load = resources.loadOverviewExtras();
    change();
    services.answer(scoped([service("web", "default")]));
    await load;
    expect(resources.services).toEqual([]);
    expect(resources.loadedKinds).toEqual({});
  });
});
