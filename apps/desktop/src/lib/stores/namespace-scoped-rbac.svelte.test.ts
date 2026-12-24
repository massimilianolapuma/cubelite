import { beforeEach, describe, expect, it, vi } from "vitest";

// A user whose RBAC covers only some namespaces (#764): a refusal is an answer
// of the cluster, and a refused "All namespaces" falls back once to the
// namespace of the kubeconfig context.

vi.mock("#lib/tauri.ts", () => ({
  listContexts: vi.fn(),
  setContext: vi.fn(async () => undefined),
  probeCluster: vi.fn(),
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(),
  listEvents: vi.fn(),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  clusterCapacity: vi.fn(async () => []),
  listServices: vi.fn(async () => ({ items: [], failed: [] })),
  listIngresses: vi.fn(async () => ({ items: [], failed: [] })),
  listConfigMaps: vi.fn(async () => ({ items: [], failed: [] })),
  listSecrets: vi.fn(async () => ({ items: [], failed: [] })),
  listHelmReleases: vi.fn(async () => ({ items: [], failed: [] })),
  listNodes: vi.fn(async () => []),
  watchResources: vi.fn(async () => "w"),
  unwatchResources: vi.fn(async () => undefined),
  kubeconfigSources: vi.fn(),
  watchKubeconfig: vi.fn(async () => "kw1"),
  unwatchKubeconfig: vi.fn(async () => undefined),
  integrationsDetect: vi.fn(async () => null),
  discoverResourceKinds: vi.fn(async () => []),
  listResourceTable: vi.fn(async () => ({ columns: [], failed: [], items: [] })),
}));
vi.mock("./cluster-settings.svelte", () => ({
  clusterSettings: { load: vi.fn(async () => undefined), lockReason: vi.fn(() => null) },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import {
  listDeployments,
  listEvents,
  listNamespaces,
  listPodMetrics,
  listPods,
  probeCluster,
  watchResources,
  type ContextInfo,
  type DeploymentInfo,
  type EventInfo,
  type PodInfo,
  type ScopedList,
} from "#lib/tauri.ts";
import type { NamespaceSelection } from "#lib/namespace-scope.ts";
import { NEEDS_NAMESPACE_LIST } from "#lib/list-state.ts";
import { app } from "./app.svelte";
import { clusters } from "./clusters.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { countFor } from "./nav-counts.svelte";
import { resources } from "./resources.svelte";
import { settings } from "./settings.svelte";
import { installLocalStorageMock } from "./storage-mock";
import { toasts } from "./toasts.svelte";
import { scoped } from "./scoped-mock";

const kc = "/home/u/.kube/config";

/** What the backend sends for a refusal: kube's error, the Status after the message. */
const forbidden = (what: string) =>
  `kubernetes client error: ApiError: ${what} is forbidden: User "dev" cannot list resource "${what}" in API group "" at the cluster scope (Status { status: Some(Failure), code: 403, reason: "Forbidden" })`;
const UNAUTHORIZED =
  'kubernetes client error: ApiError: Unauthorized (Status { status: Some(Failure), code: 401, reason: "Unauthorized" })';
const TIMEOUT = "kubernetes client error: ServiceError: client error (Connect)";

const context = (name: string, namespace: string): ContextInfo => ({
  name,
  cluster_server: `https://${name}:6443`,
  namespace,
  is_active: name === "prod",
});

const pod = (name: string, namespace: string): PodInfo => ({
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
});

const reachable = {
  context: "",
  reachable: true,
  version: "v1.30.0",
  node_count: null,
  pod_count: null,
  issue_pod_count: null,
  capacity: null,
  error: null,
};

/** The namespaces the user may list, by context; a context missing here allows everything. */
let allowed: Record<string, string[]>;

/** As the backend: all namespaces reject, a set answers with who refused. */
async function answer<T>(
  what: string,
  cluster: string | undefined,
  selection: NamespaceSelection,
  rows: (namespace: string) => T[],
): Promise<ScopedList<T>> {
  const mine = allowed[cluster ?? ""];
  if (selection === null) {
    if (mine) throw forbidden(what);
    return scoped(rows("any"));
  }
  const refuses = (ns: string) => mine !== undefined && !mine.includes(ns);
  return scoped(
    selection.filter((ns) => !refuses(ns)).flatMap(rows),
    selection.filter(refuses).map((namespace) => ({ namespace, message: forbidden(what), forbidden: true })),
  );
}

const toastTexts = () => toasts.items.map((t) => t.message);
const podCalls = (cluster: string) =>
  vi
    .mocked(listPods)
    .mock.calls.filter(([, , c]) => c === cluster)
    .map(([, ns]) => ns);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  vi.useRealTimers();
  installLocalStorageMock();
  settings.identityColors.value = {};
  settings.refreshInterval.value = 0;
  await resources.stopWatching();
  resources.stopAutoRefresh();
  vi.clearAllMocks();
  allowed = {};
  vi.mocked(probeCluster).mockReset().mockResolvedValue(reachable);
  vi.mocked(listPods).mockReset().mockImplementation((_kc, ns, c) => answer("pods", c, ns, (name) => [pod(`${c}-pod`, name)]));
  vi.mocked(listEvents).mockReset().mockImplementation((_kc, ns, c) => answer("events", c, ns, () => []));
  vi.mocked(listDeployments).mockReset().mockImplementation((_kc, ns, c) => answer("deployments", c, ns, () => []));
  vi.mocked(listNamespaces).mockReset().mockImplementation(async (_kc, c) =>
    (await answer("namespaces", c, null, () => [{ name: `${c}-ns`, phase: "Active" }])).items,
  );
  app.kubeconfigPath = kc;
  app.activeCluster = "prod";
  app.connecting = null;
  app.view = "pods";
  app.resetForClusterSwitch();
  clusters.contexts = [context("prod", "default"), context("scoped", "team-a"), context("lab", "lab-ns")];
  clusters.connectionState = "unknown";
  clusters.unreachableReason = null;
  namespaceAccess.reset();
  for (const t of toasts.items) toasts.dismiss(t.id);
  resources.clear();
});

describe("a refusal is an answer of the cluster (#764)", () => {
  it("403 on the pods: the cluster answered, and the list says it was refused", async () => {
    vi.mocked(listPods).mockRejectedValue(forbidden("pods"));
    expect(await resources.load()).toBe(true);
    expect(resources.error).toBeNull();
    expect(resources.listError("pods")).toContain("forbidden");
    expect(resources.namespacesForbidden).toBe(false);
  });

  it("403 on the namespaces, with a permitted one selected: the lists load", async () => {
    app.selectNamespaces(["team-a"]);
    vi.mocked(listNamespaces).mockRejectedValue(forbidden("namespaces"));
    expect(await resources.load()).toBe(true);
    expect(resources.error).toBeNull();
    expect(resources.pods).toHaveLength(1);
    expect(resources.namespacesForbidden).toBe(true);
    // What follows an answered load runs: metrics, for one.
    expect(listPodMetrics).toHaveBeenCalledWith(kc, ["team-a"], "prod");
  });

  it("403 on both: the cluster answered", async () => {
    allowed = { prod: [] };
    expect(await resources.load()).toBe(true);
    expect(resources.error).toBeNull();
    expect(resources.namespacesForbidden).toBe(true);
  });

  it.each([
    ["the pods time out, the namespaces are refused", TIMEOUT, forbidden("namespaces"), TIMEOUT],
    ["the pods are refused, the namespaces time out", forbidden("pods"), TIMEOUT, TIMEOUT],
    ["the pods are refused, the namespaces answer 401", forbidden("pods"), UNAUTHORIZED, UNAUTHORIZED],
  ])("%s: not answering, for the reason that is not the refusal", async (_name, podsError, nsError, reason) => {
    vi.mocked(listPods).mockRejectedValue(podsError);
    vi.mocked(listNamespaces).mockRejectedValue(nsError);
    expect(await resources.load()).toBe(false);
    expect(resources.error).toBe(reason);
  });

  it("a namespace list read again is no longer refused; a cleared store is not either", async () => {
    app.selectNamespaces(["team-a"]);
    vi.mocked(listNamespaces).mockRejectedValueOnce(forbidden("namespaces"));
    await resources.load();
    expect(resources.namespacesForbidden).toBe(true);
    await resources.load();
    expect(resources.namespacesForbidden).toBe(false);
    vi.mocked(listNamespaces).mockRejectedValueOnce(forbidden("namespaces"));
    await resources.load();
    resources.clear();
    expect(resources.namespacesForbidden).toBe(false);
  });

  it("a refused list keeps no rows of the namespace shown before: not in the counts, not in the warnings", async () => {
    app.selectNamespaces(["team-a"]);
    const warning = { event_type: "Warning", namespace: "team-a", object: "pod/x", count: 1 } as unknown as EventInfo;
    vi.mocked(listEvents).mockResolvedValueOnce(scoped([warning]));
    await resources.load();
    expect(countFor("pods")?.value).toBe(1);
    expect(resources.warningEvents).toHaveLength(1);

    allowed = { prod: ["team-a"] };
    app.selectNamespaces(null);
    await resources.load();
    expect(resources.pods).toEqual([]);
    expect(resources.warningEvents).toEqual([]);
    // Not a zero either: nobody counted them.
    expect(countFor("pods")).toBeNull();
    expect(countFor("deployments")).toBeNull();
    expect(countFor("events")).toBeNull();
  });

  it("All with the deployments and the namespaces refused: they need the list, and nobody is said to refuse each", async () => {
    vi.mocked(listNamespaces).mockRejectedValue(forbidden("namespaces"));
    vi.mocked(listDeployments).mockRejectedValue(forbidden("deployments"));
    resources.deployments = [{ name: "old" } as unknown as DeploymentInfo];
    expect(await resources.load()).toBe(true);
    expect(vi.mocked(listDeployments).mock.calls).toEqual([[kc, null, "prod"]]);
    expect(resources.pods).toHaveLength(1);
    expect(resources.listError("deployments")).toBe(NEEDS_NAMESPACE_LIST);
    // Not known, so neither rows nor a count: the sidebar and the Overview tile read these.
    expect(resources.deployments).toEqual([]);
    expect(resources.listRefused("deployments")).toBe(true);
    expect(countFor("deployments")).toBeNull();
  });

  it("All with only the namespaces refused: the deployments are there, in one request", async () => {
    vi.mocked(listNamespaces).mockRejectedValue(forbidden("namespaces"));
    vi.mocked(listDeployments).mockResolvedValue(scoped([{ name: "web", namespace: "x" } as DeploymentInfo]));
    expect(await resources.load()).toBe(true);
    expect(listDeployments).toHaveBeenCalledTimes(1);
    expect(countFor("deployments")?.value).toBe(1);
  });

  it("a late answer for a cluster no longer active is dropped, its namespaces with it", async () => {
    const late = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const loading = resources.load();
    app.activeCluster = "lab";
    late.resolve(scoped([]));
    await loading;
    expect(resources.namespaces).toEqual([]);
    expect(resources.mainLoaded).toBe(false);
  });
});

describe("the health probe refused (#764)", () => {
  it("a 403 on /version goes on to the lists instead of landing unreachable", async () => {
    allowed = { scoped: ["team-a"] };
    vi.mocked(probeCluster).mockResolvedValue({
      ...reachable,
      reachable: false,
      error:
        'kubernetes client error: ApiError: forbidden: User "dev" cannot get path "/version" (Status { code: 403, reason: "Forbidden" })',
    });
    await clusters.switchCluster("scoped");
    expect(clusters.connectionState).toBe("connected");
    expect(resources.pods).toHaveLength(1);
  });

  it("a 401 on /version is still unreachable", async () => {
    vi.mocked(probeCluster).mockResolvedValue({ ...reachable, reachable: false, error: UNAUTHORIZED });
    await clusters.switchCluster("scoped");
    expect(clusters.connectionState).toBe("unreachable");
    expect(listPods).not.toHaveBeenCalled();
  });
});

describe("All namespaces refused at connect (#764)", () => {
  const NOTICE =
    "You are not allowed to list pods in every namespace of scoped. Showing team-a, the namespace of this context in the kubeconfig.";

  beforeEach(() => {
    allowed = { scoped: ["team-a", "team-b"] };
  });

  it("a switch falls back to the context's namespace, says so once and watches only it", async () => {
    await clusters.switchCluster("scoped");
    expect(clusters.connectionState).toBe("connected");
    expect(app.namespaces).toEqual(["team-a"]);
    expect(app.fellBackTo).toBe("team-a");
    expect(podCalls("scoped")).toEqual([null, ["team-a"]]);
    expect(resources.pods.map((p) => p.namespace)).toEqual(["team-a"]);
    expect(toastTexts()).toEqual([NOTICE]);
    expect(vi.mocked(watchResources).mock.calls.map(([, kind, ns]) => [kind, ns])).toEqual([
      ["pod", ["team-a"]],
      ["deployment", ["team-a"]],
    ]);
    expect(namespaceAccess.allRefused("scoped")).toBe(true);
    expect(resources.loading).toBe(false);
  });

  it("the app's first connect falls back too", async () => {
    await clusters.connectFirst("scoped");
    expect(app.activeCluster).toBe("scoped");
    expect(app.namespaces).toEqual(["team-a"]);
    expect(clusters.connectionState).toBe("connected");
    expect(toastTexts()).toEqual([NOTICE]);
  });

  it("the toast goes with a switch away: it speaks of a cluster no longer on screen", async () => {
    await clusters.switchCluster("scoped");
    expect(toastTexts()).toEqual([NOTICE]);
    await clusters.switchCluster("lab");
    expect(toasts.items).toEqual([]);
  });

  it("a cluster that lists everything stays on All, also when it refuses later", async () => {
    await clusters.switchCluster("lab");
    expect(app.namespaces).toBeNull();
    allowed = { lab: ["lab-ns"] };
    await resources.load();
    await clusters.retry();
    expect(app.namespaces).toBeNull();
    expect(app.fellBackTo).toBeNull();
    expect(toasts.items).toEqual([]);
  });

  it("an explicit All is respected by the refresh and by Reconnect, and takes the notice away", async () => {
    await clusters.switchCluster("scoped");
    app.selectNamespaces(null);
    expect(app.fellBackTo).toBeNull();
    await resources.load();
    await clusters.retry();
    expect(app.namespaces).toBeNull();
    expect(clusters.connectionState).toBe("connected");
    expect(resources.listError("pods")).toContain("forbidden");
    expect(toastTexts()).toEqual([NOTICE]);
  });

  it("All chosen while the first load runs is a choice: no fallback", async () => {
    const first = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(first.promise);
    const switching = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(listPods).toHaveBeenCalled());
    app.selectNamespaces(null);
    first.reject(forbidden("pods"));
    await switching;
    expect(app.namespaces).toBeNull();
    expect(toasts.items).toEqual([]);
  });

  it("refreshes and retries on the fallback namespace do not repeat the toast", async () => {
    await clusters.switchCluster("scoped");
    await resources.load();
    await clusters.retry();
    expect(app.namespaces).toEqual(["team-a"]);
    expect(app.fellBackTo).toBe("team-a");
    expect(toasts.items).toHaveLength(1);
  });

  it("the fallback namespace refused too: connected, the refusal in the list, no third try", async () => {
    allowed = { scoped: [] };
    clusters.contexts = [context("prod", "default"), context("scoped", "default")];
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([null, ["default"]]);
    expect(clusters.connectionState).toBe("connected");
    expect(app.namespaces).toEqual(["default"]);
    expect(resources.listRefused("pods")).toBe(true);
    expect(toastTexts()).toEqual([
      "You are not allowed to list pods in every namespace of scoped, nor in default, the namespace kubectl uses for this context.",
    ]);
  });

  it("the context names what cannot be a namespace: stays on All, its refusal in the list", async () => {
    clusters.contexts = [context("prod", "default"), context("scoped", "Team_A")];
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([null]);
    expect(clusters.connectionState).toBe("connected");
    expect([app.namespaces, app.fellBackTo]).toEqual([null, null]);
    expect(resources.listRefused("pods")).toBe(true);
    expect(toasts.items).toEqual([]);
  });

  it("superseded by a cluster that falls back to a namespace of the same name: one toast, its own", async () => {
    allowed = { scoped: ["team-a"], twin: ["team-a"] };
    clusters.contexts = [...clusters.contexts, context("twin", "team-a")];
    const late = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementation((_kc, ns, c) =>
      c === "scoped" && ns?.[0] === "team-a" ? late.promise : answer("pods", c, ns, () => []),
    );
    const first = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(app.fellBackTo).toBe("team-a"));
    await clusters.switchCluster("twin");
    late.resolve(scoped([]));
    await first;
    expect(toastTexts()).toEqual([NOTICE.replace("scoped", "twin")]);
  });

  it("unreachable first, answered on Retry: that Retry is the connect", async () => {
    vi.mocked(probeCluster).mockResolvedValueOnce({ ...reachable, reachable: false, error: TIMEOUT });
    await clusters.switchCluster("scoped");
    expect(clusters.connectionState).toBe("unreachable");
    await clusters.retry();
    expect(clusters.connectionState).toBe("connected");
    expect(app.namespaces).toEqual(["team-a"]);
  });

  it("a transport failure beside the refusal lands unreachable, without a fallback", async () => {
    vi.mocked(listNamespaces).mockRejectedValue(TIMEOUT);
    await clusters.switchCluster("scoped");
    expect(clusters.connectionState).toBe("unreachable");
    expect(clusters.unreachableReason).toBe(TIMEOUT);
    expect(app.namespaces).toBeNull();
  });

  it("cancelled during the fallback's load: the old cluster is back as it was, no notice left", async () => {
    await clusters.switchCluster("lab");
    app.selectNamespaces(["team-x"]);
    const second = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementation((_kc, ns, c) =>
      c === "scoped" && ns?.[0] === "team-a" ? second.promise : answer("pods", c, ns, () => []),
    );
    const switching = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(app.fellBackTo).toBe("team-a"));
    await clusters.cancelSwitch();
    second.resolve(scoped([]));
    await switching;
    expect(app.activeCluster).toBe("lab");
    expect(app.namespaces).toEqual(["team-x"]);
    expect(app.fellBackTo).toBeNull();
    expect(toasts.items).toEqual([]);
  });

  it("a cancelled switch away brings back an explicit All, or the notice, without a second fallback", async () => {
    const said = vi.spyOn(toasts, "push");
    await clusters.switchCluster("scoped");
    const cancelSwitchToLab = async () => {
      vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
      expect(app.fellBackTo).toBeNull();
      await clusters.cancelSwitch();
    };
    await cancelSwitchToLab();
    expect([app.activeCluster, app.namespaces, app.fellBackTo]).toEqual(["scoped", ["team-a"], "team-a"]);
    app.selectNamespaces(null);
    await cancelSwitchToLab();
    expect([app.activeCluster, app.namespaces, app.fellBackTo]).toEqual(["scoped", null, null]);
    expect(said).toHaveBeenCalledTimes(1);
    said.mockRestore();
  });

  it("superseded by another switch: the refusal answering late changes nothing there", async () => {
    const late = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementation((_kc, ns, c) =>
      c === "scoped" ? late.promise : answer("pods", c, ns, () => []),
    );
    const first = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(podCalls("scoped")).toHaveLength(1));
    const second = clusters.switchCluster("lab");
    late.reject(forbidden("pods"));
    await Promise.all([first, second]);
    expect(app.activeCluster).toBe("lab");
    expect(app.namespaces).toBeNull();
    expect(app.fellBackTo).toBeNull();
    expect(toasts.items).toEqual([]);
    expect(resources.namespaces.map((n) => n.name)).toEqual(["lab-ns"]);
  });

  it("a Retry overtaken by a switch leaves the new cluster's state and watches alone", async () => {
    app.activeCluster = "scoped";
    const late = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const retrying = clusters.retry();
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    late.reject(forbidden("pods"));
    await retrying;
    expect(clusters.connectionState).toBe("unknown");
    expect(watchResources).not.toHaveBeenCalled();
    await clusters.cancelSwitch();
  });

  it("a refresh that overtakes the connect's load falls back, and the connect waits for it to start its watches", async () => {
    // As when the timer fires during a slow first load: the overtaken load
    // returns first, and says nothing of the cluster.
    const overtaken = deferred<ScopedList<PodInfo>>();
    const refresh = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(overtaken.promise).mockReturnValueOnce(refresh.promise);
    const switching = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(podCalls("scoped")).toHaveLength(1));
    const timer = resources.load();
    overtaken.reject(forbidden("pods"));
    await new Promise((resolve) => setTimeout(resolve));
    expect(app.connecting).toBe("scoped");
    expect(watchResources).not.toHaveBeenCalled();
    refresh.reject(forbidden("pods"));
    await Promise.all([timer, switching]);
    expect([app.namespaces, clusters.connectionState]).toEqual([["team-a"], "connected"]);
    expect(vi.mocked(watchResources).mock.calls.map(([, , ns]) => ns)).toEqual([["team-a"], ["team-a"]]);
  });
});

