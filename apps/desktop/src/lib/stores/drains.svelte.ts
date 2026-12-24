/**
 * The drains (#664 §5.4): per node and cluster, the review, then the drain it
 * starts, which runs in the backend as a task with an id, and its end.
 *
 * Each drain is bound to the cluster it was reviewed on (#685): a cluster or
 * namespace switch does not stop it, and its end toast names its cluster when
 * that is not on screen. Closing the modal hides a drain that runs; Drain…
 * or the panel's progress line shows it again. A review never started, or an
 * end already seen (in the modal, or through its toast), is forgotten: Drain…
 * then starts a fresh review. A plan that lands after the modal closed or the
 * review was asked again is dropped. After a reload of the window, `reattach`
 * listens again to every drain the backend runs.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { GlyphState } from "#lib/components/ui/StatusGlyph.svelte";
import { readOnlyRefusal } from "#lib/access.ts";
import { errorMessage } from "#lib/errors.ts";
import { canStartDrain, drainLine, drainToast, evictTargets } from "#lib/node-maintenance.ts";
import { drainPlan, listDrains, startDrain, stopDrain, type DrainPlan, type DrainProgress } from "#lib/tauri.ts";
import { app } from "./app.svelte";
import { activeClusterRef, clusterRef, elsewhere, isRepointed, onScreen, refKey, type ClusterRef } from "./cluster-ref";
import { clusterSettings } from "./cluster-settings.svelte";
import { sameContext } from "./opened-contexts.svelte";
import { nodeMaintenance } from "./nodeMaintenance.svelte";
import { resources } from "./resources.svelte";
import { toasts } from "./toasts.svelte";

/** One node's drain: its review and, once started, its run. */
export interface DrainEntry {
  /** The cluster it was reviewed on. */
  on: ClusterRef;
  node: string;
  /** Null for a drain found again after a reload: its review is gone. */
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
  /** Null for a drain found again after a reload: its start is not known. */
  startedAt: number | null;
  endedAt: number | null;
  /** Its end was shown in the modal or toasted: Drain… then starts a fresh review. */
  endSeen: boolean;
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
    endSeen: false,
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
  #reattached = false;

  /** The entry the modal shows. */
  get current(): DrainEntry | null {
    return this.shown === null ? null : (this.entries[this.shown] ?? null);
  }

  /** The modal shows a drain on a cluster its context no longer means: no node panel is there to hold it. */
  get apart(): boolean {
    return this.current !== null && isRepointed(this.current.on);
  }

