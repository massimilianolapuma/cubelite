/**
 * Resources for the active cluster: pods / namespaces / deployments.
 * List + watch (backend supports only these three kinds today), derived
 * counts, and auto-refresh per settings.refreshInterval.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { untrack } from "svelte";
import {
  clusterCapacity,
  listConfigMaps,
  listCronJobs,
  listDeployments,
  listEvents,
  listHelmReleases,
  listIngresses,
  listJobs,
  listNamespaces,
  listNodes,
  listPods,
  listPodMetrics,
  listPvcs,
  listSecrets,
  listServices,
  listStatefulSets,
  unwatchResources,
  watchResources,
  type ConfigMapInfo,
  type CronJobInfo,
  type DeploymentInfo,
  type EventInfo,
  type HelmReleaseInfo,
  type IngressInfo,
  type JobInfo,
  type NamespaceInfo,
  type NodeCapacityInfo,
  type NodeInfo,
  type PodInfo,
  type PodMetricsInfo,
  type PvcInfo,
  type SecretInfo,
  type StatefulSetInfo,
  type ServiceInfo,
} from "#lib/tauri.ts";
import { errorMessage } from "#lib/errors.ts";
import { NEEDS_NAMESPACE_LIST } from "#lib/list-state.ts";
import { backendNamespace, type NamespaceSelection } from "#lib/namespace-scope.ts";
import { fallbackText, isNamespaceName } from "#lib/namespaces.ts";
import { isForbiddenError, isRefusal } from "#lib/overview-summary.ts";
import { isKindView } from "#lib/resource-kinds.ts";
import { needsAttention } from "#lib/status.ts";
import { app } from "./app.svelte";
import { onScreen } from "./cluster-ref";
import { dynamic } from "./dynamic.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { settings } from "./settings.svelte";
import { toasts } from "./toasts.svelte";

/** Quiet time after a watch event before the lists reload. */
const RELOAD_DEBOUNCE_MS = 300;
/**
 * Longest a watch event waits for its reload: events closer than the debounce
 * would otherwise push it away for as long as they keep coming (#765).
 */
const RELOAD_MAX_WAIT_MS = 1000;
/**
 * A watch reload running longer than this is taken for stalled, and the next
 * one due runs without waiting for it: the normal client waits minutes on a
 * request that hangs, and the lists would stay as they are all that time.
 */
const RELOAD_STALL_MS = 10_000;

/** Resource kinds loaded on demand when their view is opened. */
export type ExtraKind =
  | "services"
  | "ingresses"
  | "configmaps"
  | "secrets"
  | "helm"
  | "statefulsets"
  | "jobs"
  | "cronjobs"
  | "pvcs"
  | "nodes";

const EXTRA_KINDS: readonly ExtraKind[] = [
  "services",
  "ingresses",
  "configmaps",
  "secrets",
  "helm",
  "statefulsets",
  "jobs",
  "cronjobs",
  "pvcs",
  "nodes",
];

/** Kinds the Overview resource grid summarizes (plus the node inventory). */
export const OVERVIEW_KINDS: readonly ExtraKind[] = [
  "services",
  "ingresses",
  "configmaps",
  "secrets",
  "helm",
  "nodes",
];

export function isExtraKind(v: unknown): v is ExtraKind {
  return typeof v === "string" && (EXTRA_KINDS as readonly string[]).includes(v);
}

function countByNamespace(pods: PodInfo[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const p of pods) counts[p.namespace] = (counts[p.namespace] ?? 0) + 1;
  return counts;
}

/** Ask a namespaced command for a selection: one it cannot take is a failed answer, as any other. */
async function askFor<T>(namespaces: NamespaceSelection, ask: (ns: string | undefined) => Promise<T>): Promise<T> {
  return ask(backendNamespace(namespaces));
}

/** What a load was asked for is still what is shown: an answer for anything else is dropped (#704). */
function stillShown(cluster: string, key: string): boolean {
  return cluster === app.activeCluster && key === app.namespaceKey;
}

