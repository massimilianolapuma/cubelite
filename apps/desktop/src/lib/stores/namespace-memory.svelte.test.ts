import { beforeEach, describe, expect, it, vi } from "vitest";

// "Remember namespaces" (#704 §10): when a cluster's selection is written, when
// it comes back, and what becomes of the names the cluster no longer has.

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
  kubeconfigSources,
  listContexts,
  listDeployments,
  listEvents,
  listNamespaces,
  listPods,
  probeCluster,
  setContext,
  watchResources,
  type ContextInfo,
  type PodInfo,
  type ScopedList,
} from "#lib/tauri.ts";
import type { NamespaceSelection } from "#lib/namespace-scope.ts";
import { app } from "./app.svelte";
import { clusters } from "./clusters.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { namespaceMemory } from "./namespace-memory.svelte";
import { resources } from "./resources.svelte";
import { settings } from "./settings.svelte";
import { installLocalStorageMock } from "./storage-mock";
import { toasts } from "./toasts.svelte";
import { scoped } from "./scoped-mock";

const MAP = "cubelite.namespaces.byContext";
const SWITCH = "cubelite.namespaces.remember";
const kc = "/home/u/.kube/config";

/** What the backend sends for a refusal: kube's error, the Status after the message. */
const forbidden = (what: string) =>
  `kubernetes client error: ApiError: ${what} is forbidden: User "dev" cannot list resource "${what}" in API group "" at the cluster scope (Status { status: Some(Failure), code: 403, reason: "Forbidden" })`;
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

/** The namespaces of each context. */
let present: Record<string, string[]>;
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

const named = (names: string[]) => names.map((name) => ({ name, phase: "Active" }));
/** What is saved, as another start of the app would find it. */
const saved = (): unknown => JSON.parse(window.localStorage.getItem(MAP) ?? "null");
const names = (selected: NamespaceSelection) => ({ names: selected });
/** The switch on, with these selections remembered. */
function remember(entries: Record<string, NamespaceSelection>) {
  namespaceMemory.turnOn();
  for (const [context, selected] of Object.entries(entries)) namespaceMemory.store(context, selected);
}
/** The names the active cluster's menu says were left out. */
const leftOut = () => (app.activeCluster === null ? [] : namespaceAccess.leftOutOn(app.activeCluster));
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
  present = { prod: ["a", "b", "c"], lab: ["a", "b", "x"], scoped: ["team-a", "team-b"] };
  vi.mocked(listNamespaces).mockReset().mockImplementation(async (_kc, c) => named(present[c ?? ""] ?? []));
  app.kubeconfigPath = kc;
  namespaceMemory.turnOff();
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

/** Saved by an earlier start: a store of its own reads it. */
async function freshMemory() {
  vi.resetModules();
  return (await import("./namespace-memory.svelte")).namespaceMemory;
}

