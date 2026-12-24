import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  listContexts: vi.fn(),
  setContext: vi.fn(),
  probeCluster: vi.fn(),
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(),
  deletePod: vi.fn(async () => undefined),
  restartDeployment: vi.fn(async () => undefined),
  scaleDeployment: vi.fn(async () => undefined),
  listEvents: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  clusterCapacity: vi.fn(async () => []),
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
  kubeconfigSources: vi.fn(),
  watchKubeconfig: vi.fn(async () => "kw1"),
  unwatchKubeconfig: vi.fn(async () => undefined),
  integrationsDetect: vi.fn(async () => null),
  elasticDisconnect: vi.fn(async () => undefined),
  prometheusDisconnect: vi.fn(async () => undefined),
  discoverResourceKinds: vi.fn(async () => []),
  listResourceTable: vi.fn(async () => ({ columns: [], failed: [], items: [] })),
}));

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn(async () => "/home/u") }));

vi.mock("./cluster-settings.svelte", () => ({
  clusterSettings: { load: vi.fn(async () => undefined), lockReason: vi.fn(() => null) },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import {
  discoverResourceKinds,
  listResourceTable,
  integrationsDetect,
  kubeconfigSources,
  listContexts,
  listDeployments,
  listNamespaces,
  listPods,
  probeCluster,
  scaleDeployment,
  setContext,
  unwatchKubeconfig,
  watchKubeconfig,
  unwatchResources,
  watchResources,
  type ContextInfo,
  type PodInfo,
  type ScopedList,
} from "#lib/tauri.ts";
import { clusters } from "./clusters.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { dynamic } from "./dynamic.svelte";
import { lists } from "./lists.svelte";
import { logPanel } from "./logPanel.svelte";
import { portforward } from "./portforward.svelte";
import { mutations, SCALE_DEBOUNCE_MS } from "./mutations.svelte";
import { resources } from "./resources.svelte";
import { app } from "./app.svelte";
import { settings } from "./settings.svelte";
import { toasts } from "./toasts.svelte";
import { installLocalStorageMock } from "./storage-mock";
import { assignIdentityColors, isIdentityColor } from "#lib/cluster-identity.ts";
import { scoped } from "./scoped-mock";

const contexts: ContextInfo[] = [
  { name: "prod", cluster_server: "https://prod:6443", namespace: "default", is_active: true },
  { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  installLocalStorageMock();
  vi.mocked(probeCluster).mockResolvedValue({
    context: "staging",
    reachable: true,
    version: "v1.30.0",
    node_count: 1,
    pod_count: null,
    issue_pod_count: null,
    capacity: null,
    error: null,
  });
  settings.identityColors.value = {};
  settings.refreshInterval.value = 0;
  app.kubeconfigPath = "/home/u/.kube/config";
  app.activeCluster = "prod";
  app.connecting = null;
  app.view = "dashboard";
  clusters.contexts = [];
  clusters.connectionState = "unknown";
  clusters.unreachableReason = null;
  resources.clear();
});

describe("identityFor (#609)", () => {
  it("returns a palette colour for a context named like an Object.prototype key", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(isIdentityColor(clusters.identityFor(name)), name).toBe(true);
    }
  });

  it("returns the assigned colour of such a context once the contexts are known", () => {
    clusters.identityColors = assignIdentityColors(["constructor", "__proto__"]);
    expect(clusters.identityFor("constructor")).toBe(clusters.identityColors.constructor);
    expect(clusters.identityFor("__proto__")).toBe(clusters.identityColors["__proto__"]);
  });
});

describe("the contexts of a load", () => {
  beforeEach(() => {
    vi.mocked(kubeconfigSources).mockResolvedValue({ spec: "/home/u/.kube/config", sources: [], origin: "default", primary: "/home/u/.kube/config" });
  });

  it("loads contexts and persists identity colors", async () => {
    vi.mocked(listContexts).mockResolvedValue(contexts);
    await clusters.reloadKubeconfig("startup");
    expect(clusters.contexts).toHaveLength(2);
    expect(clusters.identityFor("prod")).toBe("blue");
    expect(clusters.identityFor("staging")).toBe("magenta");
    expect(settings.identityColors.value).toEqual({ prod: "blue", staging: "magenta" });
  });

  it("moves a saved retired color to its successor and saves the result", async () => {
    settings.identityColors.value = { prod: "amber", staging: "pink" };
    vi.mocked(listContexts).mockResolvedValue(contexts);
    await clusters.reloadKubeconfig("startup");
    expect(settings.identityColors.value).toEqual({ prod: "indigo", staging: "magenta" });
  });

  it("records the error when discovery fails", async () => {
    vi.mocked(listContexts).mockRejectedValue(new Error("no kubeconfig"));
    await clusters.reloadKubeconfig("startup");
    expect(clusters.error).toBe("no kubeconfig");
    // The files kubeconfig_sources resolved could not be read (#740).
    expect(clusters.errorKind).toBe("unreadable");
    expect(clusterSettings.load).not.toHaveBeenCalled();
    vi.mocked(listContexts).mockResolvedValue(contexts);
    await clusters.reloadKubeconfig("startup");
    expect(clusters.error).toBeNull();
    expect(clusters.errorKind).toBeNull();
  });

  it("loads the environment of every context, in rail order (#662)", async () => {
    vi.mocked(listContexts).mockResolvedValue(contexts);
    await clusters.reloadKubeconfig("startup");
    expect(clusterSettings.load).toHaveBeenCalledWith(["prod", "staging"]);
  });
});

describe("switchCluster", () => {
  it("connects when the initial list succeeds", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w1");
    clusters.contexts = [...contexts];

    await clusters.switchCluster("staging");

    expect(setContext).toHaveBeenCalledWith("staging", "/home/u/.kube/config");
    expect(app.activeCluster).toBe("staging");
    expect(app.namespaces).toBeNull();
    expect(app.view).toBe("overview");
    expect(app.connecting).toBeNull();
    expect(clusters.connectionState).toBe("connected");
    expect(clusters.contexts.find((c) => c.name === "staging")?.is_active).toBe(true);
    expect(clusters.contexts.find((c) => c.name === "prod")?.is_active).toBe(false);
    // Integrations are looked for once the first load succeeded (#527).
    expect(integrationsDetect).toHaveBeenCalledWith("/home/u/.kube/config", "staging");
  });

  it("discovers before the first Table load of a connect and of a retry", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w1");
    const hpa = (version: string) => [
      { group: "autoscaling", version, kind: "HorizontalPodAutoscaler", plural: "horizontalpodautoscalers", namespaced: true, short_names: ["hpa"] },
    ];
    vi.mocked(discoverResourceKinds).mockResolvedValueOnce(hpa("v1")).mockResolvedValueOnce(hpa("v2"));
    const old = { name: "old-k8s", cluster_server: "https://old:6443", namespace: "default", is_active: false };
    clusters.contexts = [...contexts, old];
    app.view = "hpas";

    await clusters.switchCluster("old-k8s");
    const versions = () => vi.mocked(listResourceTable).mock.calls.map(([, ref]) => ref.version);
    await vi.waitFor(() => expect(versions().length).toBeGreaterThan(0));
    expect(versions()[0]).toBe("v1");

    vi.mocked(listResourceTable).mockClear();
    await clusters.retry();
    await vi.waitFor(() => expect(versions().length).toBeGreaterThan(0));
    expect(versions()[0]).toBe("v2");
  });

  it("discovers the served kinds on connect, once per context, and again on retry", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w1");
    // The discovery cache lives for the session: use a context no other test connects to.
    const lab = { name: "lab", cluster_server: "https://lab:6443", namespace: "default", is_active: false };
    clusters.contexts = [...contexts, lab];

    await clusters.switchCluster("lab");
    await clusters.switchCluster("prod");
    await clusters.switchCluster("lab");
    const labCalls = () => vi.mocked(discoverResourceKinds).mock.calls.filter(([, ctx]) => ctx === "lab");
    await vi.waitFor(() => expect(labCalls()).toHaveLength(1));
    expect(discoverResourceKinds).toHaveBeenCalledWith("/home/u/.kube/config", "lab");

    await clusters.retry();
    await vi.waitFor(() => expect(labCalls()).toHaveLength(2));
  });

  it("lands unreachable with the reason when the probe fails", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockRejectedValue(new Error("connection timed out"));
    vi.mocked(listNamespaces).mockRejectedValue(new Error("connection timed out"));

    await clusters.switchCluster("staging");

    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("connection timed out");
    expect(app.connecting).toBeNull();
    expect(integrationsDetect).not.toHaveBeenCalled();
  });

  it("keeps the previous active cluster when set_context fails", async () => {
    clusters.contexts = contexts;
    vi.mocked(setContext).mockRejectedValue(new Error("context not found"));

    await clusters.switchCluster("staging");

    expect(app.activeCluster).toBe("prod");
    // Only the lists of the cluster it stays on.
    expect(vi.mocked(listPods).mock.calls.map(([, , context]) => context)).not.toContain("staging");
    expect(app.connecting).toBeNull();
  });

  it("ignores a switch to the cluster already being connected", async () => {
    app.connecting = "staging";
    await clusters.switchCluster("staging");
    expect(setContext).not.toHaveBeenCalled();
  });

  it("fails fast to unreachable when the probe reports the cluster down", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(probeCluster).mockResolvedValue({
      context: "staging",
      reachable: false,
      version: null,
      node_count: null,
      pod_count: null,
      issue_pod_count: null,
      capacity: null,
      error: "connect timeout",
    });

    await clusters.switchCluster("staging");

    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("connect timeout");
    expect(listPods).not.toHaveBeenCalled();
    expect(app.connecting).toBeNull();
  });

  it("a second switch preempts the in-flight one and its result wins", async () => {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w1");
    // First switch hangs on the pod list until released.
    let releaseFirst!: () => void;
    const firstGate = new Promise<ScopedList<PodInfo>>((resolve) => {
      releaseFirst = () => resolve(scoped([]));
    });
    vi.mocked(listPods).mockReturnValueOnce(firstGate).mockResolvedValue(scoped([]));
    clusters.contexts = [...contexts];

    const first = clusters.switchCluster("staging");
    const second = clusters.switchCluster("prod");
    releaseFirst();
    await Promise.all([first, second]);

    expect(app.activeCluster).toBe("prod");
    expect(app.connecting).toBeNull();
    expect(clusters.connectionState).toBe("connected");
    expect(clusters.contexts.find((c) => c.name === "prod")?.is_active).toBe(true);
  });
});

