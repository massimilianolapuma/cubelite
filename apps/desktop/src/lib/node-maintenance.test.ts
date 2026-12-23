import { describe, expect, it } from "vitest";
import {
  cordonAction,
  nodeHeroLabel,
  nodeHeroReason,
  nodeStatusText,
  nodeStatusTone,
  schedulableFailure,
  schedulableToast,
  taintText,
} from "./node-maintenance.ts";

const node = (status: string, unschedulable: boolean) => ({ status, unschedulable });

describe("nodeStatusText", () => {
  it("reads as kubectl get nodes does", () => {
    expect(nodeStatusText(node("Ready", false))).toBe("Ready");
    expect(nodeStatusText(node("Ready", true))).toBe("Ready, SchedulingDisabled");
    expect(nodeStatusText(node("NotReady", false))).toBe("NotReady");
    expect(nodeStatusText(node("NotReady", true))).toBe("NotReady, SchedulingDisabled");
  });
});

describe("nodeStatusTone", () => {
  it("is warn for a cordoned Ready node: healthy, but it takes no new pods", () => {
    expect(nodeStatusTone(node("Ready", false))).toBe("ok");
    expect(nodeStatusTone(node("Ready", true))).toBe("warn");
  });

  it("stays err for a NotReady node, cordoned or not", () => {
    expect(nodeStatusTone(node("NotReady", false))).toBe("err");
    expect(nodeStatusTone(node("NotReady", true))).toBe("err");
  });
});

describe("nodeHeroLabel and nodeHeroReason", () => {
  it("name the cordon in the label and say what it means as the reason", () => {
    expect(nodeHeroLabel(node("Ready", false))).toBe("Ready");
    expect(nodeHeroLabel(node("Ready", true))).toBe("Ready · cordoned");
    expect(nodeHeroLabel(node("NotReady", false))).toBe("NotReady");
    expect(nodeHeroLabel(node("NotReady", true))).toBe("NotReady · cordoned");
    expect(nodeHeroReason(node("Ready", false))).toBeUndefined();
    expect(nodeHeroReason(node("NotReady", false))).toBeUndefined();
    expect(nodeHeroReason(node("Ready", true))).toBe("Takes no new pods.");
    expect(nodeHeroReason(node("NotReady", true))).toBe("Takes no new pods.");
  });
});

describe("taintText", () => {
  it("is key=value, or the key alone without a value", () => {
    expect(taintText({ key: "dedicated", value: "gpu", effect: "NoSchedule" })).toBe("dedicated=gpu");
    expect(taintText({ key: "node.kubernetes.io/unschedulable", value: null, effect: "NoSchedule" })).toBe(
      "node.kubernetes.io/unschedulable",
    );
    expect(taintText({ key: "CriticalAddonsOnly", value: "", effect: "PreferNoSchedule" })).toBe("CriticalAddonsOnly");
  });
});

describe("cordonAction", () => {
  it("offers Cordon on a schedulable node and Uncordon on a cordoned one, NotReady or not", () => {
    expect(cordonAction({ unschedulable: false })).toBe("Cordon");
    expect(cordonAction({ unschedulable: true })).toBe("Uncordon");
  });
});

describe("schedulableToast", () => {
  it("says what the node does now, naming the cluster only when it is not on screen", () => {
    expect(schedulableToast("aks-pool1-1", false, "")).toBe("aks-pool1-1 cordoned: it takes no new pods.");
    expect(schedulableToast("aks-pool1-1", true, "")).toBe("aks-pool1-1 uncordoned: it takes new pods again.");
    expect(schedulableToast("aks-pool1-1", false, " on prod-aks")).toBe(
      "aks-pool1-1 cordoned on prod-aks: it takes no new pods.",
    );
  });
});