describe("what is saved", () => {
  it("is off with nothing remembered, and comes back at the next start", async () => {
    expect((await freshMemory()).on).toBe(false);
    remember({ prod: ["a", "b"], lab: null });
    expect(saved()).toEqual({ prod: names(["a", "b"]), lab: names(null) });
    const next = await freshMemory();
    expect([next.on, next.count]).toEqual([true, 2]);
    expect(next.recall("prod")).toEqual(["a", "b"]);
    expect(next.recall("lab")).toBeNull();
    expect(next.recall("scoped")).toBeUndefined();
  });

  it("one bad entry loses no other, on read and on the next write", async () => {
    window.localStorage.setItem(SWITCH, "true");
    window.localStorage.setItem(MAP, JSON.stringify({ bad: { names: [] }, prod: names(["a"]), worse: 3 }));
    const memory = await freshMemory();
    expect(memory.count).toBe(1);
    expect(memory.recall("bad")).toBeUndefined();
    memory.store("lab", ["x"]);
    expect(saved()).toEqual({ prod: names(["a"]), lab: names(["x"]) });
  });

  it("a map that is not one, or not JSON, is an empty memory", async () => {
    window.localStorage.setItem(SWITCH, "true");
    for (const raw of ["[1]", "3", "{oops", "null"]) {
      window.localStorage.setItem(MAP, raw);
      expect((await freshMemory()).count, raw).toBe(0);
    }
  });

  it("contexts named as object keys are entries like any other", async () => {
    namespaceMemory.turnOn();
    for (const context of ["constructor", "__proto__", "toString"]) {
      expect(namespaceMemory.recall(context), context).toBeUndefined();
      namespaceMemory.store(context, [context.toLowerCase().replaceAll("_", "")]);
    }
    const next = await freshMemory();
    expect(next.count).toBe(3);
    expect(next.recall("constructor")).toEqual(["constructor"]);
    expect(next.recall("__proto__")).toEqual(["proto"]);
    next.leaveOut("__proto__", ["proto"]);
    expect([next.recall("__proto__"), next.count]).toEqual([undefined, 2]);
  });

  it("off removes it all, and then nothing is written nor recalled", async () => {
    remember({ prod: ["a"] });
    namespaceMemory.turnOff();
    expect(window.localStorage.getItem(MAP)).toBeNull();
    namespaceMemory.store("prod", ["b"]);
    namespaceMemory.leaveOut("prod", ["a"]);
    expect(window.localStorage.getItem(MAP)).toBeNull();
    // Left there by hand: off is off.
    window.localStorage.setItem(MAP, JSON.stringify({ prod: names(["a"]) }));
    const next = await freshMemory();
    expect([next.recall("prod"), next.count]).toEqual([undefined, 0]);
  });

  it("Forget all empties it and leaves the switch on", () => {
    remember({ prod: ["a"], lab: null });
    namespaceMemory.forgetAll();
    expect([namespaceMemory.on, namespaceMemory.count]).toEqual([true, 0]);
    expect(saved()).toBeNull();
    // What a restore finds gone does not bring an entry back.
    namespaceMemory.leaveOut("prod", ["a"]);
    expect(namespaceMemory.count).toBe(0);
  });
});

describe("turning the switch on", () => {
  it("stores what the active cluster shows", async () => {
    await clusters.connectFirst("prod");
    app.selectNamespaces(["b"]);
    app.rememberNamespaces(true);
    expect(saved()).toEqual({ prod: names(["b"]) });
    app.rememberNamespaces(false);
    expect(window.localStorage.getItem(MAP)).toBeNull();
    app.selectNamespaces(null);
    app.rememberNamespaces(true);
    expect(saved()).toEqual({ prod: names(null) });
  });

  it("stores nothing for a cluster that has not answered: its fallback stays possible", async () => {
    allowed = { scoped: ["team-a"] };
    vi.mocked(probeCluster).mockResolvedValueOnce({ ...reachable, reachable: false, error: TIMEOUT });
    await clusters.switchCluster("scoped");
    app.rememberNamespaces(true);
    expect(namespaceMemory.on).toBe(true);
    expect(saved()).toBeNull();
    await clusters.retry();
    expect(app.namespaces).toEqual(["team-a"]);
  });

  it("stores nothing with no active cluster", () => {
    app.activeCluster = null;
    app.rememberNamespaces(true);
    expect([namespaceMemory.on, saved()]).toEqual([true, null]);
  });
});