describe("cancelSwitch returns to the cluster you came from (#693)", () => {
  const kc = "/home/u/.kube/config";
  const lab: ContextInfo = { name: "lab-693", cluster_server: "https://lab:6443", namespace: "default", is_active: false };
  type Health = Awaited<ReturnType<typeof probeCluster>>;
  const down: Health = { context: "staging", reachable: false, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: "late" };
  const up: Health = { ...down, reachable: true, error: null };

  /** Watches the backend holds: started and not stopped yet. */
  let live: Set<string>;
  let watchSeq = 0;

  /** Ends the answers a test held and did not release: a failed test must not hang the next ones. */
  let unheld: Array<() => void> = [];

  function hold<T>(): { promise: Promise<T>; release: (value: T) => void } {
    let release!: (value: T) => void;
    let fail!: (reason: Error) => void;
    const promise = new Promise<T>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    unheld.push(() => fail(new Error("held past the end of the test")));
    return { promise, release };
  }

  const podOf = (cluster: string): PodInfo => ({
    name: `${cluster}-pod`,
    namespace: "team-a",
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
  });

  async function watch(kind: string, cluster: string | undefined): Promise<string> {
    const id = `${cluster}/${kind}/${++watchSeq}`;
    live.add(id);
    return id;
  }

  const contextWrites = () => vi.mocked(setContext).mock.calls.map(([name]) => name);
  const watchedClusters = () => [...live].map((id) => id.split("/")[0]).sort();

  /** prod is back as it was: active, its namespace, its lists, its watches; nothing of staging. */
  function expectBackOnProd(): void {
    expect(app.activeCluster).toBe("prod");
    expect(app.connecting).toBeNull();
    expect(app.namespaces).toEqual(["team-a"]);
    expect(clusters.contexts.filter((c) => c.is_active).map((c) => c.name)).toEqual(["prod"]);
    expect(clusters.connectionState).toBe("connected");
    expect(clusters.unreachableReason).toBeNull();
    expect(listPods).toHaveBeenLastCalledWith(kc, ["team-a"], "prod");
    expect(resources.pods.map((p) => p.name)).toEqual(["prod-pod"]);
    expect(watchResources).toHaveBeenCalledWith(kc, "pod", ["team-a"], "prod");
    expect(watchedClusters()).toEqual(["prod", "prod"]);
  }

  beforeEach(async () => {
    live = new Set();
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockImplementation(async (_kc, _ns, cluster) => scoped([podOf(cluster ?? "")]));
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockImplementation(async (_kc, kind, _ns, cluster) => watch(kind, cluster));
    vi.mocked(unwatchResources).mockImplementation(async (id) => {
      live.delete(id);
    });
    clusters.contexts = [...contexts, lab];
    app.namespaces = ["team-a"];
    clusters.connectionState = "connected";
    // prod is on screen and watched, as after a connect.
    await resources.startWatching();
    vi.mocked(watchResources).mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const end of unheld) end();
    unheld = [];
    // A held answer a test did not use must not reach the next test.
    for (const fn of [setContext, probeCluster, listPods, watchResources, unwatchResources, listContexts, kubeconfigSources]) {
      vi.mocked(fn).mockReset();
    }
    // Nor a switch left in flight: one that runs to its end leaves no switch state behind.
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(probeCluster).mockResolvedValue(up);
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w");
    vi.mocked(unwatchResources).mockResolvedValue(undefined);
    clusters.contexts = [...contexts, lab];
    app.connecting = null;
    await clusters.switchCluster("prod");
    resources.stopAutoRefresh();
    settings.refreshInterval.value = 0;
    vi.restoreAllMocks();
  });

  it("A: cancelled while the watches stop, prod's watches come back and its lists reload", async () => {
    const unwatch = hold<void>();
    vi.mocked(unwatchResources).mockImplementationOnce(async (id) => {
      await unwatch.promise;
      live.delete(id);
    });

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(unwatchResources).toHaveBeenCalled());
    await clusters.cancelSwitch();
    unwatch.release();
    await switching;

    // The context was never written, so nothing is written back.
    expect(contextWrites()).toEqual([]);
    expectBackOnProd();
  });

  it("B: cancelled while staging is written, prod is written back once that write settled", async () => {
    const write = hold<void>();
    vi.mocked(setContext).mockReturnValueOnce(write.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(setContext).toHaveBeenCalledTimes(1));
    const returning = clusters.cancelSwitch();
    // prod reloads without waiting for the write...
    await vi.waitFor(() => expect(resources.pods.map((p) => p.name)).toEqual(["prod-pod"]));
    // ...but its context is not written while staging's write is still out.
    expect(contextWrites()).toEqual(["staging"]);

    write.release();
    await Promise.all([returning, switching]);
    expect(contextWrites()).toEqual(["staging", "prod"]);
    expectBackOnProd();
  });

  it("B: cancelled once staging is written, before it becomes active, prod is written back", async () => {
    const write = hold<void>();
    vi.mocked(setContext).mockReturnValueOnce(write.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(setContext).toHaveBeenCalledTimes(1));
    // The write answers and Cancel lands before the switch goes on.
    write.release();
    const returning = clusters.cancelSwitch();
    await Promise.all([returning, switching]);

    expect(contextWrites()).toEqual(["staging", "prod"]);
    expectBackOnProd();
  });

  it("C: cancelled while the probe runs, it returns to prod and drops the probe's late answer", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const discover = vi.spyOn(dynamic, "discover");

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    expect(app.activeCluster).toBe("staging");
    await clusters.cancelSwitch();

    expectBackOnProd();
    expect(contextWrites()).toEqual(["staging", "prod"]);
    expect(discover).toHaveBeenLastCalledWith("prod");

    probe.release(down);
    await switching;
    // The stale unreachable answer was discarded.
    expectBackOnProd();
    discover.mockRestore();
  });

  it("once staging is active and until it answers, its state is unknown, not prod's (#712)", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    // Before staging is active, the state on screen is still prod's.
    expect(app.activeCluster).toBe("prod");
    expect(clusters.connectionState).toBe("connected");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    expect(app.activeCluster).toBe("staging");
    expect(clusters.connectionState).toBe("unknown");
    expect(clusters.unreachableReason).toBeNull();

    probe.release(up);
    await switching;
    expect(clusters.connectionState).toBe("connected");
  });

  it("a Cancel puts prod's state back at once, before its lists have reloaded (#712)", async () => {
    clusters.connectionState = "unreachable";
    clusters.unreachableReason = "prod was down";
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    expect(clusters.connectionState).toBe("unknown");

    const prodPods = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementationOnce(() => prodPods.promise);
    const returning = clusters.cancelSwitch();
    expect(app.activeCluster).toBe("prod");
    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("prod was down");

    prodPods.release(scoped([podOf("prod")]));
    probe.release(down);
    await Promise.all([returning, switching]);
    expectBackOnProd();
  });

  it("C: cancelled while staging's lists load, it returns to prod and staging's late lists are dropped", async () => {
    const stagingPods = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementationOnce(() => stagingPods.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledWith(kc, null, "staging"));
    await clusters.cancelSwitch();
    expectBackOnProd();

    stagingPods.release(scoped([podOf("staging")]));
    await switching;
    expectBackOnProd();
    expect(contextWrites()).toEqual(["staging", "prod"]);
  });

  it("cancelled while staging's watches start, they are stopped and staging is not looked at again", async () => {
    const stagingWatch = hold<void>();
    vi.mocked(watchResources).mockImplementation(async (_kc, kind, _ns, cluster) => {
      if (cluster === "staging") await stagingWatch.promise;
      return watch(kind, cluster);
    });

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(watchResources).toHaveBeenCalledWith(kc, "pod", null, "staging"));
    expect(resources.pods.map((p) => p.name)).toEqual(["staging-pod"]);
    const returning = clusters.cancelSwitch();
    // staging's lists do not stay on screen under prod while prod reloads.
    expect(resources.pods).toEqual([]);
    await returning;
    stagingWatch.release();
    await switching;

    expectBackOnProd();
    expect(integrationsDetect).not.toHaveBeenCalledWith(kc, "staging");
  });

  it("a switch that preempted another goes back, on Cancel, to the cluster before both", async () => {
    const stagingProbe = hold<Health>();
    const labProbe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(stagingProbe.promise).mockReturnValueOnce(labProbe.promise);

    const toStaging = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(1));
    const toLab = clusters.switchCluster("lab-693");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(2));
    await clusters.cancelSwitch();
    stagingProbe.release(up);
    labProbe.release(up);
    await Promise.all([toStaging, toLab]);

    expect(contextWrites()).toEqual(["staging", "lab-693", "prod"]);
    expectBackOnProd();
  });

  it("with no cluster to come back to, it stays on the target, unreachable, with nothing watched", async () => {
    app.activeCluster = null;
    app.namespaces = null;
    await resources.stopWatching();
    clusters.contexts = contexts.map((c) => ({ ...c, is_active: false }));
    clusters.connectionState = "unknown";
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    await clusters.cancelSwitch();

    expect(app.activeCluster).toBe("staging");
    expect(app.connecting).toBeNull();
    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("Connection cancelled");
    expect(contextWrites()).toEqual(["staging"]);

    probe.release(up);
    await switching;
    expect(clusters.connectionState).toBe("unreachable");
    expect(listPods).not.toHaveBeenCalled();
    expect(live.size).toBe(0);
  });

  it("with no cluster to come back to, a cancel once the target is written lands on it, unreachable", async () => {
    app.activeCluster = null;
    app.namespaces = null;
    await resources.stopWatching();
    clusters.contexts = contexts.map((c) => ({ ...c, is_active: false }));
    clusters.connectionState = "unknown";
    const write = hold<void>();
    vi.mocked(setContext).mockReturnValueOnce(write.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(setContext).toHaveBeenCalledTimes(1));
    await clusters.cancelSwitch();

    // The kubeconfig names staging: the app goes there, on the unreachable screen.
    expect(app.activeCluster).toBe("staging");
    expect(clusters.contexts.filter((c) => c.is_active).map((c) => c.name)).toEqual(["staging"]);
    expect(app.view).toBe("overview");
    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("Connection cancelled");

    write.release();
    await switching;
    expect(app.activeCluster).toBe("staging");
    expect(clusters.connectionState).toBe("unreachable");
    expect(contextWrites()).toEqual(["staging"]);
    expect(listPods).not.toHaveBeenCalled();
    expect(live.size).toBe(0);
  });

  it("with no cluster to come back to, a cancel before anything is written leaves nothing to restore", async () => {
    app.activeCluster = null;
    app.namespaces = null;
    await resources.stopWatching();
    clusters.connectionState = "unknown";

    // Cancelled while the switch stops the watches, before it writes anything.
    const switching = clusters.switchCluster("staging");
    await clusters.cancelSwitch();
    await switching;

    expect(app.activeCluster).toBeNull();
    expect(clusters.connectionState).toBe("unknown");
    expect(contextWrites()).toEqual([]);
    expect(listPods).not.toHaveBeenCalled();
    expect(live.size).toBe(0);
  });

  it("an origin a kubeconfig change removed is no cluster to go back to", async () => {
    // "gone" left the kubeconfig: the switch to staging is the one a reload starts.
    app.activeCluster = "gone";
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    await clusters.cancelSwitch();
    probe.release(up);
    await switching;

    expect(app.activeCluster).toBe("staging");
    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe("Connection cancelled");
    expect(contextWrites()).toEqual(["staging"]);
    expect(listPods).not.toHaveBeenCalled();
  });

  it("Cancel puts back the view, the open panels, the filters and the list state the switch reset", async () => {
    const pod = podOf("prod");
    app.view = "dashboard";
    app.selectedPod = pod;
    app.selectedNode = "node-1";
    app.selectedObject = { name: "cfg", namespace: "team-a" };
    app.podFilter = "api";
    app.deploymentFilter = "web";
    lists.resetSession();
    lists.clickHeader("pods", "name");
    lists.setStatus("pods", ["warn"]);
    lists.collapsed = { "team-a": true };
    const sorted = { ...lists.overrides };
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    expect(app.view).toBe("overview");
    expect(app.selectedPod).toBeNull();
    await clusters.cancelSwitch();
    probe.release(up);
    await switching;

    expect(app.activeCluster).toBe("prod");
    expect(app.view).toBe("dashboard");
    expect(app.selectedPod).toEqual(pod);
    expect(app.selectedNode).toBe("node-1");
    expect(app.selectedObject).toEqual({ name: "cfg", namespace: "team-a" });
    expect(app.podFilter).toBe("api");
    expect(app.deploymentFilter).toBe("web");
    expect(lists.overrides).toEqual(sorted);
    expect(lists.pressed("pods")).toEqual(["warn"]);
    expect(lists.collapsed).toEqual({ "team-a": true });
    lists.resetSession();
    app.navigate("dashboard");
  });

  it("Cancel leaves the log panel and the port-forwards of prod running", async () => {
    const closeLogs = vi.spyOn(logPanel, "closeAll");
    const stopForwards = vi.spyOn(portforward, "stopAll");
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    await clusters.cancelSwitch();
    probe.release(up);
    await switching;

    expect(closeLogs).not.toHaveBeenCalled();
    expect(stopForwards).not.toHaveBeenCalled();
  });

  it("a switch closes the log panel and port-forwards it leaves once it lands, reachable or not", async () => {
    const closeLogs = vi.spyOn(logPanel, "closeAll");
    const stopForwards = vi.spyOn(portforward, "stopAll");

    await clusters.switchCluster("staging");
    expect(clusters.connectionState).toBe("connected");
    expect(closeLogs).toHaveBeenCalledTimes(1);
    expect(stopForwards).toHaveBeenCalledTimes(1);

    vi.mocked(probeCluster).mockResolvedValueOnce(down);
    await clusters.switchCluster("lab-693");
    expect(clusters.connectionState).toBe("unreachable");
    expect(closeLogs).toHaveBeenCalledTimes(2);
    expect(stopForwards).toHaveBeenCalledTimes(2);
  });

  it("a switch that fails to write its context, or that another preempts, leaves them running", async () => {
    const closeLogs = vi.spyOn(logPanel, "closeAll");
    const stopForwards = vi.spyOn(portforward, "stopAll");

    vi.mocked(setContext).mockRejectedValueOnce(new Error("context not found"));
    await clusters.switchCluster("staging");
    expect(app.activeCluster).toBe("prod");
    expect(closeLogs).not.toHaveBeenCalled();
    expect(stopForwards).not.toHaveBeenCalled();

    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const toStaging = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(1));
    await clusters.switchCluster("lab-693");
    probe.release(up);
    await toStaging;
    // Once, by the switch that landed.
    expect(closeLogs).toHaveBeenCalledTimes(1);
    expect(stopForwards).toHaveBeenCalledTimes(1);
  });

  it("a namespace picked while prod comes back survives a later Cancel", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const prodPods = hold<ScopedList<PodInfo>>();

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(1));
    vi.mocked(listPods).mockImplementationOnce(() => prodPods.promise);
    const returning = clusters.cancelSwitch();
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledWith(kc, ["team-a"], "prod"));
    // The namespace menu, while prod reloads.
    app.namespaces = ["ns-x"];

    const labProbe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(labProbe.promise);
    const toLab = clusters.switchCluster("lab-693");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(2));
    await clusters.cancelSwitch();
    prodPods.release(scoped([podOf("prod")]));
    probe.release(up);
    labProbe.release(up);
    await Promise.all([switching, returning, toLab]);

    expect(app.activeCluster).toBe("prod");
    expect(app.namespaces).toEqual(["ns-x"]);
    expect(listPods).toHaveBeenLastCalledWith(kc, ["ns-x"], "prod");
  });

  it("a kubeconfig left with no context while prod comes back: nothing of the return lands", async () => {
    vi.mocked(kubeconfigSources).mockResolvedValue({
      spec: kc,
      sources: [{ path: kc, exists: true, contexts: 0, shadowed: [] }],
      origin: "default", primary: "/home/u/.kube/config"
    });
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const prodPods = hold<ScopedList<PodInfo>>();

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    vi.mocked(listPods).mockImplementationOnce(() => prodPods.promise);
    const returning = clusters.cancelSwitch();
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledWith(kc, ["team-a"], "prod"));

    vi.mocked(listContexts).mockResolvedValue([]);
    await clusters.reloadKubeconfig("file-change");
    prodPods.release(scoped([podOf("prod")]));
    probe.release(up);
    await Promise.all([switching, returning]);

    expect(app.activeCluster).toBeNull();
    expect(clusters.connectionState).toBe("unknown");
    expect(resources.pods).toEqual([]);
    expect(live.size).toBe(0);
  });

  it("a kubeconfig left with no context ends the switch in flight", async () => {
    vi.mocked(kubeconfigSources).mockResolvedValue({
      spec: kc,
      sources: [{ path: kc, exists: true, contexts: 0, shadowed: [] }],
      origin: "default", primary: "/home/u/.kube/config"
    });
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    vi.mocked(listContexts).mockResolvedValue([]);
    await clusters.reloadKubeconfig("file-change");
    expect(app.connecting).toBeNull();
    expect(app.activeCluster).toBeNull();

    probe.release(up);
    await switching;
    expect(app.activeCluster).toBeNull();
    expect(clusters.connectionState).toBe("unknown");
    expect(listPods).not.toHaveBeenCalled();
    expect(live.size).toBe(0);
  });

  it("a context write that never answers holds the next one a few seconds only", async () => {
    vi.useFakeTimers();
    const hung = hold<void>();
    vi.mocked(setContext).mockReturnValueOnce(hung.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(setContext).toHaveBeenCalledTimes(1));
    const returning = clusters.cancelSwitch();
    await vi.advanceTimersByTimeAsync(1000);
    expect(contextWrites()).toEqual(["staging"]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(contextWrites()).toEqual(["staging", "prod"]);
    await returning;

    await clusters.switchCluster("lab-693");
    expect(app.activeCluster).toBe("lab-693");
    expect(contextWrites()).toEqual(["staging", "prod", "lab-693"]);
    hung.release();
    await switching;
  });

  it("a switch started while prod's watches restart keeps the return from restarting auto-refresh", async () => {
    settings.refreshInterval.value = 30;
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const prodWatch = hold<void>();

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(1));
    vi.mocked(watchResources).mockImplementation(async (_kc, kind, _ns, cluster) => {
      if (cluster === "prod") await prodWatch.promise;
      return watch(kind, cluster);
    });
    const returning = clusters.cancelSwitch();
    await vi.waitFor(() => expect(watchResources).toHaveBeenCalledWith(kc, "pod", ["team-a"], "prod"));

    const labProbe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(labProbe.promise);
    const toLab = clusters.switchCluster("lab-693");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(2));
    prodWatch.release();
    await returning;
    expect(resources.autoRefresh).toBe(false);

    labProbe.release(up);
    probe.release(up);
    await Promise.all([switching, toLab]);
    // By the switch to lab.
    expect(resources.autoRefresh).toBe(true);
    expect(watchedClusters()).toEqual(["lab-693", "lab-693"]);
  });

  it("a switch whose context write fails says why and leaves prod loaded and watched (#711)", async () => {
    toasts.items = [];
    vi.mocked(setContext).mockRejectedValueOnce(new Error("context not found"));

    await clusters.switchCluster("staging");

    expect(toasts.items.map((t) => [t.message, t.tone])).toContainEqual([
      "Failed to switch context: context not found",
      "err",
    ]);
    // The kubeconfig was not changed, so nothing is written back.
    expect(contextWrites()).toEqual(["staging"]);
    expectBackOnProd();
  });

  it("a write that fails after a written one it preempted writes prod back (#711)", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const toStaging = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalledTimes(1));

    vi.mocked(setContext).mockRejectedValueOnce(new Error("context not found"));
    await clusters.switchCluster("lab-693");
    probe.release(up);
    await toStaging;

    // staging was written and lab's write failed: the kubeconfig names staging, so prod is written back.
    expect(contextWrites()).toEqual(["staging", "lab-693", "prod"]);
    expectBackOnProd();
  });

  it("a write back that fails says so in a toast", async () => {
    toasts.items = [];
    vi.mocked(setContext).mockImplementation(async (name) => {
      if (name === "prod") throw new Error("read-only file");
    });
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    await clusters.cancelSwitch();
    probe.release(up);
    await switching;

    expect(toasts.items.map((t) => [t.message, t.tone])).toContainEqual([
      "Failed to switch context back to prod: read-only file",
      "err",
    ]);
    expectBackOnProd();
  });

  it("a write back that fails after another switch started is not reported", async () => {
    toasts.items = [];
    const back = hold<void>();
    vi.mocked(setContext).mockImplementation(async (name) => {
      if (name !== "prod") return;
      await back.promise;
      throw new Error("read-only file");
    });
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    const returning = clusters.cancelSwitch();
    await vi.waitFor(() => expect(contextWrites()).toEqual(["staging", "prod"]));
    const toLab = clusters.switchCluster("lab-693");
    back.release();
    probe.release(up);
    await Promise.all([switching, returning, toLab]);

    expect(app.activeCluster).toBe("lab-693");
    expect(contextWrites()).toEqual(["staging", "prod", "lab-693"]);
    expect(toasts.items.filter((t) => t.message.includes("back to prod"))).toEqual([]);
  });

  it("a switch started while prod is coming back wins: nothing of the return lands", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const prodPods = hold<ScopedList<PodInfo>>();

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    vi.mocked(listPods).mockImplementationOnce(() => prodPods.promise);
    const returning = clusters.cancelSwitch();
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledWith(kc, ["team-a"], "prod"));

    await clusters.switchCluster("lab-693");
    prodPods.release(scoped([podOf("prod")]));
    probe.release(down);
    await Promise.all([returning, switching]);

    expect(app.activeCluster).toBe("lab-693");
    expect(app.namespaces).toBeNull();
    expect(app.connecting).toBeNull();
    expect(clusters.contexts.filter((c) => c.is_active).map((c) => c.name)).toEqual(["lab-693"]);
    expect(clusters.connectionState).toBe("connected");
    expect(resources.pods.map((p) => p.name)).toEqual(["lab-693-pod"]);
    // prod was written back before lab, never after it.
    expect(contextWrites()).toEqual(["staging", "prod", "lab-693"]);
    expect(watchedClusters()).toEqual(["lab-693", "lab-693"]);
  });

  it("a second Cancel while prod is coming back changes nothing", async () => {
    const probe = hold<Health>();
    vi.mocked(probeCluster).mockReturnValueOnce(probe.promise);
    const prodPods = hold<ScopedList<PodInfo>>();

    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(probeCluster).toHaveBeenCalled());
    vi.mocked(listPods).mockImplementationOnce(() => prodPods.promise);
    const first = clusters.cancelSwitch();
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledWith(kc, ["team-a"], "prod"));
    const second = clusters.cancelSwitch();
    prodPods.release(scoped([podOf("prod")]));
    probe.release(down);
    await Promise.all([first, second, switching]);

    expectBackOnProd();
    expect(contextWrites()).toEqual(["staging", "prod"]);
  });
});

