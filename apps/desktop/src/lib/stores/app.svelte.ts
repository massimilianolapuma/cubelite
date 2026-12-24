/**
 * Global app state: active cluster, current view, selected namespaces, overlays.
 */

import { untrack } from "svelte";
import { lists, type ListsSession } from "./lists.svelte";
import { namespaceMemory } from "./namespace-memory.svelte";
import { GENERIC_VIEWS, isCustomView, type CustomView } from "#lib/resource-kinds.ts";
import { fits, normalize, selectionKey, single, type NamespaceSelection } from "#lib/namespace-scope.ts";
import type { ContextInfo, DeploymentInfo, ExpectedCluster, KubeconfigOrigin, KubeconfigSource, PodInfo } from "#lib/tauri.ts";

export const VIEWS = [
  "dashboard",
  "overview",
  "pods",
  "deployments",
  "statefulsets",
  "jobs",
  "cronjobs",
  "helm",
  "services",
  "ingresses",
  "configmaps",
  "secrets",
  "pvcs",
  "events",
  "logs",
  "nodes",
  // Listed through the API server's Table (resource-kinds design §5.1).
  ...GENERIC_VIEWS,
] as const;

/** Views with their own entry in the view registry. */
export type FixedView = (typeof VIEWS)[number];
/** A fixed view, or a custom kind `crd:<group>/<plural>` (resource-kinds §5.3). */
export type View = FixedView | CustomView;

/** Preferences sections that can be opened directly (#526). */
export type PreferencesSection =
  | "kubeconfig"
  | "clusters"
  | "navigation"
  | "integrations"
  | "elasticsearch"
  | "prometheus";

/** An edit in Preferences that is not saved yet (#747): what closing would lose. */
export interface UnsavedEdit {
  /** What it is, as the confirmation names it: "Elasticsearch", "New profile". */
  name: string;
  /** Where it applies, as its form says it ("for prod", "for every context"); null for none. */
  scope: string | null;
  /** The form: Keep editing scrolls to it and puts the focus back in it. */
  element: HTMLElement | null;
  /** Why it would not save as it is, when that is not plain (a word refused); shown under it. */
  reason?: string;
  /** The form reloads for the active context: a cluster switch drops the edit too. */
  followsContext?: boolean;
}

/**
 * A close of Preferences, or a cluster switch, waiting for the user's answer
 * about unsaved edits (#747).
 */
export interface PreferencesLeave {
  /** What was asked for (a view chosen in the palette, the switch): carried out on Discard. */
  onDiscard: (() => void) | null;
  /** The cluster a switch goes to; null for a close of Preferences. */
  switchTo: string | null;
}

export function isView(v: unknown): v is View {
  return typeof v === "string" && ((VIEWS as readonly string[]).includes(v) || isCustomView(v));
}

/**
 * Remembered namespaces are shown, and it is not known yet which of them the
 * cluster still has (#704 §5.6): asked once per restore, until its namespace
 * list is read or refused, or the user chooses. Those that are gone leave the
 * selection at once; the user is told, and the memory follows, once what is
 * left has loaded. A restore that ends before that starts over the next time.
 */
export interface UnsettledRestore {
  /** What `AppState.openingNamespace` is again if none is left. */
  openingNamespace: string | null;
  /** Left out already, and not told yet; empty until the namespace list is read. */
  gone: readonly string[];
}

/** What resetForClusterSwitch() resets: a cancelled switch puts it back (#693). */
export interface ClusterSession {
  lists: ListsSession;
  view: View;
  namespaces: NamespaceSelection;
  openingNamespace: string | null;
  unsettledRestore: UnsettledRestore | null;
  fellBackTo: string | null;
  memoryFollows: boolean;
  selectedPod: PodInfo | null;
  selectedDeployment: DeploymentInfo | null;
  selectedNode: string | null;
  selectedObject: { name: string; namespace: string | null } | null;
  podFilter: string;
  deploymentFilter: string;
}