describe("what writes", () => {
  it("a choice, on the cluster it was made on, all namespaces included", () => {
    remember({});
    app.selectNamespaces(["b", "a"], "prod");
    expect(saved()).toEqual({ prod: names(["a", "b"]) });
    app.selectNamespaces(null, "prod");
    expect(saved()).toEqual({ prod: names(null) });
  });

  it("not a choice made on another cluster: it changes nothing here either", () => {
    remember({ lab: ["x"] });
    expect(app.selectNamespaces(["a"], "lab")).toBe(false);
    expect(app.namespaces).toBeNull();
    expect(saved()).toEqual({ lab: names(["x"]) });
  });

  it("not one of more names than a command takes", () => {
    remember({});
    expect(app.selectNamespaces(Array.from({ length: 201 }, (_, i) => `n${i}`))).toBe(false);
    expect(saved()).toBeNull();
  });

  it("the RBAC fallback: the next connect goes straight to it, without the notice", async () => {
    allowed = { scoped: ["team-a"] };
    remember({});
    await clusters.switchCluster("scoped");
    expect(saved()).toEqual({ scoped: names(["team-a"]) });
    await clusters.switchCluster("lab");
    vi.mocked(listPods).mockClear();
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([["team-a"]]);
    expect(app.fellBackTo).toBeNull();
  });

  it("not a fallback whose switch is cancelled", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ prod: ["a"] });
    await clusters.connectFirst("prod");
    const second = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockImplementation((_kc, ns, c) =>
      c === "scoped" && ns?.[0] === "team-a" ? second.promise : answer("pods", c, ns, () => []),
    );
    const switching = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(app.fellBackTo).toBe("team-a"));
    await clusters.cancelSwitch();
    second.resolve(scoped([]));
    await switching;
    expect(saved()).toEqual({ prod: names(["a"]) });
  });

  /** scoped, whose fallback to team-a gets no answer. */
  async function fallBackUnanswered() {
    allowed = { scoped: ["team-a"] };
    vi.mocked(listPods).mockImplementation((_kc, ns, c) =>
      c === "scoped" && ns !== null ? Promise.reject(TIMEOUT) : answer("pods", c, ns, () => []),
    );
    await clusters.switchCluster("scoped");
    expect([clusters.connectionState, app.fellBackTo]).toEqual(["unreachable", "team-a"]);
    vi.mocked(listPods).mockImplementation((_kc, ns, c) => answer("pods", c, ns, () => []));
  }

  it("a fallback whose first load got no answer, once one does (#804)", async () => {
    remember({});
    await fallBackUnanswered();
    expect(saved()).toBeNull();
    await clusters.retry();
    expect(saved()).toEqual({ scoped: names(["team-a"]) });
    // Once: forgotten since, the next loads do not bring it back.
    namespaceMemory.forgetAll();
    await clusters.retry();
    await resources.load();
    expect(namespaceMemory.count).toBe(0);
  });

  it("not such a fallback when a choice, or a switch that is cancelled, comes first (#804)", async () => {
    remember({});
    await fallBackUnanswered();
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    await clusters.retry();
    expect([app.namespaces, saved()]).toEqual([["team-a"], null]);

    await clusters.switchCluster("lab");
    await fallBackUnanswered();
    app.selectNamespaces(["team-b"]);
    await clusters.retry();
    expect(saved()).toEqual({ scoped: names(["team-b"]) });
  });

  it("not a restore, a cancelled switch, a retry or a kubeconfig reload; nor anything with the switch off", async () => {
    const write = vi.spyOn(window.localStorage, "setItem");
    const written = () => write.mock.calls.map(([key]) => key).filter((key) => key.includes("namespaces"));
    vi.mocked(kubeconfigSources).mockResolvedValue({ spec: kc, sources: [], origin: "default" });
    vi.mocked(listContexts).mockResolvedValue(clusters.contexts);
    const round = async () => {
      await clusters.connectFirst("prod");
      await clusters.switchCluster("lab");
      vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
      void clusters.switchCluster("prod");
      await vi.waitFor(() => expect(app.activeCluster).toBe("prod"));
      await clusters.cancelSwitch();
      await clusters.reloadKubeconfig("file-change");
      await clusters.retry();
      expect(app.activeCluster).toBe("lab");
    };
    remember({ prod: ["a"], lab: ["x"] });
    write.mockClear();
    await round();
    expect(app.namespaces).toEqual(["x"]);
    expect(written()).toEqual([]);

    namespaceMemory.turnOff();
    write.mockClear();
    await round();
    app.selectNamespaces(["a"]);
    allowed = { scoped: ["team-a"] };
    await clusters.switchCluster("scoped");
    expect(app.namespaces).toEqual(["team-a"]);
    expect(written()).toEqual([]);
    expect(window.localStorage.getItem(MAP)).toBeNull();
  });
});

