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
  type NamespaceFailure,
  type NamespaceInfo,
  type NodeCapacityInfo,
  type NodeInfo,
  type PodInfo,
  type PodMetricsInfo,
  type PvcInfo,
  type ScopedList,
  type SecretInfo,
  type StatefulSetInfo,
  type ServiceInfo,
} from "#lib/tauri.ts";
import { errorMessage } from "#lib/errors.ts";
import { NEEDS_NAMESPACE_LIST } from "#lib/list-state.ts";
import { leftOutToast } from "#lib/namespace-memory.ts";
import { MAX_NAMESPACES, type NamespaceSelection } from "#lib/namespace-scope.ts";
import { fallbackText, isNamespaceName } from "#lib/namespaces.ts";
import { isRefusal } from "#lib/overview-summary.ts";
import { isKindView } from "#lib/resource-kinds.ts";
import { ask, chunks, kept, NOTHING_HELD, settle, type HeldFor, type ListFailure, type ScopedAnswer } from "#lib/scoped-list.ts";
import { needsAttention } from "#lib/status.ts";
import { app } from "./app.svelte";
import { clusterRef, onScreen, type ClusterRef } from "./cluster-ref";
import { dynamic } from "./dynamic.svelte";
import { namespaceAccess } from "./namespace-access.svelte";
import { namespaceMemory } from "./namespace-memory.svelte";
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
 * A load running longer than this is taken for stalled: the next timed refresh
 * or watch reload runs without waiting for it, and a connect stops waiting. The
 * normal client never gives up on a request that hangs. A little over its
 * connect timeout (30 s), so that a cluster that is down says so itself, and
 * one that is only slow is not asked again and again before it answers: each
 * list runs the context's exec plugin (#796).
 */
export const LOAD_STALL_MS = 35_000;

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

/** Pods per namespace; `known` ones without pods count 0. No prototype: a namespace may be called constructor. */
function countByNamespace(pods: readonly PodInfo[], known: readonly NamespaceInfo[] = []): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const ns of known) counts[ns.name] = 0;
  for (const p of pods) counts[p.namespace] = (counts[p.namespace] ?? 0) + 1;
  return counts;
}

/** What a load was asked for is still what is shown: an answer for anything else is dropped (#704). */
function stillShown(cluster: string, key: string): boolean {
  return cluster === app.activeCluster && key === app.namespaceKey;
}

/** The lists `load()` fills. */
export type MainList = "pods" | "deployments" | "events";

/** What the last load of a list left out: all of it, or some namespaces. */
interface ListGaps {
  failure: ListFailure | null;
  missing: readonly NamespaceFailure[];
}

