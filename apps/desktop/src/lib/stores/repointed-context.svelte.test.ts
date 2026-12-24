import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A context name is not a cluster: a kubeconfig reload can make the active one
// mean another server. The stores are the real ones; the backend is a
// kubeconfig (which file wins the name, which server it gives) and one set of
// objects per server.

interface File {
  source: string;
  server: string;
  /** The files its cluster and its user come from, when not `source`. */
  cluster?: string;
  user?: string;
  /** The digest of its CA, and what stands for the rest of the connection. */
  ca?: string;
  mark?: string;
}
/** What each kubeconfig spec holds: context name → its file and its server. */
let specs: Record<string, Record<string, File>>;
/** The spec `kubeconfig_sources` resolves the list to. */
let resolved = "";
/** Where that list comes from. */
let origin: tauri.KubeconfigOrigin = "custom";
/** Requests that reached a server, as "<command> <server>". */
let sent: string[] = [];

function serverOf(spec: string, context: string | undefined): string {
  const file = specs[spec]?.[context ?? ""];
  if (!file) throw new Error(`context ${context} not found`);
  return file.server;
}
function ask<T>(command: string, spec: string, context: string | undefined, answer: (server: string) => T): T {
  const server = serverOf(spec, context);
  sent.push(`${command} ${server}`);
  return answer(server);
}

vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/tauri.ts")>();
  const answer = (name: string) => (name.startsWith("list") ? { items: [], failed: [] } : undefined);
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [name, typeof value === "function" ? vi.fn(async () => answer(name)) : value]),
  );
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import * as tauri from "#lib/tauri.ts";
import type { ContextInfo, DeploymentInfo, PodInfo } from "#lib/tauri.ts";
import { activeClusterRef, clusterRef, elsewhere, onScreen, refKey } from "./cluster-ref";
import { app } from "./app.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { clusters } from "./clusters.svelte";
import { dynamic } from "./dynamic.svelte";
import { health } from "./health.svelte";
import { integrations } from "./integrations.svelte";
import { lists } from "./lists.svelte";
import { logPanel } from "./logPanel.svelte";
import { mutations, SCALE_DEBOUNCE_MS } from "./mutations.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { namespaceMemory } from "./namespace-memory.svelte";
import { openedContexts } from "./opened-contexts.svelte";
import { portforward } from "./portforward.svelte";
import { resourceEditor } from "./resourceEditor.svelte";
import { resources } from "./resources.svelte";
import { settings } from "./settings.svelte";
import { installLocalStorageMock } from "./storage-mock";
import { toasts } from "./toasts.svelte";
import { scoped } from "./scoped-mock";

const A = "https://a:6443";
const B = "https://b:6443";
const LAB = "https://lab:6443";
const lab: File = { source: "/x/lab.yaml", server: LAB };
const BOTH = "/x/a.yaml:/x/b.yaml";
const ONLY_B = "/x/b.yaml";
const HOME = "/home/u/.kube/config";
const MEMORY = "cubelite.namespaces.byContext";

const podOf = (server: string): PodInfo => ({
  name: "db-0",
  namespace: "default",
  phase: "Running",
  ready: true,
  restarts: 0,
  ready_containers: 1,
  total_containers: 1,
  node: server,
  pod_ip: null,
  qos_class: null,
  containers: [],
  has_controller: true,
  labels: {},
  creation_timestamp: null,
});
const deploymentOf = (server: string) =>
  ({ name: "api", namespace: "default", replicas: server === A ? 5 : 2, images: [], conditions: [] }) as unknown as DeploymentInfo;

const contextsOf = (spec: string): ContextInfo[] =>
  Object.entries(specs[spec] ?? {}).map(([name, file]) => ({
    name,
    cluster_server: file.server,
    namespace: "default",
    source: file.source,
    cluster_source: file.cluster ?? file.source,
    user_source: file.user ?? file.source,
    cluster_ca: file.ca ?? null,
    connection_mark: file.mark ?? "as before",
    is_active: name === "default",
  }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const nodes = () => resources.pods.map((p) => p.node);
let namespaces: Record<string, string[]>;

beforeEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  installLocalStorageMock();
  sent = [];
  specs = {
    [BOTH]: { default: { source: "/x/a.yaml", server: A }, lab },
    [ONLY_B]: { default: { source: "/x/b.yaml", server: B }, lab },
    [HOME]: { default: { source: HOME, server: A }, lab },
  };
  namespaces = { [A]: ["default"], [B]: ["default"], [LAB]: ["default"] };
  resolved = BOTH;
  origin = "custom";
  vi.mocked(tauri.kubeconfigSources).mockImplementation(async () => ({
    spec: resolved,
    sources: [],
    origin,
    primary: origin === "default" ? HOME : null,
  }));
  vi.mocked(tauri.listContexts).mockImplementation(async (spec) => contextsOf(spec ?? ""));
  vi.mocked(tauri.clusterSettings).mockRejectedValue(new Error("none"));
  vi.mocked(tauri.listDrains).mockResolvedValue([]);
  vi.mocked(tauri.probeCluster).mockImplementation(async (spec, context) =>
    ask("probe", spec, context, () => ({ context, reachable: true, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: null })),
  );
  vi.mocked(tauri.listPods).mockImplementation(async (spec, _ns, c) => ask("pods", spec, c, (s) => scoped([podOf(s)])));
  vi.mocked(tauri.listDeployments).mockImplementation(async (spec, _ns, c) => ask("deployments", spec, c, (s) => scoped([deploymentOf(s)])));
  vi.mocked(tauri.listNamespaces).mockImplementation(async (spec, c) =>
    ask("namespaces", spec, c, (s) => (namespaces[s] ?? ["default"]).map((name) => ({ name, status: "Active" }) as unknown as tauri.NamespaceInfo)),
  );
  vi.mocked(tauri.listEvents).mockResolvedValue(scoped([]));
  vi.mocked(tauri.listPodMetrics).mockResolvedValue(scoped([]));
  vi.mocked(tauri.clusterCapacity).mockResolvedValue([]);
  vi.mocked(tauri.discoverResourceKinds).mockResolvedValue([]);
  let watch = 0;
  vi.mocked(tauri.watchResources).mockImplementation(async (spec, kind, _ns, c) => ask("watch", spec, c, (s) => `${s} ${kind} ${++watch}`));
  vi.mocked(tauri.restartDeployment).mockImplementation(async (spec, _ns, _n, c) => ask("restart", spec, c, () => undefined));
  vi.mocked(tauri.scaleDeployment).mockImplementation(async (spec, _ns, _n, r, c) => ask(`scale ${r}`, spec, c, () => undefined));
  let forward = 0;
  vi.mocked(tauri.startPortForward).mockImplementation(async (spec, _ns, _p, _l, _r, c) => ask("forward", spec, c, () => ({ id: `f${++forward}`, localPort: 5432 })));
  vi.mocked(tauri.getPodContainers).mockResolvedValue([]);
  toasts.items = [];
  settings.refreshInterval.value = 0;
  settings.kubeconfigPaths.value = [];
  namespaceMemory.turnOff();
  portforward.sessions = [];
  app.connecting = null;
  app.view = "overview";
  clusters.contexts = [];
  app.activeCluster = null;
  await clusters.reloadKubeconfig("startup");
  await clusters.connectFirst("default");
  expect(nodes()).toEqual([A]);
  sent = [];
});