class AppState {
  /**
   * Kubeconfig spec passed to every command: one path or a KUBECONFIG-style
   * list (resolved by the backend on startup, ~/.kube/config fallback).
   */
  kubeconfigPath = $state("");
  /** Files behind `kubeconfigPath`, in merge order (Preferences list). */
  kubeconfigSources = $state<KubeconfigSource[]>([]);
  /** Which precedence level produced kubeconfigSources. */
  kubeconfigOrigin = $state<KubeconfigOrigin>("default");
  /** ~/.kube/config when `kubeconfigOrigin` is "default", whether it exists or not; null else. */
  kubeconfigPrimary = $state<string | null>(null);
  /** Active kube context name; null until contexts are discovered. */
  activeCluster = $state<string | null>(null);
  #repoints = $state.raw<Readonly<Record<string, number>>>({});
  /**
   * How many times this session a kubeconfig reload made the context `name`
   * mean another source or server; undefined for never. A context name alone
   * does not say which cluster it is: name and count together do.
   */
  repointsOf(name: string): number | undefined {
    // Own properties only: a context may be named "constructor" (#609).
    return Object.hasOwn(this.#repoints, name) ? this.#repoints[name] : undefined;
  }
  /** These contexts mean another source or server from now on. */
  repointed(names: readonly string[]): void {
    if (names.length === 0) return;
    const more = names.map((name) => [name, (this.repointsOf(name) ?? 0) + 1]);
    this.#repoints = { ...this.#repoints, ...Object.fromEntries(more) };
  }
  #expected: ReadonlyMap<string, ExpectedCluster> = new Map();
  /** The contexts the app shows from now on, and what each means. */
  contextsRead(contexts: readonly ContextInfo[]): void {
    this.#expected = new Map(
      contexts.map((c) => [
        c.name,
        {
          cluster_server: c.cluster_server,
          source: c.source ?? null,
          cluster_source: c.cluster_source ?? null,
          user_source: c.user_source ?? null,
          cluster_ca: c.cluster_ca ?? null,
          connection_mark: c.connection_mark ?? null,
        },
      ]),
    );
  }
  /** What the context `name` means as the app shows it; null when it is not in the kubeconfig. */
  expectedOf(name: string): ExpectedCluster | null {
    return this.#expected.get(name) ?? null;
  }
  view = $state<View>("dashboard");
  #namespaces = $state.raw<NamespaceSelection>(null);
  /**
   * The namespaces shown (#704); null = all. Always normalized. Assigning the
   * same set again changes nothing, so nothing that reads it runs again; nor
   * does one of more names than a command takes: `selectNamespaces` says so.
   */
  get namespaces(): NamespaceSelection {
    return this.#namespaces;
  }
  set namespaces(names: readonly string[] | null) {
    const next = normalize(names);
    if (!fits(next)) return;
    if (selectionKey(next) !== untrack(() => this.namespaceKey)) this.#namespaces = next;
  }
  /** What identifies `namespaces` in a load and in an effect: "*" for all, else its names. */
  readonly namespaceKey = $derived(selectionKey(this.#namespaces));
  /**
   * Where to go if the cluster refuses the lists of all namespaces (#764): the
   * kubeconfig context's namespace, from the start of a connect until the
   * cluster's first answer or the user's own choice. Null after that, so the
   * fallback happens once and never against a choice.
   */
  openingNamespace: string | null = null;
  /** The namespace the app fell back to and still shows; null when it did not, or the user has chosen since. */
  fellBackTo = $state<string | null>(null);
  /** A restore of remembered namespaces the cluster has not settled yet; null when there is none. */
  unsettledRestore: UnsettledRestore | null = null;
  /**
   * What the app changes in the selection by itself (a fallback, a vanished
   * name) is remembered too (#704). Not after a kubeconfig reload made the
   * context mean another server: the user opened the old one.
   */
  memoryFollows = true;
  /** The top bar's namespace menu is open. */
  namespaceMenuOpen = $state(false);
  /** Lists show namespace groups: the preference is on and more than one namespace can show (#547). */
  get groupedLists(): boolean {
    return lists.groupByNamespace && single(this.namespaces) === null;
  }
  /** Cluster name a switch is in flight for; null when idle. */
  connecting = $state<string | null>(null);

  paletteOpen = $state(false);
  preferencesOpen = $state(false);
  /** Part of Preferences to scroll to when it opens; cleared once shown. */
  preferencesSection = $state<PreferencesSection | null>(null);
  onboardingOpen = $state(false);

  /** A close of Preferences or a switch asking first about unsaved edits; null when none is asked. */
  preferencesLeave = $state<PreferencesLeave | null>(null);
  /** The forms of Preferences that can hold unsaved edits, each telling its own. */
  readonly #unsaved = new Set<() => UnsavedEdit | null>();

  /** Opens Preferences, optionally on one of its sections (#526). */
  openPreferences(section: PreferencesSection | null = null): void {
    this.preferencesSection = section;
    this.preferencesOpen = true;
  }

  /** Tell Preferences about a form's unsaved edit, if any (#747); returns the untrack function. */
  trackUnsaved(check: () => UnsavedEdit | null): () => void {
    this.#unsaved.add(check);
    return () => this.#unsaved.delete(check);
  }

  /** The edits in Preferences that are not saved, in the order their forms registered. */
  unsavedEdits(): UnsavedEdit[] {
    return [...this.#unsaved].map((check) => check()).filter((edit) => edit !== null);
  }

  /**
   * The edits the open question is about, as they are now: all of them for a
   * close, those a switch would drop for a switch. Empty with no question.
   */
  pendingEdits(): UnsavedEdit[] {
    const leave = this.preferencesLeave;
    if (leave === null) return [];
    const edits = this.unsavedEdits();
    return leave.switchTo === null ? edits : edits.filter((edit) => edit.followsContext === true);
  }

  /**
   * Close Preferences, then run `then` (#747). With unsaved edits it stays open
   * and asks ("warn, don't block"): `then` waits for the answer, carried out on
   * Discard, dropped on Keep editing. Returns whether Preferences closed now.
   */
  closePreferences(then: (() => void) | null = null): boolean {
    if (this.preferencesOpen && this.unsavedEdits().length > 0) {
      this.preferencesLeave = { onDiscard: then, switchTo: null };
      return false;
    }
    this.preferencesLeave = null;
    this.preferencesOpen = false;
    then?.();
    return true;
  }

  /**
   * A cluster switch asked for by the user (#747). The integration forms of an
   * open Preferences reload for the new context: with edits there not saved,
   * it asks first, the switch carried out on Discard (Preferences stays open)
   * and dropped on Keep editing. Asked while a question is up, it replaces it.
   * Returns whether `then` ran now.
   */
  askBeforeSwitch(cluster: string, then: () => void): boolean {
    const lost = this.preferencesOpen ? this.unsavedEdits().filter((edit) => edit.followsContext === true) : [];
    if (lost.length > 0) {
      this.preferencesLeave = { onDiscard: then, switchTo: cluster };
      return false;
    }
    then();
    return true;
  }

  /** The answer Keep editing: Preferences stays open, what was asked for is dropped. */
  keepEditingPreferences(): void {
    this.preferencesLeave = null;
  }

  /**
   * The answer Discard: what was asked for goes on, the edits lost with it.
   * A close closes Preferences; a switch leaves it open, on the new context.
   */
  discardPreferences(): void {
    const leave = this.preferencesLeave;
    this.preferencesLeave = null;
    if (leave?.switchTo == null) this.preferencesOpen = false;
    leave?.onDiscard?.();
  }

  /**
   * Close handlers of mounted `Modal`s, innermost last. Component-owned
   * dialogs (Delete Pod, YAML) register here so Esc can close them before
   * the drawer underneath.
   */
  readonly #modalStack: Array<() => void> = [];

  selectedPod = $state<PodInfo | null>(null);
  selectedDeployment = $state<DeploymentInfo | null>(null);
  /** Node whose drawer is open in the Nodes view (#530). */
  selectedNode = $state<string | null>(null);
  /** Object whose YAML drawer is open in a generic list (resource-kinds §5.1). */
  selectedObject = $state<{ name: string; namespace: string | null } | null>(null);
  podFilter = $state("");
  deploymentFilter = $state("");

  /**
   * The user's choice of namespaces, or of all (null), made on `cluster`:
   * nothing replaces it (#764), and it is what is remembered there. False, and
   * nothing changed, for more than `MAX_NAMESPACES`, or for another cluster.
   */
  selectNamespaces(namespaces: readonly string[] | null, cluster: string | null = this.activeCluster): boolean {
    const chosen = normalize(namespaces);
    if (!fits(chosen) || cluster !== this.activeCluster) return false;
    this.namespaces = chosen;
    this.openingNamespace = null;
    this.unsettledRestore = null;
    this.fellBackTo = null;
    if (cluster !== null) namespaceMemory.store(cluster, chosen);
    return true;
  }

  /**
   * The active cluster opens, before its first load: on the namespaces
   * remembered for it (#704), else on all, where `contextNamespace` is the way
   * out if it refuses them (#764). What is remembered was the user's choice,
   * all namespaces too: no fallback replaces it. `memoryFollows`: see there.
   */
  openNamespaces(contextNamespace: string | null, memoryFollows = true): void {
    this.memoryFollows = memoryFollows;
    const remembered = this.activeCluster === null ? undefined : namespaceMemory.recall(this.activeCluster);
    this.namespaces = remembered ?? null;
    this.openingNamespace = remembered === undefined ? contextNamespace : null;
    this.unsettledRestore = remembered ? { openingNamespace: contextNamespace, gone: [] } : null;
    this.fellBackTo = null;
  }

  /**
   * The preference "Remember namespaces". On, it starts from what the active
   * cluster shows; not while that one has yet to answer where it opens: all
   * namespaces, stored then, would keep it from ever falling back.
   */
  rememberNamespaces(on: boolean): void {
    if (!on) return namespaceMemory.turnOff();
    namespaceMemory.turnOn();
    if (this.activeCluster !== null && this.openingNamespace === null) {
      namespaceMemory.store(this.activeCluster, this.namespaces);
    }
  }

  navigate(view: View): void {
    this.view = view;
    this.selectedPod = null;
    this.selectedDeployment = null;
    this.selectedNode = null;
    this.selectedObject = null;
  }

  /**
   * Reset per-cluster state on switch, once `activeCluster` is the new one: its
   * namespaces (`openNamespaces`), nothing open or filtered. `contextNamespace`
   * is the new context's, for a cluster that refuses "all". From All Clusters
   * it goes to the cluster's Overview, unless `keepView`: the user asked for no
   * switch. `memoryFollows`: see there; not when a kubeconfig reload changed
   * what the context means.
   */
  resetForClusterSwitch(
    contextNamespace: string | null = null,
    { keepView = false, memoryFollows = true }: { keepView?: boolean; memoryFollows?: boolean } = {},
  ): void {
    lists.resetSession();
    this.openNamespaces(contextNamespace, memoryFollows);
    this.selectedPod = null;
    this.selectedDeployment = null;
    this.selectedNode = null;
    this.selectedObject = null;
    this.podFilter = "";
    this.deploymentFilter = "";
    if (this.view === "dashboard" && !keepView) this.view = "overview";
  }

  /** The state resetForClusterSwitch() resets, as it is now. */
  clusterSession(): ClusterSession {
    return {
      lists: lists.session(),
      view: this.view,
      namespaces: this.namespaces,
      openingNamespace: this.openingNamespace,
      unsettledRestore: this.unsettledRestore,
      fellBackTo: this.fellBackTo,
      memoryFollows: this.memoryFollows,
      selectedPod: this.selectedPod,
      selectedDeployment: this.selectedDeployment,
      selectedNode: this.selectedNode,
      selectedObject: this.selectedObject,
      podFilter: this.podFilter,
      deploymentFilter: this.deploymentFilter,
    };
  }

  /**
   * Put back what a cancelled switch reset. A panel whose object the reload
   * no longer has behaves as when an object goes away on its own: the pod and
   * deployment views close it, the node and object panels show what they can read.
   */
  restoreClusterSession(session: ClusterSession): void {
    lists.restoreSession(session.lists);
    this.view = session.view;
    this.namespaces = session.namespaces;
    this.openingNamespace = session.openingNamespace;
    this.unsettledRestore = session.unsettledRestore;
    this.fellBackTo = session.fellBackTo;
    this.memoryFollows = session.memoryFollows;
    this.selectedPod = session.selectedPod;
    this.selectedDeployment = session.selectedDeployment;
    this.selectedNode = session.selectedNode;
    this.selectedObject = session.selectedObject;
    this.podFilter = session.podFilter;
    this.deploymentFilter = session.deploymentFilter;
  }

  /** How many modals are open now: the depth a modal opening now stacks at. */
  get openModals(): number {
    return this.#modalStack.length;
  }

  /** Register a mounted modal's close handler; returns the unregister function. */
  pushModal(close: () => void): () => void {
    this.#modalStack.push(close);
    return () => {
      const i = this.#modalStack.lastIndexOf(close);
      if (i !== -1) this.#modalStack.splice(i, 1);
    };
  }

  /**
   * Close every dialog (#629), then run `then`: each modal through its own close
   * handler, innermost first, then Preferences and the onboarding. The palette
   * and the panel stay. A modal may refuse (an edit being applied): it stays
   * open. Preferences with unsaved edits asks first (#747): `then`, the dialogs
   * under Preferences and the onboarding wait for the answer.
   */
  closeDialogs(then: () => void = () => {}): void {
    // A question already up is asked again, for this close.
    this.preferencesLeave = null;
    const handlers = [...this.#modalStack].reverse();
    for (const [i, close] of handlers.entries()) {
      close();
      // Preferences asks: what lies under it closes only after Discard.
      if (this.preferencesLeave !== null) {
        const below = handlers.slice(i + 1);
        this.preferencesLeave = {
          switchTo: null,
          onDiscard: () => {
            for (const closeBelow of below) closeBelow();
            this.onboardingOpen = false;
            then();
          },
        };
        return;
      }
    }
    this.closePreferences(() => {
      this.onboardingOpen = false;
      then();
    });
  }

  /** Close the topmost overlay; returns false if nothing was open. */
  closeTopOverlay(): boolean {
    if (this.paletteOpen) {
      this.paletteOpen = false;
      return true;
    }
    const closeModal = this.#modalStack.at(-1);
    if (closeModal) {
      closeModal();
      return true;
    }
    if (this.preferencesOpen) {
      this.closePreferences();
      return true;
    }
    if (this.onboardingOpen) {
      this.onboardingOpen = false;
      return true;
    }
    if (this.selectedPod || this.selectedDeployment || this.selectedNode || this.selectedObject) {
      this.selectedPod = null;
      this.selectedDeployment = null;
      this.selectedNode = null;
      this.selectedObject = null;
      return true;
    }
    return false;
  }
}

export const app = new AppState();