const NO_GAPS: ListGaps = { failure: null, missing: [] };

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
  /** The cluster refused it (403). */
  #extraForbidden = $state(false);
  /**
   * What failed in the last `load()`, per list, and the key of the
   * namespaces it ran for. One list failing is not the others' failure: RBAC can allow
   * pods and refuse deployments.
   */
  #listGaps = $state.raw<{ key: string | null } & Record<MainList, ListGaps>>({
    key: null,
    pods: NO_GAPS,
    deployments: NO_GAPS,
    events: NO_GAPS,
  });
  /** What the rows of each were read for: after a failed load they are an earlier one's. */
  #held = $state.raw<Record<MainList, HeldFor>>({ pods: NOTHING_HELD, deployments: NOTHING_HELD, events: NOTHING_HELD });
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
  /** The namespaces the rows of an on-demand kind lack; they go with its `loadedKinds`. */
  #kindMissing = $state.raw<Partial<Record<ExtraKind, readonly NamespaceFailure[]>>>({});
  /** On-demand kinds the last load was denied by RBAC (HTTP 403). */
  forbiddenKinds = $state<ReadonlySet<ExtraKind>>(new Set());
  /** Pods per namespace from the last all-namespaces load (drives the ns menu); 0 for those listed then without pods. */
  #allNsPodCounts = $state.raw<Record<string, number> | null>(null);

  /**
   * Told of each load the cluster on screen answered, for what is shown. Set by
   * `clusters`, which imports this store: a load ends "unreachable" (#796).
   */
  onAnswer: (() => void) | null = null;
  /** Told of each such load the cluster did not answer; `error` says why. */
  onNoAnswer: (() => void) | null = null;

  /** The load started last, done or not: what an overtaken one is to wait for. Null once cleared. */
  latestLoad: Promise<boolean | null> | null = null;
  /** When `latestLoad` started, while it runs; null once it is done. */
  #loadRunningSince: number | null = null;

  #loadSeq = 0;
  #extraSeq = 0;
  #overviewSeq = 0;
  #watchIds: string[] = [];
  #unlisteners: UnlistenFn[] = [];
  /** Bumped by stopWatching(): a start it overtook drops what it opens (#693). */
  #watchGen = 0;
  /** The lists are watched, or their watches are starting. */
  #watching = false;
  /** The toasts that say why other namespaces are shown than were asked for. */
  #namespaceToasts: number[] = [];
  /** The fallback no load has succeeded for yet, so not said nor remembered (#804). */
  #untoldFallback: { on: ClusterRef; namespace: string } | null = null;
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
  /** Ends the hold of the running reload once LOAD_STALL_MS has passed. */
  #reloadStall: ReturnType<typeof setTimeout> | null = null;
  /** A reload fell due while one was running: it runs once that one lets go. */
  #reloadQueued = false;
  #refreshTimer: ReturnType<typeof setInterval> | null = null;
  /** The active cluster has been connected, so the timed refresh runs, if Preferences has it on. */
  autoRefresh = false;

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
   * refusal (403) is an answer (#764), told by the list it refused. Null when
   * it was overtaken, by a later load or a change of what is shown: that says
   * nothing of the cluster (#796).
   */
  load(): Promise<boolean | null> {
    const load = this.#loadMain();
    this.latestLoad = load;
    this.#loadRunningSince = Date.now();
    const done = () => {
      if (this.latestLoad === load) this.#loadRunningSince = null;
    };
    void load.then(done, done);
    return load;
  }

  async #loadMain(): Promise<boolean | null> {
    const seq = ++this.#loadSeq;
    const kc = app.kubeconfigPath;
    const cluster = app.activeCluster;
    const selected = app.namespaces;
    const key = app.namespaceKey;
    if (!kc || !cluster) return false;

    this.loading = true;
    try {
      // Each list answers for itself: a refusal of one is not the others' failure.
      const [pods, [nsR], events, asked] = await Promise.all([
        ask(selected, () => listPods(kc, selected, cluster)),
        Promise.allSettled([listNamespaces(kc, cluster)]),
        ask(selected, () => listEvents(kc, selected, cluster)),
        ask(selected, () => listDeployments(kc, selected, cluster)),
      ]);
      const current = () => seq === this.#loadSeq && stillShown(cluster, key);
      const deployments = await this.#deploymentsOf(asked, kc, cluster, nsR, current);

      // A switch changes the active cluster before it loads its lists: an
      // answer of the old cluster must not land under the new one's name. Nor
      // one of other namespaces: it would fill what counts the rows.
      if (!current()) return null;
      const now = {
        pods: kept(this.pods, this.#held.pods, selected, pods),
        deployments: kept(this.deployments, this.#held.deployments, selected, deployments),
        events: kept(this.events, this.#held.events, selected, events),
      };
      this.pods = now.pods.rows;
      this.deployments = now.deployments.rows;
      this.events = now.events.rows;
      this.#held = { pods: now.pods.held, deployments: now.deployments.held, events: now.events.held };
      const allRefused = selected === null && pods.failure !== null && pods.answered;
      if (selected === null && pods.answered) namespaceAccess.setAllRefused(cluster, allRefused);
      const nsError = nsR.status === "rejected" ? errorMessage(nsR.reason) : null;
      const nsRefused = nsError !== null && isRefusal(nsError);
      if (nsR.status === "fulfilled") this.namespaces = nsR.value;
      else if (nsRefused) this.namespaces = [];
      if (nsError === null || nsRefused) this.namespacesForbidden = nsRefused;
      if (selected === null && pods.items !== null) this.#allNsPodCounts = countByNamespace(pods.items, this.namespaces);
      this.#listGaps = { key, pods, deployments, events };
      // Every list now has an answer for `key`: its rows or its error.
      this.#mainLoadedFor = key;
      // Pods and namespaces are what "the cluster answered" means; a refusal
      // of one does not hide that the other got no answer. Of a set, one
      // namespace that answered or refused is the cluster answering.
      const nsLost = nsRefused ? null : nsError;
      this.error = pods.failure !== null && !pods.answered ? pods.failure.message : nsLost;
      if (this.error !== null) {
        this.onNoAnswer?.();
        return false;
      }
      // The cluster's first answer settles where it opens (#764).
      const opening = app.openingNamespace;
      app.openingNamespace = null;
      // A context may name anything: what cannot be a namespace is not asked for.
      if (opening !== null && isNamespaceName(opening) && allRefused) {
        return await this.#fallBack(cluster, opening);
      }
      const gone = this.#goneSinceRestore(cluster, nsRefused);
      if (gone.length > 0) return await this.#leaveOut(cluster, gone);
      const fallback = this.#answeredFallback();
      this.#settleRestore(cluster, fallback !== null);
      if (fallback !== null) this.#tellFallback(cluster, fallback);
      this.onAnswer?.();
      void this.#loadMetrics(kc, selected, cluster, current);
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
   * chosen none: show the context's namespace instead (#764), and say so with
   * the first load that succeeds for it (#804).
   */
  #fallBack(cluster: string, namespace: string): Promise<boolean | null> {
    app.namespaces = [namespace];
    app.fellBackTo = namespace;
    this.#untoldFallback = { on: clusterRef(cluster), namespace };
    return this.#reselected();
  }

  /** The fallback the load that has just succeeded is the first one for; null when it is not. */
  #answeredFallback(): string | null {
    const untold = this.#untoldFallback;
    this.#untoldFallback = null;
    // Not once the user has chosen, or left.
    return untold !== null && app.fellBackTo === untold.namespace && onScreen(untold.on) ? untold.namespace : null;
  }

  #tellFallback(cluster: string, namespace: string): void {
    this.#tell(fallbackText(cluster, namespace, this.listRefused("pods")));
    // Remembered as a choice is: the next time the cluster opens on it. Not one
    // the cluster does not have: that would be left out then, each time.
    const missing = this.namespaces.length > 0 && !this.namespaces.some((ns) => ns.name === namespace);
    if (!missing && app.memoryFollows) namespaceMemory.store(cluster, [namespace]);
  }

  /** The user leaves the cluster: a fallback not said yet is not said any more, also if the switch is cancelled. */
  dropUntoldFallback(): void {
    this.#untoldFallback = null;
  }

  /**
   * The remembered namespaces that `cluster` no longer has, asked once per
   * restore (#704 §5.6). A refused list settles it: nothing can be said of
   * them. An empty one is no list: it stays to be asked, as it does while
   * another cluster is being connected to.
   */
  #goneSinceRestore(cluster: string, refused: boolean): readonly string[] {
    const restore = app.unsettledRestore;
    if (restore === null || restore.gone.length > 0) return [];
    if (!onScreen(clusterRef(cluster))) return [];
    if (refused) app.unsettledRestore = null;
    if (this.namespaces.length === 0) return [];
    const there = new Set(this.namespaces.map((ns) => ns.name));
    const gone = (app.namespaces ?? []).filter((name) => !there.has(name));
    if (gone.length === 0) app.unsettledRestore = null;
    return gone;
  }

  /**
   * Show what is left of a remembered selection without `gone`. With nothing
   * left the cluster opens as one with nothing remembered: on all namespaces,
   * with the fallback if it refuses them, unless that one is gone too.
   */
  #leaveOut(cluster: string, gone: readonly string[]): Promise<boolean | null> {
    const opening = app.unsettledRestore?.openingNamespace ?? null;
    app.namespaces = (app.namespaces ?? []).filter((name) => !gone.includes(name));
    if (app.namespaces === null && opening !== null && !gone.includes(opening)) app.openingNamespace = opening;
    app.unsettledRestore = { openingNamespace: opening, gone };
    namespaceAccess.addLeftOut(cluster, gone);
    return this.#reselected();
  }

  /**
   * What is left of a restore has loaded: say what was left out, and only now
   * let the memory follow, so that nothing is dropped from it unsaid. Whatever
   * ends the restore before (a switch, a quit) leaves it to the next one; a
   * cancelled switch, or a cluster that did not answer, to the next load.
   * `fallbackTold`: this load's own toast says that the app fell back.
   */
  #settleRestore(cluster: string, fallbackTold: boolean): void {
    const gone = app.unsettledRestore?.gone ?? [];
    if (gone.length === 0 || !onScreen(clusterRef(cluster))) return;
    app.unsettledRestore = null;
    if (app.memoryFollows) namespaceMemory.leaveOut(cluster, gone);
    // Then that toast says what is shown.
    this.#tell(leftOutToast(cluster, gone, fallbackTold ? undefined : app.namespaces));
  }

  /** Load the selection the app has just changed by itself, and move to it the watches a connect already started. */
  #reselected(): Promise<boolean | null> {
    const loading = this.load();
    if (this.#watching) void this.startWatching();
    return loading;
  }

  #tell(message: string): void {
    this.#namespaceToasts.push(toasts.push(message, "warn"));
  }

  /** They go when what they say is over: a choice, or a switch. */
  dismissNamespaceToasts(): void {
    for (const id of this.#namespaceToasts) toasts.dismiss(id);
    this.#namespaceToasts = [];
  }

  /**
   * The deployments of a load whose answer was `asked`. All namespaces are one
   * request. Only when the cluster refuses that one (403) are they asked for
   * again namespace by namespace, over the namespace list: a user allowed some
   * namespaces sees those, and which ones are missing.
   */
  async #deploymentsOf(
    asked: ScopedAnswer<DeploymentInfo>,
    kc: string,
    cluster: string,
    namespaces: PromiseSettledResult<NamespaceInfo[]>,
    current: () => boolean,
  ): Promise<ScopedAnswer<DeploymentInfo>> {
    if (asked.asked !== null || asked.failure === null || !asked.answered) return asked;
    if (namespaces.status === "rejected") {
      const lost = settle<DeploymentInfo>(null, namespaces);
      if (!lost.answered || lost.failure === null) return lost;
      return { ...lost, failure: { ...lost.failure, message: NEEDS_NAMESPACE_LIST } };
    }
    const names = namespaces.value.map((n) => n.name);
    if (names.length === 0) return asked;
    return ask(names, async () => {
      const all: ScopedList<DeploymentInfo> = { items: [], failed: [] };
      // One after the other: each already asks several namespaces at a time.
      for (const part of chunks(names, MAX_NAMESPACES)) {
        if (!current()) break;
        const { items, failed } = await listDeployments(kc, part, cluster);
        all.items = all.items.concat(items);
        all.failed = all.failed.concat(failed);
      }
      return all;
    });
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
    const [pods, [nodesR]] = await Promise.all([
      ask(selected, () => listPodMetrics(kc, selected, cluster)),
      Promise.allSettled([clusterCapacity(kc, cluster)]),
    ]);
    if (!current()) return;
    const map: Record<string, PodMetricsInfo> = {};
    for (const m of pods.items ?? []) map[`${m.namespace}/${m.name}`] = m;
    const both = pods.items !== null && nodesR.status === "fulfilled";
    this.podMetrics = map;
    this.nodes = both ? nodesR.value : [];
    this.podMetricsAvailable = pods.items !== null;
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
   * Pod count per namespace: of the last load of all namespaces, with the
   * selected ones that answered kept live. One nobody counted has no number;
   * neither has one created since.
   */
  get podCountsByNamespace(): Record<string, number> {
    const live = countByNamespace(this.pods);
    const counts: Record<string, number> = Object.assign(Object.create(null), this.#allNsPodCounts);
    for (const ns of app.namespaces ?? []) if (this.listCovers("pods", ns)) counts[ns] = live[ns] ?? 0;
    return counts;
  }

  /**
   * The pods of all namespaces: the sum of `podCountsByNamespace` over the
   * namespaces of the cluster, and the selected ones where they cannot be listed.
   * Null when one of them was not counted, or all never were.
   */
  get allPodCount(): number | null {
    if (this.#allNsPodCounts === null) return null;
    const counts = this.podCountsByNamespace;
    const listed = this.namespaces.map((ns) => ns.name);
    const names = listed.length > 0 ? listed : [...new Set([...Object.keys(counts), ...(app.namespaces ?? [])])];
    return names.reduce<number | null>((sum, name) => (sum === null || !(name in counts) ? null : sum + counts[name]), 0);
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
    return this.listFailure(list)?.message ?? null;
  }

  /** `listError`, with whether it is a refusal: what the list shows instead of rows. */
  listFailure(list: MainList): ListFailure | null {
    return this.#gapsOf(list).failure;
  }

  /** The namespaces a main list's rows lack, for the current selection: some answered, these did not. */
  listMissing(list: MainList): readonly NamespaceFailure[] {
    return this.#gapsOf(list).missing;
  }

  #gapsOf(list: MainList): ListGaps {
    return this.#listGaps.key === app.namespaceKey ? this.#listGaps[list] : NO_GAPS;
  }

  /**
   * What a main list has of `namespace` is what the cluster has: the list is
   * loaded and did not miss that namespace. Only then is an object that is not
   * in it gone.
   */
  listCovers(list: MainList, namespace: string): boolean {
    const { failure, missing } = this.#gapsOf(list);
    return this.mainLoaded && failure === null && !missing.some((m) => m.namespace === namespace);
  }

  /**
   * The user may not see this main list, for the current namespaces: the
   * cluster refused it, or the list of namespaces it needs.
   */
  listRefused(list: MainList): boolean {
    return this.listFailure(list)?.forbidden ?? false;
  }

  /**
   * Nobody counted this main list, for the current namespaces: its load failed
   * and nothing of an earlier one is held (one that found none is). Its figures
   * are unknown, not zero.
   */
  listUncounted(list: MainList): boolean {
    return this.listFailure(list) !== null && this.#held[list] === NOTHING_HELD;
  }

  /**
   * The namespaces the figures of a main list leave out, for the current ones:
   * of the last load, or after a failed one of the load they are from.
   */
  figuresLack(list: MainList): readonly NamespaceFailure[] {
    return this.listFailure(list) === null ? this.listMissing(list) : this.#held[list].without;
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

  /** `kindError`, with whether it is a refusal: what the list shows instead of rows. */
  kindFailure(kind: ExtraKind): ListFailure | null {
    const message = this.kindError(kind);
    return message === null ? null : { message, forbidden: this.#extraForbidden };
  }

  /** The namespaces the rows of `kind` lack, for the current selection. */
  kindMissing(kind: ExtraKind): readonly NamespaceFailure[] {
    return this.kindLoaded(kind) && this.kindError(kind) === null ? (this.#kindMissing[kind] ?? []) : [];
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
   * Fetch one on-demand kind and return what came of it, with a commit that
   * stores its rows, so callers apply it only if their sequence guard still
   * holds. Never rejects.
   */
  async #fetchKind(
    kind: ExtraKind,
    kc: string,
    selected: NamespaceSelection,
    cluster: string,
  ): Promise<{ failure: ListFailure | null; commit: () => void }> {
    const read = async <T>(asked: NamespaceSelection, call: () => Promise<ScopedList<T>>, store: (items: T[]) => void) => {
      const { items, missing, failure } = await ask(asked, call);
      const commit = () => {
        if (items !== null) store(items);
        this.#kindMissing = { ...this.#kindMissing, [kind]: missing };
      };
      return { failure, commit };
    };
    switch (kind) {
      case "nodes":
        // Cluster-scoped: one request, whatever is selected.
        return read(null, async () => ({ items: await listNodes(kc, cluster), failed: [] }), (l) => (this.nodeInventory = l));
      case "services":
        return read(selected, () => listServices(kc, selected, cluster), (l) => (this.services = l));
      case "ingresses":
        return read(selected, () => listIngresses(kc, selected, cluster), (l) => (this.ingresses = l));
      case "configmaps":
        return read(selected, () => listConfigMaps(kc, selected, cluster), (l) => (this.configmaps = l));
      case "secrets":
        return read(selected, () => listSecrets(kc, selected, cluster), (l) => (this.secrets = l));
      case "helm":
        return read(selected, () => listHelmReleases(kc, selected, cluster), (l) => (this.helmReleases = l));
      case "statefulsets":
        return read(selected, () => listStatefulSets(kc, selected, cluster), (l) => (this.statefulsets = l));
      case "jobs":
        return read(selected, () => listJobs(kc, selected, cluster), (l) => (this.jobs = l));
      case "cronjobs":
        return read(selected, () => listCronJobs(kc, selected, cluster), (l) => (this.cronjobs = l));
      case "pvcs":
        return read(selected, () => listPvcs(kc, selected, cluster), (l) => (this.pvcs = l));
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
      const { failure, commit } = await this.#fetchKind(kind, kc, selected, cluster);
      if (!current()) return "superseded";
      this.#markForbidden(kind, failure?.forbidden ?? false);
      if (failure !== null) {
        this.extraError = failure.message;
        this.#extraErrorKind = kind;
        this.#extraErrorFor = key;
        this.#extraForbidden = failure.forbidden;
        return "failed";
      }
      commit();
      this.extraError = null;
      this.loadedKinds = { ...this.loadedKinds, [kind]: key };
      return "loaded";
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

    const results = await Promise.all(OVERVIEW_KINDS.map((kind) => this.#fetchKind(kind, kc, selected, cluster)));
    // A batch for a selection the user has left must not replace what a later
    // load of the new one committed (it would mark those kinds not loaded).
    if (seq !== this.#overviewSeq || !stillShown(cluster, key)) return;
    const loaded = { ...this.loadedKinds };
    const denied: ExtraKind[] = [];
    const succeeded: ExtraKind[] = [];
    results.forEach(({ failure, commit }, i) => {
      const kind = OVERVIEW_KINDS[i];
      if (failure === null) {
        commit();
        loaded[kind] = key;
        succeeded.push(kind);
      } else if (failure.forbidden) {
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
    this.latestLoad = null;
    this.#loadRunningSince = null;
    this.#extraSeq++;
    this.#overviewSeq++;
    this.dismissNamespaceToasts();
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
    this.#kindMissing = {};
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
    this.#extraForbidden = false;
    this.#listGaps = { key: null, pods: NO_GAPS, deployments: NO_GAPS, events: NO_GAPS };
    this.#held = { pods: NOTHING_HELD, deployments: NOTHING_HELD, events: NOTHING_HELD };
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
   * the running one is done, or has run for LOAD_STALL_MS.
   */
  #reloadNow(): void {
    this.#cancelReload();
    if (this.#reloadRunning !== null) {
      this.#reloadQueued = true;
      return;
    }
    const token = ++this.#reloadTokens;
    this.#reloadRunning = token;
    this.#reloadStall = setTimeout(() => this.#releaseReload(token), LOAD_STALL_MS);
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
      watchResources(kc, "pod", selected, cluster),
      watchResources(kc, "deployment", selected, cluster),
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

  /** The active cluster has been connected: the timed refresh is on from here to stopAutoRefresh(). */
  startAutoRefresh(): void {
    this.autoRefresh = true;
    this.applyRefreshInterval();
  }

  /**
   * (Re)start the interval from settings; 0 = off. Nothing starts on a cluster
   * that was never connected: its login plugin would run again at each tick (#796).
   */
  applyRefreshInterval(): void {
    if (this.#refreshTimer) clearInterval(this.#refreshTimer);
    this.#refreshTimer = null;
    const seconds = settings.refreshInterval.value;
    if (this.autoRefresh && seconds > 0) this.#refreshTimer = setInterval(() => this.#refresh(), seconds * 1000);
  }

  /** A tick: load again, unless a load still runs. Requests would pile up, and none would get to answer (#796). */
  #refresh(): void {
    if (this.#loadRunningSince !== null && Date.now() - this.#loadRunningSince < LOAD_STALL_MS) return;
    void this.load();
  }

  stopAutoRefresh(): void {
    this.autoRefresh = false;
    this.applyRefreshInterval();
  }
}

export const resources = new ResourcesStore();
