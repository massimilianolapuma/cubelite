import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  deploymentHistory: vi.fn(),
  compareRevisions: vi.fn(),
}));

import { compareRevisions, deploymentHistory, type DeploymentHistory, type RevisionComparison, type RevisionInfo } from "#lib/tauri.ts";
import { HISTORY_REFRESH_MS, rolloutHistory } from "./rolloutHistory.svelte";
import { app } from "./app.svelte";

const KC = "/home/u/.kube/config";
const API = { namespace: "default", name: "api", revision: 7 };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (e: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function revision(n: number, current = false): RevisionInfo {
  return {
    revision: n,
    replica_set: `api-${n}`,
    created: "2026-12-05T10:00:00Z",
    change_cause: null,
    earlier_numbers: [],
    images: [],
    replicas: current ? 3 : 0,
    ready_replicas: current ? 3 : 0,
    current,
    summary: null,
  };
}

const HISTORY: DeploymentHistory = {
  revisions: [revision(7, true), revision(6), revision(5)],
  history_limit: 10,
  paused: false,
  resource_version: "812",
  without_number: 0,
  replicas: 2, rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
};

const COMPARISON: RevisionComparison = { from: 5, to: 7, containers: [], changes: [], other: [], override_change: null };

const history = vi.mocked(deploymentHistory);
const compare = vi.mocked(compareRevisions);

beforeEach(() => {
  history.mockReset();
  compare.mockReset();
  app.kubeconfigPath = KC;
  app.activeCluster = "prod";
  app.connecting = null;
  app.namespace = null;
});

afterEach(() => {
  rolloutHistory.close();
});

describe("rolloutHistory: the history of the panel's deployment", () => {
  it("reads the deployment's history from the active cluster", async () => {
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
    expect(history).toHaveBeenCalledWith(KC, "default", "api", "prod");
    expect(rolloutHistory.history).toEqual(HISTORY);
    expect(rolloutHistory.loading).toBe(false);
    expect(rolloutHistory.cluster).toBe("prod");
  });

  it("does not read again for the same revision, and reloads when the revision changes", async () => {
    history.mockResolvedValue(HISTORY);
    await rolloutHistory.show(API);
    await rolloutHistory.show({ ...API });
    expect(history).toHaveBeenCalledTimes(1);

    const next = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(next.promise);
    const load = rolloutHistory.show({ ...API, revision: 8 });
    // The list stays while the new one loads: nothing moves.
    expect(rolloutHistory.loading).toBe(true);
    expect(rolloutHistory.history).toEqual(HISTORY);
    const eight = { ...HISTORY, revisions: [revision(8, true), ...HISTORY.revisions.map((r) => ({ ...r, current: false }))] };
    next.resolve(eight);
    await load;
    expect(history).toHaveBeenCalledTimes(2);
    expect(rolloutHistory.history?.revisions[0].revision).toBe(8);
  });

  it("waits, loading, while the controller has not numbered the deployment", async () => {
    await rolloutHistory.show({ ...API, revision: null });
    expect(history).not.toHaveBeenCalled();
    expect(rolloutHistory.loading).toBe(true);
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
    expect(rolloutHistory.history).toEqual(HISTORY);
  });

  it("drops an answer that lands after a cluster switch", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    app.activeCluster = "staging";
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
    expect(rolloutHistory.loading).toBe(false);
  });

  it("drops an answer that lands while a switch to another cluster runs", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    app.connecting = "staging";
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
  });

  it("reads again by itself once a switch is cancelled, after dropping the answer that landed during it", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    app.connecting = "staging";
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
    // Not stuck loading: Retry and the next show() are not refused.
    expect(rolloutHistory.loading).toBe(false);
    // The panel shows the deployment again while the switch runs: nothing is read yet.
    await rolloutHistory.show(API);
    expect(history).toHaveBeenCalledTimes(1);
    // Cancel: the switch ends on the same cluster, and the section shows it again.
    app.connecting = null;
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
    expect(history).toHaveBeenCalledTimes(2);
    expect(rolloutHistory.history).toEqual(HISTORY);
  });

  it("reads again after a context write that failed, the error dropped the same way", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    app.connecting = "staging";
    late.reject(new Error("connection refused"));
    await load;
    expect(rolloutHistory.error).toBeNull();
    expect(rolloutHistory.loading).toBe(false);
    // The write failed: the switch gives up, the cluster never changed.
    app.connecting = null;
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
    expect(rolloutHistory.history).toEqual(HISTORY);
  });

  it("drops an answer that lands after a namespace switch", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    app.namespace = "default";
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
  });

  it("reads again for another namespace filter, the earlier answer dropped", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const first = rolloutHistory.show(API);
    app.namespace = "default";
    history.mockResolvedValueOnce({ ...HISTORY, resource_version: "900" });
    await rolloutHistory.show(API);
    late.resolve(HISTORY);
    await first;
    expect(history).toHaveBeenCalledTimes(2);
    expect(rolloutHistory.history?.resource_version).toBe("900");
  });

  it("drops an answer that lands after the panel closed", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    rolloutHistory.close();
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
    expect(rolloutHistory.loading).toBe(false);
  });

  it("drops the answer for another deployment shown meanwhile", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.show(API);
    history.mockResolvedValueOnce({ ...HISTORY, resource_version: "worker" });
    await rolloutHistory.show({ namespace: "default", name: "worker", revision: 2 });
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history?.resource_version).toBe("worker");
  });

  it("keeps the API's message, and Retry reads again", async () => {
    history.mockRejectedValueOnce("Not allowed to list ReplicaSets in this namespace.");
    await rolloutHistory.show(API);
    expect(rolloutHistory.error).toBe("Not allowed to list ReplicaSets in this namespace.");
    expect(rolloutHistory.history).toBeNull();
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.retry();
    expect(rolloutHistory.error).toBeNull();
    expect(rolloutHistory.history).toEqual(HISTORY);
  });

  it("reads nothing without an active cluster", async () => {
    app.activeCluster = null;
    await rolloutHistory.show(API);
    expect(history).not.toHaveBeenCalled();
    expect(rolloutHistory.history).toBeNull();
  });
});

