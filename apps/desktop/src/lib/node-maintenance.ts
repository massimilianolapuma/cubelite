/**
 * Node maintenance (#664): how a node's cordon and taints read in the Nodes
 * list and in its panel, and the words of a cordon and an uncordon. Pure
 * helpers; spec `docs/superpowers/specs/2026-12-06-node-maintenance-design.md`
 * §3 and §4, and the drain's review, progress and end states (§5).
 */

import type { GlyphState } from "#lib/components/ui/StatusGlyph.svelte";
import { errorMessage } from "#lib/errors.ts";
import { nodeTone, type StatusTone } from "#lib/status.ts";
import {
  isNodeWriteNotAllowed,
  type BudgetInfo,
  type DrainGroup,
  type DrainPlan,
  type DrainPod,
  type DrainProgress,
  type DrainRoom,
  type DrainTarget,
  type NodeInfo,
  type PlanGap,
  type PodProgress,
  type TaintInfo,
} from "#lib/tauri.ts";
import { formatCpu, formatSize } from "#lib/units.ts";

type NodeState = Pick<NodeInfo, "status" | "unschedulable">;

/** The Status cell, as `kubectl get nodes` writes it: a cordon adds ", SchedulingDisabled". */
export function nodeStatusText(node: NodeState): string {
  return node.unschedulable ? `${node.status}, SchedulingDisabled` : node.status;
}

/**
 * The tone of the Status cell, its sort and its chip. A cordoned Ready node is
 * healthy but takes no new pods: warn. NotReady stays err, cordoned or not.
 */
export function nodeStatusTone(node: NodeState): StatusTone {
  const tone = nodeTone(node.status);
  return tone === "ok" && node.unschedulable ? "warn" : tone;
}

/** The panel's hero label: the state, and the cordon when there is one. */
export function nodeHeroLabel(node: NodeState): string {
  return node.unschedulable ? `${node.status} · cordoned` : node.status;
}

/** The hero's reason under the label: what a cordon means. None without a cordon. */
export function nodeHeroReason(node: NodeState): string | undefined {
  return node.unschedulable ? "Takes no new pods." : undefined;
}

/** A taint as `kubectl` writes it: `key=value`, or the key alone without a value. */
export function taintText(taint: TaintInfo): string {
  return taint.value ? `${taint.key}=${taint.value}` : taint.key;
}

/** The panel's secondary action: Cordon, or Uncordon when the node is cordoned. */
export function cordonAction(node: Pick<NodeInfo, "unschedulable">): "Cordon" | "Uncordon" {
  return node.unschedulable ? "Uncordon" : "Cordon";
}

/** The verb of a write of `schedulable`: true uncordons, false cordons. */
function verb(schedulable: boolean): "cordon" | "uncordon" {
  return schedulable ? "uncordon" : "cordon";
}

/**
 * The toast of a cordon (`schedulable` false) or an uncordon that was written.
 * `where` is `elsewhere()`: " on <cluster>" when it is not on screen (#685).
 */
export function schedulableToast(name: string, schedulable: boolean, where: string): string {
  return schedulable
    ? `${name} uncordoned${where}: it takes new pods again.`
    : `${name} cordoned${where}: it takes no new pods.`;
}

/**
 * The toast of a cordon or an uncordon that was refused. A refusal of RBAC is
 * its sentence alone, which names the cluster; anything else is the cluster's
 * words after what failed, and where when it is not on screen.
 */
export function schedulableFailure(name: string, schedulable: boolean, where: string, error: unknown): string {
  if (isNodeWriteNotAllowed(error)) return errorMessage(error);
  return `Could not ${verb(schedulable)} ${name}${where}: ${errorMessage(error)}`;
}

// ── Drain (§5) ───────────────────────────────────────────────────────────────

/** How long a drain asks at most, from its start (spec §5.2): fixed, shown, not editable. */
export const DRAIN_TIMEOUT_MINUTES = 10;
/** How often an eviction a budget held back is asked again. */
export const DRAIN_RETRY_SECONDS = 5;
/** Rows a group of the review shows before "Show all" (spec §11). */
export const GROUP_ROWS = 5;