describe("a cluster shown as unreachable that answers again (#796)", () => {
  /** Watches the backend holds: started and not stopped yet. */
  let live: Set<string>;
  const watchedClusters = () => [...live].map((id) => id.split("/")[0]).sort();
  const starts = () => vi.mocked(watchResources).mock.calls.length;

  function hold<T>() {
    let release!: (value: T) => void;
    let fail!: (reason: Error) => void;
    const promise = new Promise<T>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    return { promise, release, fail };
  }

  /** What follows an answer has run: its state, its watches, its refresh timer. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(async () => {
    await resources.stopWatching();
    resources.stopAutoRefresh();
    live = new Set();
    let seq = 0;
    vi.mocked(setContext).mockReset().mockResolvedValue(undefined);
    vi.mocked(listPods).mockReset().mockResolvedValue(scoped([]));
    vi.mocked(listNamespaces).mockReset().mockResolvedValue([]);
    vi.mocked(listDeployments).mockReset().mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockReset().mockImplementation(async (_kc, kind, _ns, cluster) => {
      const id = `${cluster}/${kind}/${++seq}`;
      live.add(id);
      return id;
    });
    vi.mocked(unwatchResources).mockReset().mockImplementation(async (id) => void live.delete(id));
    clusters.contexts = [...contexts];
    app.view = "pods";
    app.resetForClusterSwitch();
    // prod does not answer.
    vi.mocked(listPods).mockRejectedValueOnce(new Error("connection timed out"));
    await clusters.retry();
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "connection timed out"]);
    expect(live.size).toBe(0);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    settings.refreshInterval.value = 0;
    resources.stopAutoRefresh();
    await resources.stopWatching();
  });

  it("any load that succeeds ends it, and starts the watches and the refresh once, as Retry does", async () => {
    const refresh = vi.spyOn(resources, "applyRefreshInterval");
    const discover = vi.spyOn(dynamic, "discover");
    await resources.load();
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["connected", null]);
    await settled();
    expect(watchedClusters()).toEqual(["prod", "prod"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(integrationsDetect).toHaveBeenCalledTimes(1);
    expect(discover.mock.calls).toEqual([["prod"]]);
    // One load, and the next ones find nothing to end: no loop, no second watch.
    expect(listPods).toHaveBeenCalledTimes(1);
    await resources.load();
    await settled();
    expect(starts()).toBe(2);
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockRestore();
    discover.mockRestore();
  });

  it("the timed refresh that was already running ends it", async () => {
    vi.useFakeTimers();
    settings.refreshInterval.value = 10;
    resources.startAutoRefresh();
    vi.mocked(listPods).mockRejectedValueOnce(new Error("still down"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clusters.connectionState).toBe("unreachable");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clusters.connectionState).toBe("connected");
    expect(watchedClusters()).toEqual(["prod", "prod"]);
    expect(listPods).toHaveBeenCalledTimes(2);
  });

  it("a load that fails leaves it, and asks nothing again by itself", async () => {
    vi.mocked(listPods).mockRejectedValueOnce(new Error("still down"));
    await resources.load();
    await settled();
    expect(clusters.connectionState).toBe("unreachable");
    expect(listPods).toHaveBeenCalledTimes(1);
    expect(starts()).toBe(0);
  });

  it("Retry starts the watches once", async () => {
    await clusters.retry();
    await settled();
    expect(clusters.connectionState).toBe("connected");
    expect(starts()).toBe(2);
    expect(watchedClusters()).toEqual(["prod", "prod"]);
    expect(integrationsDetect).toHaveBeenCalledTimes(1);
  });

  it("a load that answers while a Retry still waits ends it, and the Retry adds nothing", async () => {
    const waiting = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(waiting.promise);
    const retrying = clusters.retry();
    await resources.load();
    await settled();
    expect(clusters.connectionState).toBe("connected");
    waiting.fail(new Error("too late"));
    await retrying;
    await settled();
    expect(clusters.connectionState).toBe("connected");
    expect(starts()).toBe(2);
    expect(watchedClusters()).toEqual(["prod", "prod"]);
  });

  /** What the load of a connect, held, is overtaken by. */
  const overtake = async (answers: boolean) => {
    if (!answers) vi.mocked(listPods).mockRejectedValueOnce(new Error("still down"));
    expect(await resources.load()).toBe(answers);
  };

  it.each(["lists", "error"])("a Retry overtaken by a load that fails says nothing of its own (%s)", async (late) => {
    const waiting = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(waiting.promise);
    const retrying = clusters.retry();
    await overtake(false);
    if (late === "lists") waiting.release(scoped([]));
    else waiting.fail(new Error("too late"));
    await retrying;
    await settled();
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "still down"]);
    expect(starts()).toBe(0);
    // Nor does it ask again.
    expect(listPods).toHaveBeenCalledTimes(2);
  });

  it("a Retry that answers before the load that overtook it waits for that one", async () => {
    const [first, second] = [hold<ScopedList<PodInfo>>(), hold<ScopedList<PodInfo>>()];
    vi.mocked(listPods).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const retrying = clusters.retry();
    const refreshing = resources.load();
    first.release(scoped([]));
    await settled();
    expect([clusters.connectionState, starts()]).toEqual(["unreachable", 0]);
    second.fail(new Error("still down"));
    await Promise.all([retrying, refreshing]);
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "still down"]);
    expect(starts()).toBe(0);
  });

  it.each([
    [true, "connected", null, 2],
    [false, "unreachable", "still down", 0],
  ] as const)("a switch whose load is overtaken lands on what the later one says (answered: %s)", async (answers, state, reason, watches) => {
    const waiting = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(waiting.promise);
    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(listPods).toHaveBeenCalledTimes(1));
    await overtake(answers);
    waiting.release(scoped([]));
    await switching;
    await settled();
    expect([app.activeCluster, app.connecting]).toEqual(["staging", null]);
    expect([clusters.connectionState, clusters.unreachableReason, starts()]).toEqual([state, reason, watches]);
  });

  it("the return after a Cancel, overtaken by a load that fails, does not show the cluster connected", async () => {
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("staging");
    await vi.waitFor(() => expect(app.activeCluster).toBe("staging"));
    const waiting = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(waiting.promise);
    const returning = clusters.cancelSwitch();
    await overtake(false);
    waiting.release(scoped([]));
    await returning;
    await settled();
    expect([app.activeCluster, clusters.connectionState, starts()]).toEqual(["prod", "unreachable", 0]);
  });

  describe("with the timed refresh on", () => {
    const down = { context: "staging", reachable: false, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: "down" };
    const asked = () => vi.mocked(listPods).mock.calls.map(([, , cluster]) => cluster);

    beforeEach(() => {
      vi.useFakeTimers();
      settings.refreshInterval.value = 10;
      resources.startAutoRefresh();
    });

    /** A cluster that takes `ms` to fail: longer than the interval, each refresh would overtake the load before it. */
    const slowToFail = (ms: number) =>
      vi.mocked(listPods).mockImplementation(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error("still down")), ms)),
      );

    /** A cluster that accepts the request and never answers it: the normal client has no read timeout. */
    const neverAnswers = () => vi.mocked(listPods).mockImplementation(() => new Promise(() => {}));
    const NO_ANSWER = "No answer after 35 seconds. If a sign-in is open, finish it: the cluster connects by itself.";
    const answers = () => vi.mocked(listPods).mockReset().mockResolvedValue(scoped([]));

    it("a Retry on a cluster slow to fail ends unreachable, not overtaken by the refresh", async () => {
      slowToFail(25_000);
      const retrying = clusters.retry();
      await vi.advanceTimersByTimeAsync(25_000);
      await retrying;
      expect(asked()).toEqual(["prod"]);
      expect([clusters.connectionState, clusters.unreachableReason, starts()]).toEqual(["unreachable", "still down", 0]);
      // The refresh was already running: it goes on asking, and finds the cluster when it is back.
      answers();
      await vi.advanceTimersByTimeAsync(10_000);
      expect([clusters.connectionState, starts()]).toEqual(["connected", 2]);
    });

    it("the cause of a failure that comes after the wait replaces what the wait said", async () => {
      settings.refreshInterval.value = 0;
      resources.applyRefreshInterval();
      slowToFail(50_000);
      const retrying = clusters.retry();
      await vi.advanceTimersByTimeAsync(35_000);
      await retrying;
      expect(clusters.unreachableReason).toBe(NO_ANSWER);
      await vi.advanceTimersByTimeAsync(15_000);
      expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "still down"]);
    });

    it.each(["unreachable", "connected"] as const)("a Retry never answered ends unreachable, from %s", async (from) => {
      if (from === "connected") {
        await clusters.retry();
        expect(clusters.connectionState).toBe("connected");
        vi.clearAllMocks();
      }
      neverAnswers();
      let done = false;
      const retrying = clusters.retry().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(34_999);
      expect([done, clusters.connectionState]).toEqual([false, from]);
      expect(asked()).toEqual(["prod"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      await retrying;
      expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", NO_ANSWER]);
      // The refresh did not stop: once the cluster answers, it is found.
      answers();
      await vi.advanceTimersByTimeAsync(10_000);
      expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["connected", null]);
    });

    it("a request never answered is not joined by one at each tick", async () => {
      neverAnswers();
      void clusters.retry();
      // 10 s apart, 12 ticks: only those after the limit ask, at 40 s, 80 s and 120 s.
      await vi.advanceTimersByTimeAsync(39_999);
      expect(listPods).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(80_001);
      expect(listPods).toHaveBeenCalledTimes(4);
    });

    it("loads that keep overtaking each other do not keep a Retry waiting", async () => {
      neverAnswers();
      let done = false;
      void clusters.retry().then(() => (done = true));
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(5000);
        void resources.load();
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect([done, clusters.connectionState, clusters.unreachableReason]).toEqual([true, "unreachable", NO_ANSWER]);
    });

    it("the interval changed while a Retry waits: the Retry still ends with what its own load found", async () => {
      settings.refreshInterval.value = 60;
      resources.applyRefreshInterval();
      slowToFail(25_000);
      let done = false;
      const retrying = clusters.retry().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(3000);
      settings.refreshInterval.value = 10;
      resources.applyRefreshInterval();
      await vi.advanceTimersByTimeAsync(22_000);
      expect(done).toBe(true);
      await retrying;
      expect(asked()).toEqual(["prod"]);
      expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "still down"]);
    });

    it.each<[string, () => Promise<void>]>([
      ["the refresh", async () => void (await vi.advanceTimersByTimeAsync(10_000))],
      ["a Retry", async () => void clusters.retry()],
    ])("a living cluster slower than the interval is found by %s", async (_who, ask) => {
      vi.mocked(listPods).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(scoped([])), 25_000)));
      await ask();
      await vi.advanceTimersByTimeAsync(24_999);
      expect(clusters.connectionState).toBe("unreachable");
      await vi.advanceTimersByTimeAsync(1);
      expect([clusters.connectionState, starts()]).toEqual(["connected", 2]);
      expect(listPods).toHaveBeenCalledTimes(1);
    });

    it("a switch whose lists are never answered ends unreachable, and a late answer still ends that", async () => {
      const late = hold<ScopedList<PodInfo>>();
      vi.mocked(listPods).mockReturnValueOnce(late.promise);
      const switching = clusters.switchCluster("staging");
      await vi.advanceTimersByTimeAsync(35_000);
      await switching;
      expect([app.connecting, clusters.connectionState, clusters.unreachableReason]).toEqual([null, "unreachable", NO_ANSWER]);
      late.release(scoped([]));
      await vi.advanceTimersByTimeAsync(0);
      expect([clusters.connectionState, starts()]).toEqual(["connected", 2]);
      expect(asked()).toEqual(["staging"]);
    });

    it("a switch stops the refresh of the cluster left: a dead target ends unreachable", async () => {
      slowToFail(15_000);
      const switching = clusters.switchCluster("staging");
      await vi.advanceTimersByTimeAsync(14_000);
      expect(asked()).toEqual(["staging"]);
      await vi.advanceTimersByTimeAsync(1000);
      await switching;
      expect([clusters.connectionState, clusters.unreachableReason, starts()]).toEqual(["unreachable", "still down", 0]);
    });

    it.each<[string, () => void]>([
      ["the lists fail", () => vi.mocked(listPods).mockRejectedValueOnce(new Error("down"))],
      ["the probe fails", () => vi.mocked(probeCluster).mockResolvedValueOnce(down)],
    ])("a switch that lands unreachable asks nothing more by itself, when %s", async (_what, fail) => {
      fail();
      await clusters.switchCluster("staging");
      expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "down"]);
      vi.clearAllMocks();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(asked()).toEqual([]);
    });

    it("a first connect that fails asks nothing more by itself, nor when the interval is changed; a Retry starts the refresh", async () => {
      resources.stopAutoRefresh();
      app.activeCluster = null;
      clusters.connectionState = "unknown";
      vi.mocked(listPods).mockRejectedValueOnce(new Error("down"));
      await clusters.connectFirst("staging");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(asked()).toEqual(["staging"]);
      // As Preferences does: each load would start the login plugin again.
      settings.refreshInterval.value = 30;
      resources.applyRefreshInterval();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(asked()).toEqual(["staging"]);
      expect(clusters.connectionState).toBe("unreachable");
      await clusters.retry();
      expect(clusters.connectionState).toBe("connected");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(asked()).toHaveLength(3);
    });

    it.each([true, false])("the return after a Cancel gives the cluster its refresh back, if it had one (%s)", async (had) => {
      if (!had) resources.stopAutoRefresh();
      vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
      void clusters.switchCluster("staging");
      await vi.advanceTimersByTimeAsync(0);
      expect(app.activeCluster).toBe("staging");
      slowToFail(15_000);
      const returning = clusters.cancelSwitch();
      await vi.advanceTimersByTimeAsync(15_000);
      await returning;
      expect(asked()).toEqual(["prod"]);
      expect([app.activeCluster, clusters.connectionState, starts()]).toEqual(["prod", "unreachable", 0]);
      answers();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(clusters.connectionState).toBe(had ? "connected" : "unreachable");
    });
  });

  it("other namespaces shown meanwhile and loaded by nobody: the connect loads them, and goes by that", async () => {
    const waiting = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(waiting.promise).mockRejectedValueOnce(new Error("still down"));
    const retrying = clusters.retry();
    app.selectNamespaces(["team-b"]);
    waiting.release(scoped([]));
    await retrying;
    expect(vi.mocked(listPods).mock.calls.map(([, ns]) => ns)).toEqual([null, ["team-b"]]);
    expect([clusters.connectionState, starts()]).toEqual(["unreachable", 0]);
  });

  it("a late answer of the cluster left does not end the state of the one on screen", async () => {
    const late = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const loading = resources.load();
    vi.mocked(probeCluster).mockResolvedValueOnce({
      context: "staging", reachable: false, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: "down",
    });
    await clusters.switchCluster("staging");
    expect(clusters.connectionState).toBe("unreachable");
    late.release(scoped([]));
    await loading;
    await settled();
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "down"]);
    expect(starts()).toBe(0);
  });

  it("nor does an answer that comes while a switch away connects, or the one its Cancel dropped", async () => {
    const late = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const loading = resources.load();
    const stopping = hold<void>();
    const stop = vi.spyOn(resources, "stopWatching").mockReturnValueOnce(stopping.promise);
    const switching = clusters.switchCluster("staging");
    late.release(scoped([]));
    await loading;
    await settled();
    expect([clusters.connectionState, starts()]).toEqual(["unreachable", 0]);
    // The Cancel's own load answers: prod is back, watched once.
    const refresh = vi.spyOn(resources, "applyRefreshInterval");
    await clusters.cancelSwitch();
    stopping.release();
    await switching;
    await settled();
    expect(clusters.connectionState).toBe("connected");
    expect(starts()).toBe(2);
    expect(watchedClusters()).toEqual(["prod", "prod"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    refresh.mockRestore();
    stop.mockRestore();
  });

  it("a first connect that was cancelled stays so when the lists it had asked for arrive", async () => {
    app.activeCluster = null;
    const late = hold<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const switching = clusters.switchCluster("staging");
    await vi.waitFor(() => expect(listPods).toHaveBeenCalled());
    await clusters.cancelSwitch();
    late.release(scoped([]));
    await switching;
    await settled();
    expect([clusters.connectionState, clusters.unreachableReason]).toEqual(["unreachable", "Connection cancelled"]);
    expect(starts()).toBe(0);
  });
});

