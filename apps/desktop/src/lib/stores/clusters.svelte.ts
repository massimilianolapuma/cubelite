/**
 * Kube contexts: discovery, identity colors, active-cluster switching and
 * the derived connection state (connected/unreachable — active cluster only;
 * the backend has no health probe for inactive clusters).
 */

import { homeDir } from "@tauri-apps/api/path";
import {
  kubeconfigSources,
  listContexts,
  probeCluster,
  setContext,
  unwatchKubeconfig,
  watchKubeconfig,
  type ContextInfo,
} from "#lib/tauri.ts";
import { assignIdentityColors, type IdentityColor } from "#lib/cluster-identity.ts";
import { errorMessage } from "#lib/errors.ts";
import { app } from "./app.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { integrations } from "./integrations.svelte";
import { dynamic } from "./dynamic.svelte";
import { logPanel } from "./logPanel.svelte";
import { mutations } from "./mutations.svelte";
import { portforward } from "./portforward.svelte";
import { resources } from "./resources.svelte";
import { settings } from "./settings.svelte";
import { toasts } from "./toasts.svelte";

export type ConnectionState = "unknown" | "connected" | "unreachable";

/** The unreachable screen's reason after a Cancel with no cluster to go back to (#693). */
const CONNECTION_CANCELLED = "Connection cancelled";

/**
 * Where a switch started from: what its Cancel goes back to (#693). A switch
 * that preempts another switch, or the return from a cancelled one, keeps
 * this origin, so Cancel goes back to the cluster that was last settled.
 */
interface SwitchOrigin {
  /** The cluster to go back to; null when there was none (first connect). */
  cluster: string | null;
  /** Its namespace filter. */
  namespace: string | null;
  /** A context write went out since: the kubeconfig may name another context. */
  wrote: boolean;
  /** The lists were cleared since: the return clears what loaded meanwhile. */
  cleared: boolean;
}

class ClustersStore {
  contexts = $state<ContextInfo[]>([]);
  loading = $state(false);
  /** The kubeconfig has been read once, whether it worked or not. */
  loaded = $state(false);
  error = $state<string | null>(null);
  /** Connection state of the ACTIVE cluster (others are always unknown). */
  connectionState = $state<ConnectionState>("unknown");
  unreachableReason = $state<string | null>(null);
  identityColors = $state<Record<string, IdentityColor>>({});

  /**
   * A context's identity color. Before contexts are loaded (a pop-out log
   * window never loads them) it comes from the saved choices.
   */
  identityFor(contextName: string): IdentityColor {
    return (
      this.identityColors[contextName] ??
      assignIdentityColors([contextName], settings.identityColors.value)[contextName]
    );
  }

  /** User override of a context's identity color (persisted). */
  setIdentityColor(contextName: string, color: IdentityColor): void {
    this.identityColors = { ...this.identityColors, [contextName]: color };
    settings.identityColors.value = this.identityColors;
  }

