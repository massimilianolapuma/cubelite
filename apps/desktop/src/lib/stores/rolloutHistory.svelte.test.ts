import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  deploymentHistory: vi.fn(),
  compareRevisions: vi.fn(),
  rollbackDeployment: vi.fn(),
}));

import {
  compareRevisions,
  deploymentHistory,
  rollbackDeployment,
  type DeploymentHistory,
  type RevisionComparison,
  type RevisionInfo,
  type RollbackOutcome,
} from "#lib/tauri.ts";
import { HISTORY_REFRESH_MS, rolloutHistory } from "./rolloutHistory.svelte";
import { app } from "./app.svelte";
import { toasts } from "./toasts.svelte";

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
  generation: 3,
  without_number: 0,
  replicas: 2,
  rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
};

const COMPARISON: RevisionComparison = { from: 5, to: 7, containers: [], changes: [], other: [], override_change: null, other_fields: 0 };

const history = vi.mocked(deploymentHistory);
const compare = vi.mocked(compareRevisions);
const rollback = vi.mocked(rollbackDeployment);

beforeEach(() => {
  history.mockReset();
  compare.mockReset();
  rollback.mockReset();
  toasts.items = [];
  app.kubeconfigPath = KC;
  app.activeCluster = "prod";
  app.connecting = null;
  app.namespaces = null;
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
    app.namespaces = ["default"];
    late.resolve(HISTORY);
    await load;
    expect(rolloutHistory.history).toBeNull();
  });

  it("reads again for another namespace filter, the earlier answer dropped", async () => {
    const late = deferred<DeploymentHistory>();
    history.mockReturnValueOnce(late.promise);
    const first = rolloutHistory.show(API);
    app.namespaces = ["default"];
    history.mockResolvedValueOnce({ ...HISTORY, resource_version: "900" });
    await rolloutHistory.show(API);
    late.resolve(HISTORY);
    await first;
    expect(history).toHaveBeenCalledTimes(2);
    expect(rolloutHistory.history?.resource_version).toBe("900");
  });

  it("is kept for the same set of namespaces, and read again for another", async () => {
    app.namespaces = ["default", "shop"];
    history.mockResolvedValue(HISTORY);
    await rolloutHistory.show(API);
    app.namespaces = ["shop", "default"];
    await rolloutHistory.show(API);
    expect(history).toHaveBeenCalledTimes(1);
    app.namespaces = ["default"];
    await rolloutHistory.show(API);
    expect(history).toHaveBeenCalledTimes(2);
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

describe("rolloutHistory: the rollback (#663 §3.3)", () => {
  const BACK: RevisionComparison = {
    from: 7,
    to: 5,
    containers: [{ name: "api", init: false }],
    changes: [{ container: "api", init: false, kind: "image", label: "Image", before: "api:2.1.7", after: "api:2.1.5" }],
    other: [],
    override_change: null,
    other_fields: 0,
  };
  const CHANGED = { kind: "changed", message: "The deployment changed while you were reviewing. Check the changes again." };
  const dryRun = (n = 5): RollbackOutcome => ({ revision: n, new_revision: 8, dry_run: true });
  const written = (n = 5): RollbackOutcome => ({ revision: n, new_revision: 8, dry_run: false });
  const MOVED: DeploymentHistory = { ...HISTORY, resource_version: "815", generation: 4 };

  /** The comparison of revision 5 open, against the current 7; every read answers `h` unless told otherwise. */
  async function opened(h: DeploymentHistory = HISTORY) {
    history.mockResolvedValue(h);
    await rolloutHistory.show(API);
    // Revision 5 differs from what runs: a same template offers no rollback.
    compare.mockResolvedValueOnce({ ...COMPARISON, containers: BACK.containers, changes: BACK.changes });
    await rolloutHistory.openRevision(5);
    compare.mockResolvedValue(BACK);
  }

  /** The review of revision 5 built, its dry run accepted. */
  async function reviewed() {
    await opened();
    rollback.mockResolvedValueOnce(dryRun());
    await rolloutHistory.startReview();
    expect(rolloutHistory.dryRun).toBe("ok");
  }

  it("reads the history fresh, then builds the review in the rollback's direction on its generation", async () => {
    await opened();
    history.mockResolvedValueOnce(MOVED);
    rollback.mockResolvedValueOnce(dryRun());
    await rolloutHistory.startReview();
    expect(history).toHaveBeenCalledTimes(2);
    expect(compare).toHaveBeenLastCalledWith(KC, "default", "api", 7, 5, "prod");
    expect(rollback).toHaveBeenCalledWith(KC, "default", "api", 5, 4, true, "prod", null);
    expect(rolloutHistory.step).toBe("review");
    expect(rolloutHistory.review).toEqual(BACK);
    expect(rolloutHistory.dryRun).toBe("ok");
    expect(rolloutHistory.changed).toBe(false);
  });

  it("offers no review for the current revision's own row, a paused deployment or the same template", async () => {
    history.mockResolvedValue(HISTORY);
    await rolloutHistory.show(API);
    compare.mockResolvedValueOnce({ ...COMPARISON, from: 6, changes: BACK.changes });
    await rolloutHistory.openRevision(7);
    await rolloutHistory.startReview();
    expect(rolloutHistory.step).toBe("compare");
    rolloutHistory.close();

    await opened({ ...HISTORY, paused: true });
    await rolloutHistory.startReview();
    expect(rolloutHistory.step).toBe("compare");
    rolloutHistory.close();

    history.mockResolvedValue(HISTORY);
    await rolloutHistory.show(API);
    compare.mockResolvedValueOnce(COMPARISON);
    await rolloutHistory.openRevision(5);
    await rolloutHistory.startReview();
    expect(rolloutHistory.step).toBe("compare");
    expect(rollback).not.toHaveBeenCalled();
  });

  it("rolls back what the dry run checked, then closes, says so, and reads the history again", async () => {
    await reviewed();
    const reads = history.mock.calls.length;
    rollback.mockResolvedValueOnce(written());
    history.mockResolvedValueOnce(MOVED);
    expect(await rolloutHistory.rollBack()).toBe(true);
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 3, false, "prod", null);
    expect(rolloutHistory.opened).toBeNull();
    expect(rolloutHistory.step).toBe("compare");
    // On screen: the toast does not name the cluster (#685).
    expect(toasts.items.map((t) => [t.message, t.tone])).toEqual([["api rolled back to revision 5 (now revision 8)", "ok"]]);
    expect(history).toHaveBeenCalledTimes(reads + 1);
    expect(rolloutHistory.history?.generation).toBe(4);
    // The panel puts the focus on the revision it became.
    expect(rolloutHistory.focusRevision).toBe(8);
  });

  it("keeps Roll back off while the dry run runs and after the cluster refused it", async () => {
    await opened();
    const check = deferred<RollbackOutcome>();
    rollback.mockReturnValueOnce(check.promise);
    const building = rolloutHistory.startReview();
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
    expect(rolloutHistory.dryRun).toBe("running");
    expect(await rolloutHistory.rollBack()).toBe(false);
    check.reject({ kind: "failed", message: 'admission webhook "policy" denied the request' });
    await building;
    expect(rolloutHistory.dryRun).toBe("failed");
    expect(rolloutHistory.dryRunError).toBe('admission webhook "policy" denied the request');
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("refuses to roll back when the review's changes could not be read", async () => {
    await opened();
    compare.mockRejectedValueOnce("Revision 5 is no longer kept: Kubernetes deleted its ReplicaSet.");
    rollback.mockResolvedValueOnce(dryRun());
    await rolloutHistory.startReview();
    expect(rolloutHistory.dryRun).toBe("ok");
    expect(rolloutHistory.review).toBeNull();
    expect(rolloutHistory.reviewError).toBe("Revision 5 is no longer kept: Kubernetes deleted its ReplicaSet.");
    expect(rolloutHistory.canRollBack).toBe(false);
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("a first review that finds the deployment changed reads again, without the notice", async () => {
    await opened();
    rollback.mockRejectedValueOnce(CHANGED).mockResolvedValueOnce({ ...dryRun() });
    history.mockResolvedValueOnce(HISTORY).mockResolvedValueOnce(MOVED);
    await rolloutHistory.startReview();
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 4, true, "prod", null);
    expect(rolloutHistory.dryRun).toBe("ok");
    // Nothing was reviewed yet: nothing to say.
    expect(rolloutHistory.changed).toBe(false);
  });

  it("builds the review again when the write finds the deployment changed, says so, and waits for a new confirmation", async () => {
    await reviewed();
    rollback.mockRejectedValueOnce(CHANGED).mockResolvedValueOnce(dryRun());
    history.mockResolvedValueOnce(MOVED);
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rolloutHistory.opened).not.toBeNull();
    expect(rolloutHistory.step).toBe("review");
    expect(rolloutHistory.changed).toBe(true);
    expect(rolloutHistory.rollingBack).toBe(false);
    expect(rolloutHistory.dryRun).toBe("ok");
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 4, true, "prod", null);
    expect(toasts.items).toEqual([]);
    // Confirmed again: the write carries the new generation.
    rollback.mockResolvedValueOnce(written());
    expect(await rolloutHistory.rollBack()).toBe(true);
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 4, false, "prod", null);
  });

  it("changed twice: Try again instead of a dead end", async () => {
    await reviewed();
    rollback.mockRejectedValueOnce(CHANGED).mockRejectedValueOnce(CHANGED).mockRejectedValueOnce(CHANGED);
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rolloutHistory.dryRun).toBe("failed");
    expect(rolloutHistory.dryRunError).toBe(CHANGED.message);
    expect(rolloutHistory.retryable).toBe(true);
    rollback.mockResolvedValueOnce(dryRun());
    history.mockResolvedValueOnce(MOVED);
    await rolloutHistory.retryReview();
    expect(rolloutHistory.dryRun).toBe("ok");
    expect(rolloutHistory.retryable).toBe(false);
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 4, true, "prod", null);
  });

  it("a history that cannot be read inside the rebuild says why, with Try again", async () => {
    await reviewed();
    rollback.mockRejectedValueOnce(CHANGED);
    history.mockRejectedValueOnce("connection refused");
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rolloutHistory.dryRun).toBe("failed");
    expect(rolloutHistory.dryRunError).toBe("connection refused");
    expect(rolloutHistory.retryable).toBe(true);
    rollback.mockResolvedValueOnce(dryRun());
    await rolloutHistory.retryReview();
    expect(rolloutHistory.dryRun).toBe("ok");
  });

  it("the rebuild waits for the newest read: one started meanwhile wins", async () => {
    await reviewed();
    const first = deferred<DeploymentHistory>();
    const second = deferred<DeploymentHistory>();
    rollback.mockRejectedValueOnce(CHANGED).mockResolvedValueOnce(dryRun());
    history.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const writing = rolloutHistory.rollBack();
    await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(3));
    // The watch brings a new revision number: the panel reads again.
    const showing = rolloutHistory.show({ ...API, revision: 8 });
    // The older read answers first, and the rebuild could go on with it.
    first.resolve(HISTORY);
    await new Promise((resolve) => setTimeout(resolve, 0));
    second.resolve(MOVED);
    await showing;
    await writing;
    expect(rolloutHistory.dryRun).toBe("ok");
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 4, true, "prod", null);
  });

  it("shows a refused write in the review, and stays open", async () => {
    await reviewed();
    rollback.mockRejectedValueOnce({ kind: "failed", message: "exceeded quota: compute" });
    expect(await rolloutHistory.rollBack()).toBe(false);
    expect(rolloutHistory.rollbackError).toBe("exceeded quota: compute");
    expect(rolloutHistory.step).toBe("review");
  });

  it("drops a review that answers after a cluster switch, and closes it", async () => {
    await opened();
    const late = deferred<RollbackOutcome>();
    rollback.mockReturnValueOnce(late.promise);
    const building = rolloutHistory.startReview();
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
    app.activeCluster = "staging";
    late.resolve(dryRun());
    await building;
    expect(rolloutHistory.dryRun).not.toBe("ok");
    expect(rolloutHistory.opened).toBeNull();
  });

  it("Back returns to the comparison and drops the review on its way", async () => {
    await opened();
    const late = deferred<RollbackOutcome>();
    rollback.mockReturnValueOnce(late.promise);
    const building = rolloutHistory.startReview();
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledTimes(1));
    rolloutHistory.back();
    late.resolve(dryRun());
    await building;
    expect(rolloutHistory.step).toBe("compare");
    expect(rolloutHistory.dryRun).toBe("idle");
    expect(rolloutHistory.opened?.opened).toBe(5);
  });

  it("does not close while the rollback is written; a cluster switch still closes it, and the toast names the cluster", async () => {
    await reviewed();
    const reads = history.mock.calls.length;
    const write = deferred<RollbackOutcome>();
    rollback.mockReturnValueOnce(write.promise);
    const writing = rolloutHistory.rollBack();
    rolloutHistory.dismiss();
    expect(rolloutHistory.opened).not.toBeNull();
    app.activeCluster = "staging";
    rolloutHistory.close();
    write.resolve(written());
    expect(await writing).toBe(true);
    expect(toasts.items.map((t) => t.message)).toEqual(["api rolled back to revision 5 on prod (now revision 8)"]);
    // The history of prod is not read onto staging.
    expect(history).toHaveBeenCalledTimes(reads);
  });

  it("a namespace switch during the write: the rollback still lands, nothing is read into the new filter", async () => {
    await reviewed();
    const reads = history.mock.calls.length;
    const write = deferred<RollbackOutcome>();
    rollback.mockReturnValueOnce(write.promise);
    const writing = rolloutHistory.rollBack();
    app.namespaces = ["payments"];
    write.resolve(written());
    expect(await writing).toBe(true);
    expect(rollback).toHaveBeenLastCalledWith(KC, "default", "api", 5, 3, false, "prod", null);
    expect(toasts.items.map((t) => t.message)).toEqual(["api rolled back to revision 5 (now revision 8)"]);
    expect(rolloutHistory.opened).toBeNull();
    expect(history).toHaveBeenCalledTimes(reads);
  });
});