afterEach(async () => {
  await resources.stopWatching();
  resourceEditor.close();
});

describe.each(["preferences", "file-change"] as const)("the active context means another server after a reload (%s)", (reason) => {
  /** The default context goes from server A to B: another file wins it, or its file changed. */
  function repoint(): void {
    if (reason === "preferences") resolved = ONLY_B;
    else specs[BOTH].default = { source: "/x/a.yaml", server: B };
  }

  it("shows the new server's rows and watches it; the old watches are stopped", async () => {
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(nodes()).toEqual([B]);
    expect(resources.deployments.map((d) => d.replicas)).toEqual([2]);
    expect(clusters.connectionState).toBe("connected");
    expect(vi.mocked(tauri.unwatchResources).mock.calls.map(([id]) => id.split(" ")[0])).toEqual([A, A]);
    expect(sent.filter((s) => s.startsWith("watch"))).toEqual([`watch ${B}`, `watch ${B}`]);
  });

  it("does not refresh the new server by the old one's timer when it does not answer", async () => {
    settings.refreshInterval.value = 10;
    vi.useFakeTimers();
    resources.startAutoRefresh();
    try {
      repoint();
      vi.mocked(tauri.listPods).mockReset().mockRejectedValue(new Error("down"));
      await clusters.reloadKubeconfig(reason);
      expect(clusters.connectionState).toBe("unreachable");
      expect(tauri.listPods).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(tauri.listPods).toHaveBeenCalledTimes(1);
    } finally {
      resources.stopAutoRefresh();
      vi.useRealTimers();
    }
  });

  it("clears the old rows in the same step as the new path: nothing on screen can be acted on", async () => {
    repoint();
    const contexts = deferred<ContextInfo[]>();
    vi.mocked(tauri.listContexts).mockReturnValueOnce(contexts.promise);
    const pods = deferred<void>();
    const list = vi.mocked(tauri.listPods).getMockImplementation()!;
    vi.mocked(tauri.listPods).mockImplementation(async (...args) => {
      await pods.promise;
      return list(...args);
    });
    const reloading = clusters.reloadKubeconfig(reason);
    await vi.waitFor(() => expect(tauri.listContexts).toHaveBeenCalledTimes(2));
    // The contexts are not known yet: the rows and the path are still those of one kubeconfig.
    expect([app.kubeconfigPath, nodes()]).toEqual([BOTH, [A]]);
    contexts.resolve(contextsOf(resolved));
    await vi.waitFor(() => expect(nodes()).toEqual([]));
    expect(app.kubeconfigPath).toBe(resolved);
    expect(resources.deployments).toEqual([]);
    expect(clusters.connectionState).toBe("unknown");
    pods.resolve();
    await reloading;
    expect(nodes()).toEqual([B]);
  });

  it("a scale held in the debounce is dropped", async () => {
    vi.useFakeTimers();
    mutations.nudgeScale("default", "api", 5, -1);
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(mutations.draftScales).toEqual({});
    await vi.advanceTimersByTimeAsync(SCALE_DEBOUNCE_MS * 2);
    expect(tauri.scaleDeployment).not.toHaveBeenCalled();
  });

  it("closes the panel and the filters, and keeps the view", async () => {
    app.view = "pods";
    app.selectedPod = resources.pods[0];
    app.selectedDeployment = resources.deployments[0];
    app.podFilter = "db";
    lists.toggleStatus("pods", "Running");
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect([app.selectedPod, app.selectedDeployment, app.podFilter, app.view]).toEqual([null, null, "", "pods"]);
    app.view = "dashboard";
  });

  it("stops the port forwards and the logs", async () => {
    await portforward.start("default", "db-0", 0, 5432);
    await logPanel.openFor({ namespace: "default", name: "db-0" });
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(portforward.sessions).toEqual([]);
    expect(tauri.stopPortForward).toHaveBeenCalledTimes(1);
    expect(logPanel.open).toBe(false);
  });

  it("what was started before is no longer of the cluster on screen, and says where it went", async () => {
    const before = activeClusterRef()!;
    const answer = deferred<undefined>();
    vi.mocked(tauri.restartDeployment).mockReturnValueOnce(answer.promise);
    const restarting = mutations.restartDeployment("default", "api");
    expect(mutations.isRestarting("default", "api")).toBe(true);
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(onScreen(before)).toBe(false);
    expect(refKey(before, "default", "api")).not.toBe(refKey(activeClusterRef()!, "default", "api"));
    expect(elsewhere(before)).toBe(" on the previous server of default");
    expect(mutations.isRestarting("default", "api")).toBe(false);
    sent = [];
    answer.resolve(undefined);
    await restarting;
    expect(toasts.items.at(-1)?.message).toBe("Rollout restart of api triggered on the previous server of default");
    expect(sent).toEqual([]);
  });

  it("closes the resources editor and a pending unlock of the context", async () => {
    app.view = "deployments";
    vi.mocked(tauri.resourceFacts).mockReturnValue(new Promise(() => {}));
    void resourceEditor.open(resources.deployments[0]);
    clusterSettings.pendingUnlock = { name: "default", on: { server: A, ca: null }, duration: "always" };
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(resourceEditor.target).toBeNull();
    expect(clusterSettings.pendingUnlock).toBeNull();
  });

  it("forgets what the session learned of the context: its kinds, its integrations, its namespaces", async () => {
    const found = { elasticsearch: null, prometheus: null, elasticServices: [], prometheusServices: [] };
    integrations.detected = { default: found as unknown as tauri.DetectedIntegrations };
    namespaceAccess.remember("default", "of-a");
    vi.mocked(tauri.integrationsDetect).mockRejectedValue(new Error("no"));
    vi.mocked(tauri.discoverResourceKinds).mockReturnValue(new Promise(() => {}));
    expect(dynamic.customKnown).toBe(true);
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(dynamic.customKnown).toBe(false);
    expect(integrations.detected.default).toBeUndefined();
    expect(namespaceAccess.typedOn("default")).toEqual([]);
    // The backend keeps a connection per context to its Elasticsearch and Prometheus.
    expect(tauri.elasticDisconnect).toHaveBeenCalledWith("default");
    expect(tauri.prometheusDisconnect).toHaveBeenCalledWith("default");
    vi.mocked(tauri.discoverResourceKinds).mockResolvedValue([]);
    vi.mocked(tauri.integrationsDetect).mockResolvedValue(undefined as never);
  });

  it("does not touch the remembered namespaces, also when the new server lacks them", async () => {
    namespaces[A] = ["default", "of-a"];
    namespaceMemory.turnOn();
    app.selectNamespaces(["default", "of-a"]);
    const saved = window.localStorage.getItem(MEMORY);
    const write = vi.spyOn(window.localStorage, "setItem");
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(app.namespaces).toEqual(["default"]);
    expect(write.mock.calls.filter(([key]) => key.includes("namespaces"))).toEqual([]);
    expect(window.localStorage.getItem(MEMORY)).toBe(saved);
  });

  it("nor by the fallback of a server that refuses all namespaces", async () => {
    namespaceMemory.turnOn();
    const forbidden = new Error('pods is forbidden: User "u" cannot list resource "pods" (code: 403)');
    vi.mocked(tauri.listPods).mockImplementation(async (_spec, ns) => {
      if (ns === null) throw forbidden;
      return scoped([podOf(B)]);
    });
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(app.fellBackTo).toBe("default");
    expect(window.localStorage.getItem(MEMORY)).toBeNull();
  });

  it("a retry of the old server that is still running lands nothing", async () => {
    const pods = deferred<ReturnType<typeof scoped<PodInfo>>>();
    vi.mocked(tauri.listPods).mockReturnValueOnce(pods.promise);
    const retrying = clusters.retry();
    repoint();
    vi.mocked(tauri.listPods).mockRejectedValueOnce(new Error("b is down"));
    await clusters.reloadKubeconfig(reason);
    expect(clusters.connectionState).toBe("unreachable");
    pods.resolve(scoped([podOf(A)]));
    await retrying;
    expect([clusters.connectionState, clusters.unreachableReason, nodes()]).toEqual(["unreachable", "b is down", []]);
  });

  it("a load of the old server that answers late does not make the new one, unreachable, connected (#796)", async () => {
    const pods = deferred<ReturnType<typeof scoped<PodInfo>>>();
    vi.mocked(tauri.listPods).mockReturnValueOnce(pods.promise);
    const refreshing = resources.load();
    repoint();
    vi.mocked(tauri.listPods).mockRejectedValueOnce(new Error("b is down"));
    await clusters.reloadKubeconfig(reason);
    pods.resolve(scoped([podOf(A)]));
    await refreshing;
    expect([clusters.connectionState, clusters.unreachableReason, nodes()]).toEqual(["unreachable", "b is down", []]);
    // Its own next answer does.
    await resources.load();
    expect([clusters.connectionState, nodes()]).toEqual(["connected", [B]]);
  });

  it("says so", async () => {
    repoint();
    await clusters.reloadKubeconfig(reason);
    expect(toasts.items.map((t) => t.message)).toEqual([
      "default changed in the kubeconfig: its data was loaded again, its port forwards and logs were stopped",
    ]);
  });
});