describe("a fallback whose first load gets no answer (#804)", () => {
  const NOTICE =
    "You are not allowed to list pods in every namespace of scoped. Showing team-a, the namespace of this context in the kubeconfig.";

  /** scoped refuses all, falls back to team-a, and team-a's pods time out. */
  beforeEach(async () => {
    allowed = { scoped: ["team-a", "team-b"] };
    vi.mocked(listPods).mockRejectedValueOnce(forbidden("pods")).mockRejectedValueOnce(TIMEOUT);
    await clusters.switchCluster("scoped");
    expect([clusters.connectionState, app.namespaces, app.fellBackTo]).toEqual(["unreachable", ["team-a"], "team-a"]);
    expect(toasts.items).toEqual([]);
  });

  it("the Retry that gets one says it, once", async () => {
    vi.mocked(listPods).mockRejectedValueOnce(TIMEOUT);
    await clusters.retry();
    expect(toasts.items).toEqual([]);
    await clusters.retry();
    expect(toastTexts()).toEqual([NOTICE]);
    await resources.load();
    await clusters.retry();
    expect(toasts.items).toHaveLength(1);
  });

  it("so does any other load, a refresh for one, and it says what the pods answered", async () => {
    allowed = { scoped: [] };
    await resources.load();
    expect(toastTexts()).toEqual([
      "You are not allowed to list pods in every namespace of scoped, nor in team-a, the namespace of this context in the kubeconfig.",
    ]);
  });

  it.each([[["team-b"]], [["team-a"]], [null]])("a choice before that, %j, says nothing", async (chosen) => {
    app.selectNamespaces(chosen);
    await clusters.retry();
    await resources.load();
    expect(clusters.connectionState).toBe("connected");
    expect(toasts.items).toEqual([]);
  });

  it("a switch before that says nothing, there or on the way back to one that lists everything", async () => {
    await clusters.switchCluster("lab");
    allowed = {};
    await clusters.switchCluster("scoped");
    expect(app.fellBackTo).toBeNull();
    expect(toasts.items).toEqual([]);
  });

  it("a switch cancelled before that says nothing, whether it had left the cluster or not", async () => {
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.fellBackTo, clusters.connectionState]).toEqual(["scoped", "team-a", "connected"]);
    await resources.load();
    expect(toasts.items).toEqual([]);
  });

  it("the same when it is cancelled while the watches still stop", async () => {
    const stopping = deferred<void>();
    const stop = vi.spyOn(resources, "stopWatching").mockReturnValueOnce(stopping.promise);
    void clusters.switchCluster("lab");
    await clusters.cancelSwitch();
    stopping.resolve();
    expect([app.activeCluster, clusters.connectionState]).toEqual(["scoped", "connected"]);
    await resources.load();
    expect(toasts.items).toEqual([]);
    stop.mockRestore();
  });
});

