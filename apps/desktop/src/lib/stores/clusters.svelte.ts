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
  type ExpectedCluster,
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
import { drains } from "./drains.svelte";
import { dynamic } from "./dynamic.svelte";
import { logPanel } from "./logPanel.svelte";
import { mutations } from "./mutations.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { openedContexts, sameContext } from "./opened-contexts.svelte";
import { portforward } from "./portforward.svelte";
import { LOAD_STALL_MS, resources } from "./resources.svelte";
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

/** A part of a context that comes from a file the user neither chose nor opened it from. */
interface Untrusted {
  part: "context" | "credentials" | "server";
  file: string | null;
}

function fromFile({ part, file }: Untrusted): string {
  return `${part === "context" ? "comes" : `takes its ${part}`} from another kubeconfig file, ${file}`;
}

/** How the cluster on screen is reset when nobody asked for a switch: a kubeconfig reload made it another. */
const MOVED = { keepView: true, memoryFollows: false };

/** The unreachable screen's reason after a Cancel with no cluster to go back to (#693). */
const CONNECTION_CANCELLED = "Connection cancelled";

/** What the load of a connect says of the cluster; `reason` when it did not answer. */
type Answer = { ok: true } | { ok: false; reason: string | null };

/** The unreachable screen's reason when a connect stopped waiting (#796). */
const NO_ANSWER_REASON = `No answer after ${LOAD_STALL_MS / 1000} seconds. If a sign-in is open, finish it: the cluster connects by itself.`;
const NO_ANSWER: Answer = { ok: false, reason: NO_ANSWER_REASON };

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
  /** What `cluster` was then: its server and the files it came from. */
  context: ContextInfo | null;
  /** Its connection state and reason, shown again at once on a return (#712). */
  state: ConnectionState;
  reason: string | null;
  /** Its timed refresh was on: the switch stops it, the return starts it again (#796). */
  autoRefresh: boolean;
}

/** One read of the kubeconfig. */
interface KubeconfigRead {
  found: KubeconfigSources;
  contexts: ContextInfo[];
}

/** An action the backend refused, as its context means another cluster by now. */
interface Refused {
  context: string;
  /** The refusal's words, which the action's own toast ends with. */
  message: string;
}

/** What a refused action made the app read. */
interface CaughtUp {
  at: number;
  read: string;
  /** The load it started, if it did. */
  loaded: Promise<void> | null;
}

/**
 * How late the watch can tell of an edit that a refused action has found: it
 * waits half a second for the writer, and longer while it goes on.
 */
const WATCH_LATE_MS = 5_000;

/** Two reads are alike when this is: all but which context is current, which the app writes too. */
const meaningOf = ({ found, contexts }: KubeconfigRead): string =>
  JSON.stringify([found.spec, contexts.map((c) => ({ ...c, is_active: null }))]);

class ClustersStore {
  #contexts = $state<ContextInfo[]>([]);
  get contexts(): ContextInfo[] {
    return this.#contexts;
  }
  /** What each context means changes in the same step: it goes with every action from now on. */
  set contexts(contexts: ContextInfo[]) {
    this.#contexts = contexts;
    app.contextsRead(contexts);
  }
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
  /** What every context seen this session was last, vanished ones included. */
  #known: ReadonlyMap<string, ContextInfo> = new Map();
  /** The last context write sent, settled or not: each write waits for the one before. */
  #contextWrites: Promise<unknown> = Promise.resolve();
  /** The last time a load ended "unreachable" (`#answered`), another promise each time. */
  #recovery: Promise<void> | null = null;