describe("a reload that leaves the active context as it is", () => {
  it.each(["preferences", "file-change"] as const)("keeps what is on screen (%s)", async (reason) => {
    await portforward.start("default", "db-0", 0, 5432);
    app.view = "pods";
    app.selectedPod = resources.pods[0];
    app.podFilter = "db";
    const pod = resources.pods[0];
    const seen: number[] = [];
    const stop = $effect.root(() => {
      $effect.pre(() => {
        seen.push(resources.pods.length);
      });
    });
    // Another file is added, and another context moves.
    specs[`${BOTH}:/x/c.yaml`] = { ...specs[BOTH], lab: { source: "/x/c.yaml", server: "https://c:6443" } };
    resolved = `${BOTH}:/x/c.yaml`;
    await clusters.reloadKubeconfig(reason);
    stop();
    expect(app.selectedPod).toEqual(pod);
    expect(app.podFilter).toBe("db");
    expect(portforward.sessions).toHaveLength(1);
    expect(tauri.stopPortForward).not.toHaveBeenCalled();
    expect(nodes()).toEqual([A]);
    expect(seen).not.toContain(0);
    if (reason === "preferences") expect(sent.filter((s) => s.startsWith("pods"))).toEqual([]);
    app.selectedPod = null;
  });

  it("a kubeconfig whose contexts cannot be read changes nothing, and Preferences puts its list back", async () => {
    resolved = ONLY_B;
    vi.mocked(tauri.listContexts).mockRejectedValueOnce(new Error("bad yaml"));
    expect(await clusters.reloadKubeconfig("preferences")).toBe(false);
    expect([app.kubeconfigPath, nodes()]).toEqual([BOTH, [A]]);
    expect(toasts.items.at(-1)?.message).toBe("Could not load kubeconfig: bad yaml");
  });

  it("an older reload that answers after a newer one does not bring the old kubeconfig back", async () => {
    const first = deferred<ContextInfo[]>();
    vi.mocked(tauri.listContexts).mockReturnValueOnce(first.promise);
    const older = clusters.reloadKubeconfig("file-change");
    await vi.waitFor(() => expect(tauri.listContexts).toHaveBeenCalledTimes(2));
    resolved = ONLY_B;
    const newer = clusters.reloadKubeconfig("preferences");
    await newer;
    first.resolve(contextsOf(BOTH));
    expect(await older).toBe(true);
    expect([app.kubeconfigPath, nodes()]).toEqual([ONLY_B, [B]]);
  });

  it.each(["loads", "fails"])("a Preferences reload overtaken by a file change that %s late still watches the new list", async (how) => {
    const contexts = deferred<ContextInfo[]>();
    vi.mocked(tauri.listContexts).mockReturnValueOnce(how === "loads" ? contexts.promise : contexts.promise.then(() => Promise.reject(new Error("late"))));
    vi.mocked(tauri.watchKubeconfig).mockClear();
    settings.kubeconfigPaths.value = ["/x/b.yaml"];
    resolved = ONLY_B;
    const preferences = clusters.reloadKubeconfig("preferences");
    await vi.waitFor(() => expect(tauri.listContexts).toHaveBeenCalledTimes(2));
    await clusters.reloadKubeconfig("file-change");
    expect(tauri.watchKubeconfig).not.toHaveBeenCalled();
    toasts.items = [];
    contexts.resolve(contextsOf(ONLY_B));
    expect(await preferences).toBe(true);
    expect(vi.mocked(tauri.watchKubeconfig).mock.calls).toEqual([[["/x/b.yaml"]]]);
    expect(toasts.items).toEqual([]);
    expect(nodes()).toEqual([B]);
  });

  it("a context that was away for a while and comes back with another server is another one", async () => {
    await clusters.switchCluster("lab");
    const { default: before, ...rest } = specs[BOTH];
    specs[BOTH] = rest;
    await clusters.reloadKubeconfig("file-change");
    const count = app.repointsOf("default") ?? 0;
    specs[BOTH] = { ...rest, default: { ...before, server: B } };
    await clusters.reloadKubeconfig("file-change");
    expect(app.repointsOf("default")).toBe(count + 1);
    vi.mocked(tauri.discoverResourceKinds).mockClear();
    await clusters.switchCluster("default");
    expect(tauri.discoverResourceKinds).toHaveBeenCalledWith(BOTH, "default");
  });

  it("another context that moved is discovered again when it is opened", async () => {
    await clusters.switchCluster("lab");
    await clusters.switchCluster("default");
    vi.mocked(tauri.discoverResourceKinds).mockClear();
    specs[BOTH].lab = { source: "/x/lab.yaml", server: "https://lab2:6443" };
    await clusters.reloadKubeconfig("preferences");
    expect(tauri.discoverResourceKinds).not.toHaveBeenCalled();
    await clusters.switchCluster("lab");
    expect(vi.mocked(tauri.discoverResourceKinds).mock.calls.map(([, c]) => c)).toEqual(["lab"]);
  });
});

