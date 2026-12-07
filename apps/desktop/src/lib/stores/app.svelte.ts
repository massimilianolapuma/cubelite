/**
 * Global app state: active cluster, current view, namespace filter, overlays.
 */

import { lists, type ListsSession } from "./lists.svelte";
import { GENERIC_VIEWS, isCustomView, type CustomView } from "#lib/resource-kinds.ts";
import type { DeploymentInfo, KubeconfigOrigin, KubeconfigSource, PodInfo } from "#lib/tauri.ts";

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
}

/** A close of Preferences waiting for the user's answer about unsaved edits (#747). */
export interface PreferencesLeave {
  edits: UnsavedEdit[];
  /** What the close was for (a view chosen in the palette): carried out on Discard. */
  then: (() => void) | null;
}

export function isView(v: unknown): v is View {
  return typeof v === "string" && ((VIEWS as readonly string[]).includes(v) || isCustomView(v));
}

/** What resetForClusterSwitch() resets: a cancelled switch puts it back (#693). */
export interface ClusterSession {
  lists: ListsSession;
  view: View;
  namespace: string | null;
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
  /** Active kube context name; null until contexts are discovered. */
  activeCluster = $state<string | null>(null);
  view = $state<View>("dashboard");
  /** Namespace filter; null = all namespaces. */
  namespace = $state<string | null>(null);
  /** Lists show namespace groups: the preference is on and all namespaces are shown (#547). */
  get groupedLists(): boolean {
    return lists.groupByNamespace && this.namespace === null;
  }
  /** Cluster name a switch is in flight for; null when idle. */
  connecting = $state<string | null>(null);

  paletteOpen = $state(false);
  preferencesOpen = $state(false);
  /** Part of Preferences to scroll to when it opens; cleared once shown. */
  preferencesSection = $state<PreferencesSection | null>(null);
  onboardingOpen = $state(false);

  /** A close of Preferences asking first about unsaved edits; null when none is asked. */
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
   * Close Preferences, then run `then` (#747). With unsaved edits it stays open
   * and asks ("warn, don't block"): `then` waits for the answer, carried out on
   * Discard, dropped on Keep editing. Returns whether Preferences closed now.
   */
  closePreferences(then: (() => void) | null = null): boolean {
    if (this.preferencesOpen) {
      const edits = this.unsavedEdits();
      if (edits.length > 0) {
        this.preferencesLeave = { edits, then };
        return false;
      }
    }
    this.preferencesLeave = null;
    this.preferencesOpen = false;
    then?.();
    return true;
  }

  /** The answer Keep editing: Preferences stays open, the close is dropped. */
  keepEditingPreferences(): void {
    this.preferencesLeave = null;
  }

  /** The answer Discard: Preferences closes, its edits with it, and the close goes on. */
  discardPreferences(): void {
    const then = this.preferencesLeave?.then ?? null;
    this.preferencesLeave = null;
    this.preferencesOpen = false;
    then?.();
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

  navigate(view: View): void {
    this.view = view;
    this.selectedPod = null;
    this.selectedDeployment = null;
    this.selectedNode = null;
    this.selectedObject = null;
  }

  /** Reset per-cluster state on switch (spec: reset namespace, clear selections). */
  resetForClusterSwitch(): void {
    lists.resetSession();
    this.namespace = null;
    this.selectedPod = null;
    this.selectedDeployment = null;
    this.selectedNode = null;
    this.selectedObject = null;
    this.podFilter = "";
    this.deploymentFilter = "";
    if (this.view === "dashboard") this.view = "overview";
  }

  /** The state resetForClusterSwitch() resets, as it is now. */
  clusterSession(): ClusterSession {
    return {
      lists: lists.session(),
      view: this.view,
      namespace: this.namespace,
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
    this.namespace = session.namespace;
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
   * open. Preferences with unsaved edits asks first (#747): `then` waits for
   * the answer.
   */
  closeDialogs(then: () => void = () => {}): void {
    for (const close of [...this.#modalStack].reverse()) close();
    this.onboardingOpen = false;
    this.closePreferences(then);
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
