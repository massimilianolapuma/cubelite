/**
 * Background reachability probes for every kube context, so the rail
 * badges and the All-Clusters dashboard show real health instead of
 * "unknown" for inactive clusters.
 */

import { probeCluster, type CapacityTotals } from "#lib/tauri.ts";
import { isRefusal } from "#lib/overview-summary.ts";
import { app } from "./app.svelte";
import { clusters } from "./clusters.svelte";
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
  #probing = false;

  for(contextName: string): ClusterHealth {
    const known = this.byContext[contextName];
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
        lastSeen: settings.lastSeen.value[contextName] ?? null,
      }
    );
  }

  /** Probe every discovered context in parallel (skips if already running). */
  async probeAll(): Promise<void> {
    const kc = app.kubeconfigPath;
    if (!kc || this.#probing) return;
    this.#probing = true;
    const contexts = clusters.contexts;
    const repoints = new Map(contexts.map((c) => [c.name, app.repointsOf(c.name)]));
    try {
      const results = await Promise.all(
        contexts.map((c) =>
          probeCluster(kc, c.name, { summary: true }).catch((e: unknown) => ({
            context: c.name,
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
      const next: Record<string, ClusterHealth> = {};
      const seen = { ...settings.lastSeen.value };
      for (const r of results) {
        const repoint = repoints.get(r.context);
        if (repoint !== app.repointsOf(r.context)) continue;
        // A 403 is an answer: the user may not read /version, the cluster is there (#764).
        const answered = r.reachable || isRefusal(r.error ?? "");
        if (answered) seen[r.context] = now;
        next[r.context] = {
          state: answered ? "connected" : "unreachable",
          version: r.version,
          nodeCount: r.node_count,
          podCount: r.pod_count,
          issuePodCount: r.issue_pod_count,
          capacity: r.capacity,
          reason: answered ? null : r.error,
          lastSeen: seen[r.context] ?? null,
          repoint,
        };
      }
      this.byContext = next;
      settings.lastSeen.value = seen;
    } finally {
      this.#probing = false;
    }
  }

  /** Start periodic probing (immediate first run). */
  start(): void {
    this.stop();
    void this.probeAll();
    this.#timer = setInterval(() => void this.probeAll(), PROBE_INTERVAL_MS);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

export const health = new HealthStore();