describe("a reload while a switch is in flight", () => {
  it("whose target now means another server starts it again, and Cancel still goes back", async () => {
    const probe = deferred<tauri.ClusterHealthInfo>();
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(probe.promise);
    await portforward.start("default", "db-0", 0, 5432);
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    const second = deferred<tauri.ClusterHealthInfo>();
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(second.promise);
    specs[BOTH].lab = { source: "/x/lab.yaml", server: "https://lab2:6443" };
    void clusters.reloadKubeconfig("file-change");
    await vi.waitFor(() => expect(tauri.probeCluster).toHaveBeenCalledTimes(2));
    expect(app.connecting).toBe("lab");
    await clusters.cancelSwitch();
    expect([app.activeCluster, nodes()]).toEqual(["default", [A]]);
    expect(portforward.sessions).toHaveLength(1);
  });

  it("whose target now means another server lands on that one, with nothing of the first", async () => {
    const pods = deferred<ReturnType<typeof scoped<PodInfo>>>();
    vi.mocked(tauri.listPods).mockReturnValueOnce(pods.promise);
    const switching = clusters.switchCluster("lab");
    await vi.waitFor(() => expect(tauri.listPods).toHaveBeenCalledTimes(2));
    specs[BOTH].lab = { source: "/x/lab.yaml", server: "https://lab2:6443" };
    await clusters.reloadKubeconfig("file-change");
    pods.resolve(scoped([podOf(LAB)]));
    await switching;
    expect([app.activeCluster, app.connecting, nodes()]).toEqual(["lab", null, ["https://lab2:6443"]]);
    expect(clusters.connectionState).toBe("connected");
  });

  it("a Cancel back to a context that changed meanwhile opens it anew: no panel, forward or log of the old one", async () => {
    await portforward.start("default", "db-0", 0, 5432);
    await logPanel.openFor({ namespace: "default", name: "db-0" });
    app.view = "pods";
    app.selectedPod = resources.pods[0];
    app.podFilter = "db";
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    // The switch goes on: only where it came from has changed.
    expect(app.connecting).toBe("lab");
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.view, nodes()]).toEqual(["default", "pods", [B]]);
    expect([app.selectedPod, app.podFilter]).toEqual([null, ""]);
    expect(portforward.sessions).toEqual([]);
    expect(logPanel.open).toBe(false);
  });

  it("the same before the switch has made its target active", async () => {
    app.selectedPod = resources.pods[0];
    vi.mocked(tauri.setContext).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(tauri.setContext).toHaveBeenCalledTimes(1));
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    vi.mocked(tauri.discoverResourceKinds).mockClear();
    vi.mocked(tauri.integrationsDetect).mockClear();
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.selectedPod, nodes()]).toEqual(["default", null, [B]]);
    // Forgotten with the old server, and it never stopped being the active one: asked again.
    expect(vi.mocked(tauri.discoverResourceKinds).mock.calls.map(([, c]) => c)).toEqual(["default"]);
    expect(dynamic.customKnown).toBe(true);
    expect(vi.mocked(tauri.integrationsDetect).mock.calls.map(([, c]) => c)).toEqual(["default"]);
  });

  it("a Cancel back to it does not start the refresh the old server had", async () => {
    expect(resources.autoRefresh).toBe(true);
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    vi.mocked(tauri.listPods).mockRejectedValue(new Error("down"));
    await clusters.cancelSwitch();
    expect([app.activeCluster, clusters.connectionState, resources.autoRefresh]).toEqual(["default", "unreachable", false]);
  });

  it("a Cancel back to it goes to the view left, and says nothing of its state until it answers", async () => {
    app.view = "dashboard";
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect([app.activeCluster, app.view]).toEqual(["lab", "overview"]));
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    const pods = deferred<ReturnType<typeof scoped<PodInfo>>>();
    vi.mocked(tauri.listPods).mockReturnValueOnce(pods.promise);
    const returning = clusters.cancelSwitch();
    expect([app.activeCluster, app.view, clusters.connectionState]).toEqual(["default", "dashboard", "unknown"]);
    pods.resolve(scoped([podOf(B)]));
    await returning;
    expect(clusters.connectionState).toBe("connected");
  });

  it("started from All Clusters and started again lands on the cluster, not on All Clusters", async () => {
    app.view = "dashboard";
    const write = deferred<undefined>();
    vi.mocked(tauri.setContext).mockReturnValueOnce(write.promise);
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(tauri.setContext).toHaveBeenCalledTimes(1));
    specs[BOTH].lab = { source: "/x/lab.yaml", server: "https://lab2:6443" };
    const before = app.repointsOf("lab");
    const reloading = clusters.reloadKubeconfig("file-change");
    await vi.waitFor(() => expect(app.repointsOf("lab")).not.toBe(before));
    write.resolve(undefined);
    await reloading;
    expect([app.activeCluster, app.view, nodes()]).toEqual(["lab", "overview", ["https://lab2:6443"]]);
    expect(app.memoryFollows).toBe(false);
  });

  describe("Cancel, when the cluster left is gone from the kubeconfig", () => {
    beforeEach(async () => {
      await portforward.start("default", "db-0", 0, 5432);
      await logPanel.openFor({ namespace: "default", name: "db-0" });
    });
    const goes = async () => {
      specs[BOTH] = { lab };
      await clusters.reloadKubeconfig("file-change");
      expect(app.connecting).toBe("lab");
      await clusters.cancelSwitch();
      expect(portforward.sessions).toEqual([]);
      expect(logPanel.open).toBe(false);
    };

    it("its forwards and logs stop, with the target active", async () => {
      vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
      await goes();
      expect([app.activeCluster, clusters.connectionState]).toEqual(["lab", "unreachable"]);
    });

    it("the same with the target only written", async () => {
      const write = deferred<undefined>();
      vi.mocked(tauri.setContext).mockReturnValueOnce(write.promise);
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(tauri.setContext).toHaveBeenCalledTimes(1));
      await goes();
      write.resolve(undefined);
      expect([app.activeCluster, clusters.connectionState]).toEqual(["lab", "unreachable"]);
    });

    it("before the target was written, no cluster is left to show", async () => {
      vi.mocked(tauri.unwatchResources).mockReturnValue(new Promise(() => {}));
      void clusters.switchCluster("lab");
      await goes();
      vi.mocked(tauri.unwatchResources).mockResolvedValue(undefined);
      expect([app.activeCluster, app.view, nodes()]).toEqual([null, "dashboard", []]);
    });
  });

  it("does not touch the remembered namespaces on that Cancel, nor on the switch started again", async () => {
    namespaces[A] = ["default", "of-a"];
    namespaces[LAB] = ["default", "of-lab"];
    namespaceMemory.turnOn();
    app.selectNamespaces(["default", "of-a"]);
    namespaceMemory.store("lab", ["default", "of-lab"]);
    const saved = window.localStorage.getItem(MEMORY);
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    namespaces["https://lab2:6443"] = ["default"];
    specs[BOTH].lab = { source: "/x/lab.yaml", server: "https://lab2:6443" };
    await clusters.reloadKubeconfig("file-change");
    expect([app.activeCluster, app.namespaces]).toEqual(["lab", ["default"]]);
    expect(window.localStorage.getItem(MEMORY)).toBe(saved);

    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("default");
    await vi.waitFor(() => expect(app.activeCluster).toBe("default"));
    specs[BOTH].lab = { source: "/x/lab.yaml", server: LAB };
    namespaces[LAB] = ["default"];
    await clusters.reloadKubeconfig("file-change");
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.namespaces]).toEqual(["lab", ["default"]]);
    expect(window.localStorage.getItem(MEMORY)).toBe(saved);
  });
});

