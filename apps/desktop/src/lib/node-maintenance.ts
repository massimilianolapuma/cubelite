/**
 * Node maintenance (#664): how a node's cordon and taints read in the Nodes
 * list and in its panel, and the words of a cordon and an uncordon. Pure
 * helpers; spec `docs/superpowers/specs/2026-12-06-node-maintenance-design.md`
 * §3 and §4, and the drain's review, progress and end states (§5).
 */

import type { GlyphState } from "#lib/components/ui/StatusGlyph.svelte";
import { remainingText } from "#lib/access.ts";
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
  // Names in backticks: shown in the data face.
  const names = listed(b.pods.map((p) => `\`${p}\``));
  return allowed === 0
    ? `evictions of ${names} ${until}`
    : `only ${allowed} of ${names} can be evicted now; the others ${until}`;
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

/**
 * What the review warns of, in one line for the status beside Drain, so it
 * is in view when Drain can be pressed: an unlock that may end first
 * (`unlockShort`, see `unlockWarning`; no time here, or the status would be
 * read out again each second), the budgets that hold pods back and the room
 * that is short. Null when there is nothing to warn of.
 */
export function reviewWarnings(plan: DrainPlan, unlockShort = false): string | null {
  const parts: string[] = [];
  if (unlockShort) parts.push("the unlock may end before the drain");
  const holding = plan.budgets.filter((b) => budgetWait(b) !== null).length;
  if (holding > 0) parts.push(`${count(holding, "budget")} ${holding === 1 ? "holds" : "hold"} pods back`);
  const room = plan.room;
  if (room !== null && (room.short.cpu_millis > 0 || room.short.memory_bytes > 0)) {
    if (room.other_nodes === 0) {
      parts.push("no other schedulable node");
    } else {
      const missing = [
        room.short.cpu_millis > 0 ? cpu(room.short.cpu_millis) : null,
        room.short.memory_bytes > 0 ? formatSize(room.short.memory_bytes) : null,
      ].filter((m): m is string => m !== null);
      parts.push(`short by ${missing.join(" and ")}`);
    }
  }
  return parts.length === 0 ? null : `${parts.join(" · ")} (details below)`;
}

/**
 * The warning of a timed unlock with less left than a drain may take, `msLeft`
 * being what is left (null without one). A warning only: most drains are
 * quicker, and the user may extend the unlock.
 */