describe("a scale held in the debounce on a cluster switch (#682)", () => {
  beforeEach(() => {
    mutations.cancelDrafts();
  });

  function connectMocks(): void {
    vi.mocked(setContext).mockResolvedValue(undefined);
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(watchResources).mockResolvedValue("w1");
  }

  it("is dropped by a switch within the debounce: nothing goes to the new cluster or the old", async () => {
    vi.useFakeTimers();
    connectMocks();
    clusters.contexts = [...contexts];
    mutations.nudgeScale("default", "api", 2, 1);
    expect(mutations.pendingScale("default", "api")).toBe(3);

    const switching = clusters.switchCluster("staging");
    // Gone at the click, before the switch has awaited anything.
    expect(mutations.draftScales).toEqual({});
    await switching;
    expect(app.activeCluster).toBe("staging");
    await vi.advanceTimersByTimeAsync(SCALE_DEBOUNCE_MS * 2);

    expect(scaleDeployment).not.toHaveBeenCalled();
    expect(mutations.pendingScale("default", "api")).toBeNull();
  });

  it("is dropped by a kubeconfig reload that leaves no context to switch to", async () => {
    vi.useFakeTimers();
    vi.mocked(kubeconfigSources).mockResolvedValue({
      spec: "/home/u/.kube/config",
      sources: [{ path: "/home/u/.kube/config", exists: true, contexts: 0, shadowed: [] }],
      origin: "default", primary: "/home/u/.kube/config"
    });
    vi.mocked(listContexts).mockResolvedValue([]);
    mutations.nudgeScale("default", "api", 2, 1);

    await clusters.reloadKubeconfig("file-change");
    expect(app.activeCluster).toBeNull();
    expect(mutations.draftScales).toEqual({});
    await vi.advanceTimersByTimeAsync(SCALE_DEBOUNCE_MS * 2);
    expect(scaleDeployment).not.toHaveBeenCalled();
  });
});

