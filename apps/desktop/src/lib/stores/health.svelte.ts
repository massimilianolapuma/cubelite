/**
 * Background reachability probes for the contexts the user has opened, the
 * active one among them, so the rail badges and the All-Clusters dashboard
 * show real health instead of "unknown" for inactive clusters. A context never
 * opened is not contacted (`openedContexts`).
 */

import { untrack } from "svelte";
import { probeCluster, type CapacityTotals, type ContextInfo } from "#lib/tauri.ts";
import { isRefusal } from "#lib/overview-summary.ts";
import { app } from "./app.svelte";
import { contextKey } from "./cluster-ref";
import { clusters } from "./clusters.svelte";
import { openedContexts } from "./opened-contexts.svelte";
import { settings } from "./settings.svelte";

const PROBE_INTERVAL_MS = 60_000;

export interface ClusterHealth {
  state: "connected" | "unreachable" | "unknown";
  version: string | null;
  nodeCount: number | null;
  podCount: number | null;
  issuePodCount: number | null;
  capacity: CapacityTotals | null;
  reason: string | null;
  /** RFC 3339 of the last successful probe (persisted across restarts). */
  lastSeen: string | null;
  /** `app.repointsOf` of the context probed: after a reload made it another server, this says nothing of it. */
  repoint?: number;
}

class HealthStore {
  byContext = $state<Record<string, ClusterHealth>>({});

  #timer: ReturnType<typeof setInterval> | null = null;
  /** Stops following the active cluster (`start`). */
  #stopFollowing: (() => void) | null = null;
  /** The contexts the round that runs has asked, as keys; null when none runs. */
  #round: readonly (string | null)[] | null = null;

  for(contextName: string): ClusterHealth {
    // Own properties only: a context may be named "constructor" (#609).
    const known = Object.hasOwn(this.byContext, contextName) ? this.byContext[contextName] : undefined;
    if (known !== undefined && known.repoint === app.repointsOf(contextName)) return known;
    return (
      {
        state: "unknown",
        version: null,
        nodeCount: null,
        podCount: null,
        issuePodCount: null,
        capacity: null,
        reason: null,
        lastSeen: Object.hasOwn(settings.lastSeen.value, contextName) ? settings.lastSeen.value[contextName] : null,
      }
    );
  }

  /**
   * This context's health is checked: the user has opened it, as it is now.
   * No other is contacted: a probe runs the exec plugin of its kubeconfig and
   * sends its credentials. The active one is no exception: it was recorded
   * when it became active, and by its name alone it could be another by now.
   */
  watches(context: ContextInfo): boolean {
    return openedContexts.has(context);
  }

  /** Probe every watched context in parallel (skips if already running). */
  async probeAll(): Promise<void> {
    if (!app.kubeconfigPath || this.#round !== null) return;
    const contexts = clusters.contexts.filter((c) => this.watches(c));
    this.#round = contexts.map((c) => contextKey(c.name));
    try {
      const found = await this.#probe(contexts);
      // One opened meanwhile keeps what was found of it; one that has gone drops out.
      const kept = clusters.contexts
        .filter((c) => this.watches(c) && Object.hasOwn(this.byContext, c.name))
        .map((c) => [c.name, this.byContext[c.name]]);
      this.byContext = { ...Object.fromEntries(kept), ...found };
    } finally {
      this.#round = null;
    }
  }

  /** The health of `contexts`, each asked once; none for a context a reload made another server meanwhile. */
  async #probe(contexts: readonly ContextInfo[]): Promise<Record<string, ClusterHealth>> {
    const kc = app.kubeconfigPath;
    const asked = contexts.map((c) => ({ name: c.name, repoint: app.repointsOf(c.name) }));
    const results = await Promise.all(
      asked.map(({ name }) =>
        probeCluster(kc, name, { summary: true }).catch((e: unknown) => ({
          context: name,
          reachable: false,
          version: null,
          node_count: null,
          pod_count: null,
          issue_pod_count: null,
          capacity: null,
          error: e instanceof Error ? e.message : String(e),
        })),
      ),
    );

    const now = new Date().toISOString();
    const found: Record<string, ClusterHealth> = {};
    const seen = { ...settings.lastSeen.value };
    for (const [i, r] of results.entries()) {
      const { name, repoint } = asked[i];
      if (repoint !== app.repointsOf(name)) continue;
      // A 403 is an answer: the user may not read /version, the cluster is there (#764).
      const answered = r.reachable || isRefusal(r.error ?? "");
      if (answered) seen[name] = now;
      found[name] = {
        state: answered ? "connected" : "unreachable",
        version: r.version,
        nodeCount: r.node_count,
        podCount: r.pod_count,
        issuePodCount: r.issue_pod_count,
        capacity: r.capacity,
        reason: answered ? null : r.error,
        lastSeen: seen[name] ?? null,
        repoint,
      };
    }
    settings.lastSeen.value = seen;
    return found;
  }

  /**
   * The active cluster was never probed, as one opened for the first time: its
   * version and its counts would wait for the next round. Once it is connected
   * they are asked at once.
   */
  async #probeOpened(): Promise<void> {
    const context = clusters.contexts.find((c) => c.name === app.activeCluster);
    if (!context || !this.watches(context) || this.for(context.name).state !== "unknown") return;
    if (this.#round?.includes(contextKey(context.name))) return;
    const found = await this.#probe([context]);
    this.byContext = { ...this.byContext, ...found };
  }

  /** Start periodic probing (immediate first run). */
  start(): void {
    this.stop();
    void this.probeAll();
    this.#stopFollowing = $effect.root(() => {
      $effect(() => {
        void contextKey(app.activeCluster);
        if (app.connecting !== null || clusters.connectionState !== "connected") return;
        untrack(() => void this.#probeOpened());
      });
    });
    this.#timer = setInterval(() => void this.probeAll(), PROBE_INTERVAL_MS);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopFollowing?.();
    this.#stopFollowing = null;
  }
}

export const health = new HealthStore();