describe("a port forward still starting", () => {
  /** A forward to db-0 on default, asked for and not answered yet. */
  function forwarding() {
    const answer = deferred<{ id: string; localPort: number }>();
    vi.mocked(tauri.startPortForward).mockReturnValueOnce(answer.promise);
    const starting = portforward.start("default", "db-0", 0, 5432);
    return async () => {
      answer.resolve({ id: "late", localPort: 40001 });
      return starting;
    };
  }

  it("when a switch lands is stopped", async () => {
    const answered = forwarding();
    await clusters.switchCluster("lab");
    expect(await answered()).toBe(false);
    expect(portforward.sessions).toEqual([]);
    expect(tauri.stopPortForward).toHaveBeenCalledWith("late");
  });

  it("when a reload makes the context another server is stopped", async () => {
    const answered = forwarding();
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    expect(await answered()).toBe(false);
    expect(portforward.sessions).toEqual([]);
    expect(toasts.items.at(-1)?.message).toBe("Port forward to db-0 on the previous server of default stopped: the cluster changed");
  });

  it("is kept through a cancelled switch, as the ones that run", async () => {
    await portforward.start("default", "db-0", 0, 80);
    const answered = forwarding();
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    expect(await answered()).toBe(true);
    expect(portforward.sessions).toHaveLength(2);
    expect(tauri.stopPortForward).not.toHaveBeenCalled();
  });
});

describe("which contexts count as opened", () => {
  const opened = (name: string) => openedContexts.has(clusters.contexts.find((c) => c.name === name)!);
  beforeEach(() => openedContexts.reset());

  it("one the user switches to, from the moment it becomes active", async () => {
    vi.mocked(tauri.setContext).mockResolvedValueOnce(undefined);
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    expect(opened("lab")).toBe(false);
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    expect(opened("lab")).toBe(true);
    await clusters.cancelSwitch();
  });

  it("the one the app starts on", async () => {
    await clusters.connectFirst("default");
    expect([opened("default"), opened("lab")]).toEqual([true, false]);
  });

  it("the active one, on the server a reload gives it", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    expect(opened("default")).toBe(true);
  });

  it("not one whose context could not be written", async () => {
    vi.mocked(tauri.setContext).mockRejectedValueOnce(new Error("read-only file"));
    await clusters.switchCluster("lab");
    expect(opened("lab")).toBe(false);
  });
});