describe("schedulableFailure", () => {
  it("is the RBAC sentence alone: it names the cluster already", () => {
    const message = "You are not allowed to change nodes on prod-aks.";
    expect(schedulableFailure("aks-pool1-1", false, " on prod-aks", { kind: "not_allowed", message })).toBe(message);
  });

  it("gives any other refusal in the cluster's words, after what failed and where", () => {
    const words = 'admission webhook "policy.example" denied the request';
    expect(schedulableFailure("aks-pool1-1", false, "", { kind: "failed", message: words })).toBe(
      `Could not cordon aks-pool1-1: ${words}`,
    );
    expect(schedulableFailure("aks-pool1-1", true, " on prod-aks", new Error(words))).toBe(
      `Could not uncordon aks-pool1-1 on prod-aks: ${words}`,
    );
  });
});

// ── Drain (#664 §5) ──────────────────────────────────────────────────────────

import {
  confirmSentence,
  drainEndSentence,
  drainHappens,
  drainLine,
  drainTitle,
  drainToast,
  elapsedText,
  emptyDirMark,
  evictTargets,
  gapSentence,
  leftOnNode,
  planContext,
  planGroups,
  podDetail,
  podStateGlyph,
  podStateText,
  progressContext,
  roomSentence,
  budgetSentence,
  budgetWait,
  canStartDrain,
  reviewWarnings,
  unlockWarning,
} from "./node-maintenance.ts";
import type { BudgetInfo, DrainPlan, DrainPod, DrainProgress, PodProgress } from "#lib/tauri.ts";

const GiB = 1024 ** 3;
const drainPod = (over: Partial<DrainPod>): DrainPod => ({
  namespace: "default",
  name: "p",
  uid: "u",
  group: "recreated",
  controller: null,
  empty_dir: [],
  requests: { cpu_millis: 0, memory_bytes: 0 },
  ...over,
});
const budget = (over: Partial<BudgetInfo>): BudgetInfo => ({
  namespace: "payments",
  name: "worker-pdb",
  disruptions_allowed: 0,
  current_healthy: 2,
  desired_healthy: 2,
  expected_pods: 2,
  min_available: "2",
  max_unavailable: null,
  pods: ["worker-5d8-qq1"],
  ...over,
});
const plan = (over: Partial<DrainPlan> = {}): DrainPlan => ({
  node: "aks-pool1-1",
  cordoned: false,
  pods: [
    drainPod({ name: "api-7c9f-x2k", uid: "u1", controller: { kind: "ReplicaSet", name: "api-7c9f" } }),
    drainPod({ name: "web-0", uid: "u2", controller: { kind: "StatefulSet", name: "web" }, empty_dir: ["cache"] }),
    drainPod({ namespace: "payments", name: "worker-5d8-qq1", uid: "u3", controller: { kind: "ReplicaSet", name: "worker-5d8" } }),
    drainPod({ name: "debug-shell", uid: "u4", group: "deleted" }),
    drainPod({ name: "migrate-1", uid: "u5", group: "finished", controller: { kind: "Job", name: "migrate" } }),
    drainPod({ namespace: "kube-system", name: "agent-x", uid: "u6", group: "daemon_set", controller: { kind: "DaemonSet", name: "agent" } }),
    drainPod({ namespace: "kube-system", name: "kube-proxy-aks-pool1-1", uid: "u7", group: "static", controller: { kind: "Node", name: "aks-pool1-1" } }),
  ],
  budgets: [],
  room: null,
  pool: null,
  missing: [],
  ...over,
});

