/**
 * Kube contexts: discovery, identity colors, active-cluster switching and
 * the derived connection state (connected/unreachable — active cluster only;
 * the backend has no health probe for inactive clusters).
 */

import {
  kubeconfigSources,
  listContexts,
  probeCluster,
  setContext,
  unwatchKubeconfig,
  watchKubeconfig,
  type ContextInfo,
  type KubeconfigLoadError,
  type KubeconfigLoadErrorKind,
  type KubeconfigSources,
} from "#lib/tauri.ts";
import { assignIdentityColors, type IdentityColor } from "#lib/cluster-identity.ts";
import { errorMessage } from "#lib/errors.ts";
import { isKubeconfigLoadError } from "#lib/kubeconfig-list.ts";
import { isRefusal } from "#lib/overview-summary.ts";
import { app, type ClusterSession } from "./app.svelte";
import { clusterSettings } from "./cluster-settings.svelte";
import { integrations } from "./integrations.svelte";
import { dynamic } from "./dynamic.svelte";
import { logPanel } from "./logPanel.svelte";
import { mutations } from "./mutations.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { openedContexts } from "./opened-contexts.svelte";
import { portforward } from "./portforward.svelte";
import { resources } from "./resources.svelte";
import { settings } from "./settings.svelte";
import { toasts } from "./toasts.svelte";

export type ConnectionState = "unknown" | "connected" | "unreachable";

/** A kubeconfig load failure, typed; an untyped one (the IPC itself failed) cannot be read. */
function loadFailure(e: unknown, customPaths: readonly string[]): KubeconfigLoadError {
  if (isKubeconfigLoadError(e)) return e;
  return {
    kind: "unreadable",
    origin: customPaths.length > 0 ? "custom" : "default",
    spec: "",
    message: errorMessage(e),
  };
}

/** What tells one meaning of a context name from another: the file it comes from and its server. */
function meaning(context: ContextInfo): string {
  return JSON.stringify([context.source ?? null, context.cluster_server ?? null]);
}

/** How the cluster on screen is reset when nobody asked for a switch: a kubeconfig reload made it another. */
const MOVED = { keepView: true, memoryFollows: false };

/** The unreachable screen's reason after a Cancel with no cluster to go back to (#693). */
const CONNECTION_CANCELLED = "Connection cancelled";

/**
 * How long a context write waits for the one sent before it. Writes keep the
 * order they were sent in, but one that never answers must not hold every
 * later switch (#693).
 */
const CONTEXT_WRITE_WAIT_MS = 3000;

/**
 * Where a switch started from: what its Cancel goes back to (#693). A switch
 * that preempts another keeps this origin, so Cancel goes back to the cluster
 * that was last settled, not to one a switch was still connecting to.
 */
interface SwitchOrigin {
  /** The cluster to go back to; null when there was none (first connect). */
  cluster: string | null;
  /** What the switch resets on that cluster: namespace, view, panels, filters, list state. */
  session: ClusterSession;
  /** The last context written to the kubeconfig since; null when none was. */
  written: string | null;
  /** The lists were cleared since: the return clears what loaded meanwhile. */
  cleared: boolean;
  /** resetForClusterSwitch() ran since: the return puts `session` back. */
  reset: boolean;
  /** A kubeconfig reload made `cluster` another server since: the return opens it anew (`session` is of the old one). */
  moved: boolean;
  /** The kubeconfig file `cluster` came from then. */
  source: string | null;
  /** Its connection state and reason, shown again at once on a return (#712). */
  state: ConnectionState;
  reason: string | null;
}

class ClustersStore {
  contexts = $state<ContextInfo[]>([]);
  /** The kubeconfig has been read once, whether it worked or not. */
  loaded = $state(false);
  error = $state<string | null>(null);
  /** Why `error`: no kubeconfig file exists, or one cannot be read (#740). */
  errorKind = $state<KubeconfigLoadErrorKind | null>(null);
  /** Connection state of the ACTIVE cluster (others are always unknown). */
  connectionState = $state<ConnectionState>("unknown");
  unreachableReason = $state<string | null>(null);
  identityColors = $state<Record<string, IdentityColor>>({});

  /**
   * A context's identity color. Before contexts are loaded (a pop-out log
   * window never loads them) it comes from the saved choices.
   */
  identityFor(contextName: string): IdentityColor {
    // Own properties only: a context may be named "constructor" (#609).
    if (Object.hasOwn(this.identityColors, contextName)) return this.identityColors[contextName];
    return assignIdentityColors([contextName], settings.identityColors.value)[contextName];
  }

