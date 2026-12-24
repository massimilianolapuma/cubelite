/**
 * The rollout history of the deployment the panel shows (#663 §3.1, §7.2),
 * and the revision opened from it (§3.2). Bound to the cluster it was read
 * on (#685): an answer that lands after a cluster or namespace switch, after
 * the panel closed or after another deployment was shown, is dropped. One
 * dropped while a switch runs is asked again once the switch ends on the same
 * cluster (Cancel, a context write that failed). The history is read again
 * when the deployment's revision changes, and while an older revision still
 * runs pods, once the rollout's numbers settle (HISTORY_REFRESH_MS).
 *
 * From the comparison of an older revision, the rollback to it (§3.3): the
 * review, in the rollback's direction, built on the history's resource
 * version and dry-run on it; the write of what the dry run checked; and, when
 * the deployment changed meanwhile, the review built again on the new state.
 */

import {
  compareRevisions,
  deploymentHistory,
  isRollbackChanged,
  rollbackDeployment,
  type DeploymentHistory,
  type RevisionComparison,
} from "#lib/tauri.ts";
import { errorMessage } from "#lib/errors.ts";
import { comparisonTarget, rollbackReason, rollbackToast, type ComparisonTarget } from "#lib/rollout-history.ts";
import { app } from "./app.svelte";
import { activeClusterRef, contextKey, elsewhere, onScreen, type ClusterRef } from "./cluster-ref";
import { toasts } from "./toasts.svelte";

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