/** The lists `load()` fills. */
export type MainList = "pods" | "deployments" | "events";

/** What became of a `loadKind()`: its list stored, its read failed, or its answer dropped for what is shown now. */
export type KindLoad = "loaded" | "failed" | "superseded";

class ResourcesStore {
  pods = $state<PodInfo[]>([]);
  namespaces = $state<NamespaceInfo[]>([]);
  deployments = $state<DeploymentInfo[]>([]);
  events = $state<EventInfo[]>([]);
  services = $state<ServiceInfo[]>([]);
  ingresses = $state<IngressInfo[]>([]);
  configmaps = $state<ConfigMapInfo[]>([]);
  secrets = $state<SecretInfo[]>([]);
  helmReleases = $state<HelmReleaseInfo[]>([]);
  statefulsets = $state<StatefulSetInfo[]>([]);
  jobs = $state<JobInfo[]>([]);
  cronjobs = $state<CronJobInfo[]>([]);
  pvcs = $state<PvcInfo[]>([]);
  nodeInventory = $state<NodeInfo[]>([]);
  /** ns/name → usage; null until metrics-server answers, {} when it 404s. */
  podMetrics = $state<Record<string, PodMetricsInfo>>({});
  nodes = $state<NodeCapacityInfo[]>([]);
  /**
   * false when metrics-server is unavailable in the active cluster: both the
   * pod metrics and the node capacity answered (node figures need both).
   */
  metricsAvailable = $state(false);
  /**
   * true when metrics-server answered for pods, even if node capacity was
   * refused (a user who may not list nodes still has pod usage).
   */
  podMetricsAvailable = $state(false);
  /** metrics-server has answered or failed once for the active cluster. */
  metricsKnown = $state(false);
  loading = $state(false);
  /** The cluster refuses to list its namespaces to this user (#764): the menu lets them type one. */
  namespacesForbidden = $state(false);
  /** Why the cluster did not answer the last `load()`; kept until it does. A refusal (403) is an answer. */
  error = $state<string | null>(null);
  extraLoading = $state(false);
  extraError = $state<string | null>(null);
  /** The kind `extraError` belongs to, and the key of the namespaces it was loaded for. */
  #extraErrorKind = $state<ExtraKind | null>(null);
  #extraErrorFor = $state<string | null>(null);
  /**
   * What failed in the last `load()`, per list, and the key of the
   * namespaces it ran for. One list failing is not the others' failure: RBAC can allow
   * pods and refuse deployments.
   */
  #listErrors = $state<{ key: string | null } & Record<MainList, string | null>>({
    key: null,
    pods: null,
    deployments: null,
    events: null,
  });
  /**
   * Key of the namespaces pods, deployments and events were last loaded for;
   * undefined until the first load of the active cluster.
   */
  #mainLoadedFor = $state<string | undefined>(undefined);

  /**
   * Key of the namespaces each on-demand kind was last loaded for.
   * A kind missing here has not been loaded for the active cluster yet.
   */
  loadedKinds = $state<Partial<Record<ExtraKind, string>>>({});
  /** On-demand kinds the last load was denied by RBAC (HTTP 403). */
  forbiddenKinds = $state<ReadonlySet<ExtraKind>>(new Set());
  /** Pods per namespace from the last all-namespaces load (drives the ns menu). */
  #allNsPodCounts = $state<Record<string, number> | null>(null);

  #loadSeq = 0;
  #extraSeq = 0;
  #overviewSeq = 0;
  #watchIds: string[] = [];
  #unlisteners: UnlistenFn[] = [];
  /** Bumped by stopWatching(): a start it overtook drops what it opens (#693). */
  #watchGen = 0;
  /** The lists are watched, or their watches are starting. */
  #watching = false;
  #fallbackToast: number | null = null;
  #reloadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ends the wait the first event of a burst started, however many follow. */
  #reloadDeadline: ReturnType<typeof setTimeout> | null = null;
  /**
   * The token of the watch reload that holds back the next one (#765), null
   * for none. A reload done, stalled or dropped by stopWatching() gives it up;
   * one that answers after that finds another token here and leaves it alone.
   */
  #reloadRunning: number | null = null;
  #reloadTokens = 0;
  /** Ends the hold of the running reload once RELOAD_STALL_MS has passed. */
  #reloadStall: ReturnType<typeof setTimeout> | null = null;
  /** A reload fell due while one was running: it runs once that one lets go. */
  #reloadQueued = false;
  #refreshTimer: ReturnType<typeof setInterval> | null = null;

  get runningPods(): number {
    return this.pods.filter((p) => p.phase === "Running").length;
  }

  /** Pods that are not ready or restarting hard. */
  get issuePods(): PodInfo[] {
    return this.pods.filter(needsAttention);
  }

  /** Warning-type events (drives the sidebar and top-bar counts and Overview). */
  get warningEvents(): EventInfo[] {
    return this.events.filter((e) => e.event_type === "Warning");
  }

  /**
   * Load pods + namespaces + deployments for the active cluster and
   * namespaces. Late resolutions from older ones are dropped.
   * Returns true when the cluster answered (drives connected/unreachable); a
   * refusal (403) is an answer (#764), told by the list it refused.
   */
  async load(): Promise<boolean> {
    const seq = ++this.#loadSeq;
    const kc = app.kubeconfigPath;
    const cluster = app.activeCluster;
    const selected = app.namespaces;
    const key = app.namespaceKey;
    if (!kc || !cluster) return false;

    this.loading = true;
    try {
      const failure = (r: PromiseSettledResult<unknown>) =>
        r.status === "rejected" ? errorMessage(r.reason) : null;
      // Each list answers for itself: a refusal of one is not the others' failure.
      const [podsR, nsR, eventsR] = await Promise.allSettled([
        askFor(selected, (ns) => listPods(kc, ns, cluster)),
        listNamespaces(kc, cluster),
        askFor(selected, (ns) => listEvents(kc, ns, cluster)),
      ]);
      const deps = await this.#loadDeployments(kc, selected, cluster, nsR);

      // A switch changes the active cluster before it loads its lists: an
      // answer of the old cluster must not land under the new one's name. Nor
      // one of other namespaces: it would fill what counts the rows.
      if (seq !== this.#loadSeq || !stillShown(cluster, key)) return true;
      const refused = (error: string | null) => error !== null && isRefusal(error);
      const podsRefused = refused(failure(podsR));
      // A refused list keeps no rows: they would be another namespace's, or no
      // longer the user's to see, and everything that counts them would show them.
      if (podsR.status === "fulfilled") {
        this.pods = podsR.value;
        if (selected === null) this.#allNsPodCounts = countByNamespace(podsR.value);
      } else if (podsRefused) {
        this.pods = [];
      }
      if (selected === null && (podsRefused || podsR.status === "fulfilled")) {
        namespaceAccess.setAllRefused(cluster, podsRefused);
      }
      if (nsR.status === "fulfilled") {
        this.namespaces = nsR.value;
        this.namespacesForbidden = false;
      } else if (refused(failure(nsR))) {
        this.namespaces = [];
        this.namespacesForbidden = true;
      }
      if (deps.rows) this.deployments = deps.rows;
      else if (refused(deps.error) || deps.error === NEEDS_NAMESPACE_LIST) this.deployments = [];
      if (eventsR.status === "fulfilled") this.events = eventsR.value;
      else if (refused(failure(eventsR))) this.events = [];
      this.#listErrors = { key, pods: failure(podsR), deployments: deps.error, events: failure(eventsR) };
      // Every list now has an answer for `key`: its rows or its error.
      this.#mainLoadedFor = key;
      // Pods and namespaces are what "the cluster answered" means; a refusal
      // of one does not hide that the other got no answer.
      this.error = [failure(podsR), failure(nsR)].find((e) => e !== null && !refused(e)) ?? null;
      if (this.error !== null) return false;
      // The cluster's first answer settles where it opens (#764).
      const opening = app.openingNamespace;
      app.openingNamespace = null;
      // A context may name anything: what cannot be a namespace is not asked for.
      if (opening !== null && isNamespaceName(opening) && selected === null && podsRefused) {
        return await this.#fallBack(cluster, opening);
      }
      void this.#loadMetrics(kc, selected, cluster, () => seq === this.#loadSeq && stillShown(cluster, key));
      // Keep the currently open extra view in sync with refresh/watch cycles.
      if (isExtraKind(app.view)) void this.loadKind(app.view);
      else if (isKindView(app.view)) void dynamic.load(app.view);
      else if (app.view === "overview") void this.loadOverviewExtras();
      return true;
    } finally {
      if (seq === this.#loadSeq) this.loading = false;
    }
  }

  /**
   * The cluster refused the pods of all namespaces at connect and the user has
   * chosen none: show the context's namespace instead, and say so (#764).
   */
  async #fallBack(cluster: string, namespace: string): Promise<boolean> {
    app.namespaces = [namespace];
    app.fellBackTo = namespace;
    const loading = this.load();
    // Watches a connect has already started are on all namespaces: move them.
    if (this.#watching) void this.startWatching();
    const answered = await loading;
    // Not once the user has chosen, or left (a cancelled switch included).
    if (answered && app.fellBackTo === namespace && onScreen({ kubeconfig: app.kubeconfigPath, cluster })) {
      this.#fallbackToast = toasts.push(fallbackText(cluster, namespace, this.listRefused("pods")), "warn");
    }
    return answered;
  }

  /** The toast of a fallback goes when what it says is over: a choice, or a switch. */
  dismissFallbackToast(): void {
    if (this.#fallbackToast !== null) toasts.dismiss(this.#fallbackToast);
    this.#fallbackToast = null;
  }

  /**
   * list_deployments requires a namespace: with "all namespaces" it fans out
   * over them. Some namespaces refusing leaves the rows of the others; every
   * namespace refusing (or no namespace list to fan out over) is a failed
   * list, not an empty one.
   */
  async #loadDeployments(
    kc: string,
    selected: NamespaceSelection,
    cluster: string,
    namespaces: PromiseSettledResult<NamespaceInfo[]>,
  ): Promise<{ rows: DeploymentInfo[] | null; error: string | null }> {
    if (selected !== null) {
      try {
        return { rows: await listDeployments(kc, backendNamespace(selected), cluster), error: null };
      } catch (e) {
        return { rows: null, error: errorMessage(e) };
      }
    }
    if (namespaces.status === "rejected") {
      const error = errorMessage(namespaces.reason);
      return { rows: null, error: isRefusal(error) ? NEEDS_NAMESPACE_LIST : error };
    }
    const settled = await Promise.allSettled(namespaces.value.map((n) => listDeployments(kc, n.name, cluster)));
    const refused = settled.find((r) => r.status === "rejected");
    if (refused && settled.every((r) => r.status === "rejected")) {
      return { rows: null, error: errorMessage(refused.reason) };
    }
    return { rows: settled.flatMap((r) => (r.status === "fulfilled" ? r.value : [])), error: null };
  }

  /** Metrics are best-effort: absence of metrics-server must not fail load(). */
  async #loadMetrics(
    kc: string,
    selected: NamespaceSelection,
    cluster: string,
    current: () => boolean,
  ): Promise<void> {
    // Settled apart: node capacity lists nodes first, and a refusal there
    // must not take the pods' usage with it.
    const [podsR, nodesR] = await Promise.allSettled([
      askFor(selected, (ns) => listPodMetrics(kc, ns, cluster)),
      clusterCapacity(kc, cluster),
    ]);
    if (!current()) return;
    const map: Record<string, PodMetricsInfo> = {};
    if (podsR.status === "fulfilled") {
      for (const m of podsR.value) map[`${m.namespace}/${m.name}`] = m;
    }
    const both = podsR.status === "fulfilled" && nodesR.status === "fulfilled";
    this.podMetrics = map;
    this.nodes = both ? nodesR.value : [];
    this.podMetricsAvailable = podsR.status === "fulfilled";
    this.metricsAvailable = both;
    this.metricsKnown = true;
  }

  metricsFor(namespace: string, name: string): PodMetricsInfo | null {
    return this.podMetrics[`${namespace}/${name}`] ?? null;
  }

  /** Cluster totals from per-node capacity; null without metrics. */
  get capacityTotals(): {
    cpuUsed: number;
    cpuAllocatable: number;
    memUsed: number;
    memAllocatable: number;
  } | null {
    if (!this.metricsAvailable || this.nodes.length === 0) return null;
    return this.nodes.reduce(
      (acc, n) => ({
        cpuUsed: acc.cpuUsed + n.cpu_used_millis,
        cpuAllocatable: acc.cpuAllocatable + n.cpu_allocatable_millis,
        memUsed: acc.memUsed + n.memory_used_bytes,
        memAllocatable: acc.memAllocatable + n.memory_allocatable_bytes,
      }),
      { cpuUsed: 0, cpuAllocatable: 0, memUsed: 0, memAllocatable: 0 },
    );
  }

  /**
   * Pod count per namespace. Live when viewing all namespaces; otherwise the
   * last all-namespaces snapshot, with the selected namespaces kept live.
   */
  get podCountsByNamespace(): Record<string, number> {
    const live = countByNamespace(this.pods);
    const selected = app.namespaces;
    const base = selected === null ? live : this.#allNsPodCounts;
    const counts: Record<string, number> = {};
    // With a full picture, namespaces without pods count as 0.
    if (base) for (const ns of this.namespaces) counts[ns.name] = base[ns.name] ?? 0;
    // Refused is not empty: no number then.
    if (selected !== null && !this.listRefused("pods")) for (const ns of selected) counts[ns] = live[ns] ?? 0;
    return counts;
  }

  /**
   * Pods, deployments and events are loaded for the current cluster and
   * namespaces. False during the first load and after a change of the selection,
   * so a list shows its loading state instead of nothing or other namespaces' rows.
   */
  get mainLoaded(): boolean {
    return this.#mainLoadedFor === app.namespaceKey;
  }

  /**
   * Message of a main list's last failed load, if it failed for the current
   * namespaces. An error of another selection is not shown under this one's
   * names: the list is then loading.
   */
  listError(list: MainList): string | null {
    return this.#listErrors.key === app.namespaceKey ? this.#listErrors[list] : null;
  }

  /**
   * The user may not see this main list, for the current namespaces: the
   * cluster refused it, or the list of namespaces it needs.
   */
  listRefused(list: MainList): boolean {
    const error = this.listError(list);
    return error !== null && (error === NEEDS_NAMESPACE_LIST || isForbiddenError(error));
  }

  /** The app fell back to a namespace (#764) whose pods are refused too: another one is to be chosen. */
  get landedRefused(): boolean {
    return app.fellBackTo !== null && this.listRefused("pods");
  }

  /** An on-demand kind is loaded for the current cluster and namespaces. */
  kindLoaded(kind: ExtraKind): boolean {
    return this.kindCount(kind) !== null;
  }

  /** Message of `kind`'s last failed load, if its last load failed. */
  kindError(kind: ExtraKind): string | null {
    if (this.#extraErrorKind !== kind) return null;
    // Nodes are cluster-scoped; any other kind's error belongs to its namespaces.
    if (kind !== "nodes" && this.#extraErrorFor !== app.namespaceKey) return null;
    return this.extraError;
  }

  /**
   * Item count for an on-demand kind, or null when it has not been loaded
   * for the current cluster + namespaces (the sidebar then shows no number).
   */
  kindCount(kind: ExtraKind): number | null {
    const loadedFor = this.loadedKinds[kind];
    if (loadedFor === undefined) return null;
    // Nodes are cluster-scoped; everything else must match the selection.
    if (kind !== "nodes" && loadedFor !== app.namespaceKey) return null;
    const lists: Record<ExtraKind, unknown[]> = {
      services: this.services,
      ingresses: this.ingresses,
      configmaps: this.configmaps,
      secrets: this.secrets,
      helm: this.helmReleases,
      statefulsets: this.statefulsets,
      jobs: this.jobs,
      cronjobs: this.cronjobs,
      pvcs: this.pvcs,
      nodes: this.nodeInventory,
    };
    return lists[kind].length;
  }

  /**
   * Fetch one on-demand kind and return a commit that stores the result, so
   * callers apply it only if their sequence guard still holds.
   */
  async #fetchKind(
    kind: ExtraKind,
    kc: string,
    selected: NamespaceSelection,
    cluster: string,
  ): Promise<() => void> {
    if (kind === "nodes") {
      const list = await listNodes(kc, cluster);
      return () => (this.nodeInventory = list);
    }
    const ns = backendNamespace(selected);
    switch (kind) {
      case "services": {
        const list = await listServices(kc, ns, cluster);
        return () => (this.services = list);
      }
      case "ingresses": {
        const list = await listIngresses(kc, ns, cluster);
        return () => (this.ingresses = list);
      }
      case "configmaps": {
        const list = await listConfigMaps(kc, ns, cluster);
        return () => (this.configmaps = list);
      }
      case "secrets": {
        const list = await listSecrets(kc, ns, cluster);
        return () => (this.secrets = list);
      }
      case "helm": {
        const list = await listHelmReleases(kc, ns, cluster);
        return () => (this.helmReleases = list);
      }
      case "statefulsets": {
        const list = await listStatefulSets(kc, ns, cluster);
        return () => (this.statefulsets = list);
      }
      case "jobs": {
        const list = await listJobs(kc, ns, cluster);
        return () => (this.jobs = list);
      }
      case "cronjobs": {
        const list = await listCronJobs(kc, ns, cluster);
        return () => (this.cronjobs = list);
      }
      case "pvcs": {
        const list = await listPvcs(kc, ns, cluster);
        return () => (this.pvcs = list);
      }
    }
  }

  /** Record (or clear) an RBAC denial for `kind`. */
  #markForbidden(kind: ExtraKind, forbidden: boolean): void {
    if (this.forbiddenKinds.has(kind) === forbidden) return;
    const others = [...this.forbiddenKinds].filter((k) => k !== kind);
    this.forbiddenKinds = new Set(forbidden ? [...others, kind] : others);
  }

  /**
   * Load one on-demand kind (services/ingresses/configmaps/secrets). Says
   * what became of it: "loaded" when its list was stored, "failed" when the
   * read failed or there is no cluster, "superseded" when a later loadKind
   * started meanwhile, or the cluster or the namespaces changed, and this
   * answer was dropped.
   */
  async loadKind(kind: ExtraKind): Promise<KindLoad> {
    const seq = ++this.#extraSeq;
    const kc = app.kubeconfigPath;
    const cluster = app.activeCluster;
    const selected = app.namespaces;
    const key = app.namespaceKey;
    if (!kc || !cluster) return "failed";
    // Nodes are cluster-scoped: they are the same whatever is selected.
    const current = () =>
      seq === this.#extraSeq && (kind === "nodes" ? cluster === app.activeCluster : stillShown(cluster, key));

    this.extraLoading = true;
    // Another kind's error is not this one's; this kind's stays until it loads.
    // Views call loadKind() from an effect: this read must not subscribe it.
    untrack(() => {
      if (this.#extraErrorKind !== kind) this.extraError = null;
    });
    try {
      const commit = await this.#fetchKind(kind, kc, selected, cluster);
      if (!current()) return "superseded";
      commit();
      this.extraError = null;
      this.loadedKinds = { ...this.loadedKinds, [kind]: key };
      this.#markForbidden(kind, false);
      return "loaded";
    } catch (e) {
      if (!current()) return "superseded";
      this.extraError = errorMessage(e);
      this.#extraErrorKind = kind;
      this.#extraErrorFor = key;
      this.#markForbidden(kind, isForbiddenError(this.extraError));
      return "failed";
    } finally {
      if (seq === this.#extraSeq) this.extraLoading = false;
    }
  }

  /**
   * Overview resource grid (parity v2 §4): load every kind it summarizes in
   * one settled batch. Failures are best-effort; RBAC denials are recorded
   * in `forbiddenKinds` so the card can say so instead of showing zeros.
   */
  async loadOverviewExtras(): Promise<void> {
    const seq = ++this.#overviewSeq;
    const kc = app.kubeconfigPath;
    const cluster = app.activeCluster;
    const selected = app.namespaces;
    const key = app.namespaceKey;
    if (!kc || !cluster) return;

    const results = await Promise.allSettled(
      OVERVIEW_KINDS.map((kind) => this.#fetchKind(kind, kc, selected, cluster)),
    );
    // A batch for a selection the user has left must not replace what a later
    // load of the new one committed (it would mark those kinds not loaded).
    if (seq !== this.#overviewSeq || !stillShown(cluster, key)) return;
    const loaded = { ...this.loadedKinds };
    const denied: ExtraKind[] = [];
    const succeeded: ExtraKind[] = [];
    results.forEach((result, i) => {
      const kind = OVERVIEW_KINDS[i];
      if (result.status === "fulfilled") {
        result.value();
        loaded[kind] = key;
        succeeded.push(kind);
      } else if (isForbiddenError(errorMessage(result.reason))) {
        denied.push(kind);
      }
    });
    this.loadedKinds = loaded;
    this.forbiddenKinds = new Set([
      ...[...this.forbiddenKinds].filter((k) => !succeeded.includes(k)),
      ...denied,
    ]);
  }

  /** Invalidate in-flight loads and clear data (call before switching cluster). */
  clear(): void {
    this.#loadSeq++;
    this.#extraSeq++;
    this.#overviewSeq++;
    this.dismissFallbackToast();
    // A reload due now would fill the lists again with what was just cleared.
    this.#cancelReload();
    this.pods = [];
    this.namespaces = [];
    this.namespacesForbidden = false;
    this.deployments = [];
    this.events = [];
    this.services = [];
    this.ingresses = [];
    this.configmaps = [];
    this.secrets = [];
    this.helmReleases = [];
    this.statefulsets = [];
    this.jobs = [];
    this.cronjobs = [];
    this.pvcs = [];
    this.nodeInventory = [];
    this.loadedKinds = {};
    this.forbiddenKinds = new Set();
    this.#allNsPodCounts = null;
    dynamic.clear();
    this.podMetrics = {};
    this.nodes = [];
    this.metricsAvailable = false;
    this.podMetricsAvailable = false;
    this.metricsKnown = false;
    this.error = null;
    this.loading = false;
    this.extraError = null;
    this.#extraErrorKind = null;
    this.#extraErrorFor = null;
    this.#listErrors = { key: null, pods: null, deployments: null, events: null };
    this.#mainLoadedFor = undefined;
    this.extraLoading = false;
  }

  /**
   * A watch event: reload once events pause for RELOAD_DEBOUNCE_MS, and no
   * later than RELOAD_MAX_WAIT_MS after the first event still waiting.
   */
  #scheduleReload(): void {
    if (this.#reloadTimer) clearTimeout(this.#reloadTimer);
    this.#reloadTimer = setTimeout(() => this.#reloadNow(), RELOAD_DEBOUNCE_MS);
    this.#reloadDeadline ??= setTimeout(() => this.#reloadNow(), RELOAD_MAX_WAIT_MS);
  }

  /** Drop the reload the watch events are waiting for. */
  #cancelReload(): void {
    if (this.#reloadTimer) clearTimeout(this.#reloadTimer);
    if (this.#reloadDeadline) clearTimeout(this.#reloadDeadline);
    this.#reloadTimer = null;
    this.#reloadDeadline = null;
    this.#reloadQueued = false;
  }

  /**
   * Run the watch reload. One still running is not overtaken: load() drops
   * the answer of a call a later one overtook, so reloads due every second
   * while each takes longer would never show anything. The due one runs once
   * the running one is done, or has run for RELOAD_STALL_MS.
   */
  #reloadNow(): void {
    this.#cancelReload();
    if (this.#reloadRunning !== null) {
      this.#reloadQueued = true;
      return;
    }
    const token = ++this.#reloadTokens;
    this.#reloadRunning = token;
    this.#reloadStall = setTimeout(() => this.#releaseReload(token), RELOAD_STALL_MS);
    void this.load().finally(() => this.#releaseReload(token));
  }

  /**
   * The reload `token` is done or stalled: the next one may run. Only the
   * reload that holds the turn gives it up; a later answer of one that
   * already gave it up (stalled, or its watches stopped) changes nothing.
   */
  #releaseReload(token: number): void {
    if (this.#reloadRunning !== token) return;
    this.#endReloadHold();
    if (this.#reloadQueued) this.#reloadNow();
  }

  /** Nothing holds back the next watch reload any more. */
  #endReloadHold(): void {
    if (this.#reloadStall) clearTimeout(this.#reloadStall);
    this.#reloadStall = null;
    this.#reloadRunning = null;
  }

  /** Start backend watches + event listeners for the active cluster and namespaces. */
  async startWatching(): Promise<void> {
    // The generation of this start: read before awaiting, so a start or stop
    // that comes while the old watches stop overtakes this one.
    const stopped = this.stopWatching();
    const gen = this.#watchGen;
    await stopped;
    const kc = app.kubeconfigPath;
    const cluster = app.activeCluster;
    if (!kc || !cluster) return;
    if (gen === this.#watchGen) this.#watching = true;

    const onEvent = (): void => this.#scheduleReload();
    const unlisteners = await Promise.all([
      listen("resource-updated", onEvent),
      listen("resource-deleted", onEvent),
    ]);
    // Stopped (or restarted) meanwhile: what opens now belongs to nobody.
    if (gen !== this.#watchGen) {
      for (const un of unlisteners) un();
      return;
    }
    this.#unlisteners = unlisteners;

    const selected = app.namespaces;
    const results = await Promise.allSettled([
      askFor(selected, (ns) => watchResources(kc, "pod", ns, cluster)),
      askFor(selected, (ns) => watchResources(kc, "deployment", ns, cluster)),
    ]);
    const ids = results
      .filter((r): r is PromiseFulfilledResult<string> => r.status === "fulfilled")
      .map((r) => r.value);
    if (gen !== this.#watchGen) {
      await Promise.allSettled(ids.map((id) => unwatchResources(id)));
      return;
    }
    this.#watchIds = ids;
  }

  /** Tear down watches + listeners (must run before set_context). */
  async stopWatching(): Promise<void> {
    this.#watchGen++;
    this.#watching = false;
    // Their events' reload is not the next cluster's or namespace's (#765).
    this.#cancelReload();
    this.#endReloadHold();
    for (const un of this.#unlisteners) un();
    this.#unlisteners = [];
    const ids = this.#watchIds;
    this.#watchIds = [];
    await Promise.allSettled(ids.map((id) => unwatchResources(id)));
  }

  /** (Re)start the auto-refresh interval from settings; 0 = off. */
  applyRefreshInterval(): void {
    if (this.#refreshTimer) clearInterval(this.#refreshTimer);
    this.#refreshTimer = null;
    const seconds = settings.refreshInterval.value;
    if (seconds > 0) {
      this.#refreshTimer = setInterval(() => void this.load(), seconds * 1000);
    }
  }

  stopAutoRefresh(): void {
    if (this.#refreshTimer) clearInterval(this.#refreshTimer);
    this.#refreshTimer = null;
  }
}

export const resources = new ResourcesStore();