describe("connecting by itself", () => {
  const NEW = "https://new:6443";
  const dropped: File = { source: "/home/u/.kube/dropped.yaml", server: NEW };
  const NOW_ELSEWHERE =
    "default now comes from another kubeconfig file, /home/u/.kube/dropped.yaml. It was closed, with its port forwards and logs: open it to use it.";
  const opened = (name: string) => openedContexts.has(clusters.contexts.find((c) => c.name === name)!);
  /** Nothing of a cluster is on screen, nothing was asked of any, and none is recorded as opened by it. */
  function expectClosed(): void {
    expect(sent).toEqual([]);
    expect([app.activeCluster, app.connecting, app.view, nodes()]).toEqual([null, null, "dashboard", []]);
    expect(clusters.connectionState).toBe("unknown");
    expect(portforward.sessions).toEqual([]);
    expect(logPanel.open).toBe(false);
  }

  beforeEach(async () => {
    // Default resolution: ~/.kube/config, and what is found beside it.
    origin = "default";
    specs[BOTH] = { default: { source: HOME, server: A }, lab };
    await clusters.reloadKubeconfig("preferences");
    openedContexts.reset();
    clusters.contexts.filter((c) => c.name === "default").forEach((c) => openedContexts.record(c));
    toasts.items = [];
    vi.clearAllMocks();
    sent = [];
  });

  describe("at the start", () => {
    const first = (context: Partial<ContextInfo>, from: tauri.KubeconfigOrigin = "default") => {
      openedContexts.reset();
      app.kubeconfigOrigin = from;
      clusters.contexts = [{ name: "new", cluster_server: NEW, namespace: "default", is_active: true, source: dropped.source, ...context }];
      return clusters.firstContext();
    };

    it("not to the current context of a file found in ~/.kube and never opened", () => {
      expect(first({})).toBeNull();
    });

    it("to the one of ~/.kube/config, or of a file the user chose", () => {
      expect(first({ source: HOME })).toBe("new");
      expect(first({}, "env")).toBe("new");
      expect(first({}, "custom")).toBe("new");
    });

    it("not to one of ~/.kube/config whose cluster or user is another file's", () => {
      expect(first({ source: HOME, cluster_source: HOME, user_source: HOME })).toBe("new");
      expect(first({ source: HOME, cluster_source: HOME, user_source: dropped.source })).toBeNull();
      expect(first({ source: HOME, cluster_source: dropped.source, user_source: HOME })).toBeNull();
      // Defined nowhere: nothing runs and nothing is sent.
      expect(first({ source: HOME, cluster_source: HOME, user_source: null })).toBe("new");
    });

    it("with no ~/.kube/config, the first file found is not taken for it", () => {
      app.kubeconfigSources = [{ path: dropped.source, exists: true, contexts: 1, shadowed: [] }];
      expect(first({ cluster_source: dropped.source, user_source: dropped.source })).toBeNull();
    });

    it("to one that was opened, from these files and on this server only", () => {
      first({});
      const now = clusters.contexts[0];
      openedContexts.record({ ...now, source: "/home/u/.kube/other.yaml" });
      openedContexts.record({ ...now, cluster_server: "https://old:6443" });
      openedContexts.record({ ...now, user_source: HOME });
      openedContexts.record({ ...now, cluster_source: HOME });
      expect(clusters.firstContext()).toBeNull();
      openedContexts.record(now);
      expect(clusters.firstContext()).toBe("new");
    });
  });

  it("the active one now comes from a file found in ~/.kube: it is closed, and says which file", async () => {
    await portforward.start("default", "db-0", 0, 5432);
    await logPanel.openFor({ namespace: "default", name: "db-0" });
    mutations.nudgeScale("default", "api", 5, -1);
    app.view = "pods";
    app.selectedPod = resources.pods[0];
    app.podFilter = "db";
    clusterSettings.pendingUnlock = { name: "default", on: { server: A, ca: null }, duration: "always" };
    specs[BOTH].default = dropped;
    sent = [];
    await clusters.reloadKubeconfig("file-change");
    expectClosed();
    expect(tauri.discoverResourceKinds).not.toHaveBeenCalled();
    expect([app.selectedPod, app.podFilter, mutations.draftScales, clusterSettings.pendingUnlock]).toEqual([null, "", {}, null]);
    expect(opened("default")).toBe(false);
    expect(toasts.items.map((t) => t.message)).toEqual([NOW_ELSEWHERE]);
  });

  it.each([
    ["credentials", { user: dropped.source }],
    ["server", { cluster: dropped.source }],
  ])("its %s now come from such a file, its context does not: closed as well", async (what, from) => {
    // Same server: `kubectl config delete-user` in ~/.kube/config is enough.
    specs[BOTH].default = { source: HOME, server: A, ...from };
    await clusters.reloadKubeconfig("file-change");
    expectClosed();
    expect(opened("default")).toBe(false);
    expect(toasts.items.map((t) => t.message)).toEqual([
      `default now takes its ${what} from another kubeconfig file, /home/u/.kube/dropped.yaml. It was closed, with its port forwards and logs: open it to use it.`,
    ]);
  });

  it("its credentials move to a file the user chose: it is opened again", async () => {
    specs[BOTH].default = { source: HOME, server: A, user: dropped.source };
    await clusters.reloadKubeconfig("file-change");
    await clusters.switchCluster("default");
    specs[BOTH].default = { source: HOME, server: A };
    await clusters.reloadKubeconfig("file-change");
    expect([app.activeCluster, nodes()]).toEqual(["default", [A]]);
  });

  it("also with the server it had: the credentials are the other file's", async () => {
    specs[BOTH].default = { ...dropped, server: A };
    await clusters.reloadKubeconfig("file-change");
    expectClosed();
  });

  it("the file it was opened from gives it another server: it is opened again", async () => {
    await clusters.switchCluster("lab");
    sent = [];
    specs[BOTH].lab = { ...lab, server: NEW };
    await clusters.reloadKubeconfig("file-change");
    expect([app.activeCluster, nodes(), opened("lab")]).toEqual(["lab", [NEW], true]);
  });

  it("the same during a switch away from it: a Cancel opens it again", async () => {
    await clusters.switchCluster("lab");
    vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("default");
    await vi.waitFor(() => expect(app.activeCluster).toBe("default"));
    specs[BOTH].lab = { ...lab, server: NEW };
    await clusters.reloadKubeconfig("file-change");
    sent = [];
    await clusters.cancelSwitch();
    expect([app.activeCluster, nodes(), opened("lab")]).toEqual(["lab", [NEW], true]);
  });

  it("the active one goes and the current one is of a file never opened: All Clusters", async () => {
    specs[BOTH] = { new: dropped };
    vi.mocked(tauri.listContexts).mockImplementation(async (spec) => contextsOf(spec ?? "").map((c) => ({ ...c, is_active: true })));
    await clusters.reloadKubeconfig("file-change");
    expectClosed();
    expect(toasts.items.map((t) => t.message)).toEqual(["Kubeconfig updated"]);
  });

  describe("a switch whose target now comes from such a file ends", () => {
    const NOT_OPENED = "lab was not opened: it now comes from another kubeconfig file, /home/u/.kube/dropped.yaml. Open it to use it.";
    const messages = () => toasts.items.map((t) => t.message);
    /** A forward, a log and a view on default, then a switch to lab that got this far. */
    async function switching(reached: "active" | "written"): Promise<() => void> {
      await portforward.start("default", "db-0", 0, 5432);
      await logPanel.openFor({ namespace: "default", name: "db-0" });
      app.view = "pods";
      const write = deferred<undefined>();
      vi.mocked(tauri.setContext).mockClear();
      if (reached === "active") vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
      else vi.mocked(tauri.setContext).mockReturnValueOnce(write.promise);
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(reached === "active" ? tauri.probeCluster : tauri.setContext).toHaveBeenCalled());
      specs[BOTH].lab = dropped;
      sent = [];
      return () => write.resolve(undefined);
    }

    it.each(["active", "written"] as const)("back on the cluster left, with its forwards and logs (the target is %s)", async (reached) => {
      const written = await switching(reached);
      const reloading = clusters.reloadKubeconfig("file-change");
      await vi.waitFor(() => expect(messages()).toEqual([NOT_OPENED]));
      written();
      await reloading;
      expect([app.activeCluster, app.connecting, app.view, nodes()]).toEqual(["default", null, "pods", [A]]);
      expect(clusters.connectionState).toBe("connected");
      expect(portforward.sessions).toHaveLength(1);
      expect(logPanel.open).toBe(true);
      expect(vi.mocked(tauri.setContext).mock.calls.map((c) => c[0])).toEqual(["lab", "default"]);
      expect(sent.filter((s) => s.endsWith(NEW))).toEqual([]);
      expect(opened("lab")).toBe(false);
    });

    it("All Clusters when the cluster left is another one too, and says that it was closed", async () => {
      await switching("active");
      specs[BOTH].default = { source: HOME, server: B };
      await clusters.reloadKubeconfig("file-change");
      expectClosed();
      expect(messages()).toEqual([`${NOT_OPENED} default was closed, with its port forwards and logs.`]);
    });

    it("All Clusters when the cluster left is gone, and says that it was closed", async () => {
      await switching("active");
      delete specs[BOTH].default;
      await clusters.reloadKubeconfig("file-change");
      expectClosed();
      expect(messages()).toEqual([`${NOT_OPENED} default was closed, with its port forwards and logs.`]);
    });

    it("All Clusters when none was open, and nothing is said to be closed", async () => {
      app.activeCluster = null;
      vi.mocked(tauri.probeCluster).mockReturnValueOnce(new Promise(() => {}));
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
      specs[BOTH].lab = dropped;
      sent = [];
      await clusters.reloadKubeconfig("file-change");
      expectClosed();
      expect(messages()).toEqual([NOT_OPENED]);
    });

    it("the target is the cluster left, gone back to before the switch away ended: it was open, and is closed", async () => {
      vi.mocked(tauri.probeCluster).mockReturnValue(new Promise(() => {}));
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
      void clusters.switchCluster("default");
      await vi.waitFor(() => expect(app.activeCluster).toBe("default"));
      specs[BOTH].default = dropped;
      sent = [];
      await clusters.reloadKubeconfig("file-change");
      expectClosed();
      expect(messages()).toEqual([NOW_ELSEWHERE]);
    });
  });

  describe.each(["active", "written"] as const)("the cluster left moves to such a file during a switch (its target is %s)", (reached) => {
    let probe: ReturnType<typeof deferred<tauri.ClusterHealthInfo>>;
    let write: ReturnType<typeof deferred<undefined>>;
    const up = { context: "lab", reachable: true, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: null };

    beforeEach(async () => {
      await portforward.start("default", "db-0", 0, 5432);
      await logPanel.openFor({ namespace: "default", name: "db-0" });
      app.view = "pods";
      app.selectedPod = resources.pods[0];
      [probe, write] = [deferred(), deferred()];
      if (reached === "active") vi.mocked(tauri.probeCluster).mockReturnValueOnce(probe.promise);
      else vi.mocked(tauri.setContext).mockReturnValueOnce(write.promise);
      void clusters.switchCluster("lab");
      await vi.waitFor(() => expect(reached === "active" ? tauri.probeCluster : tauri.setContext).toHaveBeenCalled());
      specs[BOTH].default = dropped;
      sent = [];
      await clusters.reloadKubeconfig("file-change");
    });
    /** What the background asks of the clusters it checks. */
    const probed = async () => {
      sent = [];
      await health.probeAll();
      return sent.filter((s) => s.startsWith("probe"));
    };

    it("it is left at once, and not checked, while the switch goes on and lands", async () => {
      expect(app.connecting).toBe("lab");
      expect(app.activeCluster).toBe(reached === "active" ? "lab" : null);
      if (reached === "written") {
        expect(app.selectedPod).toBeNull();
        expect(portforward.sessions).toEqual([]);
        expect(logPanel.open).toBe(false);
      }
      expect(await probed()).toEqual(reached === "active" ? [`probe ${LAB}`] : []);
      write.resolve(undefined);
      probe.resolve(up);
      await vi.waitFor(() => expect(app.connecting).toBeNull());
      expect([app.activeCluster, nodes(), portforward.sessions]).toEqual(["lab", [LAB], []]);
      expect(sent.filter((s) => s.endsWith(NEW))).toEqual([]);
      expect(await probed()).toEqual([`probe ${LAB}`]);
    });

    it("Cancel ends on All Clusters and says why", async () => {
      vi.mocked(tauri.setContext).mockClear();
      sent = [];
      await clusters.cancelSwitch();
      expectClosed();
      expect(tauri.setContext).not.toHaveBeenCalled();
      expect(toasts.items.at(-1)?.message).toBe(NOW_ELSEWHERE);
      expect((await probed()).filter((s) => s.endsWith(NEW))).toEqual([]);
      write.resolve(undefined);
    });
  });
});