export function unlockWarning(plan: DrainPlan, cluster: string, msLeft: number | null): string | null {
  if (msLeft === null || msLeft >= DRAIN_TIMEOUT_MINUTES * 60_000 || evictTargets(plan).length === 0) return null;
  // Rounded up like the countdown, the last minute before the limit would read
  // as the limit itself.
  const left = msLeft > (DRAIN_TIMEOUT_MINUTES - 1) * 60_000 ? `less than ${DRAIN_TIMEOUT_MINUTES} min` : remainingText(msLeft);
  return `${cluster} is writable for ${left} more, and a drain can take up to ${DRAIN_TIMEOUT_MINUTES} minutes. If it becomes read-only first, the drain stops: the pods not evicted yet stay, and the node stays cordoned.`;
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

/** The drain left the node as it was: its cordon was refused, or never asked. */
export function notCordoned(progress: DrainProgress): boolean {
  const cordon = progress.cordon.state;
  return cordon === "not_allowed" || cordon === "failed" || (cordon === "pending" && progress.end !== null);
}

/** The pods evicted that are not gone yet. */
function terminatingCount(progress: DrainProgress): number {
  return progress.pods.filter((p) => p.state === "terminating").length;
}

/** ", 3 still terminating", after a count of the evicted; empty when none is. */
function stillGoing(progress: DrainProgress): string {
  const going = terminatingCount(progress);
  return going === 0 ? "" : `, ${going} still terminating`;
}

function cordonWord(progress: DrainProgress): string {
  switch (progress.cordon.state) {
    case "pending":
      return progress.end === null ? "cordoning" : "not cordoned";
    case "already":
    case "done":
      return "cordoned";
    default:
      return "not cordoned";
  }
}

/** "12 of 18 evicted", then " · 1 refused · 1 held by a budget" when those are not zero. */
function counts(progress: DrainProgress): string {
  const refused = progress.pods.filter((p) => p.state === "refused").length;
  const held = progress.pods.filter((p) => p.state === "waiting_for_budget").length;
  return [
    `${goneCount(progress)} of ${progress.pods.length} evicted`,
    refused > 0 ? `${refused} refused` : null,
    held > 0 ? `${held} held by a budget` : null,
  ]
    .filter((p) => p !== null)
    .join(" · ");
}

/** The progress view's context line: "prod-aks · cordoned · 12 of 18 evicted · 1 min 20 s". */
export function progressContext(cluster: string, progress: DrainProgress, elapsedMs: number | null): string {
  return [cluster, cordonWord(progress), counts(progress), elapsedMs === null ? null : elapsedText(elapsedMs)]
    .filter((p) => p !== null)
    .join(" · ");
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
      return ended ? "not evicted" : pod.state;
    case "evicting":
      return ended ? "no answer to its eviction" : pod.state;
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

/**
 * A pod state's shape: never the colour alone. In flight (evicting,
 * terminating) is a neutral half circle; warn is for a pod a budget holds back.
 */
export function podStateGlyph(pod: PodProgress): GlyphState {
  switch (pod.state) {
    case "waiting":
      return "unknown";
    case "gone":
      return "ok";
    case "refused":
      return "err";
    case "waiting_for_budget":
      return "warn";
    default:
      return "busy";
  }
}

/** The modal's title at each step. */
export function drainTitle(node: string, progress: DrainProgress | null): string {
  if (progress === null) return `Drain ${node}`;
  if (progress.end === null) return `Draining ${node}`;
  return progress.end === "drained" ? `${node} drained` : `Drain of ${node} not finished`;
}

/** Refused first, then held back by a budget, then the rest. */
const LEFT_ORDER: Partial<Record<PodProgress["state"], number>> = { refused: 0, waiting_for_budget: 1 };

/** The reviewed pods still on the node: every one not gone, refused first, then held back. */
export function leftOnNode(progress: DrainProgress): PodProgress[] {
  const rank = (p: PodProgress) => LEFT_ORDER[p.state] ?? 2;
  return progress.pods.filter((p) => p.state !== "gone").sort((a, b) => rank(a) - rank(b));
}

/** The cluster's words, as one sentence: the full stop added only when they lack one. */
function sentenceOf(words: string): string {
  const text = words.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** Why a refused cordon was refused; null when the cordon was not refused. */
function cordonRefusal(progress: DrainProgress, cluster: string): string | null {
  const cordon = progress.cordon;
  if (cordon.state === "not_allowed") return `You are not allowed to change nodes on ${cluster}.`;
  if (cordon.state === "failed") return sentenceOf(cordon.message ?? "");
  return null;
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
export function drainEndSentence(plan: DrainPlan | null, progress: DrainProgress, cluster: string): string {
  const node = progress.node;
  const refusal = cordonRefusal(progress, cluster);
  if (refusal !== null) return `${node} was not cordoned: ${refusal} Nothing was evicted.`;
  if (progress.end === "drained") {
    const evicted = goneCount(progress);
    const parts = [
      evicted === 0 ? "nothing to evict" : `${count(evicted, "pod")} evicted`,
      plan === null ? null : inPlace(plan),
    ].filter((p) => p !== null);
    return `${node} is drained: ${parts.join(", ")}. It stays cordoned.`;
  }
  if (progress.end === "read_only") {
    const why = `The drain stopped because ${cluster} became read-only`;
    if (notCordoned(progress)) return `${why}: nothing was evicted, and ${node} was not cordoned.`;
    const evicted = goneCount(progress);
    const total = progress.pods.length;
    const going = terminatingCount(progress);
    const leaving = going === 0 ? "" : `, ${going} ${evicted > 0 ? "more " : ""}${going === 1 ? "is" : "are"} still terminating`;
    return `${why}: ${evicted} of ${count(total, "pod")} ${evicted === 1 || total === 1 ? "is" : "are"} gone${leaving}. ${node} is still cordoned.`;
  }
  const left = leftOnNode(progress).length;
  const arrived = progress.arrived.length;
  const total = left + arrived;
  let why: string;
  if (progress.end === "arrived") {
    why = arrived === 1 ? "it arrived after the review and was not evicted" : "they arrived after the review and were not evicted";
  } else {
    why =
      progress.end === "stopped"
        ? "the drain was stopped"
        : progress.end === "timed_out"
          ? `the drain timed out after ${DRAIN_TIMEOUT_MINUTES} minutes`
          : left === 1
            ? "its eviction was refused"
            : "evictions were refused";
    if (arrived > 0) why += `, and ${arrived} arrived after the review`;
  }
  return `${count(total, "pod")} ${total === 1 ? "is" : "are"} still on ${node}: ${why}. The node stays cordoned.`;
}

/** The toast of an end, for when the modal is closed; `where` is `elsewhere()`. */
export function drainToast(
  progress: DrainProgress,
  where: string,
  cluster: string,
): { message: string; tone: "ok" | "warn" | "err" } {
  const node = progress.node;
  const refusal = cordonRefusal(progress, cluster);
  if (refusal !== null) {
    return { tone: "err", message: `${node}${where} was not cordoned: ${refusal} Nothing was evicted.` };
  }
  if (progress.end === "drained") {
    return { tone: "ok", message: `${node} drained${where}: ${count(goneCount(progress), "pod")} evicted. It stays cordoned.` };
  }
  if (progress.end === "read_only") {
    const done = notCordoned(progress)
      ? "Nothing was evicted, and the node was not cordoned."
      : `${goneCount(progress)} of ${count(progress.pods.length, "pod")} evicted${stillGoing(progress)}; the node is still cordoned.`;
    return { tone: "warn", message: `Drain of ${node}${where} stopped: ${cluster} became read-only. ${done}` };
  }
  const left = leftOnNode(progress).length + progress.arrived.length;
  return {
    tone: "warn",
    message: `Drain of ${node}${where} not finished: ${count(left, "pod")} ${left === 1 ? "is" : "are"} still there.`,
  };
}

/**
 * The panel's line for a drain that runs or ended: "Draining: 12 of 18
 * evicted". Neutral while it runs well; warn, with the counts, once a pod is
 * refused or held back by a budget.
 */
export function drainLine(progress: DrainProgress): { text: string; glyph: GlyphState } {
  if (cordonRefusal(progress, "") !== null) return { glyph: "err", text: "Not cordoned: nothing was evicted" };
  if (progress.end === null) {
    const troubled = progress.pods.some((p) => p.state === "refused" || p.state === "waiting_for_budget");
    return { glyph: troubled ? "warn" : "busy", text: `Draining: ${counts(progress)}` };
  }
  if (progress.end === "drained") return { glyph: "ok", text: `Drained: ${counts(progress)}` };
  if (progress.end === "read_only") {
    const done = notCordoned(progress)
      ? "nothing was evicted"
      : `${goneCount(progress)} of ${progress.pods.length} evicted${stillGoing(progress)}`;
    return { glyph: "warn", text: `Drain stopped, cluster read-only: ${done}` };
  }
  const left = leftOnNode(progress).length + progress.arrived.length;
  return { glyph: "err", text: `Drain not finished: ${count(left, "pod")} still there` };
}
