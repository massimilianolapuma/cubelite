/**
 * The rollout history of the deployment the panel shows (#663 §3.1, §7.2),
 * and the revision opened from it (§3.2). Bound to the cluster it was read
 * on (#685): an answer that lands after a cluster or namespace switch, after
 * the panel closed or after another deployment was shown, is dropped. The
 * history is read again when the deployment's revision changes.
 */

import { compareRevisions, deploymentHistory, type DeploymentHistory, type RevisionComparison } from "#lib/tauri.ts";
import { errorMessage } from "#lib/errors.ts";
import { comparisonTarget, type ComparisonTarget } from "#lib/rollout-history.ts";
import { app } from "./app.svelte";
import { activeClusterRef, onScreen, type ClusterRef } from "./cluster-ref";

/** The deployment the panel shows, with its current revision as the list has it. */
export interface HistorySubject {
  namespace: string;
  name: string;
  /**
   * `deployment.kubernetes.io/revision`: null until the controller numbers the
   * deployment (the section waits), absent from an older core (read once).
   */
  revision?: number | null;
}

class RolloutHistoryStore {
  history = $state.raw<DeploymentHistory | null>(null);
  error = $state<string | null>(null);
  /** A read is running, or the deployment has no revision number yet. */
  loading = $state(false);

  /** The revision whose comparison the modal shows; null when it is closed. */
  opened = $state<ComparisonTarget | null>(null);
  comparison = $state.raw<RevisionComparison | null>(null);
  comparisonError = $state<string | null>(null);
  comparisonLoading = $state(false);

  #subject = $state<HistorySubject | null>(null);
  #ref = $state<ClusterRef | null>(null);
  /** The namespace filter when the history was asked for: another one drops the answer. */
  #filter: string | null = null;
  /** Who the shown history is for: cluster, filter, namespace and name. */
  #key: string | null = null;
  /** The revision the history was read for; `undefined` before any read. */
  #revision: number | null | undefined = undefined;
  /** Bumped by every read, close and new subject: only the newest read lands. */
  #seq = 0;
  /** Bumped by every comparison, close of the modal and close of the panel. */
  #compareSeq = 0;

  /** The cluster the history was read on: the modal's header names it. */
  get cluster(): string | null {
    return this.#ref?.cluster ?? null;
  }

  /** The deployment the history is of. */
  get subject(): HistorySubject | null {
    return this.#subject;
  }

  /**
   * Show the history of `subject` on the active cluster: read it unless it is
   * the one shown, for the same revision. Call it whenever the panel's
   * deployment, its revision, the cluster or the namespace filter changes.
   */
  async show(subject: HistorySubject): Promise<void> {
    const ref = activeClusterRef();
    if (ref === null) {
      this.close();
      return;
    }
    const key = JSON.stringify([ref.cluster, app.namespace, subject.namespace, subject.name]);
    if (key !== this.#key) {
      this.close();
      this.#key = key;
      this.#ref = ref;
      this.#filter = app.namespace;
    } else if (subject.revision === this.#revision && (this.history !== null || this.loading || this.error !== null)) {
      return;
    }
    this.#subject = { ...subject };
    this.#revision = subject.revision;
    if (subject.revision === null) {
      // The controller has not numbered it yet: the watch brings the number.
      ++this.#seq;
      this.loading = true;
      return;
    }
    await this.#read();
  }

  /** Read the history again, after an error. */
  async retry(): Promise<void> {
    if (this.#subject === null || this.loading) return;
    await this.#read();
  }

  /** The panel closed: drop everything, and any answer still on its way. */
  close(): void {
    ++this.#seq;
    this.closeRevision();
    this.history = null;
    this.error = null;
    this.loading = false;
    this.#subject = null;
    this.#ref = null;
    this.#key = null;
    this.#filter = null;
    this.#revision = undefined;
  }

  /** Open the comparison of a revision's row; nothing when it has nothing to compare with. */
  async openRevision(revision: number): Promise<void> {
    const history = this.history;
    if (history === null) return;
    const target = comparisonTarget(history, revision);
    if (target === null) return;
    this.opened = target;
    this.comparison = null;
    await this.#compare();
  }

  /** Compare again, after an error. */
  async retryComparison(): Promise<void> {
    if (this.opened === null || this.comparisonLoading) return;
    await this.#compare();
  }

  closeRevision(): void {
    ++this.#compareSeq;
    this.opened = null;
    this.comparison = null;
    this.comparisonError = null;
    this.comparisonLoading = false;
  }

  /** The cluster and the namespace filter are still the ones the request was made for. */
  #inPlace(ref: ClusterRef): boolean {
    return onScreen(ref) && app.namespace === this.#filter;
  }

  async #read(): Promise<void> {
    const subject = this.#subject;
    const ref = this.#ref;
    if (subject === null || ref === null) return;
    const seq = ++this.#seq;
    this.loading = true;
    this.error = null;
    try {
      const history = await deploymentHistory(ref.kubeconfig, subject.namespace, subject.name, ref.cluster);
      if (seq !== this.#seq || !this.#inPlace(ref)) return;
      this.history = history;
    } catch (e) {
      if (seq !== this.#seq || !this.#inPlace(ref)) return;
      this.history = null;
      this.error = errorMessage(e);
    }
    this.loading = false;
  }

  async #compare(): Promise<void> {
    const target = this.opened;
    const subject = this.#subject;
    const ref = this.#ref;
    if (target === null || subject === null || ref === null) return;
    const seq = ++this.#compareSeq;
    this.comparisonLoading = true;
    this.comparisonError = null;
    try {
      const comparison = await compareRevisions(
        ref.kubeconfig,
        subject.namespace,
        subject.name,
        target.from,
        target.to,
        ref.cluster,
      );
      if (seq !== this.#compareSeq || !this.#inPlace(ref)) return;
      this.comparison = comparison;
    } catch (e) {
      if (seq !== this.#compareSeq || !this.#inPlace(ref)) return;
      this.comparison = null;
      this.comparisonError = errorMessage(e);
    }
    this.comparisonLoading = false;
  }
}

export const rolloutHistory = new RolloutHistoryStore();