  async refresh(): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      this.contexts = await listContexts(app.kubeconfigPath || undefined);
      this.identityColors = assignIdentityColors(
        this.contexts.map((c) => c.name),
        settings.identityColors.value,
      );
      settings.identityColors.value = this.identityColors;
      // The labels of the contexts now loaded (#662); a vanished one drops out.
      await clusterSettings.load(this.contexts.map((c) => c.name));
    } catch (e) {
      this.error = errorMessage(e);
    } finally {
      this.loading = false;
      this.loaded = true;
    }
  }

  /**
   * Monotonic switch epoch: bumping it invalidates every in-flight switch,
   * so a newer switch (or a cancel) preempts instead of waiting for the old
   * one to time out (#308). Stale switches drop their results silently.
   */
  #switchEpoch = 0;
  /** Origin of the switch or return in flight; null when none is. */
  #origin: SwitchOrigin | null = null;
  /** The last context write sent, settled or not: each write waits for the one before. */
  #contextWrites: Promise<unknown> = Promise.resolve();

  /**
   * Write `name` as the kubeconfig's current-context once every write sent
   * before it has settled, so writes land in the order they were sent: a
   * Cancel writing the old context back cannot be overtaken by the write it
   * undoes, nor overtake the write of a switch started after it.
   */
  #writeContext(name: string): Promise<void> {
    const kubeconfig = app.kubeconfigPath || undefined;
    const write = this.#contextWrites.then(() => setContext(name, kubeconfig));
    this.#contextWrites = write.catch(() => undefined);
    return write;
  }

  /**
   * Switch the active cluster (rail click / palette / ⌘1–5).
   * Shows the connecting overlay (cancellable), resets namespace +
   * selections, fail-fast probes the cluster (short-timeout client) and
   * lands connected or unreachable. Calling it again while a switch is in
   * flight preempts the previous one.
   */
  async switchCluster(name: string): Promise<void> {
    if (app.connecting === name) return;
    const epoch = ++this.#switchEpoch;
    const origin: SwitchOrigin = this.#origin
      ? { ...this.#origin }
      : { cluster: app.activeCluster, namespace: app.namespace, wrote: false, cleared: false };
    this.#origin = origin;
    app.connecting = name;
    // A scale still held in the debounce was made on the cluster being left:
    // drop it at the click, before any await lets its timer fire (#682).
    mutations.cancelDrafts();
    try {
      await resources.stopWatching();
      if (epoch !== this.#switchEpoch) return;
      resources.clear();
      origin.cleared = true;
      // Forward sessions target pods of the old cluster — tear them down.
      void portforward.stopAll();
      // Log sessions are pod-scoped too — same story.
      void logPanel.closeAll();
      try {
        const write = this.#writeContext(name);
        origin.wrote = true;
        await write;
      } catch (e) {
        if (epoch !== this.#switchEpoch) return;
        toasts.push(`Failed to switch context: ${errorMessage(e)}`, "err");
        return;
      }
      if (epoch !== this.#switchEpoch) return;
      app.activeCluster = name;
      // Before any Table load (the open view reloads on this change): loads
      // wait for it to pick the served version (resource-kinds §5.4).
      void dynamic.discover(name);
      app.resetForClusterSwitch();
      this.contexts = this.contexts.map((c) => ({ ...c, is_active: c.name === name }));

      // Fail fast on dead clusters: the probe uses the short-timeout client
      // (3s connect / 5s read) instead of blocking on a full resource load.
      const health = await probeCluster(app.kubeconfigPath, name).catch(() => null);
      if (epoch !== this.#switchEpoch) return;
      if (health && !health.reachable) {
        this.connectionState = "unreachable";
        this.unreachableReason = health.error;
        return;
      }

      const ok = await resources.load();
      if (epoch !== this.#switchEpoch) return;
      this.connectionState = ok ? "connected" : "unreachable";
      this.unreachableReason = ok ? null : resources.error;
      if (ok) {
        await resources.startWatching();
        if (epoch !== this.#switchEpoch) return;
        resources.applyRefreshInterval();
        // Once per connect, in the background (#527).
        void integrations.detect(name);
      }
    } finally {
      if (epoch === this.#switchEpoch) {
        app.connecting = null;
        this.#origin = null;
      }
    }
  }

  #kubeconfigWatchId: string | null = null;

  /**
   * Re-resolve the kubeconfig list (custom list → KUBECONFIG → ~/.kube),
   * refresh contexts, keep or re-pick the active cluster and restart the
   * on-disk watcher. Single entry point for startup, Preferences edits and
   * `kubeconfig-changed` events.
   */
  async reloadKubeconfig(reason: "startup" | "preferences" | "file-change"): Promise<boolean> {
    let resolved = true;
    try {
      const { spec, sources, origin } = await kubeconfigSources(settings.kubeconfigPaths.value);
      app.kubeconfigPath = spec;
      app.kubeconfigSources = sources;
      app.kubeconfigOrigin = origin;
    } catch (e) {
      if (reason !== "startup") {
        // Keep contexts, active cluster, resources and the running watcher:
        // fixing the file triggers a new `kubeconfig-changed`.
        toasts.push(`Could not load kubeconfig: ${errorMessage(e)}`, "err");
        return false;
      }
      if (settings.kubeconfigPaths.value.length === 0) {
        // No kubeconfig at all: keep the default path so onboarding can explain it.
        const home = await homeDir().catch(() => "~");
        app.kubeconfigPath = `${home}/.kube/config`;
        app.kubeconfigSources = [];
        app.kubeconfigOrigin = "default";
        resolved = false;
      } else {
        // Broken custom list: Preferences offers "Use defaults".
        app.kubeconfigPath = "";
        app.kubeconfigSources = [];
        app.kubeconfigOrigin = "custom";
        this.contexts = [];
        toasts.push(`Could not load kubeconfig: ${errorMessage(e)}`, "err");
        return false;
      }
    }
    await this.refresh();
    await this.#restartKubeconfigWatch();
    if (reason === "file-change" && this.error === null) {
      toasts.push("Kubeconfig updated", "ok");
    }

    const names = this.contexts.map((c) => c.name);
    const activeSurvives = app.activeCluster !== null && names.includes(app.activeCluster);
    const connectingSurvives = app.connecting !== null && names.includes(app.connecting);
    if (reason === "startup") return resolved; // +page.svelte picks the initial cluster
    if (!activeSurvives && !connectingSurvives) {
      const next = this.contexts.find((c) => c.is_active)?.name ?? this.contexts[0]?.name ?? null;
      if (next) {
        try {
          await this.switchCluster(next);
        } catch (e) {
          toasts.push(`Failed to switch context: ${errorMessage(e)}`, "err");
        }
      } else {
        mutations.cancelDrafts();
        app.activeCluster = null;
        this.connectionState = "unknown";
        this.unreachableReason = null;
        await resources.stopWatching();
        resources.clear();
      }
    } else if (activeSurvives && reason === "file-change" && app.connecting === null) {
      // A switch in flight will load the resources itself.
      await this.retry();
    }
    return true;
  }

  async stopKubeconfigWatch(): Promise<void> {
    if (this.#kubeconfigWatchId) {
      const id = this.#kubeconfigWatchId;
      this.#kubeconfigWatchId = null;
      await unwatchKubeconfig(id).catch(() => undefined);
    }
  }

  async #restartKubeconfigWatch(): Promise<void> {
    // The backend keeps a single kubeconfig watch: a new call replaces the old one.
    const paths = app.kubeconfigSources.map((s) => s.path);
    if (paths.length === 0) {
      await this.stopKubeconfigWatch();
      return;
    }
    try {
      this.#kubeconfigWatchId = await watchKubeconfig(paths);
    } catch {
      // Watching is best-effort (e.g. no listed directory exists yet).
      // Do not leave the previous watch running on stale paths.
      await this.stopKubeconfigWatch();
      this.#kubeconfigWatchId = null;
    }
  }

  /**
   * Cancel the in-flight switch (overlay Cancel, Esc) and go back to the
   * cluster it started from, whatever point it had reached (#693): that
   * cluster active again with its namespace, its context written back to the
   * kubeconfig if the switch had written the target's, its lists reloaded and
   * its watches and auto-refresh restarted. With no cluster to go back to,
   * the target stays, unreachable, for Retry. Resolves once the return is done;
   * a switch started meanwhile preempts it. No-op when no switch is in flight.
   */
  cancelSwitch(): Promise<void> {
    const origin = this.#origin;
    if (app.connecting === null || origin === null) return Promise.resolve();
    const epoch = ++this.#switchEpoch;
    app.connecting = null;
    return this.#returnTo(origin, epoch);
  }

  async #returnTo(origin: SwitchOrigin, epoch: number): Promise<void> {
    const from = origin.cluster;
    // A switch started during the return goes back to `from` too if cancelled;
    // the context write below puts the kubeconfig back on it.
    this.#origin = { ...origin, wrote: from === null && origin.wrote };
    try {
      if (from === null) {
        // Nothing to go back to: the target stays, on the unreachable screen.
        if (app.activeCluster === null) return;
        resources.stopAutoRefresh();
        this.connectionState = "unreachable";
        this.unreachableReason = CONNECTION_CANCELLED;
        await resources.stopWatching();
        return;
      }
      // Drops what the target loaded and the loads still running for it.
      if (origin.cleared) resources.clear();
      if (app.activeCluster !== from) {
        app.activeCluster = from;
        void dynamic.discover(from);
        this.contexts = this.contexts.map((c) => ({ ...c, is_active: c.name === from }));
      }
      app.namespace = origin.namespace;
      const written = origin.wrote
        ? this.#writeContext(from).catch((e: unknown) => {
            if (epoch === this.#switchEpoch) toasts.push(`Failed to switch context back to ${from}: ${errorMessage(e)}`, "err");
          })
        : Promise.resolve();
      // As retry() does, without waiting for the context write.
      const ok = await resources.load();
      if (epoch === this.#switchEpoch) {
        this.connectionState = ok ? "connected" : "unreachable";
        this.unreachableReason = ok ? null : resources.error;
        if (ok) {
          await resources.startWatching();
          if (epoch === this.#switchEpoch) resources.applyRefreshInterval();
        }
      }
      await written;
    } finally {
      if (epoch === this.#switchEpoch) this.#origin = null;
    }
  }

  /** Re-probe the active cluster (Retry on the unreachable screen). */
  async retry(): Promise<void> {
    // Fresh discovery first: the loads below wait for it.
    if (app.activeCluster) void dynamic.discover(app.activeCluster, true);
    const ok = await resources.load();
    this.connectionState = ok ? "connected" : "unreachable";
    this.unreachableReason = ok ? null : resources.error;
    if (ok) {
      await resources.startWatching();
      resources.applyRefreshInterval();
      if (app.activeCluster) void integrations.detect(app.activeCluster);
    }
  }
}

export const clusters = new ClustersStore();