  /** Drain can be pressed in the modal now: not while a cordon or an uncordon of the node is being written. */
  get canStart(): boolean {
    const e = this.current;
    return (
      e !== null &&
      e.id === null &&
      !e.loading &&
      !nodeMaintenance.isPending(e.node, e.on) &&
      canStartDrain(e.plan, e.confirmed)
    );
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

  /** The panel's line: a drain that runs, or ended with its end not seen yet; null otherwise. */
  runLine(node: string, on: ClusterRef | null = activeClusterRef()): { text: string; glyph: GlyphState } | null {
    const e = this.entry(node, on);
    if (e === null || e.id === null || e.progress === null || e.endSeen) return null;
    return drainLine(e.progress);
  }

  /**
   * Show the drain of `node` on `on`: its progress when one runs or its end
   * is not seen yet, else a new review, its plan read now (§5.4: at most one
   * drain per node). The one shown already stays as it is.
   */
  open(node: string, on: ClusterRef | null = activeClusterRef()): void {
    if (on === null) return;
    const k = key(on, node);
    if (this.shown === k && this.entries[k] !== undefined) return;
    const e = this.entries[k];
    if (e?.id && !e.endSeen) {
      this.shown = k;
      if (e.progress?.end != null) e.endSeen = true;
      return;
    }
    if (e !== undefined) this.#forget(k);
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
    // Its plan is read now, so its cluster is what the context means now; one
    // that is another server since stays with the old, and is refused.
    this.entries[k] = fresh(isRepointed(e.on) ? e.on : clusterRef(e.on.cluster), e.node);
    this.shown = k;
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

  /** Forget the drain of `node` on `on` once it ended (an uncordon from the panel); one that runs stays. */
  forgetEnded(node: string, on: ClusterRef | null = activeClusterRef()): void {
    if (on === null) return;
    const k = key(on, node);
    const e = this.entries[k];
    if (e?.progress?.end == null || this.shown === k) return;
    this.#forget(k);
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
      await this.#listen(k, id);
      await startDrain(e.on.kubeconfig, id, e.node, evictTargets(plan), e.on.cluster, e.on.expected);
      // A Stop pressed while the start was on its way: sent now that the backend knows the id.
      const now = this.entries[k];
      if (now?.id === id && now.stopping) await stopDrain(id);
    } catch (err) {
      this.#stopListening(k);
      const now = this.entries[k];
      if (now?.id === id) {
        now.id = null;
        now.startedAt = null;
        now.progress = null;
        now.stopping = false;
        now.startError = errorMessage(err);
      }
    } finally {
      const now = this.entries[k];
      if (now !== undefined && (now.id === id || now.id === null)) now.starting = false;
    }
  }

  /**
   * Stop the drain shown: no new eviction is asked. Allowed on a read-only
   * cluster: it writes nothing. Pressed while the start is on its way, it is
   * sent once the start answers.
   */
  async stop(): Promise<void> {
    const e = this.current;
    if (e === null || e.id === null || e.progress?.end != null || e.stopping) return;
    e.stopping = true;
    if (e.starting) return;
    try {
      await stopDrain(e.id);
    } catch (err) {
      e.stopping = false;
      toasts.push(`Could not stop the drain of ${e.node}${elsewhere(e.on)}: ${errorMessage(err)}`, "err");
    }
  }

  /**
   * After a reload of the window: every drain the backend runs, or ended a
   * moment ago, becomes an entry again, listened to. It lists twice, around
   * the listeners, so an end that came in between is not missed. Once, when the
   * contexts are first read: one whose context means another cluster by now
   * is kept apart from the drains of that one, and told, as no node of it shows
   * it (#808).
   */
  async reattach(): Promise<void> {
    if (this.#reattached) return;
    this.#reattached = true;
    let found;
    try {
      found = await listDrains();
    } catch {
      return;
    }
    const attached: { k: string; id: string }[] = [];
    for (const [index, d] of found.entries()) {
      const on: ClusterRef = { kubeconfig: d.kubeconfig_path, cluster: d.context, expected: d.expected };
      const now = app.expectedOf(d.context);
      const same = now !== null && sameContext({ name: d.context, ...d.expected }, { name: d.context, ...now });
      // No repoint of this window has this count: one of its own for each.
      if (!same) on.repoint = -1 - index;
      const k = key(on, d.node);
      if (this.entries[k]?.id) continue;
      this.entries[k] = { ...fresh(on, d.node), id: d.id, progress: d.progress };
      if (d.progress?.end != null) {
        this.entries[k].endedAt = Date.now();
        if (!same) this.#toastEnd(k, d.id, d.progress);
        continue;
      }
      if (!same) {
        toasts.push(`${d.node} is still being drained${elsewhere(on)}`, "warn", {
          label: "Show",
          run: () => this.#showEntry(k, d.id),
        });
      }
      await this.#listen(k, d.id);
      attached.push({ k, id: d.id });
    }
    if (attached.length === 0) return;
    let again;
    try {
      again = await listDrains();
    } catch {
      return;
    }
    for (const { k, id } of attached) {
      const latest = again.find((d) => d.id === id)?.progress;
      if (latest) this.#progress(k, id, latest);
    }
  }

  /** Forget every drain (tests). */
  reset(): void {
    for (const k of [...this.#unlisten.keys()]) this.#stopListening(k);
    this.#seq.clear();
    this.entries = {};
    this.shown = null;
    this.#reattached = false;
  }

  async #listen(k: string, id: string): Promise<void> {
    const unlisten = await listen<DrainProgress>(`drain-progress:${id}`, (event) =>
      this.#progress(k, id, event.payload),
    );
    this.#unlisten.set(k, unlisten);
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
    // The modal shows the end; the toast is for when it is closed, and shows it on request.
    if (this.shown !== k || !onScreen(e.on)) this.#toastEnd(k, id, p);
    else e.endSeen = true;
  }

  #toastEnd(k: string, id: string, p: DrainProgress): void {
    const e = this.entries[k];
    e.endSeen = true;
    const { message, tone } = drainToast(p, elsewhere(e.on), e.on.cluster);
    toasts.push(message, tone, { label: "Show", run: () => this.#showEntry(k, id) });
  }

  /** Show the drain `id` from its toast, while its entry is there. */
  #showEntry(k: string, id: string): void {
    if (this.entries[k]?.id === id) this.shown = k;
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