describe("when it comes back", () => {
  it("at the start, before the first load: nothing is asked for all", async () => {
    remember({ prod: ["a", "b"] });
    await clusters.connectFirst("prod");
    expect(app.namespaces).toEqual(["a", "b"]);
    for (const list of [listPods, listEvents, listDeployments]) {
      expect(vi.mocked(list).mock.calls.map(([, ns]) => ns)).toEqual([["a", "b"]]);
    }
    expect(vi.mocked(watchResources).mock.calls.map(([, , ns]) => ns)).toEqual([["a", "b"], ["a", "b"]]);
    expect(toasts.items).toEqual([]);
    expect(leftOut()).toEqual([]);
  });

  it("on a switch, each cluster its own; one without an entry opens on all", async () => {
    remember({ prod: ["a"], lab: ["x"] });
    await clusters.switchCluster("lab");
    expect(podCalls("lab")).toEqual([["x"]]);
    await clusters.switchCluster("scoped");
    expect(app.namespaces).toBeNull();
    await clusters.switchCluster("prod");
    expect(podCalls("prod")).toEqual([["a"]]);
    app.selectNamespaces(["c"]);
    await clusters.switchCluster("lab");
    await clusters.switchCluster("prod");
    expect(app.namespaces).toEqual(["c"]);
  });

  it("with the switch off, every cluster opens on all", async () => {
    await clusters.connectFirst("prod");
    app.selectNamespaces(["a"]);
    await clusters.switchCluster("lab");
    await clusters.switchCluster("prod");
    expect(podCalls("prod")).toEqual([null, null]);
    expect(app.namespaces).toBeNull();
  });

  it("all namespaces remembered is a choice: refused, no fallback", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ scoped: null });
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([null]);
    expect([app.namespaces, app.fellBackTo]).toEqual([null, null]);
    expect(resources.listRefused("pods")).toBe(true);
  });

  it("a cancelled switch goes back to the selection before it, not to the remembered one", async () => {
    remember({ prod: ["a"], lab: ["x"] });
    await clusters.connectFirst("prod");
    // Shown and not remembered: the memory was forgotten since.
    namespaceMemory.forgetAll();
    namespaceMemory.store("prod", ["b"]);
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    expect(app.namespaces).toEqual(["a"]);
  });

  it("a cancel with no cluster to go back to stays on the target, with its namespaces for the Retry", async () => {
    remember({ lab: ["x"] });
    app.activeCluster = null;
    vi.mocked(setContext).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(setContext).toHaveBeenCalled());
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.namespaces]).toEqual(["lab", ["x"]]);
    await clusters.retry();
    expect(podCalls("lab")).toEqual([["x"]]);
  });
});