describe("rolloutHistory: a revision opened", () => {
  beforeEach(async () => {
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
  });

  it("compares an older revision with the current one, on the cluster the history was read on", async () => {
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.openRevision(5);
    expect(compare).toHaveBeenCalledWith(KC, "default", "api", 5, 7, "prod");
    expect(rolloutHistory.opened).toEqual({ opened: 5, from: 5, to: 7, relation: "current" });
    expect(rolloutHistory.comparison).toEqual(COMPARISON);
  });

  it("compares the current revision with the one before it", async () => {
    compare.mockResolvedValueOnce({ ...COMPARISON, from: 6 });
    await rolloutHistory.openRevision(7);
    expect(compare).toHaveBeenCalledWith(KC, "default", "api", 6, 7, "prod");
    expect(rolloutHistory.opened?.relation).toBe("before");
  });

  it("keeps the error, and Retry compares again", async () => {
    compare.mockRejectedValueOnce(new Error("Revision 5 is no longer kept: Kubernetes deleted its ReplicaSet."));
    await rolloutHistory.openRevision(5);
    expect(rolloutHistory.comparisonError).toContain("no longer kept");
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.retryComparison();
    expect(rolloutHistory.comparisonError).toBeNull();
    expect(rolloutHistory.comparison).toEqual(COMPARISON);
  });

  it("drops a comparison that lands after the modal closed or another revision opened", async () => {
    const late = deferred<RevisionComparison>();
    compare.mockReturnValueOnce(late.promise);
    const first = rolloutHistory.openRevision(5);
    rolloutHistory.closeRevision();
    late.resolve(COMPARISON);
    await first;
    expect(rolloutHistory.opened).toBeNull();
    expect(rolloutHistory.comparison).toBeNull();

    const older = deferred<RevisionComparison>();
    compare.mockReturnValueOnce(older.promise);
    const a = rolloutHistory.openRevision(5);
    compare.mockResolvedValueOnce({ ...COMPARISON, from: 6 });
    await rolloutHistory.openRevision(6);
    older.resolve(COMPARISON);
    await a;
    expect(rolloutHistory.comparison?.from).toBe(6);
  });

  it("drops a comparison that lands after a cluster switch", async () => {
    const late = deferred<RevisionComparison>();
    compare.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.openRevision(5);
    app.activeCluster = "staging";
    late.resolve(COMPARISON);
    await load;
    expect(rolloutHistory.comparison).toBeNull();
  });

  it("closes the revision with the panel", async () => {
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.openRevision(5);
    rolloutHistory.close();
    expect(rolloutHistory.opened).toBeNull();
    expect(rolloutHistory.comparison).toBeNull();
  });

  it("compares again after a switch that was cancelled while the comparison ran", async () => {
    const late = deferred<RevisionComparison>();
    compare.mockReturnValueOnce(late.promise);
    const load = rolloutHistory.openRevision(5);
    app.connecting = "staging";
    late.resolve(COMPARISON);
    await load;
    expect(rolloutHistory.comparison).toBeNull();
    expect(rolloutHistory.comparisonLoading).toBe(false);
    app.connecting = null;
    history.mockResolvedValueOnce(HISTORY);
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.show(API);
    await vi.waitFor(() => expect(rolloutHistory.comparison).toEqual(COMPARISON));
    expect(rolloutHistory.opened?.opened).toBe(5);
  });

  it("compares again with the new current revision when a read brings one", async () => {
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.openRevision(5);
    const eight: DeploymentHistory = {
      ...HISTORY,
      revisions: [revision(8, true), ...HISTORY.revisions.map((r) => ({ ...r, current: false }))],
    };
    history.mockResolvedValueOnce(eight);
    compare.mockResolvedValueOnce({ ...COMPARISON, to: 8 });
    await rolloutHistory.show({ ...API, revision: 8 });
    await vi.waitFor(() => expect(rolloutHistory.comparison?.to).toBe(8));
    expect(compare).toHaveBeenLastCalledWith(KC, "default", "api", 5, 8, "prod");
    expect(rolloutHistory.opened).toEqual({ opened: 5, from: 5, to: 8, relation: "current" });
  });

  it("keeps the comparison when a read changes nothing it compares", async () => {
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.openRevision(5);
    history.mockResolvedValueOnce({ ...HISTORY });
    rolloutHistory.refreshSoon();
    await rolloutHistory.retry();
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it("opens nothing for a revision without anything to compare with", async () => {
    await rolloutHistory.openRevision(3);
    expect(compare).not.toHaveBeenCalled();
    expect(rolloutHistory.opened).toBeNull();
  });
});

describe("rolloutHistory: the pods an older revision still runs", () => {
  const draining: DeploymentHistory = {
    ...HISTORY,
    revisions: [revision(7, true), { ...revision(6), replicas: 2, ready_replicas: 2 }, revision(5)],
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads again once the rollout settles for a moment, the last change only", async () => {
    history.mockResolvedValueOnce(draining);
    await rolloutHistory.show(API);
    history.mockResolvedValue(HISTORY);
    rolloutHistory.refreshSoon();
    vi.advanceTimersByTime(HISTORY_REFRESH_MS / 2);
    rolloutHistory.refreshSoon();
    vi.advanceTimersByTime(HISTORY_REFRESH_MS - 1);
    expect(history).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(history).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(rolloutHistory.history).toEqual(HISTORY));
  });

  it("stops once no older revision runs pods", async () => {
    history.mockResolvedValueOnce(HISTORY);
    await rolloutHistory.show(API);
    rolloutHistory.refreshSoon();
    vi.advanceTimersByTime(HISTORY_REFRESH_MS * 2);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("forgets a pending read when the panel closes", async () => {
    history.mockResolvedValueOnce(draining);
    await rolloutHistory.show(API);
    rolloutHistory.refreshSoon();
    rolloutHistory.close();
    vi.advanceTimersByTime(HISTORY_REFRESH_MS * 2);
    expect(history).toHaveBeenCalledTimes(1);
  });
});