describe("a kubeconfig that says no current context", () => {
  const lab2: File = { source: "/x/new.yaml", server: "https://new:6443" };
  beforeEach(() => openedContexts.reset());

  it("starts on one that was opened before, else on none", () => {
    clusters.contexts = [
      { name: "new", cluster_server: "https://new:6443", namespace: "default", is_active: false },
      { name: "lab", cluster_server: LAB, namespace: "default", is_active: false },
    ];
    expect(clusters.firstContext()).toBeNull();
    openedContexts.record(clusters.contexts[1]);
    expect(clusters.firstContext()).toBe("lab");
    clusters.contexts = clusters.contexts.map((c) => ({ ...c, is_active: c.name === "new" }));
    expect(clusters.firstContext()).toBe("new");
  });

  it("when the active one goes, nothing never opened is connected to: All Clusters is shown", async () => {
    await portforward.start("default", "db-0", 0, 5432);
    app.view = "pods";
    specs[BOTH] = { new: lab2 };
    sent = [];
    await clusters.reloadKubeconfig("file-change");
    expect(sent).toEqual([]);
    expect([app.activeCluster, app.view, nodes()]).toEqual([null, "dashboard", []]);
    expect(portforward.sessions).toEqual([]);
  });

  it("when the active one goes, the app moves to one that was opened", async () => {
    openedContexts.record(contextsOf(BOTH).find((c) => c.name === "lab")!);
    specs[BOTH] = { new: lab2, lab };
    await clusters.reloadKubeconfig("file-change");
    expect([app.activeCluster, nodes()]).toEqual(["lab", [LAB]]);
  });
});

