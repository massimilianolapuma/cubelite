/**
 * Node maintenance (#664 §4): the cordon and uncordon writes in flight.
 *
 * Each write runs on the cluster it was started on (#685): its key is that
 * cluster's, so it never shows as pending on the same-named node of another
 * one, and a toast that lands after a switch names its cluster. There is no
 * node watch: once written on the cluster on screen, the Nodes list is read
 * again before the write ends, so the button turns from pending to its new
 * word with the list and the panel.
 */

import { readOnlyRefusal } from "#lib/access.ts";
import { schedulableFailure, schedulableToast } from "#lib/node-maintenance.ts";
import { setNodeSchedulable } from "#lib/tauri.ts";
import { app } from "./app.svelte";
import { activeClusterRef, elsewhere, onScreen, refKey, type ClusterRef } from "./cluster-ref";
import { clusterSettings } from "./cluster-settings.svelte";
import { resources } from "./resources.svelte";
import { toasts } from "./toasts.svelte";

/** A node is cluster-scoped: its key has no namespace. */
const key = (on: ClusterRef, name: string) => refKey(on, "", name);

class NodeMaintenanceStore {
  /** Keys (`refKey`) of nodes with a write in flight → the state being written (true: uncordon). */
  pending = $state<Record<string, boolean>>({});

  /** A cordon or an uncordon of `name` runs on `on`, the active cluster by default. */
  isPending(name: string, on: ClusterRef | null = activeClusterRef()): boolean {
    return on !== null && this.pending[key(on, name)] !== undefined;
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
    this.pending = { ...this.pending, [k]: schedulable };
    try {
      await setNodeSchedulable(on.kubeconfig, name, schedulable, on.cluster);
      toasts.push(schedulableToast(name, schedulable, elsewhere(on)), "ok");
      // The panel lives in the Nodes view; elsewhere that view reads the list when it opens.
      if (onScreen(on) && app.view === "nodes") await resources.loadKind("nodes");
      return true;
    } catch (e) {
      toasts.push(schedulableFailure(name, schedulable, elsewhere(on), e), "err");
      return false;
    } finally {
      const rest = { ...this.pending };
      delete rest[k];
      this.pending = rest;
    }
  }
}

export const nodeMaintenance = new NodeMaintenanceStore();
