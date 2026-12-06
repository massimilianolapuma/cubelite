/**
 * The drains (#664 §5.4): per node and cluster, the review, then the drain it
 * starts, which runs in the backend as a task with an id, and its end.
 *
 * Each drain is bound to the cluster it was reviewed on (#685): a cluster or
 * namespace switch does not stop it, and its end toast names its cluster when
 * that is not on screen. Closing the modal hides a drain that runs; Drain…
 * or the panel's progress line shows it again. A review never started, or an
 * end already seen, is forgotten when the modal closes. A plan that lands
 * after the modal closed or the review was asked again is dropped.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { readOnlyRefusal } from "#lib/access.ts";
import { errorMessage } from "#lib/errors.ts";
import { canStartDrain, drainToast, evictTargets } from "#lib/node-maintenance.ts";
import { drainPlan, startDrain, stopDrain, type DrainPlan, type DrainProgress } from "#lib/tauri.ts";
import { app } from "./app.svelte";
import { activeClusterRef, elsewhere, onScreen, refKey, type ClusterRef } from "./cluster-ref";
import { clusterSettings } from "./cluster-settings.svelte";
import { resources } from "./resources.svelte";
import { toasts } from "./toasts.svelte";

/** One node's drain: its review and, once started, its run. */
export interface DrainEntry {
  /** The cluster it was reviewed on. */
  on: ClusterRef;
  node: string;
  plan: DrainPlan | null;
  /** The plan could not be read: the sentence to show. */
  planError: string | null;
  loading: boolean;
  /** The box naming the losses is ticked. */
  confirmed: boolean;
  /** Set once Drain is pressed: the run's id. */
  id: string | null;
  /** The run's last progress; null until the first one arrives. */
  progress: DrainProgress | null;
  startedAt: number | null;
  endedAt: number | null;
  starting: boolean;
  /** The start was refused (read-only, or by the backend). */
  startError: string | null;
  stopping: boolean;
}

/** A node is cluster-scoped: its key has no namespace. */
const key = (on: ClusterRef, node: string) => refKey(on, "", node);

function fresh(on: ClusterRef, node: string): DrainEntry {
  return {
    on,
    node,
    plan: null,
    planError: null,
    loading: false,
    confirmed: false,
    id: null,
    progress: null,
    startedAt: null,
    endedAt: null,
    starting: false,
    startError: null,
    stopping: false,
  };
}

class DrainsStore {
  /** Every review and run, by `refKey`. */
  entries = $state<Record<string, DrainEntry>>({});
  /** The key of the entry the modal shows; null when it is closed. */
  shown = $state<string | null>(null);

  /** Bumped by every read of a plan, a retry and a close: only the newest read lands. */
  #seq = new Map<string, number>();
  #unlisten = new Map<string, UnlistenFn>();

  /** The entry the modal shows. */
  get current(): DrainEntry | null {
    return this.shown === null ? null : (this.entries[this.shown] ?? null);
  }

  /** Drain can be pressed in the modal now. */
  get canStart(): boolean {
    const e = this.current;
    return e !== null && e.id === null && !e.loading && canStartDrain(e.plan, e.confirmed);
  }

  /** The drain of `node` on `on`, the active cluster by default: its review or its run. */
  entry(node: string, on: ClusterRef | null = activeClusterRef()): DrainEntry | null {
    return on === null ? null : (this.entries[key(on, node)] ?? null);
  }

  /** The modal shows the drain of `node` on the active cluster. */
  isShown(node: string): boolean {
    const on = activeClusterRef();
    return on !== null && this.shown === key(on, node);
  }

  /**
   * Show the drain of `node` on `on`: its progress when one runs or ended,
   * else a new review, its plan read now (§5.4: at most one drain per node).
   */
  open(node: string, on: ClusterRef | null = activeClusterRef()): void {
    if (on === null) return;
    const k = key(on, node);
    if (this.entries[k]?.id) {
      this.shown = k;
      return;
    }
    this.entries[k] = fresh(on, node);
    this.shown = k;
    void this.#load(k);
  }

  /** Read the plan again (a failed read), or, after an end, review what is still there. */
  retry(): void {
    const k = this.shown;
    const e = this.current;
    if (k === null || e === null || e.starting) return;
    // A drain still running is not reviewed again.
    if (e.id !== null && e.progress?.end == null) return;
    this.#forget(k);
    this.entries[k] = fresh(e.on, e.node);
    void this.#load(k);
  }