describe("the drain's review", () => {
  it("names the cluster, the pods and their namespaces", () => {
    expect(planContext("prod-aks", plan())).toBe("prod-aks · 7 pods on this node, in 3 namespaces");
    expect(planContext("prod-aks", plan({ pods: [drainPod({})] }))).toBe("prod-aks · 1 pod on this node, in 1 namespace");
    expect(planContext("prod-aks", plan({ pods: [] }))).toBe("prod-aks · no pods on this node");
  });

  it("groups the pods in kubectl's order, each group titled, empty groups left out", () => {
    const groups = planGroups(plan());
    expect(groups.map((g) => [g.title, g.pods.length, g.evicted])).toEqual([
      ["Evicted, and recreated by their controller", 3, true],
      ["Deleted for good: no controller recreates them", 1, true],
      ["Finished, removed", 1, true],
      ["Left in place: DaemonSet pods", 1, false],
      ["Left in place: static pods managed by the kubelet", 1, false],
    ]);
    expect(planGroups(plan({ pods: [drainPod({ group: "daemon_set" })] })).map((g) => g.group)).toEqual(["daemon_set"]);
  });

  it("puts the pods that lose emptyDir data first in their group, so the first rows show them", () => {
    const pods = [
      drainPod({ name: "a" }),
      drainPod({ name: "b" }),
      drainPod({ name: "z", empty_dir: ["cache"] }),
      drainPod({ name: "y", group: "deleted", empty_dir: ["tmp"] }),
      drainPod({ name: "x", group: "deleted" }),
    ];
    expect(planGroups(plan({ pods })).map((g) => g.pods.map((p) => p.name))).toEqual([
      ["z", "a", "b"],
      ["y", "x"],
    ]);
  });

  it("names a pod's controller and the emptyDir volumes it loses", () => {
    expect(podDetail(drainPod({ controller: { kind: "ReplicaSet", name: "api-7c9f" } }))).toBe("ReplicaSet api-7c9f");
    expect(podDetail(drainPod({}))).toBeNull();
    expect(emptyDirMark(drainPod({ empty_dir: ["cache", "tmp"] }))).toBe("emptyDir: cache, tmp");
    expect(emptyDirMark(drainPod({}))).toBeNull();
  });

  it("says what each budget allows now, with its counts", () => {
    expect(budgetSentence(budget({}))).toBe("allows 0 disruptions now (2 of 2 healthy, min 2)");
    expect(budgetSentence(budget({ disruptions_allowed: 1, current_healthy: 3, expected_pods: 3 }))).toBe(
      "allows 1 disruption now (3 of 3 healthy, min 2)",
    );
    expect(budgetSentence(budget({ disruptions_allowed: 2, min_available: null, max_unavailable: "25%" }))).toBe(
      "allows 2 disruptions now (2 of 2 healthy, max unavailable 25%)",
    );
  });

  it("says which pods will wait for a budget, and for how long at most", () => {
    // Pod names in backticks: shown in the data face.
    expect(budgetWait(budget({}))).toBe(
      "evictions of `worker-5d8-qq1` will wait until another pod is ready, for up to 10 minutes",
    );
    expect(budgetWait(budget({ pods: ["a", "b", "c"], disruptions_allowed: 1 }))).toBe(
      "only 1 of `a`, `b` and `c` can be evicted now; the others will wait until another pod is ready, for up to 10 minutes",
    );
    expect(budgetWait(budget({ disruptions_allowed: 1 }))).toBeNull();
  });

  it("sums the room by requests, ok when it fits and warn with what is short", () => {
    const room = (requested: [number, number], free: [number, number], other_nodes: number) => ({
      requested: { cpu_millis: requested[0], memory_bytes: requested[1] },
      free: { cpu_millis: free[0], memory_bytes: free[1] },
      other_nodes,
      short: {
        cpu_millis: Math.max(0, requested[0] - free[0]),
        memory_bytes: Math.max(0, requested[1] - free[1]),
      },
    });
    expect(roomSentence(room([3200, 6.5 * GiB], [7900, 21 * GiB], 4))).toEqual({
      tone: "ok",
      text: "The pods recreated elsewhere request 3.2 CPU and 6.5 GiB; the 4 other schedulable nodes have 7.9 CPU and 21 GiB free, by requests.",
    });
    expect(roomSentence(room([3200, 6.5 * GiB], [1800, 21 * GiB], 1))).toEqual({
      tone: "warn",
      text: "The pods recreated elsewhere request 3.2 CPU and 6.5 GiB; the other schedulable node has 1.8 CPU and 21 GiB free, by requests: short by 1.4 CPU.",
    });
    expect(roomSentence(room([3200, 6.5 * GiB], [0, 0], 0))).toEqual({
      tone: "warn",
      text: "The pods recreated elsewhere request 3.2 CPU and 6.5 GiB; there is no other schedulable node.",
    });
    expect(roomSentence(room([0, 0], [7900, 21 * GiB], 4))).toEqual({
      tone: "ok",
      text: "No pod is recreated elsewhere: nothing needs room.",
    });
  });

  it("sums up what the review warns of, for the status beside Drain", () => {
    const room = (cpu: number, memory: number, other_nodes = 1) => ({
      requested: { cpu_millis: 3200, memory_bytes: 6 * GiB },
      free: { cpu_millis: 3200 - cpu, memory_bytes: 6 * GiB - memory },
      other_nodes,
      short: { cpu_millis: cpu, memory_bytes: memory },
    });
    expect(reviewWarnings(plan())).toBeNull();
    expect(reviewWarnings(plan({ budgets: [budget({})], room: room(1400, 0) }))).toBe(
      "1 budget holds pods back · short by 1.4 CPU (details below)",
    );
    expect(
      reviewWarnings(plan({ budgets: [budget({}), budget({ name: "b" }), budget({ name: "c", disruptions_allowed: 5 })] })),
    ).toBe("2 budgets hold pods back (details below)");
    expect(reviewWarnings(plan({ room: room(1400, 2 * GiB) }))).toBe("short by 1.4 CPU and 2 GiB (details below)");
    expect(reviewWarnings(plan({ room: room(3200, 6 * GiB, 0) }))).toBe("no other schedulable node (details below)");
  });

  it("names what could not be read as not checked, with its reason", () => {
    expect(gapSentence({ part: "budgets", reason: "not allowed to list PodDisruptionBudgets in payments" })).toBe(
      "Disruption budgets: not checked (not allowed to list PodDisruptionBudgets in payments)",
    );
    expect(gapSentence({ part: "room", reason: "not allowed to list nodes" })).toBe(
      "Room on the other nodes: not checked (not allowed to list nodes)",
    );
  });

  it("says what happens: the cordon, the evictions, the losses and the pool", () => {
    expect(drainHappens(plan({ pool: { provider: "AKS", name: "pool1" } }))).toEqual([
      "`aks-pool1-1` is cordoned first: it takes no new pods.",
      "5 pods are evicted, one request each, respecting their disruption budgets. A refused eviction is retried every 5 s, for up to 10 minutes.",
      "1 pod is deleted for good and 1 pod loses its emptyDir data.",
      "This node belongs to the AKS node pool `pool1`: the cluster autoscaler may remove it once it is empty.",
    ]);
    const onlyAgents = plan({ cordoned: true, pods: [drainPod({ group: "daemon_set" })] });
    expect(drainHappens(onlyAgents)).toEqual([
      "`aks-pool1-1` is cordoned already: it takes no new pods.",
      "Nothing is evicted: no pod on this node can be moved.",
    ]);
    const twoCaches = plan({ pods: [drainPod({ empty_dir: ["a"] }), drainPod({ name: "q", empty_dir: ["b"] })] });
    expect(drainHappens(twoCaches)[2]).toBe("2 pods lose their emptyDir data.");
  });

  it("asks to confirm the exact numbers of pods lost and data lost, and only then", () => {
    expect(confirmSentence(plan())).toBe("I understand that 1 pod is deleted for good and 1 pod loses emptyDir data.");
    expect(confirmSentence(plan({ pods: [drainPod({ group: "deleted" }), drainPod({ group: "deleted" })] }))).toBe(
      "I understand that 2 pods are deleted for good.",
    );
    expect(confirmSentence(plan({ pods: [drainPod({})] }))).toBeNull();
  });

  it("starts only with a plan, and with the box ticked when something is lost", () => {
    expect(canStartDrain(null, false)).toBe(false);
    expect(canStartDrain(plan(), false)).toBe(false);
    expect(canStartDrain(plan(), true)).toBe(true);
    expect(canStartDrain(plan({ pods: [drainPod({})] }), false)).toBe(true);
  });

  it("evicts the evicted groups only, each with its UID", () => {
    expect(evictTargets(plan()).map((t) => `${t.namespace}/${t.name}@${t.uid}`)).toEqual([
      "default/api-7c9f-x2k@u1",
      "default/web-0@u2",
      "payments/worker-5d8-qq1@u3",
      "default/debug-shell@u4",
      "default/migrate-1@u5",
    ]);
  });
});

