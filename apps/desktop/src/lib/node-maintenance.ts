/**
 * Node maintenance (#664): how a node's cordon and taints read in the Nodes
 * list and in its panel, and the words of a cordon and an uncordon. Pure
 * helpers; spec `docs/superpowers/specs/2026-12-06-node-maintenance-design.md`
 * §3 and §4.
 */

import { errorMessage } from "#lib/errors.ts";
import { nodeTone, type StatusTone } from "#lib/status.ts";
import { isNodeWriteNotAllowed, type NodeInfo, type TaintInfo } from "#lib/tauri.ts";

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
