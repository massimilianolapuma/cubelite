import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/tauri.ts")>();
  return {
    isNodeWriteNotAllowed: actual.isNodeWriteNotAllowed,
    setNodeSchedulable: vi.fn(async () => undefined),
    listNodes: vi.fn(async () => []),
    listPods: vi.fn(async () => []),
    listNamespaces: vi.fn(async () => []),
    listDeployments: vi.fn(async () => []),
    listEvents: vi.fn(async () => []),
    listPodMetrics: vi.fn(async () => []),
    clusterCapacity: vi.fn(async () => []),
    watchResources: vi.fn(),
    unwatchResources: vi.fn(),
  };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { listNodes, setNodeSchedulable, type NodeInfo } from "#lib/tauri.ts";
import { nodeMaintenance } from "./nodeMaintenance.svelte";
import { app } from "./app.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { setAccess } from "./access-mock";
import { resources } from "./resources.svelte";
import { toasts } from "./toasts.svelte";

const KC = "/home/u/.kube/config";
const PROD = { kubeconfig: KC, cluster: "prod-aks" };

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const node = (unschedulable: boolean): NodeInfo => ({
  name: "aks-pool1-1",
  status: "Ready",
  roles: ["agent"],
  version: "v1.30.4",
  creation_timestamp: null,
  unschedulable,
  taints: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  toasts.items = [];
  clusterSettings.reset();
  resources.clear();
  nodeMaintenance.pending = {};
  app.kubeconfigPath = KC;
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.view = "nodes";
});

describe("nodeMaintenance.setSchedulable", () => {
  it("cordons on the active cluster, pending while it runs, and says what the node does now", async () => {
    const request = deferred();
    vi.mocked(setNodeSchedulable).mockReturnValueOnce(request.promise);
    const write = nodeMaintenance.setSchedulable("aks-pool1-1", false);
    expect(nodeMaintenance.isPending("aks-pool1-1")).toBe(true);
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", false, "prod-aks");
    request.resolve();
    expect(await write).toBe(true);
    expect(nodeMaintenance.isPending("aks-pool1-1")).toBe(false);
    expect(toasts.items.at(-1)).toMatchObject({ tone: "ok", message: "aks-pool1-1 cordoned: it takes no new pods." });
  });

  it("uncordons with its own toast", async () => {
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", true)).toBe(true);
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", true, "prod-aks");
    expect(toasts.items.at(-1)?.message).toBe("aks-pool1-1 uncordoned: it takes new pods again.");
  });

  it("reads the nodes again before it ends, so the list and the panel follow (there is no node watch)", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([node(true)]);
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false)).toBe(true);
    expect(listNodes).toHaveBeenCalledWith(KC, "prod-aks");
    expect(resources.nodeInventory).toEqual([node(true)]);
  });

  it("does not read the nodes from another view: the Nodes view reads them when it opens", async () => {
    app.view = "pods";
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false)).toBe(true);
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("ignores a second press while the first runs", async () => {
    const request = deferred();
    vi.mocked(setNodeSchedulable).mockReturnValueOnce(request.promise);
    const first = nodeMaintenance.setSchedulable("aks-pool1-1", false);
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false)).toBe(false);
    request.resolve();
    await first;
    expect(setNodeSchedulable).toHaveBeenCalledTimes(1);
  });

  it("gives a refusal of RBAC as its sentence alone", async () => {
    const message = "You are not allowed to change nodes on prod-aks.";
    vi.mocked(setNodeSchedulable).mockRejectedValueOnce({ kind: "not_allowed", message });
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false)).toBe(false);
    expect(toasts.items.at(-1)).toMatchObject({ tone: "err", message });
    expect(nodeMaintenance.isPending("aks-pool1-1")).toBe(false);
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("gives any other refusal in the cluster's words", async () => {
    const words = 'admission webhook "policy.example" denied the request';
    vi.mocked(setNodeSchedulable).mockRejectedValueOnce({ kind: "failed", message: words });
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", true)).toBe(false);
    expect(toasts.items.at(-1)).toMatchObject({ tone: "err", message: `Could not uncordon aks-pool1-1: ${words}` });
  });

  it("sends nothing on a read-only cluster, and says why in the backend's words", async () => {
    setAccess("prod-aks", "read_only");
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false)).toBe(false);
    expect(setNodeSchedulable).not.toHaveBeenCalled();
    expect(toasts.items.at(-1)).toMatchObject({
      tone: "err",
      message: "Could not cordon aks-pool1-1: prod-aks is read-only. Make it writable from the cluster menu.",
    });
  });
});

describe("nodeMaintenance: bound to the cluster it was started on (#685)", () => {
  it("a switch while the write runs: it goes on to its cluster, its toast names it, and nothing is read on the new one", async () => {
    const request = deferred();
    vi.mocked(setNodeSchedulable).mockReturnValueOnce(request.promise);
    const write = nodeMaintenance.setSchedulable("aks-pool1-1", false);
    // The user switches to staging, which has a node of the same name.
    app.activeCluster = "staging";
    expect(nodeMaintenance.isPending("aks-pool1-1")).toBe(false);
    expect(nodeMaintenance.isPending("aks-pool1-1", PROD)).toBe(true);
    request.resolve();
    expect(await write).toBe(true);
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", false, "prod-aks");
    expect(toasts.items.at(-1)?.message).toBe("aks-pool1-1 cordoned on prod-aks: it takes no new pods.");
    expect(listNodes).not.toHaveBeenCalled();
  });

  it("a refusal that lands after a switch names the cluster", async () => {
    const request = deferred();
    vi.mocked(setNodeSchedulable).mockReturnValueOnce(request.promise);
    const write = nodeMaintenance.setSchedulable("aks-pool1-1", true);
    app.connecting = "staging";
    request.reject({ kind: "failed", message: 'nodes "aks-pool1-1" not found' });
    expect(await write).toBe(false);
    expect(toasts.items.at(-1)?.message).toBe(
      'Could not uncordon aks-pool1-1 on prod-aks: nodes "aks-pool1-1" not found',
    );
  });

  it("an explicit cluster is written to, whatever is active", async () => {
    app.activeCluster = "staging";
    expect(await nodeMaintenance.setSchedulable("aks-pool1-1", false, PROD)).toBe(true);
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", false, "prod-aks");
  });
});