describe("an action taken before the app has seen the kubeconfig edited (#808)", () => {
  const MOVED = "default now means another server in the kubeconfig. Nothing was done.";
  /** As the backend: what the context means now is compared with what was sent, and a refusal is told. */
  function guarded(command: string, spec: string, context: string, expected: tauri.ExpectedCluster | null): undefined {
    const now = contextsOf(spec).find((c) => c.name === context);
    const same =
      now !== undefined &&
      expected?.cluster_server === now.cluster_server &&
      expected.source === now.source &&
      expected.cluster_source === now.cluster_source &&
      expected.user_source === now.user_source &&
      expected.cluster_ca === now.cluster_ca &&
      expected.connection_mark === now.connection_mark;
    if (!same) {
      const message = now ? MOVED : `${context} is no longer in the kubeconfig. Nothing was done.`;
      reloading = clusters.refusedOn(context, expected, message);
      throw { kind: "another_server", message };
    }
    sent.push(`${command} ${now.cluster_server}`);
  }
  let reloading: Promise<void> | null = null;
  const reads = () => vi.mocked(tauri.listContexts).mock.calls.length;
  const messages = () => toasts.items.map((t) => t.message);

  beforeEach(() => {
    reloading = null;
    vi.mocked(tauri.scaleDeployment).mockImplementation(async (spec, _ns, _n, r, c, e) => guarded(`scale ${r}`, spec, c, e));
    vi.mocked(tauri.restartDeployment).mockImplementation(async (spec, _ns, _n, c, e) => guarded("restart", spec, c, e));
    vi.mocked(tauri.deletePod).mockImplementation(async (spec, _ns, _n, c, e) => guarded("delete", spec, c, e));
  });

  it("goes out with what the context means, and is done when that is still so", async () => {
    await mutations.restartDeployment("default", "api");
    expect(sent.filter((s) => s.startsWith("restart"))).toEqual([`restart ${A}`]);
    expect(vi.mocked(tauri.restartDeployment).mock.calls[0].at(-1)).toEqual({
      cluster_server: A,
      source: "/x/a.yaml",
      cluster_source: "/x/a.yaml",
      user_source: "/x/a.yaml",
      cluster_ca: null,
      connection_mark: "as before",
    });
  });

  it("a scale held while the file is edited is not sent on: it is refused, said, and the lists are the new server's", async () => {
    vi.useFakeTimers();
    mutations.nudgeScale("default", "api", 5, -1);
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await vi.advanceTimersByTimeAsync(SCALE_DEBOUNCE_MS);
    vi.useRealTimers();
    expect(tauri.scaleDeployment).toHaveBeenCalledOnce();
    await reloading;
    expect(sent.filter((s) => s.startsWith("scale"))).toEqual([]);
    expect(nodes()).toEqual([B]);
    expect(messages()).toEqual([
      `Scale failed: ${MOVED} Its data was loaded again, its port forwards and logs were stopped`,
    ]);
  });

  it("the watch that then tells of the same edit says nothing more and loads nothing again", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await mutations.restartDeployment("default", "api");
    await reloading;
    const [said, loads] = [messages(), sent.length];
    await clusters.reloadKubeconfig("file-change");
    expect([messages(), sent.length]).toEqual([said, loads]);
    // Only that one: the next edit can be of something the list does not show, a token.
    await clusters.reloadKubeconfig("file-change");
    expect(messages()).toContain("Kubeconfig updated");
    expect(sent.length).toBeGreaterThan(loads);
  });

  it.each([
    ["the cluster did not answer", [tauri.listPods, tauri.listDeployments, tauri.listEvents]],
    ["one list failed", [tauri.listDeployments]],
  ])("%s with the credentials of before: the watch says nothing more, but loads again", async (_what, lists) => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    for (const list of lists) vi.mocked(list).mockRejectedValueOnce(new Error("Unauthorized"));
    await mutations.restartDeployment("default", "api");
    // The new token is written while that load still runs.
    await clusters.reloadKubeconfig("file-change");
    expect(messages()).toHaveLength(1);
    expect(clusters.connectionState).toBe("connected");
    for (const list of ["pods", "deployments", "events"] as const) expect(resources.listError(list)).toBeNull();
  });

  it("the watch that tells of it while its load still runs waits for that one, and starts no other", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    const before = vi.mocked(tauri.listDeployments).mock.calls.length;
    await mutations.restartDeployment("default", "api");
    await clusters.reloadKubeconfig("file-change");
    expect(clusters.connectionState).toBe("connected");
    expect(vi.mocked(tauri.listDeployments).mock.calls.length - before).toBe(1);
  });

  it("a refusal after which the kubeconfig still says the same loads again, and adds nothing to its words", async () => {
    // Its CA cannot be read: known only to the backend, or for as long as the file is away.
    const { expected } = activeClusterRef()!;
    toasts.push(`Delete failed: ${MOVED}`, "err");
    const loads = sent.length;
    await clusters.refusedOn("default", expected, MOVED);
    expect(messages()).toEqual([`Delete failed: ${MOVED}`]);
    expect(sent.length).toBeGreaterThan(loads);
  });

  it("an edit after the refused action, or told long after it, is loaded and said", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await mutations.restartDeployment("default", "api");
    await reloading;
    specs[BOTH].lab = { source: "/x/lab.yaml", server: A };
    await clusters.reloadKubeconfig("file-change");
    expect(messages()).toContain("Kubeconfig updated");

    specs[BOTH].default = { source: "/x/a.yaml", server: A };
    await mutations.restartDeployment("default", "api");
    await reloading;
    const loads = sent.length;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await clusters.reloadKubeconfig("file-change");
    vi.mocked(Date.now).mockRestore();
    expect(sent.length).toBeGreaterThan(loads);
  });

  it("an action that showed its refusal in its own dialog gets one toast, which says so", async () => {
    const before = activeClusterRef()!.expected;
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.refusedOn("default", before, MOVED);
    expect(messages()).toEqual([
      "Your last action was not done. default changed in the kubeconfig: its data was loaded again, its port forwards and logs were stopped",
    ]);
  });

  it.each([
    ["another CA", { ca: "other" }],
    ["another exec plugin, proxy or name to check", { mark: "other" }],
  ])("the same server and files with %s is another cluster: refused, then loaded again", async (_what, change) => {
    specs[BOTH].default = { source: "/x/a.yaml", server: A, ...change };
    const ref = activeClusterRef()!;
    expect(await mutations.restartDeployment("default", "api")).toBe(false);
    await reloading;
    expect(onScreen(ref)).toBe(false);
    expect(await mutations.restartDeployment("default", "api")).toBe(true);
  });

  it("a dialog opened before the reload and confirmed after it is refused, and nothing is read again", async () => {
    const before = activeClusterRef()!;
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    const read = reads();
    expect(await mutations.deletePod("default", "db-0", before)).toBe(false);
    await reloading;
    expect(sent.filter((s) => s.startsWith("delete"))).toEqual([]);
    expect(reads()).toBe(read);
    // The same button on the new rows goes to the new server.
    expect(await mutations.deletePod("default", "db-0")).toBe(true);
    expect(sent).toContain(`delete ${B}`);
  });

  it("the same server with a user of another file is another cluster too", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: A, user: "/x/b.yaml" };
    expect(await mutations.restartDeployment("default", "api")).toBe(false);
    await reloading;
    expect(activeClusterRef()!.expected?.user_source).toBe("/x/b.yaml");
    expect(await mutations.restartDeployment("default", "api")).toBe(true);
  });

  it("an unlock asked for a context that is not the active one closes too when that one moves", async () => {
    clusterSettings.pendingUnlock = { name: "lab", on: { server: LAB, ca: null }, duration: "always" };
    await clusters.reloadKubeconfig("file-change");
    expect(clusterSettings.pendingUnlock).not.toBeNull();
    specs[BOTH].lab = { source: "/x/lab.yaml", server: B };
    await clusters.reloadKubeconfig("file-change");
    expect(clusterSettings.pendingUnlock).toBeNull();
    expect(vi.mocked(tauri.clusterSettings).mock.lastCall).toEqual([
      [
        { name: "default", server: A, ca: null },
        { name: "lab", server: B, ca: null },
      ],
    ]);
  });

  it("two refusals at once read the kubeconfig once", async () => {
    specs[BOTH].default = { source: "/x/a.yaml", server: B };
    const read = reads();
    await Promise.all([mutations.restartDeployment("default", "api"), mutations.restartDeployment("default", "web")]);
    await vi.waitFor(() => expect(nodes()).toEqual([B]));
    expect(reads()).toBe(read + 1);
  });

  it("a context that is gone says so", async () => {
    specs[BOTH] = { lab };
    openedContexts.record(contextsOf(BOTH)[0]);
    await mutations.restartDeployment("default", "api");
    await reloading;
    expect(messages()).toEqual([
      "Restart failed: default is no longer in the kubeconfig. Nothing was done.",
    ]);
    expect(app.activeCluster).toBe("lab");
  });

  it("a context the app does not hold has no meaning to send", () => {
    expect(clusterRef("ghost").expected).toBeNull();
  });
});