/** Quiet time after the last change of a draining rollout before the history is read again. */
export const HISTORY_REFRESH_MS = 1_000;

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

  /** The modal's step: the comparison, or the rollback's review (§3.3). */
  step = $state<"compare" | "review">("compare");
  /** The review's changes: the current revision (left of each arrow) to the one opened. */
  review = $state.raw<RevisionComparison | null>(null);
  reviewError = $state<string | null>(null);
  dryRun = $state<"idle" | "running" | "ok" | "failed">("idle");
  dryRunError = $state<string | null>(null);
  /**
   * The user's Roll back found the deployment changed under the review shown:
   * the review was built again on the new state, and says so.
   */
  changed = $state(false);
  /** The review could not be built (the history unreadable, or changed again): Try again builds it. */
  retryable = $state(false);
  rollingBack = $state(false);
  rollbackError = $state<string | null>(null);
  /** After a rollback: the revision whose row takes the focus once the History shows it. */
  focusRevision = $state<number | null>(null);

  #subject = $state<HistorySubject | null>(null);
  #ref = $state<ClusterRef | null>(null);
  /** Key of the namespaces selected when the history was asked for, null before: another one drops the answer. */
  #filter: string | null = null;
  /** Who the shown history is for: cluster, filter, namespace and name. */
  #key: string | null = null;
  /** The revision the history was read for; `undefined` before any read. */
  #revision: number | null | undefined = undefined;
  /** Bumped by every read, close and new subject: only the newest read lands. */
  #seq = 0;
  /** Bumped by every comparison, close of the modal and close of the panel. */
  #compareSeq = 0;
  /**
   * An answer was dropped while a switch ran, the cluster still the same: the
   * next show() on it, once the switch is over, asks again.
   */
  #stale = false;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by every review built, Back and close of the modal: only the newest review's answers land. */
  #reviewSeq = 0;
  /** The deployment's generation the review was built on: the write carries it. */
  #reviewGeneration: number | null = null;
  /** The newest read of the history while one runs. */
  #reading: Promise<void> | null = null;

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
   * deployment, its revision, the cluster or the namespace selection changes.
   */
  async show(subject: HistorySubject): Promise<void> {
    const ref = activeClusterRef();
    if (ref === null) {
      this.close();
      return;
    }
    const key = JSON.stringify([contextKey(ref.cluster), app.namespaceKey, subject.namespace, subject.name]);
    if (key !== this.#key) {
      this.close();
      this.#key = key;
      this.#ref = ref;
      this.#filter = app.namespaceKey;
    } else if (this.#stale) {
      // Asked again once the switch is over; until then nothing would land.
      if (!onScreen(ref)) return;
      this.#stale = false;
      // A comparison dropped with it is asked again too.
      if (this.opened !== null && this.comparison === null && !this.comparisonLoading) void this.#compare();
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

  /** Older revisions still run pods: the "N pods running" of their rows moves with the rollout. */
  get draining(): boolean {
    return this.history?.revisions.some((r) => !r.current && r.replicas > 0) ?? false;
  }

  /**
   * The deployment's rollout moved: while an older revision still runs pods,
   * read the history again once the numbers stay put for HISTORY_REFRESH_MS
   * (the last change wins). Nothing once no older revision runs pods.
   */
  refreshSoon(): void {
    if (!this.draining) return;
    if (this.#refreshTimer !== null) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      if (this.draining && !this.loading) void this.#read();
    }, HISTORY_REFRESH_MS);
  }

  /** The panel closed: drop everything, and any answer still on its way. */
  close(): void {
    ++this.#seq;
    if (this.#refreshTimer !== null) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
    this.#stale = false;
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
    this.#resetReview();
  }

  /** The user closes the modal (Close, Esc, the backdrop): not while the rollback is written. */
  dismiss(): void {
    if (!this.rollingBack) this.closeRevision();
  }

  /**
   * From the comparison of an older revision with the current one, to the
   * rollback's review, built on the history read fresh. Nothing when the
   * comparison offers no rollback (the current revision's own row, no revision
   * marked current), when the deployment is paused, when the templates are the
   * same, or before the comparison has arrived.
   */
  async startReview(): Promise<void> {
    const history = this.history;
    const target = this.opened;
    const comparison = this.comparison;
    if (history === null || target === null || comparison === null || this.step !== "compare") return;
    if (!rollbackReason(history, target, null).offered || history.paused) return;
    if (comparison.changes.length === 0 && comparison.other.length === 0) return;
    this.changed = false;
    this.review = null;
    await this.#prepare(++this.#reviewSeq);
  }

  /** Back to the comparison; what the review still waits for is dropped. */
  back(): void {
    if (this.step !== "review" || this.rollingBack) return;
    this.#resetReview();
  }

  /** Build the review again on the history read fresh: Try again. */
  async retryReview(): Promise<void> {
    if (this.step !== "review" || this.rollingBack) return;
    await this.#prepare(++this.#reviewSeq);
  }

  /** Roll back can be pressed: the review's changes shown, the dry run accepted, nothing running. */
  get canRollBack(): boolean {
    return this.step === "review" && this.review !== null && this.dryRun === "ok" && !this.rollingBack;
  }

  /**
   * Write what the dry run checked, on the generation the review was built
   * on. True once written: the modal closes, a toast says so (naming the
   * cluster when it is no longer on screen, #685), the history is read again
   * and its new current row takes the focus. When the deployment changed
   * meanwhile, the review is built again, says so, and waits for a new
   * confirmation.
   */
  async rollBack(): Promise<boolean> {
    const target = this.opened;
    const subject = this.#subject;
    const ref = this.#ref;
    const generation = this.#reviewGeneration;
    if (target === null || subject === null || ref === null || generation === null || !this.canRollBack) return false;
    this.rollingBack = true;
    this.rollbackError = null;
    // Still this review: the store shows this deployment on this cluster, the modal open.
    const ours = () => this.#ref === ref && this.opened !== null;
    try {
      const outcome = await rollbackDeployment(
        ref.kubeconfig,
        subject.namespace,
        subject.name,
        target.opened,
        generation,
        false,
        ref.cluster,
        ref.expected,
      );
      this.rollingBack = false;
      toasts.push(rollbackToast(subject.name, target.opened, elsewhere(ref), outcome.new_revision), "ok");
      if (ours()) {
        const inPlace = this.#inPlace(ref);
        if (inPlace) this.focusRevision = outcome.new_revision;
        this.closeRevision();
        if (inPlace) await this.#read();
      }
      return true;
    } catch (e) {
      this.rollingBack = false;
      if (!ours() || !this.#inPlace(ref)) {
        toasts.push(
          `Could not roll ${subject.name} back to revision ${target.opened}${elsewhere(ref)}: ${errorMessage(e)}`,
          "err",
        );
        if (ours()) this.closeRevision();
        return false;
      }
      if (isRollbackChanged(e)) {
        this.changed = true;
        await this.#prepare(++this.#reviewSeq);
        return false;
      }
      this.rollbackError = errorMessage(e);
      return false;
    }
  }

  /** The History section moved the focus to `focusRevision`. */
  focused(): void {
    this.focusRevision = null;
  }

  #resetReview(): void {
    ++this.#reviewSeq;
    this.step = "compare";
    this.review = null;
    this.reviewError = null;
    this.dryRun = "idle";
    this.dryRunError = null;
    this.changed = false;
    this.retryable = false;
    this.rollingBack = false;
    this.rollbackError = null;
    this.#reviewGeneration = null;
  }

  /**
   * The review on the history read fresh (`token`: the review it builds; a
   * newer one, Back or a close drops it). A dry run that finds the deployment
   * changed reads the history again and builds once more; changed a second
   * time, or a history that cannot be read, ends on Try again. What was shown
   * stays until the new answers arrive.
   */
  async #prepare(token: number): Promise<void> {
    this.step = "review";
    this.dryRun = "running";
    this.dryRunError = null;
    this.rollbackError = null;
    this.retryable = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.#read();
      await this.#settled();
      if (token !== this.#reviewSeq) return;
      const ref = this.#ref;
      if (ref === null || this.opened === null) return;
      if (!this.#inPlace(ref)) {
        // A switch: the review of another cluster has no place on screen (#685).
        this.closeRevision();
        return;
      }
      const history = this.history;
      if (history === null) {
        this.dryRun = "failed";
        this.dryRunError = this.error ?? "The history could not be read.";
        this.retryable = true;
        return;
      }
      const result = await this.#build(token, history);
      if (result !== "changed") return;
    }
    this.dryRun = "failed";
    this.dryRunError = "The deployment changed while you were reviewing. Check the changes again.";
    this.retryable = true;
  }

  /** The review on `history`: the current revision compared with the one opened, and the dry run. */
  async #build(token: number, history: DeploymentHistory): Promise<"ok" | "failed" | "changed" | "dropped"> {
    const target = this.opened;
    const subject = this.#subject;
    const ref = this.#ref;
    if (target === null || subject === null || ref === null) return "dropped";
    const revision = target.opened;
    const current = history.revisions.find((r) => r.current)?.revision ?? target.to;
    const generation = history.generation;
    this.#reviewGeneration = generation;
    const [compared, checked] = await Promise.allSettled([
      compareRevisions(ref.kubeconfig, subject.namespace, subject.name, current, revision, ref.cluster),
      rollbackDeployment(ref.kubeconfig, subject.namespace, subject.name, revision, generation, true, ref.cluster, ref.expected),
    ]);
    if (token !== this.#reviewSeq) return "dropped";
    if (!this.#inPlace(ref)) {
      this.closeRevision();
      return "dropped";
    }
    if (compared.status === "fulfilled") {
      this.review = compared.value;
      this.reviewError = null;
    } else {
      this.review = null;
      this.reviewError = errorMessage(compared.reason);
    }
    if (checked.status === "fulfilled") {
      this.dryRun = "ok";
      return "ok";
    }
    if (isRollbackChanged(checked.reason)) return "changed";
    this.dryRun = "failed";
    this.dryRunError = errorMessage(checked.reason);
    return "failed";
  }

  /** Wait for the newest read of the history, one started meanwhile included. */
  async #settled(): Promise<void> {
    while (this.#reading !== null) await this.#reading;
  }

  /** The cluster and the namespace selection are still the ones the request was made for. */
  #inPlace(ref: ClusterRef): boolean {
    return onScreen(ref) && app.namespaceKey === this.#filter;
  }

  /** Read the history; the newest read is kept in `#reading` while it runs. */
  #read(): Promise<void> {
    const reading: Promise<void> = this.#readOnce().finally(() => {
      if (this.#reading === reading) this.#reading = null;
    });
    this.#reading = reading;
    return reading;
  }

  async #readOnce(): Promise<void> {
    const subject = this.#subject;
    const ref = this.#ref;
    if (subject === null || ref === null) return;
    const seq = ++this.#seq;
    this.loading = true;
    this.error = null;
    let history: DeploymentHistory | null = null;
    let error: string | null = null;
    try {
      history = await deploymentHistory(ref.kubeconfig, subject.namespace, subject.name, ref.cluster);
    } catch (e) {
      error = errorMessage(e);
    }
    if (seq !== this.#seq) return;
    this.loading = false;
    if (!this.#inPlace(ref)) {
      // A switch runs, or the filter changed: nothing of it lands, and the
      // next show() asks again instead of waiting for this read.
      this.#stale = true;
      return;
    }
    this.history = history;
    this.error = error;
    if (history !== null) this.#followCurrent(history);
  }

  /**
   * A read changed what the open comparison compares (a new current revision):
   * compare again, the modal open; closed when its revision is no longer kept.
   */
  #followCurrent(history: DeploymentHistory): void {
    const opened = this.opened;
    if (opened === null) return;
    const target = comparisonTarget(history, opened.opened);
    if (target === null) {
      this.closeRevision();
      return;
    }
    if (target.from === opened.from && target.to === opened.to && target.relation === opened.relation) return;
    this.opened = target;
    void this.#compare();
  }

  async #compare(): Promise<void> {
    const target = this.opened;
    const subject = this.#subject;
    const ref = this.#ref;
    if (target === null || subject === null || ref === null) return;
    const seq = ++this.#compareSeq;
    this.comparisonLoading = true;
    this.comparisonError = null;
    let comparison: RevisionComparison | null = null;
    let error: string | null = null;
    try {
      comparison = await compareRevisions(
        ref.kubeconfig,
        subject.namespace,
        subject.name,
        target.from,
        target.to,
        ref.cluster,
      );
    } catch (e) {
      error = errorMessage(e);
    }
    if (seq !== this.#compareSeq) return;
    this.comparisonLoading = false;
    if (!this.#inPlace(ref)) {
      // Asked again with the history, once the switch is over.
      this.comparison = null;
      this.#stale = true;
      return;
    }
    this.comparison = comparison;
    this.comparisonError = error;
  }
}

export const rolloutHistory = new RolloutHistoryStore();