  constructor() {
    resources.onAnswer = () => this.#answered();
    resources.onNoAnswer = () => {
      // The wait had ended before the load did: what it says now is the cause.
      if (this.unreachableReason === NO_ANSWER_REASON && app.connecting === null) this.unreachableReason = resources.error;
    };
  }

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
          context: this.#contextOf(app.activeCluster),
          state: this.connectionState,
          reason: this.unreachableReason,
          autoRefresh: resources.autoRefresh,
        };
    this.#origin = origin;
    let landed = false;
    app.connecting = name;
    // A scale still held in the debounce was made on the cluster being left:
    // drop it at the click, before any await lets its timer fire (#682).
    mutations.cancelDrafts();
    resources.dropUntoldFallback();
    // The refresh of the cluster left: it would overtake the target's first load.
    resources.stopAutoRefresh();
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
        this.#unreachable(health.error);
        return;
      }

      const answer = await this.#load(epoch);
      if (answer === null) return;
      if (!answer.ok) return this.#unreachable(answer.reason);
      // Integrations are looked for once per connect, in the background (#527).
      await this.#connected(epoch);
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
   *
   * `refused`: the action just refused, because the file already said another
   * cluster for its context. What was open for it goes with the old data, so
   * the message says that nothing was done: in the action's own toast when it
   * has one.
   */
  async reloadKubeconfig(reason: "startup" | "preferences" | "file-change", refused?: Refused): Promise<boolean> {
    const customPaths = settings.kubeconfigPaths.value;
    const seq = ++this.#reloadSeq;
    let read: KubeconfigRead;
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
    const before = this.contexts;
    const moved = this.#takeOver(read.found, read.contexts);
    // The watch tells of the edit a refused action has already brought here.
    const told = refused === undefined && reason === "file-change" ? this.#tellsAgain(read) : null;
    const reopening = this.#leaveMoved(moved, before);
    if (refused !== undefined) {
      this.#caughtUp = { at: Date.now(), read: meaningOf(read), loaded: reopening?.done ?? null };
    }
    // After a reload of the window: the drains the backend still runs (#664 §5.4),
    // each compared with what its context means now.
    if (this.contexts.length > 0) void drains.reattach();

    // The labels of the contexts now loaded (#662); a vanished one drops out.
    await clusterSettings.load(this.contexts.map((c) => c.name));
    // A file change keeps the list, so its watch stays as it is.
    if (reason !== "file-change") await this.#restartKubeconfigWatch();
    if (reopening !== null && "why" in reopening) {
      this.#tellReload(reopening.why, reopening.why, refused);
    } else if (reopening?.told) {
      const what = "its data was loaded again, its port forwards and logs were stopped";
      const after = `I${what.slice(1)}`;
      this.#tellReload(`${reopening.name} changed in the kubeconfig: ${what}`, after, refused);
    } else if (refused !== undefined && this.#contextOf(refused.context) === null) {
      this.#tellReload(`${refused.context} is no longer in the kubeconfig`, null, refused);
    } else if (reason === "file-change" && told === null && refused === undefined) {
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
    } else if (activeSurvives && reason === "file-change") {
      if (told !== null) {
        // What the edit brought is loaded, or still being loaded. The credentials
        // may have been written just after the server, which no read here shows:
        // only a cluster that answered everything had them.
        await told.loaded;
        if (seq !== this.#reloaded || this.#allAnswered()) return true;
      }
      // A switch in flight will load the resources itself.
      if (app.connecting === null) await this.retry();
    }
    return true;
  }

  #catchingUp = false;
  /** What a refused action made the app read, and when, until the watch tells of the same edit. */
  #caughtUp: CaughtUp | null = null;

  /**
   * What a refused action has just brought, when `read` is the same: once, and
   * only for as long as the watch can be late.
   */
  #tellsAgain(read: KubeconfigRead): CaughtUp | null {
    const last = this.#caughtUp;
    this.#caughtUp = null;
    return last !== null && Date.now() - last.at < WATCH_LATE_MS && last.read === meaningOf(read) ? last : null;
  }

  /** The active cluster is connected and none of its lists failed. */
  #allAnswered(): boolean {
    const lists = ["pods", "deployments", "events"] as const;
    return (
      this.connectionState === "connected" &&
      lists.every((list) => resources.listError(list) === null && resources.listMissing(list).length === 0) &&
      resources.extraError === null &&
      Object.keys(dynamic.errors).length === 0
    );
  }

  /**
   * Say what a reload did. After a refused action its own toast, when it is
   * still there, goes on with `after` (null: it has said everything); an action
   * that told its refusal somewhere else gets one that says so.
   */
  #tellReload(what: string, after: string | null, refused: Refused | undefined): void {
    if (refused === undefined) {
      toasts.push(what, "warn");
      return;
    }
    const own = toasts.items.findLast((t) => t.message.endsWith(refused.message));
    if (own === undefined) toasts.push(`Your last action was not done. ${what}`, "warn");
    else if (after !== null) toasts.replace(own.id, `${own.message} ${after}`, own.tone);
  }

  /**
   * The backend refused an action on `context`, taken when it meant
   * `expected`: the kubeconfig says another cluster, and the watch has not told
   * yet. Read it now, unless a reload has taken it over since. `message` is the
   * refusal's.
   */
  async refusedOn(context: string, expected: ExpectedCluster | null, message: string): Promise<void> {
    const now = this.#contextOf(context);
    if (this.#catchingUp || now === null || expected === null) return;
    if (!sameContext({ name: context, ...expected }, now)) return;
    this.#catchingUp = true;
    try {
      await this.reloadKubeconfig("file-change", { context, message });
    } finally {
      this.#catchingUp = false;
    }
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
   * that mean another server or other files than they last did; what the session
   * learned of those is forgotten with it.
   */
  #takeOver(found: KubeconfigSources, contexts: ContextInfo[]): string[] {
    const byName = (list: readonly ContextInfo[]) => list.map((c) => [c.name, c] as const);
    const before = new Map([...this.#known, ...byName(this.contexts)]);
    const moved = contexts.filter((c) => !sameContext(before.get(c.name) ?? c, c)).map((c) => c.name);
    this.#known = new Map([...before, ...byName(contexts)]);

    app.kubeconfigPath = found.spec;
    app.kubeconfigSources = found.sources;
    app.kubeconfigOrigin = found.origin;
    app.kubeconfigPrimary = found.primary ?? null;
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
   * is opened again, or left when it is not to be connected to by itself
   * (`#untrusted`): `why` is to be told then, and `done` is the return to the
   * cluster a switch started from, null when none is open. Null when none of
   * them was open; `told` when the user had it on screen, with no switch
   * running. `before`: the contexts as they were.
   */
  #leaveMoved(
    moved: readonly string[],
    before: readonly ContextInfo[],
  ): { name: string; told: boolean; done: Promise<void> } | { why: string; done: Promise<void> | null } | null {
    const untrusted = (name: string) => this.#untrusted(name, before.find((c) => c.name === name));
    const active = app.activeCluster;
    const connecting = app.connecting;
    const origin = this.#origin;
    if (origin !== null && origin.cluster !== null && moved.includes(origin.cluster)) origin.moved = true;
    const activeMoved = active !== null && moved.includes(active);
    // Asked for the server its context had: also when that is not the active one.
    const unlocking = clusterSettings.pendingUnlock;
    if (unlocking && moved.includes(unlocking.name)) clusterSettings.cancelPendingUnlock();
    if (activeMoved) {
      mutations.cancelDrafts();
      void resources.stopWatching();
      // The new server was never connected (#796).
      resources.stopAutoRefresh();
      resources.clear();
      this.connectionState = "unknown";
      this.unreachableReason = null;
    }
    if (connecting !== null) {
      // The switch goes on, from the start if its target is another server.
      const why = moved.includes(connecting) ? untrusted(connecting) : null;
      if (why !== null) return this.#endSwitch(connecting, why);
      if (activeMoved && active !== connecting && untrusted(active) !== null) {
        // Still the active one until the target is: not to be asked anything
        // meanwhile. What a Cancel says of it is `#returnTo`'s.
        this.#leave();
      }
      return moved.includes(connecting) ? { name: connecting, told: false, done: this.#switchTo(connecting, true) } : null;
    }
    if (!activeMoved) return null;
    const why = untrusted(active);
    if (why !== null) return this.#closeFor(active, why);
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
   * runs the exec plugin of the context's user and sends its credentials to its
   * cluster, any file found in ~/.kube is merged by itself, and a context takes
   * from the other files what its own does not define. So only a context that
   * was opened before, on the same server and with the same files, or one whose
   * files are all the user's choice: KUBECONFIG, the list in Preferences,
   * ~/.kube/config. Any other waits for the user to open it.
   *
   * `open`: the same context as it was opened, when it still is. The files it
   * came from may give it another server, as they may give it another exec
   * command: they are trusted for what they supplied.
   *
   * Null when it may connect, else what stands against it.
   */
  #untrusted(name: string, open?: ContextInfo | null): Untrusted | null {
    const context = this.#contextOf(name);
    if (context === null || openedContexts.has(context) || app.kubeconfigOrigin !== "default") return null;
    const parts = [
      { part: "context", file: context.source, was: open?.source, defined: true },
      // Defined by no file: nothing runs, nothing is sent.
      { part: "credentials", file: context.user_source, was: open?.user_source, defined: context.user_source != null },
      { part: "server", file: context.cluster_source, was: open?.cluster_source, defined: context.cluster_source != null },
    ] as const;
    const against = parts.find(
      ({ file, was, defined }) => defined && (file == null || (file !== app.kubeconfigPrimary && file !== was)),
    );
    return against ? { part: against.part, file: against.file ?? null } : null;
  }

  /**
   * The context to connect to when the user has picked none: the kubeconfig's
   * current one, else the first that was opened before. Null when that takes
   * the user (`#untrusted`).
   */
  firstContext(): string | null {
    const current = this.contexts.find((c) => c.is_active)?.name;
    if (current !== undefined && this.#untrusted(current) === null) return current;
    return this.contexts.find((c) => openedContexts.has(c))?.name ?? null;
  }

  #contextOf(name: string | null): ContextInfo | null {
    return this.contexts.find((c) => c.name === name) ?? null;
  }

  /** No cluster is active from now on: the one that was is left as a switch leaves one. */
  #leave(): void {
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
  }

  /** No cluster is open: whatever switch or return runs ends here too, and All Clusters shows. */
  #close(): void {
    this.#switchEpoch++;
    this.#origin = null;
    app.connecting = null;
    this.#leave();
    if (this.contexts.length > 0) app.navigate("dashboard");
  }

  /** Closes because `name` is not to be connected to by itself; `why` says which file stands against it. */
  #closeFor(name: string, against: Untrusted): { why: string; done: null } {
    this.#close();
    const why = `${name} now ${fromFile(against)}. It was closed, with its port forwards and logs: open it to use it.`;
    return { why, done: null };
  }

  /**
   * The switch to `name` ends because it is not to be connected to by itself:
   * back on the cluster left, as a Cancel does, unless that is another one now
   * or gone. No cluster is open then.
   */
  #endSwitch(name: string, against: Untrusted): { why: string; done: Promise<void> | null } {
    const origin = this.#origin;
    const left = origin?.cluster ?? null;
    // Gone back to before the switch away from it had ended: it was open.
    if (left === name) return this.#closeFor(name, against);
    const why = `${name} was not opened: it now ${fromFile(against)}. Open it to use it.`;
    if (origin !== null && !origin.moved && this.#contextOf(left) !== null) return { why, done: this.cancelSwitch() };
    this.#close();
    return { why: left === null ? why : `${why} ${left} was closed, with its port forwards and logs.`, done: null };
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
    const against = origin.moved ? this.#untrusted(from, origin.context) : null;
    if (against !== null) {
      // The kubeconfig keeps the context the switch wrote: `from` is not opened.
      toasts.push(this.#closeFor(from, against).why, "warn");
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
    const recovery = this.#recovery;
    // What the switch stopped. Not for another server: it was never connected.
    if (origin.autoRefresh && !origin.moved) resources.startAutoRefresh();
    const answer = await this.#load(epoch);
    if (this.#recovery !== recovery) {
      // Its state was "unreachable", and this load's answer has ended it.
      await this.#recovery;
    } else if (answer !== null && app.activeCluster === from) {
      // What was found on its old server was forgotten.
      if (answer.ok) await this.#connected(epoch, origin.moved);
      else this.#unreachable(answer.reason);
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
    // The lists the switch asked for would end the state below when they arrive (#796).
    resources.clear();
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
    const recovery = this.#recovery;
    const answer = await this.#load(epoch);
    // A switch started meanwhile: the state and the watches are its own.
    if (answer === null) return;
    // This load, or another one meanwhile, has ended "unreachable" already.
    if (this.#recovery !== recovery) return void (await this.#recovery);
    if (answer.ok) return this.#connected(epoch);
    this.#unreachable(answer.reason);
  }

  /** The active cluster did not answer. The timed refresh goes on if it was on, and is not started here (#796). */
  #unreachable(reason: string | null): void {
    this.connectionState = "unreachable";
    this.unreachableReason = reason;
  }

  /**
   * Load the lists and say whether the cluster answered. A load that was
   * overtaken does not know: the one that overtook it says so, and with none
   * (other namespaces are shown, and nobody asked for them) another is made.
   * All of it takes LOAD_STALL_MS at most, however many loads that is: a request
   * may never end. An answer that comes later still counts (`#answered`).
   * Null once `epoch` is over: what is on screen is somebody else's then.
   */
  async #load(epoch: number): Promise<Answer | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => (timer = setTimeout(() => resolve("expired"), LOAD_STALL_MS)));
    try {
      let load = resources.load();
      for (;;) {
        const answered = await Promise.race([load, expired]);
        if (epoch !== this.#switchEpoch) return null;
        if (answered === "expired") return NO_ANSWER;
        if (answered !== null) return answered ? { ok: true } : { ok: false, reason: resources.error };
        const later = resources.latestLoad;
        load = later !== null && later !== load ? later : resources.load();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A load of the cluster on screen was answered (#796). Shown as unreachable,
   * it no longer is, whoever asked: a namespace choice, the timed refresh, a
   * Retry. While a switch runs the state is the switch's to say.
   */
  #answered(): void {
    if (this.connectionState !== "unreachable" || app.connecting !== null || app.activeCluster === null) return;
    // Its kinds, if it never told them; a Retry has asked already.
    void dynamic.discover(app.activeCluster);
    this.#recovery = this.#connected(this.#switchEpoch);
  }

  /** The active cluster answered: connected, watched and refreshed; `detect`: its integrations are looked for. */
  async #connected(epoch: number, detect = true): Promise<void> {
    this.connectionState = "connected";
    this.unreachableReason = null;
    await resources.startWatching();
    if (epoch !== this.#switchEpoch) return;
    resources.startAutoRefresh();
    if (detect && app.activeCluster) void integrations.detect(app.activeCluster);
  }
}

export const clusters = new ClustersStore();