const progressPod = (name: string, state: PodProgress["state"], extra: Partial<PodProgress> = {}): PodProgress => ({
  namespace: "default",
  name,
  state,
  ...extra,
});
const progress = (pods: PodProgress[], end: DrainProgress["end"] = null, cordon: DrainProgress["cordon"] = { state: "done" }): DrainProgress => ({
  node: "aks-pool1-1",
  cordon,
  pods,
  arrived: [],
  end,
});

describe("an unlock that may end before the drain", () => {
  const MIN = 60_000;

  it("warns when less is left than a drain may take, and says what happens then", () => {
    expect(unlockWarning(plan(), "prod-aks", 5 * MIN)).toBe(
      "prod-aks is writable for 5 min more, and a drain can take up to 10 minutes. If it becomes read-only first, the drain stops: the pods not evicted yet stay, and the node stays cordoned.",
    );
    expect(unlockWarning(plan(), "prod-aks", 40_000)).toMatch(/^prod-aks is writable for 40 s more/);
    // Rounded up it would read "10 min more, and a drain can take up to 10 minutes".
    for (const left of [10 * MIN - 1, 9 * MIN + 1]) {
      expect(unlockWarning(plan(), "prod-aks", left)).toMatch(
        /^prod-aks is writable for less than 10 min more, and a drain can take up to 10 minutes\./,
      );
    }
    expect(unlockWarning(plan(), "prod-aks", 9 * MIN)).toMatch(/^prod-aks is writable for 9 min more/);
    expect(unlockWarning(plan(), "prod-aks", 10 * MIN)).toBeNull();
  });

  it("does not warn without a timed unlock, nor when nothing is evicted", () => {
    expect(unlockWarning(plan(), "prod-aks", null)).toBeNull();
    expect(unlockWarning(plan({ pods: [drainPod({ group: "daemon_set" })] }), "prod-aks", MIN)).toBeNull();
  });

  it("comes first in the line beside Drain, without a time: a status read again each second says nothing", () => {
    expect(reviewWarnings(plan(), true)).toBe("the unlock may end before the drain (details below)");
    expect(reviewWarnings(plan({ budgets: [budget({})] }), true)).toBe(
      "the unlock may end before the drain · 1 budget holds pods back (details below)",
    );
  });
});