/** "1 pod", "3 pods". */
function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "a", "a and b", "a, b and c". */
function listed(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

const GROUPS: { group: DrainGroup; title: string }[] = [
  { group: "recreated", title: "Evicted, and recreated by their controller" },
  { group: "deleted", title: "Deleted for good: no controller recreates them" },
  { group: "finished", title: "Finished, removed" },
  { group: "daemon_set", title: "Left in place: DaemonSet pods" },
  { group: "static", title: "Left in place: static pods managed by the kubelet" },
];

/** The drain asks the API to evict the pods of `group`. */
export function isEvicted(group: DrainGroup): boolean {
  return group === "recreated" || group === "deleted" || group === "finished";
}

export interface PlanGroup {
  group: DrainGroup;
  title: string;
  pods: DrainPod[];
  /** Its pods are evicted; otherwise left in place. */
  evicted: boolean;
}

/**
 * The review's groups, in kubectl's order; a group with no pod is left out.
 * In a group, the pods that lose emptyDir data come first (in the plan's
 * order otherwise), so the rows shown before "Show all" include them.
 */
export function planGroups(plan: DrainPlan): PlanGroup[] {
  const losesData = (p: DrainPod) => (p.empty_dir.length > 0 ? 0 : 1);
  return GROUPS.map(({ group, title }) => ({
    group,
    title,
    pods: plan.pods.filter((p) => p.group === group).sort((a, b) => losesData(a) - losesData(b)),
    evicted: isEvicted(group),
  })).filter((g) => g.pods.length > 0);
}

/** The review's context line: "prod-aks · 23 pods on this node, in 6 namespaces". */
export function planContext(cluster: string, plan: DrainPlan): string {
  if (plan.pods.length === 0) return `${cluster} · no pods on this node`;
  const namespaces = new Set(plan.pods.map((p) => p.namespace)).size;
  return `${cluster} · ${count(plan.pods.length, "pod")} on this node, in ${count(namespaces, "namespace")}`;
}

/** A pod's controller, "ReplicaSet api-7c9f"; null without one. */
export function podDetail(pod: DrainPod): string | null {
  return pod.controller ? `${pod.controller.kind} ${pod.controller.name}` : null;
}

/** The emptyDir volumes an evicted pod loses, "emptyDir: cache"; null when none. */
export function emptyDirMark(pod: DrainPod): string | null {
  return pod.empty_dir.length > 0 ? `emptyDir: ${pod.empty_dir.join(", ")}` : null;
}

/** What a budget allows now, with its counts: "allows 0 disruptions now (2 of 2 healthy, min 2)". */
export function budgetSentence(b: BudgetInfo): string {
  const bound =
    b.min_available !== null
      ? `min ${b.min_available}`
      : b.max_unavailable !== null
        ? `max unavailable ${b.max_unavailable}`
        : null;
  const counts = [`${b.current_healthy} of ${b.expected_pods} healthy`, bound].filter((p) => p !== null).join(", ");
  return `allows ${count(b.disruptions_allowed, "disruption")} now (${counts})`;
}

/**
 * Which of a budget's pods will wait, when it allows fewer evictions than it
 * covers; null when all can go now. The review cannot know whether another
 * pod will become ready, so it says they wait and for how long at most.
 */
export function budgetWait(b: BudgetInfo): string | null {
  const allowed = Math.max(0, b.disruptions_allowed);
  if (allowed >= b.pods.length) return null;
  const until = `will wait until another pod is ready, for up to ${DRAIN_TIMEOUT_MINUTES} minutes`;
  return allowed === 0
    ? `evictions of ${listed(b.pods)} ${until}`
    : `only ${allowed} of ${listed(b.pods)} can be evicted now; the others ${until}`;
}

/** "250m CPU" below a core, then one decimal: "3.2 CPU", "21 CPU". */
function cpu(millis: number): string {
  if (Math.round(millis) < 1000) return `${formatCpu(millis)} CPU`;
  return `${(millis / 1000).toFixed(1).replace(/\.0$/, "")} CPU`;
}

/** The room line: a sum by requests, ok when it fits, warn with what is short. */
export function roomSentence(room: DrainRoom): { text: string; tone: "ok" | "warn" } {
  const { requested, free, short } = room;
  if (requested.cpu_millis <= 0 && requested.memory_bytes <= 0) {
    return { tone: "ok", text: "No pod is recreated elsewhere: nothing needs room." };
  }
  const asks = `The pods recreated elsewhere request ${cpu(requested.cpu_millis)} and ${formatSize(requested.memory_bytes)}`;
  if (room.other_nodes === 0) return { tone: "warn", text: `${asks}; there is no other schedulable node.` };
  const nodes =
    room.other_nodes === 1 ? "the other schedulable node has" : `the ${room.other_nodes} other schedulable nodes have`;
  const has = `${asks}; ${nodes} ${cpu(free.cpu_millis)} and ${formatSize(free.memory_bytes)} free, by requests`;
  const missing = [
    short.cpu_millis > 0 ? cpu(short.cpu_millis) : null,
    short.memory_bytes > 0 ? formatSize(short.memory_bytes) : null,
  ].filter((m): m is string => m !== null);
  return missing.length === 0
    ? { tone: "ok", text: `${has}.` }
    : { tone: "warn", text: `${has}: short by ${missing.join(" and ")}.` };
}

/** A part of the review that could not be read. */
export function gapSentence(gap: PlanGap): string {
  const part = gap.part === "budgets" ? "Disruption budgets" : "Room on the other nodes";
  return `${part}: not checked (${gap.reason})`;
}

/** What the drain loses: pods deleted for good, pods that lose emptyDir data. */
function losses(plan: DrainPlan): { deleted: number; emptyDir: number } {
  return {
    deleted: plan.pods.filter((p) => p.group === "deleted").length,
    emptyDir: plan.pods.filter((p) => p.empty_dir.length > 0).length,
  };
}

/** The pods to evict: the evicted groups, each with its reviewed UID. */
export function evictTargets(plan: DrainPlan): DrainTarget[] {
  return plan.pods.filter((p) => isEvicted(p.group)).map(({ namespace, name, uid }) => ({ namespace, name, uid }));
}

/** The review's "What happens", names in backticks (shown in the data face). */
export function drainHappens(plan: DrainPlan): string[] {
  const lines = [
    plan.cordoned
      ? `\`${plan.node}\` is cordoned already: it takes no new pods.`
      : `\`${plan.node}\` is cordoned first: it takes no new pods.`,
  ];
  const evicted = evictTargets(plan).length;
  lines.push(
    evicted === 0
      ? "Nothing is evicted: no pod on this node can be moved."
      : `${count(evicted, "pod")} ${evicted === 1 ? "is" : "are"} evicted, one request each, respecting their disruption budgets. A refused eviction is retried every ${DRAIN_RETRY_SECONDS} s, for up to ${DRAIN_TIMEOUT_MINUTES} minutes.`,
  );
  const { deleted, emptyDir } = losses(plan);
  const gone = deleted > 0 ? `${count(deleted, "pod")} ${deleted === 1 ? "is" : "are"} deleted for good` : null;
  const data =
    emptyDir > 0 ? `${count(emptyDir, "pod")} ${emptyDir === 1 ? "loses its" : "lose their"} emptyDir data` : null;
  const loss = [gone, data].filter((l) => l !== null).join(" and ");
  if (loss !== "") lines.push(`${loss}.`);
  if (plan.pool) {
    lines.push(
      `This node belongs to the ${plan.pool.provider} node pool \`${plan.pool.name}\`: the cluster autoscaler may remove it once it is empty.`,
    );
  }
  return lines;
}

/** The confirmation that names the exact numbers lost; null when nothing is lost. */
export function confirmSentence(plan: DrainPlan): string | null {
  const { deleted, emptyDir } = losses(plan);
  const parts = [
    deleted > 0 ? `${count(deleted, "pod")} ${deleted === 1 ? "is" : "are"} deleted for good` : null,
    emptyDir > 0 ? `${count(emptyDir, "pod")} ${emptyDir === 1 ? "loses" : "lose"} emptyDir data` : null,
  ].filter((p) => p !== null);
  return parts.length === 0 ? null : `I understand that ${parts.join(" and ")}.`;
}

/** Drain can be pressed: the plan is there and, when it loses pods or data, the box is ticked. */
export function canStartDrain(plan: DrainPlan | null, confirmed: boolean): boolean {
  return plan !== null && (confirmSentence(plan) === null || confirmed);
}

/** "45 s", "1 min 20 s", "10 min". */
export function elapsedText(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** The pods evicted and gone so far. */
function goneCount(progress: DrainProgress): number {
  return progress.pods.filter((p) => p.state === "gone").length;
}

function cordonWord(progress: DrainProgress): string {
  switch (progress.cordon.state) {
    case "pending":
      return "cordoning";
    case "already":
    case "done":
      return "cordoned";
    default:
      return "not cordoned";
  }
}

/** The progress view's context line: "prod-aks · cordoned · 12 of 18 evicted · 1 min 20 s". */
export function progressContext(cluster: string, progress: DrainProgress, elapsedMs: number): string {
  return [
    cluster,
    cordonWord(progress),
    `${goneCount(progress)} of ${progress.pods.length} evicted`,
    elapsedText(elapsedMs),
  ].join(" · ");
}

/** The budgets that cover `pod`, by name. */
function budgetsOf(pod: PodProgress, budgets: BudgetInfo[]): string {
  const names = budgets.filter((b) => b.namespace === pod.namespace && b.pods.includes(pod.name)).map((b) => b.name);
  return names.length === 0 ? "its disruption budget" : names.join(" or ");
}

function timeLeft(seconds: number): string {
  return seconds >= 60 ? `${Math.floor(seconds / 60)} min left` : `${seconds} s left`;
}

/** A pod's state in words; once the drain `ended`, why it is still there. */
export function podStateText(pod: PodProgress, budgets: BudgetInfo[], ended: boolean): string {
  switch (pod.state) {
    case "waiting":
    case "evicting":
      return ended ? "not evicted" : pod.state;
    case "waiting_for_budget":
      return ended
        ? `held back: ${budgetsOf(pod, budgets)} allows 0`
        : `waiting: ${budgetsOf(pod, budgets)} allows 0 (retry ${pod.refusals ?? 1}, ${timeLeft(pod.seconds_left ?? 0)})`;
    case "terminating":
      return ended ? "still terminating" : "terminating";
    case "gone":
      return "gone";
    case "refused":
      return `refused: ${pod.message ?? ""}`;
  }
}

/** A pod state's shape: never the colour alone. */
export function podStateGlyph(pod: PodProgress): GlyphState {
  switch (pod.state) {
    case "waiting":
      return "unknown";
    case "gone":
      return "ok";
    case "refused":
      return "err";
    default:
      return "warn";
  }
}

/** The modal's title at each step. */
export function drainTitle(node: string, progress: DrainProgress | null): string {
  if (progress === null) return `Drain ${node}`;
  if (progress.end === null) return `Draining ${node}`;
  return progress.end === "drained" ? `${node} drained` : `Drain of ${node} not finished`;
}

/** The pods still on the node: every one not gone. */
export function leftOnNode(progress: DrainProgress): PodProgress[] {
  return progress.pods.filter((p) => p.state !== "gone");
}

/** The pods left in place, in words: "(DaemonSet and static pods)". */
function inPlace(plan: DrainPlan): string | null {
  const daemons = plan.pods.some((p) => p.group === "daemon_set");
  const statics = plan.pods.some((p) => p.group === "static");
  const left = plan.pods.filter((p) => !isEvicted(p.group)).length;
  if (left === 0) return null;
  const kinds = daemons && statics ? "DaemonSet and static pods" : daemons ? "DaemonSet pods" : "static pods";
  return `${left} left in place (${kinds})`;
}

/** The end state's sentence (§5.3); `cluster` names it in a refusal of RBAC. */
export function drainEndSentence(plan: DrainPlan, progress: DrainProgress, cluster: string): string {
  const node = progress.node;
  const cordon = progress.cordon;
  if (cordon.state === "not_allowed" || cordon.state === "failed") {
    const why =
      cordon.state === "not_allowed" ? `You are not allowed to change nodes on ${cluster}.` : `${cordon.message ?? ""}.`;
    return `${node} was not cordoned: ${why} Nothing was evicted.`;
  }
  if (progress.end === "drained") {
    const evicted = goneCount(progress);
    const parts = [evicted === 0 ? "nothing to evict" : `${count(evicted, "pod")} evicted`, inPlace(plan)].filter(
      (p) => p !== null,
    );
    return `${node} is drained: ${parts.join(", ")}. It stays cordoned.`;
  }
  const left = leftOnNode(progress);
  const why =
    progress.end === "stopped"
      ? "the drain was stopped"
      : progress.end === "timed_out"
        ? `the drain timed out after ${DRAIN_TIMEOUT_MINUTES} minutes`
        : left.length === 1
          ? "its eviction was refused"
          : "evictions were refused";
  return `${count(left.length, "pod")} ${left.length === 1 ? "is" : "are"} still on ${node}: ${why}. The node stays cordoned.`;
}

/** The toast of an end, for when the modal is closed; `where` is `elsewhere()`. */
export function drainToast(progress: DrainProgress, where: string): { message: string; tone: "ok" | "warn" } {
  const node = progress.node;
  if (progress.end === "drained") {
    return { tone: "ok", message: `${node} drained${where}: ${count(goneCount(progress), "pod")} evicted. It stays cordoned.` };
  }
  const left = leftOnNode(progress).length;
  return {
    tone: "warn",
    message: `Drain of ${node}${where} not finished: ${count(left, "pod")} ${left === 1 ? "is" : "are"} still there.`,
  };
}

/** The panel's line for a drain that runs or ended: "Draining: 12 of 18 evicted". */
export function drainLine(progress: DrainProgress): { text: string; glyph: GlyphState } {
  const evicted = `${goneCount(progress)} of ${progress.pods.length} evicted`;
  if (progress.end === null) return { glyph: "warn", text: `Draining: ${evicted}` };
  if (progress.end === "drained") return { glyph: "ok", text: `Drained: ${evicted}` };
  return { glyph: "err", text: `Drain not finished: ${count(leftOnNode(progress).length, "pod")} still there` };
}