describe("a remembered namespace that is gone", () => {
  const GONE = "old is no longer on prod, so it was left out. Showing a and b.";

  it("is left out, the memory follows, and the user is told once", async () => {
    remember({ prod: ["a", "b", "old"], lab: ["x"] });
    await clusters.connectFirst("prod");
    expect(app.namespaces).toEqual(["a", "b"]);
    expect(leftOut()).toEqual(["old"]);
    expect(saved()).toEqual({ prod: names(["a", "b"]), lab: names(["x"]) });
    expect(toasts.items.map((t) => [t.message, t.tone])).toEqual([[GONE, "warn"]]);
    expect(podCalls("prod")).toEqual([["a", "b", "old"], ["a", "b"]]);
    expect(resources.mainLoaded).toBe(true);
    expect(resources.loading).toBe(false);
    // The watches of the connect are on what is left, started once.
    expect(vi.mocked(watchResources).mock.calls.map(([, , ns]) => ns)).toEqual([["a", "b"], ["a", "b"]]);
  });

  it("once per restore: one deleted later stays selected", async () => {
    remember({ prod: ["a", "b"] });
    await clusters.connectFirst("prod");
    present.prod = ["a"];
    await resources.load();
    await clusters.retry();
    expect(app.namespaces).toEqual(["a", "b"]);
    expect(saved()).toEqual({ prod: names(["a", "b"]) });
    expect(toasts.items).toEqual([]);
    // The next restore looks again.
    await clusters.switchCluster("lab");
    await clusters.switchCluster("prod");
    expect(app.namespaces).toEqual(["a"]);
  });

  it("nothing of the old set shows as loaded while the new one loads", async () => {
    remember({ prod: ["a", "old"] });
    const second = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("p", "a")])).mockReturnValueOnce(second.promise);
    const connecting = clusters.connectFirst("prod");
    await vi.waitFor(() => expect(app.namespaces).toEqual(["a"]));
    expect(resources.mainLoaded).toBe(false);
    expect(resources.loading).toBe(true);
    second.resolve(scoped([]));
    await connecting;
    expect(resources.mainLoaded).toBe(true);
  });

  it("none left: all namespaces, no entry, and it says why", async () => {
    remember({ prod: ["old", "tmp"] });
    await clusters.connectFirst("prod");
    expect(app.namespaces).toBeNull();
    expect(leftOut()).toEqual(["old", "tmp"]);
    expect(saved()).toEqual({});
    expect(toastTexts()).toEqual([
      "None of the namespaces remembered for prod exist any more (old and tmp). Showing all namespaces.",
    ]);
  });

  it("none left where all is refused: the fallback of a first connect, remembered", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ scoped: ["old"] });
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([["old"], null, ["team-a"]]);
    expect([app.namespaces, app.fellBackTo]).toEqual([["team-a"], "team-a"]);
    expect(leftOut()).toEqual(["old"]);
    expect(saved()).toEqual({ scoped: names(["team-a"]) });
    // Neither toast says that all are shown.
    expect(toastTexts()).toEqual([
      "The namespace remembered for scoped no longer exists (old).",
      expect.stringContaining("Showing team-a"),
    ]);
  });

  it("none left, and the fallback's first load gets no answer: both are said on the Retry that gets one (#804)", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ scoped: ["old"] });
    vi.mocked(listPods)
      .mockResolvedValueOnce(scoped([]))
      .mockRejectedValueOnce(forbidden("pods"))
      .mockRejectedValueOnce(TIMEOUT);
    await clusters.switchCluster("scoped");
    expect([clusters.connectionState, app.fellBackTo, toasts.items.length]).toEqual(["unreachable", "team-a", 0]);
    expect(saved()).toEqual({ scoped: names(["old"]) });
    await clusters.retry();
    expect(toastTexts()).toEqual([
      "The namespace remembered for scoped no longer exists (old).",
      expect.stringContaining("Showing team-a"),
    ]);
    expect(saved()).toEqual({ scoped: names(["team-a"]) });
  });

  it("the same with a switch cancelled in between: only what was left out is said, and what is shown (#804)", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ scoped: ["old"] });
    vi.mocked(listPods)
      .mockResolvedValueOnce(scoped([]))
      .mockRejectedValueOnce(forbidden("pods"))
      .mockRejectedValueOnce(TIMEOUT);
    await clusters.switchCluster("scoped");
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    expect(app.namespaces).toEqual(["team-a"]);
    expect(toastTexts()).toEqual(["old is no longer on scoped, so it was left out. Showing team-a."]);
    expect(saved()).toEqual({});
  });

  it("none left, and the fallback comes with a later load: nothing says that all are shown", async () => {
    allowed = { scoped: ["team-a"] };
    remember({ scoped: ["old"] });
    const overtaken = deferred<ScopedList<PodInfo>>();
    const refresh = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods)
      .mockResolvedValueOnce(scoped([]))
      .mockReturnValueOnce(overtaken.promise)
      .mockReturnValueOnce(refresh.promise);
    const switching = clusters.switchCluster("scoped");
    await vi.waitFor(() => expect(podCalls("scoped")).toHaveLength(2));
    const timer = resources.load();
    overtaken.reject(forbidden("pods"));
    await switching;
    expect(toasts.items).toEqual([]);
    refresh.reject(forbidden("pods"));
    await timer;
    expect(saved()).toEqual({ scoped: names(["team-a"]) });
    expect(toastTexts()).toEqual([
      "The namespace remembered for scoped no longer exists (old).",
      expect.stringContaining("Showing team-a"),
    ]);
  });

  /** The load of what is left, held: `connect` has pruned what is shown and waits for it. */
  async function heldWhileLeftLoads(connect: () => Promise<void>, left: NamespaceSelection) {
    const second = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([])).mockReturnValueOnce(second.promise);
    const connecting = connect();
    await vi.waitFor(() => expect(vi.mocked(listPods).mock.calls.at(-1)?.[1]).toEqual(left));
    return { second, connecting };
  }
  const XGONE = "old is no longer on lab, so it was left out. Showing x.";

  it("cancelled while what is left loads: nothing is lost, and the next visit says it", async () => {
    remember({ prod: ["a"], lab: ["old", "x"] });
    await clusters.connectFirst("prod");
    const { second, connecting } = await heldWhileLeftLoads(() => clusters.switchCluster("lab"), ["x"]);
    await clusters.cancelSwitch();
    second.resolve(scoped([]));
    await connecting;
    expect(toasts.items).toEqual([]);
    expect(saved()).toEqual({ prod: names(["a"]), lab: names(["old", "x"]) });
    await clusters.switchCluster("lab");
    expect(toastTexts()).toEqual([XGONE]);
    expect(saved()).toEqual({ prod: names(["a"]), lab: names(["x"]) });
  });

  it("left and come back to while what is left loads, on the same set: told once, by the second visit", async () => {
    remember({ prod: ["a", "old"] });
    const { second, connecting } = await heldWhileLeftLoads(() => clusters.connectFirst("prod"), ["a"]);
    await clusters.switchCluster("lab");
    expect(saved()).toEqual({ prod: names(["a", "old"]) });
    const again = await heldWhileLeftLoads(() => clusters.switchCluster("prod"), ["a"]);
    // The first visit's answer: same cluster, same set, and not the one waited for.
    second.resolve(scoped([]));
    await connecting;
    expect(toasts.items).toEqual([]);
    expect(saved()).toEqual({ prod: names(["a", "old"]) });
    again.second.resolve(scoped([]));
    await again.connecting;
    expect(toastTexts()).toEqual(["old is no longer on prod, so it was left out. Showing a."]);
    expect(saved()).toEqual({ prod: names(["a"]) });
  });

  it("a switch started and not landed when what is left answers: said when its Cancel brings the cluster back", async () => {
    remember({ prod: ["a", "old"] });
    const { second, connecting } = await heldWhileLeftLoads(() => clusters.connectFirst("prod"), ["a"]);
    const stopping = deferred<void>();
    vi.spyOn(resources, "stopWatching").mockReturnValueOnce(stopping.promise);
    void clusters.switchCluster("lab");
    second.resolve(scoped([]));
    await connecting;
    expect(app.activeCluster).toBe("prod");
    expect(toasts.items).toEqual([]);
    expect(saved()).toEqual({ prod: names(["a", "old"]) });
    await clusters.cancelSwitch();
    stopping.resolve();
    expect(toastTexts()).toEqual(["old is no longer on prod, so it was left out. Showing a."]);
    expect(saved()).toEqual({ prod: names(["a"]) });
  });

  it("no answer while what is left loads: said and pruned on the Retry that gets one", async () => {
    remember({ lab: ["old", "x"] });
    const { second, connecting } = await heldWhileLeftLoads(() => clusters.switchCluster("lab"), ["x"]);
    second.reject(TIMEOUT);
    await connecting;
    expect(clusters.connectionState).toBe("unreachable");
    expect(toasts.items).toEqual([]);
    expect(saved()).toEqual({ lab: names(["old", "x"]) });
    await clusters.retry();
    expect(toastTexts()).toEqual([XGONE]);
    expect(saved()).toEqual({ lab: names(["x"]) });
    // Once.
    await clusters.retry();
    expect(toasts.items).toHaveLength(1);
  });

  it("the context's own namespace is the one that is gone: no fallback to it, and it is not remembered again", async () => {
    present.scoped = ["team-b"];
    allowed = { scoped: ["team-b"] };
    remember({ scoped: ["team-a"] });
    await clusters.switchCluster("scoped");
    expect(podCalls("scoped")).toEqual([["team-a"], null]);
    expect([app.namespaces, app.fellBackTo]).toEqual([null, null]);
    expect(resources.listRefused("pods")).toBe(true);
    expect(toastTexts()).toEqual(["The namespace remembered for scoped no longer exists (team-a). Showing all namespaces."]);
    expect(saved()).toEqual({});
    // The next time it is a cluster with nothing remembered, whose fallback the list does not have.
    await clusters.switchCluster("lab");
    await clusters.switchCluster("scoped");
    expect(app.fellBackTo).toBe("team-a");
    expect(saved()).toEqual({});
  });

  it("stays said for the session on its cluster only, and a later one joins it", async () => {
    remember({ prod: ["a", "b", "old"], lab: ["x"] });
    await clusters.connectFirst("prod");
    await clusters.switchCluster("lab");
    expect(leftOut()).toEqual([]);
    await clusters.switchCluster("prod");
    expect(leftOut()).toEqual(["old"]);
    await clusters.switchCluster("lab");
    present.prod = ["b"];
    await clusters.switchCluster("prod");
    expect(app.namespaces).toEqual(["b"]);
    expect(leftOut()).toEqual(["a", "old"]);
    // What was forgotten is what is saved, not what happened.
    namespaceMemory.forgetAll();
    app.rememberNamespaces(false);
    expect(leftOut()).toEqual(["a", "old"]);
    expect(Object.keys(namespaceAccess.leftOutOn("constructor"))).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["the cluster does not answer", () => vi.mocked(probeCluster).mockResolvedValueOnce({ ...reachable, reachable: false, error: TIMEOUT })],
    ["the namespace list fails", () => vi.mocked(listNamespaces).mockRejectedValueOnce(TIMEOUT)],
    ["the pods fail", () => vi.mocked(listPods).mockRejectedValueOnce(TIMEOUT)],
  ])("%s: still to be checked, on the Retry", async (_when, fail) => {
    remember({ lab: ["old", "x"] });
    fail();
    await clusters.switchCluster("lab");
    expect(clusters.connectionState).toBe("unreachable");
    expect([app.namespaces, leftOut()]).toEqual([["old", "x"], []]);
    await clusters.retry();
    expect([app.namespaces, leftOut()]).toEqual([["x"], ["old"]]);
    expect(toasts.items).toHaveLength(1);
  });

  it("a refused namespace list restores the selection as it is, for good", async () => {
    remember({ prod: ["a", "old"] });
    vi.mocked(listNamespaces).mockRejectedValueOnce(forbidden("namespaces"));
    await clusters.connectFirst("prod");
    expect([app.namespaces, leftOut()]).toEqual([["a", "old"], []]);
    await resources.load();
    expect(app.namespaces).toEqual(["a", "old"]);
    expect(saved()).toEqual({ prod: names(["a", "old"]) });
  });

  it("an empty namespace list says nothing is gone", async () => {
    remember({ prod: ["a", "old"] });
    vi.mocked(listNamespaces).mockResolvedValueOnce([]);
    await clusters.connectFirst("prod");
    expect(app.namespaces).toEqual(["a", "old"]);
    await resources.load();
    expect(app.namespaces).toEqual(["a"]);
  });

  it("a switch cancelled before the check goes back to a cluster still to be checked", async () => {
    remember({ prod: ["a", "old"] });
    vi.mocked(listNamespaces).mockRejectedValueOnce(TIMEOUT);
    await clusters.connectFirst("prod");
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    await clusters.cancelSwitch();
    expect([app.activeCluster, app.namespaces, leftOut()]).toEqual(["prod", ["a"], ["old"]]);
    expect(toasts.items).toHaveLength(1);
  });

  it("a switch started before the first load answers: nothing is pruned under it, and its Cancel checks", async () => {
    remember({ prod: ["a", "old"] });
    const first = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(first.promise);
    const connecting = clusters.connectFirst("prod");
    // Its watches take a while to stop: prod is still the active cluster.
    const stopping = deferred<void>();
    vi.spyOn(resources, "stopWatching").mockReturnValueOnce(stopping.promise);
    void clusters.switchCluster("lab");
    first.resolve(scoped([]));
    await connecting;
    expect(app.namespaces).toEqual(["a", "old"]);
    expect(toasts.items).toEqual([]);
    await clusters.cancelSwitch();
    stopping.resolve();
    await resources.load();
    expect(app.namespaces).toEqual(["a"]);
    expect(toasts.items).toHaveLength(1);
  });

  it("a choice made before the answer ends the check, also of the same namespaces", async () => {
    for (const chosen of [["b", "old"], ["a", "old"]]) {
      remember({ prod: ["a", "old"] });
      const first = deferred<ScopedList<PodInfo>>();
      vi.mocked(listPods).mockReturnValueOnce(first.promise);
      const connecting = clusters.connectFirst("prod");
      app.selectNamespaces(chosen);
      first.resolve(scoped([]));
      await connecting;
      await resources.load();
      expect(app.namespaces).toEqual(chosen);
      expect(saved()).toEqual({ prod: names(chosen) });
      expect(toasts.items).toEqual([]);
    }
  });

  it("a choice made while what is left loads: no toast for what is no longer shown", async () => {
    remember({ prod: ["a", "old"] });
    const second = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockResolvedValueOnce(scoped([])).mockReturnValueOnce(second.promise);
    const connecting = clusters.connectFirst("prod");
    await vi.waitFor(() => expect(app.namespaces).toEqual(["a"]));
    app.selectNamespaces(["b"]);
    second.resolve(scoped([]));
    await connecting;
    expect(toasts.items).toEqual([]);
    expect(saved()).toEqual({ prod: names(["b"]) });
    // Still true, whatever is chosen.
    expect(leftOut()).toEqual(["old"]);
  });

  it("an answer that comes after a switch prunes neither cluster", async () => {
    remember({ prod: ["a", "old"], lab: ["a", "x"] });
    const late = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(late.promise);
    const connecting = clusters.connectFirst("prod");
    await clusters.switchCluster("lab");
    late.resolve(scoped([]));
    await connecting;
    expect([app.namespaces, leftOut()]).toEqual([["a", "x"], []]);
    expect(saved()).toEqual({ prod: names(["a", "old"]), lab: names(["a", "x"]) });
  });

  it("forgotten while it was still to be checked: the check brings no entry back", async () => {
    remember({ prod: ["a", "old"] });
    const first = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(first.promise);
    const connecting = clusters.connectFirst("prod");
    namespaceMemory.forgetAll();
    first.resolve(scoped([]));
    await connecting;
    expect(app.namespaces).toEqual(["a"]);
    expect(namespaceMemory.count).toBe(0);
  });

  it("moves the watches that already started", async () => {
    // A refresh that overtakes the connect's load, which then starts its watches.
    remember({ lab: ["old", "x"] });
    const overtaken = deferred<ScopedList<PodInfo>>();
    const refresh = deferred<ScopedList<PodInfo>>();
    vi.mocked(listPods).mockReturnValueOnce(overtaken.promise).mockReturnValueOnce(refresh.promise);
    const switching = clusters.switchCluster("lab");
    await vi.waitFor(() => expect(podCalls("lab")).toHaveLength(1));
    const timer = resources.load();
    overtaken.resolve(scoped([]));
    await switching;
    expect(vi.mocked(watchResources).mock.calls.at(-1)?.[2]).toEqual(["old", "x"]);
    vi.mocked(watchResources).mockClear();
    refresh.resolve(scoped([]));
    await timer;
    await vi.waitFor(() => expect(vi.mocked(watchResources).mock.calls.map(([, , ns]) => ns)).toEqual([["x"], ["x"]]));
  });

  it("the toast goes with a switch; what was left out does not show on another cluster, and survives a Cancel", async () => {
    remember({ prod: ["a", "b", "old"] });
    await clusters.connectFirst("prod");
    expect(toastTexts()).toEqual([GONE]);
    vi.mocked(probeCluster).mockReturnValueOnce(new Promise(() => {}));
    void clusters.switchCluster("lab");
    await vi.waitFor(() => expect(app.activeCluster).toBe("lab"));
    expect(toasts.items).toEqual([]);
    expect(leftOut()).toEqual([]);
    await clusters.cancelSwitch();
    expect(leftOut()).toEqual(["old"]);
    expect(toasts.items).toEqual([]);
  });
});