  /** User override of a context's identity color (persisted). */
  setIdentityColor(contextName: string, color: IdentityColor): void {
    this.identityColors = { ...this.identityColors, [contextName]: color };
    settings.identityColors.value = this.identityColors;
  }

  /**
   * Monotonic switch epoch: bumping it invalidates every in-flight switch,
   * so a newer switch (or a cancel) preempts instead of waiting for the old
   * one to time out (#308). Stale switches drop their results silently.
   */
  #switchEpoch = 0;
  /** Origin of the switch in flight; null when none is. */
  #origin: SwitchOrigin | null = null;
  /** The kubeconfig reload started last, and the last one whose contexts were taken over. */
  #reloadSeq = 0;
  #reloaded = 0;
  /** What every context seen this session meant last (`meaning`), vanished ones included. */
  #meanings: ReadonlyMap<string, string> = new Map();
  /** The last context write sent, settled or not: each write waits for the one before. */
  #contextWrites: Promise<unknown> = Promise.resolve();

  /**
   * Write `name` as the kubeconfig's current-context once the write sent
   * before it has settled, so writes land in the order they were sent: a
   * Cancel writing the old context back cannot be overtaken by the write it
   * undoes, nor overtake the write of a switch started after it. A write that
   * has not settled in CONTEXT_WRITE_WAIT_MS is waited for no longer.
   */
  #writeContext(name: string): Promise<void> {
    const kubeconfig = app.kubeconfigPath || undefined;
    const previous = this.#contextWrites;
    const write = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CONTEXT_WRITE_WAIT_MS);
      void previous.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    }).then(() => setContext(name, kubeconfig));
    this.#contextWrites = write.catch(() => undefined);
    return write;
  }

  /**
   * A switch asked for by the user (the rail, the palette, Mod+1–5, All
   * Clusters). With edits in Preferences that it would drop, it asks first
   * (#747): the switch waits for Discard.
   */
  requestSwitch(name: string): void {
    app.askBeforeSwitch(name, () => void this.switchCluster(name));
  }

  /**
   * Switch the active cluster (rail click / palette / ⌘1–5).
   * Shows the connecting overlay (cancellable), opens the target's namespaces
   * (the remembered ones, else all), resets selections, fail-fast probes the cluster (short-timeout client) and
   * lands connected or unreachable. Calling it again while a switch is in
   * flight preempts the previous one.
   */
  async switchCluster(name: string): Promise<void> {
    if (app.connecting === name) return;
    await this.#switchTo(name);
  }

  /** `reloaded`: a kubeconfig reload starts the switch again, its target being another server now. */
  async #switchTo(name: string, reloaded = false): Promise<void> {
    const epoch = ++this.#switchEpoch;
    const origin: SwitchOrigin = this.#origin
      ? { ...this.#origin }
      : {
          cluster: app.activeCluster,
          session: app.clusterSession(),
          written: null,
          cleared: false,
          reset: false,
          moved: false,
          source: this.#sourceOf(app.activeCluster),
          state: this.connectionState,
          reason: this.unreachableReason,
        };
    this.#origin = origin;
    let landed = false;
    app.connecting = name;
    // A scale still held in the debounce was made on the cluster being left:
    // drop it at the click, before any await lets its timer fire (#682).
    mutations.cancelDrafts();
    try {
      await resources.stopWatching();
      if (epoch !== this.#switchEpoch) return;
      resources.clear();
      origin.cleared = true;
      const writtenBefore = origin.written;
      try {
        const write = this.#writeContext(name);
        origin.written = name;
        await write;
      } catch (e) {
        if (epoch !== this.#switchEpoch) return;
        toasts.push(`Failed to switch context: ${errorMessage(e)}`, "err");
        // The kubeconfig still names what it named before this write. The
        // lists were cleared and the watches stopped: go back as a Cancel does
        // (#711), without the overlay.
        origin.written = writtenBefore;
        app.connecting = null;
        await this.#returnTo(origin, epoch);
        return;
      }
      if (epoch !== this.#switchEpoch) return;
      this.#open(name);
      // Nothing is known of the target until its probe or load answers: the
      // state on screen must not stay the previous cluster's (#712).
      this.connectionState = "unknown";
      this.unreachableReason = null;
      // Before any Table load (the open view reloads on this change): loads
      // wait for it to pick the served version (resource-kinds §5.4).
      void dynamic.discover(name);
      app.resetForClusterSwitch(this.contextNamespace(name), { memoryFollows: !reloaded });
      origin.reset = true;
      landed = true;
      this.contexts = this.contexts.map((c) => ({ ...c, is_active: c.name === name }));

      // Fail fast on dead clusters: the probe uses the short-timeout client
      // (3s connect / 5s read) instead of blocking on a full resource load.
      const health = await probeCluster(app.kubeconfigPath, name).catch(() => null);
      if (epoch !== this.#switchEpoch) return;
      // A probe refused with a 403 was answered: the lists say what is allowed (#764).
      if (health && !health.reachable && !isRefusal(health.error ?? "")) {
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
        if (landed && app.activeCluster === name) {
          // Landed, reachable or not: forward and log sessions target pods of the
          // cluster left. Until now they ran on, so a Cancel keeps them (#693).
          this.#stopSessions();
        }
      }
    }
  }

  #kubeconfigWatchId: string | null = null;

  /**
   * Re-resolve the kubeconfig list (custom list → KUBECONFIG → ~/.kube),
   * refresh contexts, keep or re-pick the active cluster and restart the
   * on-disk watcher. Single entry point for startup, Preferences edits and
   * `kubeconfig-changed` events.
   *
   * The path and the contexts it holds are taken over together: with the new
   * path alone, an action would go to whatever server it gives the active
   * context, under the old one's rows. Reads that overlap keep the newest.
   */
  async reloadKubeconfig(reason: "startup" | "preferences" | "file-change"): Promise<boolean> {
    const customPaths = settings.kubeconfigPaths.value;
    const seq = ++this.#reloadSeq;
    let read: { found: KubeconfigSources; contexts: ContextInfo[] };
    try {
      const found = await kubeconfigSources(customPaths);
      read = { found, contexts: await this.#contextsOf(found) };
    } catch (e) {
      if (seq < this.#reloaded) return this.#overtaken(reason);
      const failure = loadFailure(e, customPaths);
      if (reason === "preferences" || (reason === "file-change" && this.contexts.length > 0)) {
        // Keep contexts, active cluster, resources and the running watcher:
        // fixing the file triggers a new `kubeconfig-changed`, and Preferences
        // puts its list back.
        toasts.push(`Could not load kubeconfig: ${failure.message}`, "err");
        return false;
      }
      // At startup, or on a change while nothing is loaded: say why nothing
      // loads and where it looked, with the backend's error (#740).
      this.#showLoadFailure(failure);
      // A missing file is what the app already shows; a custom list that
      // fails at startup is told in a toast too, as Preferences offers "Use defaults".
      if (reason === "startup" ? failure.origin === "custom" : failure.kind !== "missing") {
        toasts.push(`Could not load kubeconfig: ${failure.message}`, "err");
      }
      // The watch follows the list's origin, not what loaded: creating or
      // fixing a file brings a `kubeconfig-changed` (#740).
      if (reason === "startup") await this.#restartKubeconfigWatch();
      return false;
    }
    // A newer reload has been taken over: this one read an older kubeconfig.
    if (seq < this.#reloaded) return this.#overtaken(reason);
    this.#reloaded = seq;
    const sources = new Map(this.contexts.map((c) => [c.name, c.source ?? null]));
    const moved = this.#takeOver(read.found, read.contexts);
    const reopening = this.#leaveMoved(moved, sources);

    // The labels of the contexts now loaded (#662); a vanished one drops out.
    await clusterSettings.load(this.contexts.map((c) => c.name));
    // A file change keeps the list, so its watch stays as it is.
    if (reason !== "file-change") await this.#restartKubeconfigWatch();
    if (reopening?.done === null) {
      this.#tellClosed(reopening.name);
    } else if (reopening !== null && reopening.told) {
      toasts.push(
        `${reopening.name} changed in the kubeconfig: its data was loaded again, its port forwards and logs were stopped`,
        "warn",
      );
    } else if (reason === "file-change") {
      toasts.push("Kubeconfig updated", "ok");
    }
    if (reason === "startup") return true; // +page.svelte picks the initial cluster
    if (reopening !== null) {
      await reopening.done;
      return true;
    }

    const names = this.contexts.map((c) => c.name);
    const activeSurvives = app.activeCluster !== null && names.includes(app.activeCluster);
    const connectingSurvives = app.connecting !== null && names.includes(app.connecting);
    if (!activeSurvives && !connectingSurvives) {
      const next = this.firstContext();
      if (next) {
        try {
          await this.switchCluster(next);
        } catch (e) {
          toasts.push(`Failed to switch context: ${errorMessage(e)}`, "err");
        }
      } else {
        // Nothing to switch to by itself: the clusters there are can be opened
        // from All Clusters.
        this.#close();
      }
    } else if (activeSurvives && reason === "file-change" && app.connecting === null) {
      // A switch in flight will load the resources itself.
      await this.retry();
    }
    return true;
  }

  /**
   * A newer reload has been taken over, with the list as it is now. If that one
   * was a file change it left the watch as it was: on the list before this one's.
   */
  async #overtaken(reason: "startup" | "preferences" | "file-change"): Promise<true> {
    if (reason !== "file-change") await this.#restartKubeconfigWatch();
    return true;
  }

  /** The contexts of the files `kubeconfig_sources` found; what fails there could not be read. */
  async #contextsOf(found: KubeconfigSources): Promise<ContextInfo[]> {
    try {
      return await listContexts(found.spec || undefined);
    } catch (e) {
      const failure: KubeconfigLoadError = {
        kind: "unreadable",
        origin: found.origin,
        spec: found.spec,
        message: errorMessage(e),
      };
      throw failure;
    }
  }

  /**
   * The kubeconfig read becomes the app's, in one step. Returns the contexts
   * that mean another source or server than they last did; what the session
   * learned of those is forgotten with it.
   */
  #takeOver(found: KubeconfigSources, contexts: ContextInfo[]): string[] {
    const byName = (list: readonly ContextInfo[]) => list.map((c) => [c.name, meaning(c)] as const);
    const before = new Map([...this.#meanings, ...byName(this.contexts)]);
    const moved = contexts.filter((c) => (before.get(c.name) ?? meaning(c)) !== meaning(c)).map((c) => c.name);
    this.#meanings = new Map([...before, ...byName(contexts)]);

    app.kubeconfigPath = found.spec;
    app.kubeconfigSources = found.sources;
    app.kubeconfigOrigin = found.origin;
    this.contexts = contexts;
    this.error = null;
    this.errorKind = null;
    this.loaded = true;
    this.identityColors = assignIdentityColors(
      contexts.map((c) => c.name),
      settings.identityColors.value,
    );
    settings.identityColors.value = this.identityColors;
    openedContexts.seed(contexts);

    app.repointed(moved);
    for (const name of moved) {
      dynamic.forget(name);
      integrations.forget(name);
      namespaceAccess.forget(name);
      if (Object.hasOwn(settings.lastSeen.value, name)) {
        const seen = { ...settings.lastSeen.value };
        delete seen[name];
        settings.lastSeen.value = seen;
      }
    }
    return moved;
  }

  /**
   * Of the contexts in `moved`, the one on screen, connected to or to come
   * back to is another cluster now, and is left as a switch leaves one: in the
   * same step as the new path, so that nothing of it can be acted on. Then it
   * is opened again, or closed when it is not to be connected to by itself
   * (`#opensByItself`): `done` is null then. Null when none of them was open;
   * `told` when the user had it on screen, with no switch running. `sources`:
   * the file each context came from before.
   */
  #leaveMoved(
    moved: readonly string[],
    sources: ReadonlyMap<string, string | null>,
  ): { name: string; told: boolean; done: Promise<void> | null } | null {
    const active = app.activeCluster;
    const connecting = app.connecting;
    const origin = this.#origin;
    if (origin !== null && origin.cluster !== null && moved.includes(origin.cluster)) origin.moved = true;
    const activeMoved = active !== null && moved.includes(active);
    if (activeMoved) {
      mutations.cancelDrafts();
      void resources.stopWatching();
      resources.clear();
      if (origin !== null) origin.cleared = true;
      this.connectionState = "unknown";
      this.unreachableReason = null;
      if (clusterSettings.pendingUnlock?.name === active) clusterSettings.cancelPendingUnlock();
    }
    if (connecting !== null) {
      // The switch goes on, from the start if its target is another server.
      if (!moved.includes(connecting)) return null;
      if (this.#opensByItself(connecting, sources.get(connecting))) {
        return { name: connecting, told: false, done: this.#switchTo(connecting, true) };
      }
      this.#close();
      return { name: connecting, told: true, done: null };
    }
    if (!activeMoved) return null;
    if (!this.#opensByItself(active, sources.get(active))) {
      this.#close();
      return { name: active, told: true, done: null };
    }
    this.#open(active);
    // Ends a retry or a Cancel's return still running for the old server.
    this.#switchEpoch++;
    app.resetForClusterSwitch(this.contextNamespace(active), MOVED);
    this.#stopSessions();
    return { name: active, told: true, done: this.retry() };
  }

  /** `name` is the active cluster from now on, and one that was opened. */
  #open(name: string): void {
    app.activeCluster = name;
    const context = this.contexts.find((c) => c.name === name);
    if (context) openedContexts.record(context);
  }

  /**
   * The one rule for a connection the user did not ask for: at the start, or
   * when a reload takes the active context away or makes it another. Connecting
   * runs the exec plugin of the context's file and sends its credentials, and
   * any file found in ~/.kube is merged by itself. So only a context that was
   * opened before, from the same file on the same server, or one of a file the
   * user chose: KUBECONFIG, the list in Preferences, ~/.kube/config. Any other
   * waits for the user to open it.
   *
   * `openFrom`: the file the cluster open now came from. That file may give it
   * another server, as it may give it another exec command: it is trusted.
   */
  #opensByItself(name: string, openFrom?: string | null): boolean {
    const context = this.contexts.find((c) => c.name === name);
    if (context === undefined) return false;
    const source = context.source ?? null;
    if (openedContexts.has(context) || source === openFrom) return true;
    // Default resolution lists ~/.kube/config first, whether it exists or not.
    return app.kubeconfigOrigin !== "default" || (source !== null && source === app.kubeconfigSources[0]?.path);
  }

  /**
   * The context to connect to when the user has picked none: the kubeconfig's
   * current one, else the first that was opened before. Null when that takes
   * the user (`#opensByItself`).
   */
  firstContext(): string | null {
    const current = this.contexts.find((c) => c.is_active)?.name;
    if (current !== undefined && this.#opensByItself(current)) return current;
    return this.contexts.find((c) => openedContexts.has(c))?.name ?? null;
  }

  #sourceOf(name: string | null): string | null {
    return this.contexts.find((c) => c.name === name)?.source ?? null;
  }

  /**
   * No cluster is open from now on: the one that was is left as a switch leaves
   * one, whatever switch or return runs ends here, and All Clusters shows.
   */
  #close(): void {
    this.#switchEpoch++;
    this.#origin = null;
    app.connecting = null;
    mutations.cancelDrafts();
    if (clusterSettings.pendingUnlock?.name === app.activeCluster) clusterSettings.cancelPendingUnlock();
    app.activeCluster = null;
    this.connectionState = "unknown";
    this.unreachableReason = null;
    this.#stopSessions();
    void resources.stopWatching();
    resources.stopAutoRefresh();
    resources.clear();
    app.namespaceMenuOpen = false;
    app.resetForClusterSwitch(null, MOVED);
    if (this.contexts.length > 0) app.navigate("dashboard");
  }

  /** Why a cluster was closed, and what to do: its context is another file's now. */
  #tellClosed(name: string): void {
    toasts.push(
      `${name} now comes from another kubeconfig file, ${this.#sourceOf(name)}. It was closed, with its port forwards and logs: open it to use it.`,
      "warn",
    );
  }

  /** Forward and log sessions target pods of the cluster left. */
  #stopSessions(): void {
    void portforward.stopAll();
    void logPanel.closeAll();
  }

  async stopKubeconfigWatch(): Promise<void> {
    if (this.#kubeconfigWatchId) {
      const id = this.#kubeconfigWatchId;
      this.#kubeconfigWatchId = null;
      await unwatchKubeconfig(id).catch(() => undefined);
    }
  }

  async #restartKubeconfigWatch(): Promise<void> {
    // The backend keeps a single kubeconfig watch: a new call replaces the old
    // one. It resolves what to watch from the list as kubeconfig_sources does.
    try {
      this.#kubeconfigWatchId = await watchKubeconfig(settings.kubeconfigPaths.value);
    } catch {
      // Watching is best-effort (no home directory, no directory it may watch).
      // Do not leave the previous watch running on stale paths.
      await this.stopKubeconfigWatch();
    }
  }

  /** No kubeconfig loaded: no contexts, and why, from where (#740). */
  #showLoadFailure(failure: KubeconfigLoadError): void {
    // A custom list leaves no path: the onboarding and Preferences show the list itself.
    app.kubeconfigPath = failure.origin === "custom" ? "" : failure.spec;
    app.kubeconfigSources = [];
    app.kubeconfigOrigin = failure.origin;
    this.contexts = [];
    this.error = failure.message;
    this.errorKind = failure.kind;
    this.loaded = true;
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
    // A switch started from here on takes what the return puts back as its
    // origin, with whatever the user changes while the lists reload.
    this.#origin = null;
    // A cluster a kubeconfig change removed is no cluster to go back to.
    const from = this.contexts.some((c) => c.name === origin.cluster) ? origin.cluster : null;
    if (from === null) {
      await this.#stayCancelled(origin);
      return;
    }
    if (origin.moved && !this.#opensByItself(from, origin.source)) {
      // The kubeconfig keeps the context the switch wrote: `from` is not opened.
      this.#close();
      this.#tellClosed(from);
      return;
    }
    // Drops what the target loaded and the loads still running for it.
    if (origin.cleared) resources.clear();
    if (app.activeCluster !== from) {
      this.#open(from);
      this.contexts = this.contexts.map((c) => ({ ...c, is_active: c.name === from }));
      // Its state as it was, until its reload says otherwise (#712).
      this.connectionState = origin.moved ? "unknown" : origin.state;
      this.unreachableReason = origin.moved ? null : origin.reason;
    }
    // Its kinds are known already, unless a reload forgot them with its old server.
    void dynamic.discover(from);
    if (origin.moved) {
      // Another server by the same name: only the view is still the user's.
      if (origin.reset) app.view = origin.session.view;
      app.resetForClusterSwitch(this.contextNamespace(from), MOVED);
      this.#stopSessions();
    } else if (origin.reset) {
      app.restoreClusterSession(origin.session);
    }
    // The kubeconfig names `from` again, once the target's write has landed.
    const written =
      origin.written !== null && origin.written !== from
        ? this.#writeContext(from).catch((e: unknown) => {
            if (epoch === this.#switchEpoch) toasts.push(`Failed to switch context back to ${from}: ${errorMessage(e)}`, "err");
          })
        : Promise.resolve();
    // As retry() does, without waiting for the context write.
    const ok = await resources.load();
    if (epoch === this.#switchEpoch && app.activeCluster === from) {
      this.connectionState = ok ? "connected" : "unreachable";
      this.unreachableReason = ok ? null : resources.error;
      if (ok) {
        await resources.startWatching();
        if (epoch === this.#switchEpoch) {
          resources.applyRefreshInterval();
          // What was found on its old server was forgotten.
          if (origin.moved) void integrations.detect(from);
        }
      }
    }
    await written;
  }

  /**
   * A Cancel with no cluster to go back to (first connect, or the cluster left
   * is gone from the kubeconfig): the app stays on the cluster the switch made
   * active, or goes to the one it wrote to the kubeconfig, on the unreachable
   * screen with Retry. With neither, no cluster is open.
   */
  async #stayCancelled(origin: SwitchOrigin): Promise<void> {
    const stay = app.activeCluster !== origin.cluster ? app.activeCluster : origin.written;
    // The cluster left is gone: nothing of it goes on. On a first connect there was none.
    if (origin.cluster !== null) this.#stopSessions();
    if (stay === null) {
      if (origin.cluster !== null) this.#close();
      return;
    }
    if (app.activeCluster !== stay) {
      this.#open(stay);
      void dynamic.discover(stay);
      app.resetForClusterSwitch(this.contextNamespace(stay));
      this.contexts = this.contexts.map((c) => ({ ...c, is_active: c.name === stay }));
    }
    resources.stopAutoRefresh();
    this.connectionState = "unreachable";
    this.unreachableReason = CONNECTION_CANCELLED;
    await resources.stopWatching();
  }

  /** The namespace the kubeconfig gives the context; "default" when it gives none, as kubectl does. */
  contextNamespace(name: string): string {
    return this.contexts.find((c) => c.name === name)?.namespace || "default";
  }

  /** The app's first connect: the kubeconfig's current context, already in use. */
  async connectFirst(name: string): Promise<void> {
    this.#open(name);
    app.openNamespaces(this.contextNamespace(name));
    await this.retry();
  }

  /** Re-probe the active cluster (Retry on the unreachable screen). */
  async retry(): Promise<void> {
    // Fresh discovery first: the loads below wait for it.
    if (app.activeCluster) void dynamic.discover(app.activeCluster, true);
    const epoch = this.#switchEpoch;
    const ok = await resources.load();
    // A switch started meanwhile: the state and the watches are its own.
    if (epoch !== this.#switchEpoch) return;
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