/** kubeconfig_sources' typed errors (#740). */
const missing = {
  kind: "missing",
  origin: "default",
  spec: "/home/u/.kube/config",
  message: "kubeconfig file not found: /home/u/.kube/config",
} as const;
const malformedEnv = {
  kind: "unreadable",
  origin: "env",
  spec: "/home/u/bad.yaml",
  message: "failed to parse kubeconfig: did not find expected key at line 3",
} as const;

describe("reloadKubeconfig", () => {
  beforeEach(() => {
    toasts.items = [];
    settings.kubeconfigPaths.value = [];
    vi.mocked(kubeconfigSources).mockResolvedValue({
      spec: "/home/u/.kube/config",
      sources: [{ path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] }],
      origin: "default", primary: "/home/u/.kube/config"
    });
    vi.mocked(listContexts).mockResolvedValue([
      { name: "prod", cluster_server: null, namespace: "default", is_active: true, source: "/home/u/.kube/config" },
    ]);
  });

  it("passes the custom list to the backend and stores spec, sources and origin", async () => {
    settings.kubeconfigPaths.value = ["/custom/a", "/custom/b"];
    await clusters.reloadKubeconfig("preferences");
    expect(kubeconfigSources).toHaveBeenCalledWith(["/custom/a", "/custom/b"]);
    expect(app.kubeconfigPath).toBe("/home/u/.kube/config");
    expect(app.kubeconfigSources).toHaveLength(1);
    expect(app.kubeconfigOrigin).toBe("default");
    expect(listContexts).toHaveBeenCalledWith("/home/u/.kube/config");
    // The backend resolves what to watch from the same list (#740).
    expect(watchKubeconfig).toHaveBeenCalledWith(["/custom/a", "/custom/b"]);
  });

  it("(re)starts the file watcher with the custom list", async () => {
    await clusters.reloadKubeconfig("startup");
    await clusters.reloadKubeconfig("preferences");
    expect(watchKubeconfig).toHaveBeenCalledTimes(2);
    expect(watchKubeconfig).toHaveBeenLastCalledWith([]);
    await clusters.stopKubeconfigWatch();
    expect(unwatchKubeconfig).toHaveBeenCalledWith("kw1");
  });

  it("switches to the first context when the active one disappeared", async () => {
    app.activeCluster = "gone";
    const spy = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
    await clusters.reloadKubeconfig("file-change");
    expect(spy).toHaveBeenCalledWith("prod");
    spy.mockRestore();
  });

  it("keeps the view and reloads resources when the active context survives a file change", async () => {
    app.activeCluster = "prod";
    const load = vi.spyOn(resources, "load").mockResolvedValue(true);
    await clusters.reloadKubeconfig("file-change");
    expect(load).toHaveBeenCalled();
    expect(toasts.items.at(-1)?.message).toBe("Kubeconfig updated");
    load.mockRestore();
  });

  // #740: with no kubeconfig at start, the error is the backend's, typed, with
  // where it looked; the watch still starts, on the list's origin.
  it("with no kubeconfig at start, keeps the missing error and its origin and still watches", async () => {
    settings.kubeconfigPaths.value = [];
    vi.mocked(kubeconfigSources).mockRejectedValue(missing);
    await expect(clusters.reloadKubeconfig("startup")).resolves.toBe(false);
    expect(app.kubeconfigPath).toBe("/home/u/.kube/config");
    expect(app.kubeconfigSources).toEqual([]);
    expect(app.kubeconfigOrigin).toBe("default");
    expect(clusters.contexts).toEqual([]);
    expect(clusters.error).toBe(missing.message);
    expect(clusters.errorKind).toBe("missing");
    expect(clusters.loaded).toBe(true);
    expect(listContexts).not.toHaveBeenCalled();
    expect(watchKubeconfig).toHaveBeenCalledWith([]);
  });

  // #740 comment: KUBECONFIG names a malformed file, ~/.kube/config does not exist.
  it("with a malformed KUBECONFIG file at start, keeps the parse error and the env origin", async () => {
    settings.kubeconfigPaths.value = [];
    vi.mocked(kubeconfigSources).mockRejectedValue(malformedEnv);
    await expect(clusters.reloadKubeconfig("startup")).resolves.toBe(false);
    expect(app.kubeconfigOrigin).toBe("env");
    expect(app.kubeconfigPath).toBe("/home/u/bad.yaml");
    expect(clusters.error).toBe(malformedEnv.message);
    expect(clusters.errorKind).toBe("unreadable");
    expect(listContexts).not.toHaveBeenCalled();
    expect(watchKubeconfig).toHaveBeenCalledWith([]);
  });

  // #740 comment: the onboarding reads clusters.error, not only a toast.
  it("startup with a broken custom list toasts, records the error and watches the list", async () => {
    settings.kubeconfigPaths.value = ["/bad"];
    clusters.contexts = [];
    vi.mocked(kubeconfigSources).mockRejectedValue({
      kind: "unreadable",
      origin: "custom",
      spec: "/bad",
      message: "/bad is not a kubeconfig file",
    });
    await expect(clusters.reloadKubeconfig("startup")).resolves.toBe(false);
    expect(app.kubeconfigOrigin).toBe("custom");
    expect(app.kubeconfigPath).toBe("");
    expect(clusters.contexts).toEqual([]);
    expect(clusters.error).toBe("/bad is not a kubeconfig file");
    expect(clusters.errorKind).toBe("unreadable");
    expect(toasts.items.at(-1)?.message).toBe("Could not load kubeconfig: /bad is not a kubeconfig file");
    expect(listContexts).not.toHaveBeenCalled();
    expect(watchKubeconfig).toHaveBeenCalledWith(["/bad"]);
  });

  it("an untyped load failure reads as unreadable from the list's origin", async () => {
    settings.kubeconfigPaths.value = [];
    vi.mocked(kubeconfigSources).mockRejectedValue(new Error("ipc down"));
    await clusters.reloadKubeconfig("startup");
    expect(app.kubeconfigOrigin).toBe("default");
    expect(clusters.error).toBe("ipc down");
    expect(clusters.errorKind).toBe("unreadable");
  });

  // #740: the first ~/.kube/config, created while the app runs, loads its contexts.
  it("a kubeconfig created after an empty start loads and becomes the active cluster", async () => {
    settings.kubeconfigPaths.value = [];
    app.activeCluster = null;
    vi.mocked(kubeconfigSources).mockRejectedValueOnce(missing);
    await clusters.reloadKubeconfig("startup");
    const sw = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
    await expect(clusters.reloadKubeconfig("file-change")).resolves.toBe(true);
    expect(clusters.contexts.map((c) => c.name)).toEqual(["prod"]);
    expect(clusters.error).toBeNull();
    expect(clusters.errorKind).toBeNull();
    expect(app.kubeconfigPath).toBe("/home/u/.kube/config");
    expect(sw).toHaveBeenCalledWith("prod");
    expect(toasts.items.at(-1)?.message).toBe("Kubeconfig updated");
    // The watch started at startup already covers ~/.kube.
    expect(watchKubeconfig).toHaveBeenCalledTimes(1);
    sw.mockRestore();
  });

  // #740: a file change that still loads nothing says why, as at startup.
  it("a file change that fails with nothing loaded shows the new failure", async () => {
    settings.kubeconfigPaths.value = [];
    vi.mocked(kubeconfigSources).mockRejectedValueOnce(missing);
    await clusters.reloadKubeconfig("startup");
    toasts.items = [];
    // ~/.kube appeared, still without a config: nothing new to say.
    vi.mocked(kubeconfigSources).mockRejectedValueOnce(missing);
    await expect(clusters.reloadKubeconfig("file-change")).resolves.toBe(false);
    expect(clusters.errorKind).toBe("missing");
    expect(toasts.items).toEqual([]);
    // Then a config that does not parse.
    const malformed = { ...malformedEnv, origin: "default", spec: "/home/u/.kube/config" } as const;
    vi.mocked(kubeconfigSources).mockRejectedValueOnce(malformed);
    await expect(clusters.reloadKubeconfig("file-change")).resolves.toBe(false);
    expect(clusters.error).toBe(malformed.message);
    expect(clusters.errorKind).toBe("unreadable");
    expect(app.kubeconfigOrigin).toBe("default");
    expect(toasts.items.at(-1)?.message).toBe(`Could not load kubeconfig: ${malformed.message}`);
  });

  it("file-change load failure keeps the active cluster and does not switch", async () => {
    app.activeCluster = "prod";
    clusters.contexts = [
      { name: "prod", cluster_server: null, namespace: "default", is_active: true },
    ];
    vi.mocked(kubeconfigSources).mockRejectedValue(new Error("broken"));
    const sw = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
    const load = vi.spyOn(resources, "load").mockResolvedValue(true);
    await expect(clusters.reloadKubeconfig("file-change")).resolves.toBe(false);
    expect(app.activeCluster).toBe("prod");
    expect(sw).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(toasts.items.some((t) => t.message === "Kubeconfig updated")).toBe(false);
    expect(toasts.items.some((t) => t.tone === "err")).toBe(true);
    sw.mockRestore();
    load.mockRestore();
  });

  it("file-change re-pick yields to an in-flight switch", async () => {
    app.activeCluster = "gone";
    app.connecting = "prod";
    const sw = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
    await clusters.reloadKubeconfig("file-change");
    expect(sw).not.toHaveBeenCalled();
    sw.mockRestore();
    app.connecting = null;
  });

  it("file-change updates connection state via retry", async () => {
    app.activeCluster = "prod";
    let toastsAtRetry = -1;
    const retry = vi.spyOn(clusters, "retry").mockImplementation(async () => {
      toastsAtRetry = toasts.items.filter((t) => t.message === "Kubeconfig updated").length;
    });
    await clusters.reloadKubeconfig("file-change");
    expect(retry).toHaveBeenCalled();
    expect(toastsAtRetry).toBe(1);
    retry.mockRestore();
  });

  it("clears state when the reloaded kubeconfig has no contexts", async () => {
    vi.mocked(listContexts).mockResolvedValue([]);
    app.activeCluster = "prod";
    clusters.connectionState = "connected";
    const stop = vi.spyOn(resources, "stopWatching").mockResolvedValue();
    await clusters.reloadKubeconfig("file-change");
    expect(app.activeCluster).toBeNull();
    expect(clusters.connectionState).toBe("unknown");
    expect(stop).toHaveBeenCalled();
    stop.mockRestore();
  });

  it("reports a failed re-switch as a toast instead of throwing", async () => {
    app.activeCluster = "gone";
    const spy = vi.spyOn(clusters, "switchCluster").mockRejectedValue(new Error("boom"));
    await expect(clusters.reloadKubeconfig("preferences")).resolves.toBe(true);
    expect(toasts.items.at(-1)).toMatchObject({
      message: "Failed to switch context: boom",
      tone: "err",
    });
    spy.mockRestore();
  });

  it("does not reload resources while a switch is in flight", async () => {
    app.activeCluster = "prod";
    app.connecting = "prod";
    const load = vi.spyOn(resources, "load").mockResolvedValue(true);
    await clusters.reloadKubeconfig("file-change");
    expect(load).not.toHaveBeenCalled();
    expect(toasts.items.at(-1)?.message).toBe("Kubeconfig updated");
    load.mockRestore();
    app.connecting = null;
  });
});

describe("identityFor", () => {
  it("reads the saved color before contexts are loaded (pop-out log window)", () => {
    clusters.identityColors = {};
    settings.identityColors.value = { prod: "teal", old: "pink" };
    expect(clusters.identityFor("prod")).toBe("teal");
    expect(clusters.identityFor("old")).toBe("magenta");
  });

  it("falls back to the default for a context it has never seen", () => {
    clusters.identityColors = {};
    settings.identityColors.value = {};
    expect(clusters.identityFor("nowhere")).toBe("blue");
  });
});
