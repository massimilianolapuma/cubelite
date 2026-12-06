/**
 * Node maintenance (#664): how a node's cordon and taints read in the Nodes
 * list and in its panel. Pure helpers; spec
 * `docs/superpowers/specs/2026-12-06-node-maintenance-design.md` §3.
 */

import { nodeTone, type StatusTone } from "#lib/status.ts";
import type { NodeInfo, TaintInfo } from "#lib/tauri.ts";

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
