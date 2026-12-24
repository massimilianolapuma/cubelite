/**
 * Node maintenance (#664 §4): the cordon and uncordon writes in flight.
 *
 * Each write runs on the cluster it was started on (#685): its key is that
 * cluster's, so it never shows as pending on the same-named node of another
 * one, and a toast that lands after a switch names its cluster. There is no
 * node watch: once written on the cluster on screen, the Nodes list is read
 * again, and once more shortly after for the cordon's taint, which the node
 * lifecycle controller adds or removes a moment after the write. The button
 * stays pending until the list shows the node in its new state, so it never
 * offers the old word after the toast; a failed read, or a bound of a few
 * seconds, ends it all the same.
 */

import { readOnlyRefusal } from "#lib/access.ts";
import { schedulableFailure, schedulableToast } from "#lib/node-maintenance.ts";
import { setNodeSchedulable } from "#lib/tauri.ts";
import { app } from "./app.svelte";
import { activeClusterRef, elsewhere, onScreen, refKey, type ClusterRef } from "./cluster-ref";
import { clusterSettings } from "./cluster-settings.svelte";
import { resources } from "./resources.svelte";
import { toasts } from "./toasts.svelte";

/** After a write, when the nodes are read a second time: the controller's taint has landed by then. */
export const SECOND_READ_MS = 2000;
/** After a write, the longest the button waits for the list to show the node's new state. */
export const PENDING_LIMIT_MS = 5000;

/** A node is cluster-scoped: its key has no namespace. */
const key = (on: ClusterRef, name: string) => refKey(on, "", name);

/** A cordon (`schedulable` false) or an uncordon of one node; `written` once the cluster took it. */
interface Write {
  schedulable: boolean;
  written: boolean;
}

class NodeMaintenanceStore {
  /**
   * Keys (`refKey`) of nodes with a write in flight or not yet shown by the
   * list. Raw: each change replaces an entry, and a timer ends only its own.
   */
  pending = $state.raw<Record<string, Write>>({});

  #timers = new Set<ReturnType<typeof setTimeout>>();

  /**
   * A cordon or an uncordon of `name` runs on `on`, the active cluster by
   * default: the write itself, then, once written, as long as the Nodes list
   * on screen still has the node in its old state.
   */
  isPending(name: string, on: ClusterRef | null = activeClusterRef()): boolean {
    if (on === null) return false;
    const write = this.pending[key(on, name)];
    if (write === undefined) return false;
    if (!write.written) return true;
    return onScreen(on) && this.#showsOld(name, write.schedulable);
  }

  /** What is being written to `name` on `on` while it is pending: "cordon" or "uncordon"; null otherwise. */
  writing(name: string, on: ClusterRef | null = activeClusterRef()): "cordon" | "uncordon" | null {
    if (on === null || !this.isPending(name, on)) return null;
    return this.pending[key(on, name)]?.schedulable ? "uncordon" : "cordon";
  }

  /**
   * Cordon the node `name` (`schedulable` false) or uncordon it (true) on
   * `on`, the active cluster by default. No confirmation: the pods it runs are
   * untouched and the action undoes in one click (spec §4). True once written.
   */
  async setSchedulable(
    name: string,
    schedulable: boolean,
    on: ClusterRef | null = activeClusterRef(),
  ): Promise<boolean> {
    if (on === null || this.isPending(name, on)) return false;
    // The button is off there; a press that reaches this anyway sends nothing.
    const lock = clusterSettings.lockReason(on.cluster);
    if (lock !== null) {
      toasts.push(schedulableFailure(name, schedulable, elsewhere(on), readOnlyRefusal(lock)), "err");
      return false;
    }
    const k = key(on, name);
    const sending: Write = { schedulable, written: false };
    this.#set(k, sending);
    try {
      await setNodeSchedulable(on.kubeconfig, name, schedulable, on.cluster, on.expected);
    } catch (e) {
      toasts.push(schedulableFailure(name, schedulable, elsewhere(on), e), "err");
      this.#end(k, sending);
      return false;
    }
    toasts.push(schedulableToast(name, schedulable, elsewhere(on)), "ok");
    const written: Write = { schedulable, written: true };
    this.#set(k, written);
    this.#after(PENDING_LIMIT_MS, () => this.#end(k, written));
    this.#after(SECOND_READ_MS, () => void this.#read(on, name, k, written));
    await this.#read(on, name, k, written);
    return true;
  }

  /** Forget every write and cancel its timers (tests). */
  reset(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.pending = {};
  }

  /**
   * Read the nodes after `write`, when its cluster is on screen and the view
   * is Nodes (elsewhere that view reads the list when it opens). The pending
   * ends when the read fails, when the list shows the node's new state, or
   * when there is no list to follow; a read dropped for a later one leaves it
   * to that one, to the second read or to the bound.
   */
  async #read(on: ClusterRef, name: string, k: string, write: Write): Promise<void> {
    if (!onScreen(on) || app.view !== "nodes") {
      this.#end(k, write);
      return;
    }
    const outcome = await resources.loadKind("nodes");
    if (outcome === "failed" || !this.isPending(name, on)) this.#end(k, write);
  }

  /** The Nodes list has `name` as it was before the write of `schedulable`. */
  #showsOld(name: string, schedulable: boolean): boolean {
    return resources.nodeInventory.some((n) => n.name === name && n.unschedulable === schedulable);
  }

  #set(k: string, write: Write): void {
    this.pending = { ...this.pending, [k]: write };
  }

  /** End `write`; a later write of the same node is not touched. */
  #end(k: string, write: Write): void {
    if (this.pending[k] !== write) return;
    const rest = { ...this.pending };
    delete rest[k];
    this.pending = rest;
  }

  #after(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      run();
    }, ms);
    this.#timers.add(timer);
  }
}

export const nodeMaintenance = new NodeMaintenanceStore();