it("a fallback that comes while a switch away starts is not said (#804)", async () => {
  allowed = { scoped: ["team-a"] };
  const first = deferred<ScopedList<PodInfo>>();
  vi.mocked(listPods).mockReturnValueOnce(first.promise);
  const connecting = clusters.connectFirst("scoped");
  const stopping = deferred<void>();
  const stop = vi.spyOn(resources, "stopWatching").mockReturnValueOnce(stopping.promise);
  const switching = clusters.switchCluster("lab");
  first.reject(forbidden("pods"));
  await connecting;
  expect([app.activeCluster, app.fellBackTo]).toEqual(["scoped", "team-a"]);
  expect(toasts.items).toEqual([]);
  stopping.resolve();
  await switching;
  expect(toasts.items).toEqual([]);
  stop.mockRestore();
});

describe("the namespaces typed on a cluster (#764)", () => {
  it("belong to that cluster, once each, and are there again after a switch back", async () => {
    await clusters.switchCluster("scoped");
    namespaceAccess.remember("scoped", "team-c");
    namespaceAccess.remember("scoped", "team-c");
    await clusters.switchCluster("lab");
    expect(namespaceAccess.typedOn("lab")).toEqual([]);
    expect(namespaceAccess.typedOn("scoped")).toEqual(["team-c"]);
  });

  it("a cluster-wide list that works again is no longer marked refused", async () => {
    allowed = { prod: [] };
    await resources.load();
    expect(namespaceAccess.allRefused("prod")).toBe(true);
    allowed = {};
    await resources.load();
    expect(namespaceAccess.allRefused("prod")).toBe(false);
  });
});