describe("the drain's progress", () => {
  it("counts what is gone, what is refused or held back, and the time", () => {
    const p = progress([progressPod("a", "gone"), progressPod("b", "terminating"), progressPod("c", "waiting")]);
    expect(progressContext("prod-aks", p, 80_000)).toBe("prod-aks · cordoned · 1 of 3 evicted · 1 min 20 s");
    const troubled = progress([
      progressPod("a", "gone"),
      progressPod("b", "refused", { message: "no" }),
      progressPod("c", "waiting_for_budget", { refusals: 1, seconds_left: 600 }),
    ]);
    expect(progressContext("prod-aks", troubled, 4_000)).toBe(
      "prod-aks · cordoned · 1 of 3 evicted · 1 refused · 1 held by a budget · 4 s",
    );
    expect(progressContext("prod-aks", progress([], null, { state: "pending" }), 4_000)).toBe(
      "prod-aks · cordoning · 0 of 0 evicted · 4 s",
    );
    expect(elapsedText(59_900)).toBe("59 s");
    expect(elapsedText(600_000)).toBe("10 min");
  });

  it("says each state in words, with a shape: never the colour alone", () => {
    const budgets = [budget({ namespace: "default", pods: ["w"] })];
    const cases: [PodProgress, string, string][] = [
      [progressPod("a", "waiting"), "waiting", "unknown"],
      // In flight: a neutral half circle; warn is for a pod held back.
      [progressPod("a", "evicting"), "evicting", "busy"],
      [
        progressPod("w", "waiting_for_budget", { refusals: 6, seconds_left: 545, message: "m" }),
        "waiting: worker-pdb allows 0 (retry 6, 9 min left)",
        "warn",
      ],
      [
        progressPod("x", "waiting_for_budget", { refusals: 1, seconds_left: 40, message: "m" }),
        "waiting: its disruption budget allows 0 (retry 1, 40 s left)",
        "warn",
      ],
      [progressPod("a", "terminating"), "terminating", "busy"],
      [progressPod("a", "gone"), "gone", "ok"],
      [progressPod("a", "refused", { message: 'admission webhook "deny-evict" said no' }), 'refused: admission webhook "deny-evict" said no', "err"],
    ];
    for (const [pod, text, glyph] of cases) {
      expect(podStateText(pod, budgets, false)).toBe(text);
      expect(podStateGlyph(pod)).toBe(glyph);
    }
  });

  it("says why a pod is still there once the drain ended", () => {
    const budgets = [budget({ namespace: "default", pods: ["w"] })];
    expect(podStateText(progressPod("a", "waiting"), budgets, true)).toBe("not evicted");
    expect(podStateText(progressPod("w", "waiting_for_budget", { refusals: 120, seconds_left: 0 }), budgets, true)).toBe(
      "held back: worker-pdb allows 0",
    );
    expect(podStateText(progressPod("a", "terminating"), budgets, true)).toBe("still terminating");
    // Stopped or timed out while its eviction was asked: no answer came.
    expect(podStateText(progressPod("a", "evicting"), budgets, true)).toBe("no answer to its eviction");
  });

  it("titles each step", () => {
    expect(drainTitle("aks-pool1-1", null)).toBe("Drain aks-pool1-1");
    expect(drainTitle("aks-pool1-1", progress([]))).toBe("Draining aks-pool1-1");
    expect(drainTitle("aks-pool1-1", progress([], "drained"))).toBe("aks-pool1-1 drained");
    expect(drainTitle("aks-pool1-1", progress([], "stopped"))).toBe("Drain of aks-pool1-1 not finished");
  });

  it("ends drained, naming what was evicted and what stays, and that the node stays cordoned", () => {
    const done = progress([progressPod("a", "gone"), progressPod("b", "gone")], "drained");
    expect(drainEndSentence(plan(), done, "prod-aks")).toBe(
      "aks-pool1-1 is drained: 2 pods evicted, 2 left in place (DaemonSet and static pods). It stays cordoned.",
    );
    const agentsOnly = plan({ pods: [drainPod({ group: "daemon_set" })] });
    expect(drainEndSentence(agentsOnly, progress([], "drained"), "prod-aks")).toBe(
      "aks-pool1-1 is drained: nothing to evict, 1 left in place (DaemonSet pods). It stays cordoned.",
    );
  });

  it("ends not finished with what is still there and why", () => {
    const left = progress(
      [progressPod("a", "gone"), progressPod("b", "terminating"), progressPod("c", "waiting")],
      "stopped",
    );
    expect(leftOnNode(left).map((p) => p.name)).toEqual(["b", "c"]);
    // Refused first, then held back, then the rest.
    const mixed = progress([
      progressPod("a", "terminating"),
      progressPod("b", "waiting_for_budget", { refusals: 1, seconds_left: 0 }),
      progressPod("c", "refused", { message: "no" }),
      progressPod("d", "waiting"),
    ]);
    expect(leftOnNode(mixed).map((p) => p.name)).toEqual(["c", "b", "a", "d"]);
    expect(drainEndSentence(plan(), left, "prod-aks")).toBe(
      "2 pods are still on aks-pool1-1: the drain was stopped. The node stays cordoned.",
    );
    expect(drainEndSentence(plan(), { ...left, end: "timed_out" }, "prod-aks")).toBe(
      "2 pods are still on aks-pool1-1: the drain timed out after 10 minutes. The node stays cordoned.",
    );
    const refused = progress([progressPod("a", "refused", { message: "no" })], "refused");
    expect(drainEndSentence(plan(), refused, "prod-aks")).toBe(
      "1 pod is still on aks-pool1-1: its eviction was refused. The node stays cordoned.",
    );
  });

  it("names the pods that arrived after the review: not evicted, still there", () => {
    const arrived = { ...progress([progressPod("a", "gone")], "arrived"), arrived: [{ namespace: "default", name: "late" }] };
    expect(drainEndSentence(plan(), arrived, "prod-aks")).toBe(
      "1 pod is still on aks-pool1-1: it arrived after the review and was not evicted. The node stays cordoned.",
    );
    const two = { ...arrived, arrived: [...arrived.arrived, { namespace: "default", name: "later" }] };
    expect(drainEndSentence(plan(), two, "prod-aks")).toBe(
      "2 pods are still on aks-pool1-1: they arrived after the review and were not evicted. The node stays cordoned.",
    );
    const stopped = { ...progress([progressPod("b", "waiting")], "stopped"), arrived: [{ namespace: "default", name: "late" }] };
    expect(drainEndSentence(plan(), stopped, "prod-aks")).toBe(
      "2 pods are still on aks-pool1-1: the drain was stopped, and 1 arrived after the review. The node stays cordoned.",
    );
    expect(drainTitle("aks-pool1-1", arrived)).toBe("Drain of aks-pool1-1 not finished");
    expect(drainToast(arrived, "", "prod-aks")).toEqual({
      tone: "warn",
      message: "Drain of aks-pool1-1 not finished: 1 pod is still there.",
    });
    expect(drainLine(arrived)).toEqual({ glyph: "err", text: "Drain not finished: 1 pod still there" });
  });

  it("stopped by a cluster that became read-only: says so, what was done, and that the node is still cordoned", () => {
    // Evicted counts what is gone, as the line above the pods does; the ones on their way are named apart.
    const locked = progress(
      [progressPod("a", "gone"), progressPod("b", "terminating"), progressPod("c", "evicting"), progressPod("d", "waiting")],
      "read_only",
    );
    expect(drainEndSentence(plan(), locked, "prod-aks")).toBe(
      "The drain stopped because prod-aks became read-only: 1 of 4 pods is gone, 1 more is still terminating. aks-pool1-1 is still cordoned.",
    );
    expect(progressContext("prod-aks", locked, null)).toBe("prod-aks · cordoned · 1 of 4 evicted");
    expect(drainEndSentence(plan(), progress([progressPod("a", "waiting")], "read_only", { state: "already" }), "prod-aks")).toBe(
      "The drain stopped because prod-aks became read-only: 0 of 1 pod is gone. aks-pool1-1 is still cordoned.",
    );
    expect(drainTitle("aks-pool1-1", locked)).toBe("Drain of aks-pool1-1 not finished");
    expect(drainToast(locked, "", "prod-aks")).toEqual({
      tone: "warn",
      message: "Drain of aks-pool1-1 stopped: prod-aks became read-only. 1 of 4 pods evicted, 1 still terminating; the node is still cordoned.",
    });
    expect(drainLine(locked)).toEqual({ glyph: "warn", text: "Drain stopped, cluster read-only: 1 of 4 evicted, 1 still terminating" });
    const many = progress(
      [..."abcde"].map((n) => progressPod(n, "gone")).concat([..."fgh"].map((n) => progressPod(n, "terminating")), progressPod("i", "waiting")),
      "read_only",
    );
    expect(drainEndSentence(plan(), many, "prod-aks")).toContain("5 of 9 pods are gone, 3 more are still terminating.");
    const none = progress([progressPod("a", "terminating"), progressPod("b", "waiting")], "read_only");
    expect(drainEndSentence(plan(), none, "prod-aks")).toContain("0 of 2 pods are gone, 1 is still terminating.");
    const settled = progress([progressPod("a", "gone"), progressPod("b", "waiting")], "read_only");
    expect(drainLine(settled).text).toBe("Drain stopped, cluster read-only: 1 of 2 evicted");
  });

  it("read-only before the cordon: nothing was changed, and the node is not said to be cordoned", () => {
    const locked = progress([progressPod("a", "waiting")], "read_only", { state: "pending" });
    expect(drainEndSentence(plan(), locked, "prod-aks")).toBe(
      "The drain stopped because prod-aks became read-only: nothing was evicted, and aks-pool1-1 was not cordoned.",
    );
    expect(drainToast(locked, " on prod-aks", "prod-aks")).toEqual({
      tone: "warn",
      message: "Drain of aks-pool1-1 on prod-aks stopped: prod-aks became read-only. Nothing was evicted, and the node was not cordoned.",
    });
    expect(drainLine(locked)).toEqual({ glyph: "warn", text: "Drain stopped, cluster read-only: nothing was evicted" });
    expect(progressContext("prod-aks", locked, null)).toBe("prod-aks · not cordoned · 0 of 1 evicted");
  });

  it("ends with nothing evicted when the cordon was refused", () => {
    const notAllowed = progress([progressPod("a", "waiting")], "refused", { state: "not_allowed" });
    expect(drainEndSentence(plan(), notAllowed, "prod-aks")).toBe(
      "aks-pool1-1 was not cordoned: You are not allowed to change nodes on prod-aks. Nothing was evicted.",
    );
    const failed = progress([], "refused", { state: "failed", message: "nodes are managed" });
    expect(drainEndSentence(plan(), failed, "prod-aks")).toBe(
      "aks-pool1-1 was not cordoned: nodes are managed. Nothing was evicted.",
    );
    // The cluster's words already end their sentence: no second full stop.
    const ended = progress([], "refused", { state: "failed", message: "nodes are managed by Karpenter." });
    expect(drainEndSentence(plan(), ended, "prod-aks")).toBe(
      "aks-pool1-1 was not cordoned: nodes are managed by Karpenter. Nothing was evicted.",
    );
  });

  it("toasts the end, naming the cluster when it is not on screen", () => {
    const done = progress([progressPod("a", "gone")], "drained");
    expect(drainToast(done, "", "prod-aks")).toEqual({ tone: "ok", message: "aks-pool1-1 drained: 1 pod evicted. It stays cordoned." });
    expect(drainToast(progress([progressPod("a", "terminating")], "timed_out"), " on prod-aks", "prod-aks")).toEqual({
      tone: "warn",
      message: "Drain of aks-pool1-1 on prod-aks not finished: 1 pod is still there.",
    });
  });

  it("toasts and lines a refused cordon as the end sentence says it", () => {
    const notAllowed = progress([progressPod("a", "waiting")], "refused", { state: "not_allowed" });
    expect(drainToast(notAllowed, " on prod-aks", "prod-aks")).toEqual({
      tone: "err",
      message: "aks-pool1-1 on prod-aks was not cordoned: You are not allowed to change nodes on prod-aks. Nothing was evicted.",
    });
    const failed = progress([], "refused", { state: "failed", message: "nodes are managed." });
    expect(drainToast(failed, "", "prod-aks")).toEqual({
      tone: "err",
      message: "aks-pool1-1 was not cordoned: nodes are managed. Nothing was evicted.",
    });
    expect(drainLine(notAllowed)).toEqual({ glyph: "err", text: "Not cordoned: nothing was evicted" });
  });

  it("is one line in the panel while it runs and once it ended", () => {
    // Neutral while it runs well; warn once a pod is refused or held back, with the counts.
    const running = progress([progressPod("a", "gone"), progressPod("b", "evicting")]);
    expect(drainLine(running)).toEqual({ glyph: "busy", text: "Draining: 1 of 2 evicted" });
    const troubled = progress([
      progressPod("a", "gone"),
      progressPod("b", "refused", { message: "no" }),
      progressPod("c", "waiting_for_budget", { refusals: 1, seconds_left: 600 }),
    ]);
    expect(drainLine(troubled)).toEqual({ glyph: "warn", text: "Draining: 1 of 3 evicted · 1 refused · 1 held by a budget" });
    expect(drainLine(progress([progressPod("a", "gone")], "drained"))).toEqual({ glyph: "ok", text: "Drained: 1 of 1 evicted" });
    expect(drainLine(progress([progressPod("a", "waiting")], "stopped"))).toEqual({
      glyph: "err",
      text: "Drain not finished: 1 pod still there",
    });
  });
});
