import { describe, it, expect, beforeEach, vi } from "vitest";

// The drains (#664 §5.4): a review per node and cluster, the drain it starts
// running in the backend, its progress from `drain-progress:{id}`, and its end.
const handlers = new Map<string, (event: { payload: unknown }) => void>();
const unlistened: string[] = [];

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return () => {
      unlistened.push(name);
      handlers.delete(name);
    };
  }),
}));

vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/tauri.ts")>();
  return {
    isNodeWriteNotAllowed: actual.isNodeWriteNotAllowed,
    drainPlan: vi.fn(),
    startDrain: vi.fn(async (_kc: string, id: string) => id),
    stopDrain: vi.fn(async () => undefined),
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

import { listen } from "@tauri-apps/api/event";
import { drainPlan, startDrain, stopDrain, type DrainPlan, type DrainProgress } from "#lib/tauri.ts";
import { drains } from "./drains.svelte";
import { app } from "./app.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { setAccess } from "./access-mock";
import { toasts } from "./toasts.svelte";

const KC = "/home/u/.kube/config";
const PROD = { kubeconfig: KC, cluster: "prod-aks" };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const plan = (over: Partial<DrainPlan> = {}): DrainPlan => ({
  node: "aks-pool1-1",
  cordoned: false,
  pods: [
    {
      namespace: "default",
      name: "api",
      uid: "u1",
      group: "recreated",
      controller: { kind: "ReplicaSet", name: "api-1" },
      empty_dir: [],
      requests: { cpu_millis: 0, memory_bytes: 0 },
    },
    {
      namespace: "default",
      name: "debug",
      uid: "u2",
      group: "deleted",
      controller: null,
      empty_dir: [],
      requests: { cpu_millis: 0, memory_bytes: 0 },
    },
  ],
  budgets: [],
  room: null,
  pool: null,
  missing: [],
  ...over,
});

const progress = (end: DrainProgress["end"], states: [string, string][] = [["api", "gone"]]): DrainProgress => ({
  node: "aks-pool1-1",
  cordon: { state: "done" },
  arrived: [],
  pods: states.map(([name, state]) => ({ namespace: "default", name, state }) as DrainProgress["pods"][number]),
  end,
});

/** Emits the progress of the drain whose id `startDrain` got last. */
function emit(p: DrainProgress) {
  const id = vi.mocked(startDrain).mock.calls.at(-1)?.[1];
  handlers.get(`drain-progress:${id}`)?.({ payload: p });
}

async function reviewed(p: DrainPlan = plan()) {
  vi.mocked(drainPlan).mockResolvedValueOnce(p);
  drains.open("aks-pool1-1");
  await vi.waitFor(() => expect(drains.current?.plan).not.toBeNull());
}

beforeEach(() => {
  // First: it removes the listeners of the test before.
  drains.reset();
  vi.clearAllMocks();
  handlers.clear();
  unlistened.length = 0;
  toasts.items = [];
  clusterSettings.reset();
  app.kubeconfigPath = KC;
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.namespace = null;
  app.view = "nodes";
});

describe("drains: the review", () => {
  it("reads the node's plan on the active cluster and shows it", async () => {
    await reviewed();
    expect(drainPlan).toHaveBeenCalledWith(KC, "aks-pool1-1", "prod-aks");
    expect(drains.current?.on).toEqual(PROD);
    expect(drains.current?.node).toBe("aks-pool1-1");
    expect(drains.isShown("aks-pool1-1")).toBe(true);
  });

  it("drops a plan that lands after the modal closed", async () => {
    const late = deferred<DrainPlan>();
    vi.mocked(drainPlan).mockReturnValueOnce(late.promise);
    drains.open("aks-pool1-1");
    drains.close();
    late.resolve(plan());
    await late.promise;
    await Promise.resolve();
    expect(drains.current).toBeNull();
    expect(drains.entry("aks-pool1-1")).toBeNull();
  });

  it("keeps only the newest read when the plan is read again", async () => {
    const first = deferred<DrainPlan>();
    vi.mocked(drainPlan).mockReturnValueOnce(first.promise);
    drains.open("aks-pool1-1");
    vi.mocked(drainPlan).mockResolvedValueOnce(plan({ cordoned: true }));
    drains.retry();
    await vi.waitFor(() => expect(drains.current?.plan?.cordoned).toBe(true));
    first.resolve(plan({ cordoned: false }));
    await first.promise;
    await Promise.resolve();
    expect(drains.current?.plan?.cordoned).toBe(true);
  });

  it("a refused plan is its sentence, and there is nothing to start", async () => {
    const sentence = "You are not allowed to list pods in every namespace on prod-aks, so the drain cannot show what it would evict.";
    vi.mocked(drainPlan).mockRejectedValueOnce({ kind: "not_allowed", message: sentence });
    drains.open("aks-pool1-1");
    await vi.waitFor(() => expect(drains.current?.planError).toBe(sentence));
    expect(drains.canStart).toBe(false);
    await drains.start();
    expect(startDrain).not.toHaveBeenCalled();
  });

  it("starts only once the box naming the losses is ticked", async () => {
    await reviewed();
    expect(drains.canStart).toBe(false);
    await drains.start();
    expect(startDrain).not.toHaveBeenCalled();
    drains.setConfirmed(true);
    expect(drains.canStart).toBe(true);
  });
});

describe("drains: the run", () => {
  it("listens before it starts, and sends the reviewed pods with their UIDs", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    const [kc, id, node, pods, context] = vi.mocked(startDrain).mock.calls[0];
    expect([kc, node, context]).toEqual([KC, "aks-pool1-1", "prod-aks"]);
    expect(pods).toEqual([
      { namespace: "default", name: "api", uid: "u1" },
      { namespace: "default", name: "debug", uid: "u2" },
    ]);
    expect(vi.mocked(listen).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(startDrain).mock.invocationCallOrder[0],
    );
    expect(vi.mocked(listen).mock.calls[0][0]).toBe(`drain-progress:${id}`);
  });

  it("leaves the cordon to the backend, whatever the review saw: a node uncordoned since is cordoned again", async () => {
    await reviewed(plan({ cordoned: true, pods: [] }));
    await drains.start();
    expect(vi.mocked(startDrain).mock.calls[0]).toHaveLength(5);
  });

  it("follows its own progress only", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    emit(progress(null, [["api", "evicting"]]));
    expect(drains.current?.progress?.pods[0].state).toBe("evicting");
    handlers.get("drain-progress:someone-else")?.({ payload: progress("drained") });
    expect(drains.current?.progress?.end).toBeNull();
  });

  it("survives a close of the modal and a cluster switch, and toasts its end naming its cluster", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    emit(progress(null, [["api", "evicting"]]));
    drains.close();
    expect(drains.current).toBeNull();
    expect(drains.entry("aks-pool1-1")?.progress?.pods[0].state).toBe("evicting");

    app.activeCluster = "dev-aks";
    emit(progress(null, [["api", "terminating"]]));
    expect(drains.entry("aks-pool1-1", PROD)?.progress?.pods[0].state).toBe("terminating");
    expect(drains.entry("aks-pool1-1")).toBeNull();

    emit(progress("drained"));
    expect(toasts.items.map((t) => [t.message, t.tone])).toEqual([
      ["aks-pool1-1 drained on prod-aks: 1 pod evicted. It stays cordoned.", "ok"],
    ]);
    expect(unlistened).toHaveLength(1);
  });

  it("does not toast an end the modal shows", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    emit(progress("stopped", [["api", "waiting"]]));
    expect(drains.current?.progress?.end).toBe("stopped");
    expect(toasts.items).toEqual([]);
  });

  it("reopens the progress of a node being drained, without reading a new plan", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    drains.close();
    drains.open("aks-pool1-1");
    expect(drainPlan).toHaveBeenCalledTimes(1);
    expect(drains.current?.id).not.toBeNull();
  });

  it("forgets an ended drain once its end was seen and closed", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    emit(progress("drained"));
    drains.close();
    expect(drains.entry("aks-pool1-1")).toBeNull();
  });

  it("stop asks the backend to stop this drain", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    const id = vi.mocked(startDrain).mock.calls[0][1];
    await drains.stop();
    expect(stopDrain).toHaveBeenCalledWith(id);
    expect(drains.current?.stopping).toBe(true);
  });

  it("stops on a cluster made read-only meanwhile: stopping writes nothing", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    setAccess("prod-aks", "read_only");
    await drains.stop();
    expect(stopDrain).toHaveBeenCalled();
  });

  it("starts nothing on a read-only cluster, and says why", async () => {
    setAccess("prod-aks", "read_only");
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    expect(startDrain).not.toHaveBeenCalled();
    expect(drains.current?.startError).toBe("prod-aks is read-only. Make it writable from the cluster menu.");
  });

  it("a start the backend refuses leaves the review, with its words", async () => {
    await reviewed();
    drains.setConfirmed(true);
    vi.mocked(startDrain).mockRejectedValueOnce({ kind: "failed", message: "aks-pool1-1 is being drained already." });
    await drains.start();
    expect(drains.current?.id).toBeNull();
    expect(drains.current?.startError).toBe("aks-pool1-1 is being drained already.");
    expect(unlistened).toHaveLength(1);
  });

  it("retry after an end reads a new review of what is still there", async () => {
    await reviewed();
    drains.setConfirmed(true);
    await drains.start();
    emit(progress("timed_out", [["api", "terminating"]]));
    vi.mocked(drainPlan).mockResolvedValueOnce(plan({ cordoned: true }));
    drains.retry();
    expect(drains.current?.id).toBeNull();
    expect(drains.current?.progress).toBeNull();
    await vi.waitFor(() => expect(drains.current?.plan?.cordoned).toBe(true));
    expect(drains.current?.confirmed).toBe(false);
  });
});