  setConfirmed(on: boolean): void {
    const e = this.current;
    if (e !== null) e.confirmed = on;
  }

  /**
   * Close the modal. A drain that runs goes on, hidden; a review never
   * started, or an end the user has seen, is forgotten.
   */
  close(): void {
    const k = this.shown;
    this.shown = null;
    if (k === null) return;
    const e = this.entries[k];
    if (e === undefined) return;
    if (e.id === null || e.progress?.end != null) this.#forget(k);
  }

  /** Start the reviewed drain: it listens to its progress first, then asks the backend. */
  async start(): Promise<void> {
    const k = this.shown;
    const e = this.current;
    if (k === null || e === null || !this.canStart || e.plan === null) return;
    // The button is off there; a press that reaches this anyway sends nothing.
    const lock = clusterSettings.lockReason(e.on.cluster);
    if (lock !== null) {
      e.startError = readOnlyRefusal(lock);
      return;
    }
    const plan = e.plan;
    const id = crypto.randomUUID();
    e.id = id;
    e.starting = true;
    e.startError = null;
    e.startedAt = Date.now();
    try {
      const unlisten = await listen<DrainProgress>(`drain-progress:${id}`, (event) =>
        this.#progress(k, id, event.payload),
      );
      this.#unlisten.set(k, unlisten);
      await startDrain(e.on.kubeconfig, id, e.node, !plan.cordoned, evictTargets(plan), e.on.cluster);
    } catch (err) {
      this.#stopListening(k);
      const now = this.entries[k];
      if (now?.id === id) {
        now.id = null;
        now.startedAt = null;
        now.progress = null;
        now.startError = errorMessage(err);
      }
    } finally {
      const now = this.entries[k];
      if (now !== undefined && (now.id === id || now.id === null)) now.starting = false;
    }
  }

  /** Stop the drain shown: no new eviction is asked. Allowed on a read-only cluster: it writes nothing. */
  async stop(): Promise<void> {
    const e = this.current;
    if (e === null || e.id === null || e.progress?.end != null || e.stopping) return;
    e.stopping = true;
    try {
      await stopDrain(e.id);
    } catch (err) {
      e.stopping = false;
      toasts.push(`Could not stop the drain of ${e.node}${elsewhere(e.on)}: ${errorMessage(err)}`, "err");
    }
  }

  /** Forget every drain (tests). */
  reset(): void {
    for (const k of [...this.#unlisten.keys()]) this.#stopListening(k);
    this.#seq.clear();
    this.entries = {};
    this.shown = null;
  }

  async #load(k: string): Promise<void> {
    const e = this.entries[k];
    if (e === undefined) return;
    const seq = (this.#seq.get(k) ?? 0) + 1;
    this.#seq.set(k, seq);
    e.loading = true;
    const lands = () => this.#seq.get(k) === seq && this.entries[k] !== undefined;
    try {
      const plan = await drainPlan(e.on.kubeconfig, e.node, e.on.cluster);
      if (lands()) this.entries[k].plan = plan;
    } catch (err) {
      if (lands()) this.entries[k].planError = errorMessage(err);
    } finally {
      if (lands()) this.entries[k].loading = false;
    }
  }

  #progress(k: string, id: string, p: DrainProgress): void {
    const e = this.entries[k];
    // A drain retried or forgotten: its last events land nowhere.
    if (e === undefined || e.id !== id || e.endedAt !== null) return;
    const wasCordoned = e.progress?.cordon.state === "done";
    e.progress = p;
    const nodesShown = onScreen(e.on) && app.view === "nodes";
    // The list and the panel follow the cordon, and the end.
    if (nodesShown && !wasCordoned && p.cordon.state === "done") void resources.loadKind("nodes");
    if (p.end === null) return;
    e.endedAt = Date.now();
    e.stopping = false;
    this.#stopListening(k);
    if (nodesShown) void resources.loadKind("nodes");
    // The modal shows the end; the toast is for when it is closed.
    if (this.shown !== k || !onScreen(e.on)) {
      const { message, tone } = drainToast(p, elsewhere(e.on));
      toasts.push(message, tone);
    }
  }

  #stopListening(k: string): void {
    this.#unlisten.get(k)?.();
    this.#unlisten.delete(k);
  }

  #forget(k: string): void {
    this.#stopListening(k);
    this.#seq.set(k, (this.#seq.get(k) ?? 0) + 1);
    const rest = { ...this.entries };
    delete rest[k];
    this.entries = rest;
  }
}

export const drains = new DrainsStore();
