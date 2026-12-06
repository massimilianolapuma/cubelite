/**
 * A deployment's rollout history as the panel words it (#663 §3.1, §3.2):
 * the summary line of a revision, its "was N", the pods it still runs, the
 * note under the list, the comparison a row opens, and the rollback's review
 * (§3.3, §5, §6). Pure: the store reads, the components show.
 */

import { EMPTY } from "./empty";
import { parseImageRef, shortDigest } from "./image-ref";
import { changeLabel } from "./resource-editor";
import { deploymentStatus } from "./status";
import type {
  DeploymentHistory,
  DeploymentInfo,
  DiffHunk,
  DiffLine,
  FieldChange,
  ManagerInfo,
  OverrideChange,
  OverrideEdit,
  OverrideField,
  RevisionComparison,
  RevisionInfo,
} from "./tauri";

/** Rows the History section shows before "Show N older". */
export const VISIBLE_REVISIONS = 4;

/** One part of a revision's summary line: the container it is about, when one, and what changed. */
export interface SummaryPart {
  container: string | null;
  text: string;
}

/** What a row opens: revision `from` on the left of each arrow, `to` on the right. */
export interface ComparisonTarget {
  /** The revision whose row was opened: the modal's title. */
  opened: number;
  from: number;
  to: number;
  /**
   * `current`: an older revision against what runs now; `before`: the current
   * one against the one before it; `newest`: an older revision against the
   * newest, when none is marked current (the deployment's revision is missing
   * or names a revision not kept).
   */
  relation: "current" | "before" | "newest";
}

/** One row of a change grid: a field of a container, or a container without changes. */
export interface ChangeRow {
  key: string;
  container: string;
  /** A word after the container's name (`init`); null for none. */
  tag?: string | null;
  label?: string;
  before?: string | null;
  after?: string | null;
  /** The container has no change: the row says so instead of a field. */
  unchanged?: boolean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * An image change: the versions alone when the repository is the same, the
 * full references otherwise.
 */
export function imageChangeText(before: string | null, after: string | null): string {
  if (before !== null && after !== null) {
    const a = parseImageRef(before);
    const b = parseImageRef(after);
    if (a.repository === b.repository && a.version !== null && b.version !== null) {
      if (a.version !== b.version) return `${a.version} → ${b.version}`;
      // The same tag, another image: the digests tell them apart.
      if (a.tag !== null && b.tag !== null && a.digest !== null && b.digest !== null) {
        return `${a.tag}@${shortDigest(a.digest)} → ${b.tag}@${shortDigest(b.digest)}`;
      }
    }
  }
  return `${before ?? EMPTY} → ${after ?? EMPTY}`;
}

/** A field label inside a sentence: `memory limit`, `CPU request`. */
function inSentence(label: string): string {
  const [first, ...rest] = label.split(" ");
  const word = first === first.toUpperCase() ? first : first.toLowerCase();
  return [word, ...rest].join(" ");
}

/** `+1 −0 ~2` without the zeros: added, removed, changed. */
function signs(changes: FieldChange[]): string {
  const added = changes.filter((c) => c.before === null && c.after !== null).length;
  const removed = changes.filter((c) => c.before !== null && c.after === null).length;
  const changed = changes.length - added - removed;
  return [added ? `+${added}` : "", removed ? `−${removed}` : "", changed ? `~${changed}` : ""]
    .filter(Boolean)
    .join(" ");
}

/** The counts by kind of change, in the order the comparison lists them. */
function counts(changes: FieldChange[], probes: string[], otherFields: number): string[] {
  const of = (kind: FieldChange["kind"]) => changes.filter((c) => c.kind === kind);
  const parts: string[] = [];
  const images = of("image");
  if (images.length > 0) parts.push(plural(images.length, "image", "images"));
  const containers = of("container");
  if (containers.length > 0) parts.push(`container ${signs(containers)}`);
  const env = of("env");
  if (env.length > 0) parts.push(`env ${signs(env)}`);
  const resources = of("resources");
  if (resources.length > 2) parts.push(plural(resources.length, "resource", "resources"));
  else parts.push(...resources.map((c) => inSentence(c.label)));
  if (of("ports").length > 0) parts.push("ports");
  if (of("command").length > 0) parts.push("command");
  if (of("args").length > 0) parts.push("arguments");
  if (probes.length > 0) parts.push("probes");
  if (otherFields > 0) parts.push(plural(otherFields, "other field", "other fields"));
  return parts;
}

/** The one container all of `changes` and `probes` are about, when there is one and nothing else. */
function soleContainer(changes: FieldChange[], probes: string[], otherFields: number): string | null {
  if (otherFields > 0) return null;
  const names = new Set([...changes.map((c) => c.container), ...probes]);
  return names.size === 1 ? [...names][0] : null;
}

/**
 * What a revision changed from the one before it, in at most two parts, most
 * telling first (§3.1): an image change, then counts by kind of change. The
 * oldest revision kept has no predecessor: its parts are its images.
 */
export function summaryLine(revision: RevisionInfo): SummaryPart[] {
  const summary = revision.summary;
  if (summary === null) {
    const images = revision.images.map((i) => ({
      container: i.container,
      text: parseImageRef(i.image).version ?? EMPTY,
    }));
    if (images.length <= 2) return images;
    return [images[0], { container: null, text: plural(images.length - 1, "more image", "more images") }];
  }
  const { changes, probes, other_fields: otherFields } = summary;
  const image = changes.find((c) => c.kind === "image");
  const rest = changes.filter((c) => c !== image);
  const parts: SummaryPart[] = [];
  if (image !== undefined) parts.push({ container: image.container, text: imageChangeText(image.before, image.after) });
  // A second image change alone reads as one, not as a count.
  if (image !== undefined && rest.length === 1 && rest[0].kind === "image" && probes.length === 0 && otherFields === 0) {
    parts.push({ container: rest[0].container, text: imageChangeText(rest[0].before, rest[0].after) });
    return parts;
  }
  const words = counts(rest, probes, otherFields);
  if (words.length > 0) parts.push({ container: soleContainer(rest, probes, otherFields), text: words.join(" · ") });
  if (parts.length === 0) parts.push({ container: null, text: "no change to the pod template" });
  return parts;
}

/** `was 2`: the numbers a rollback brought the revision back from; null when none. */
export function wasText(revision: RevisionInfo): string | null {
  return revision.earlier_numbers.length > 0 ? `was ${revision.earlier_numbers.join(", ")}` : null;
}

/** `2 pods running` for an older revision that still has pods (a rollout draining); null otherwise. */
export function podsRunning(revision: RevisionInfo): string | null {
  if (revision.current || revision.replicas <= 0) return null;
  return `${plural(revision.replicas, "pod", "pods")} running`;
}

/** `7 revisions`. */
export function revisionCount(n: number): string {
  return plural(n, "revision", "revisions");
}

/** The note under the list: how many old revisions Kubernetes keeps, and whether older ones went. */
export function historyNote(history: DeploymentHistory): string {
  const limit = history.history_limit;
  // Without a revision marked current, the newest stands for it, as in the comparison.
  const marked = history.revisions.some((r) => r.current);
  const old = marked
    ? history.revisions.filter((r) => !r.current).length
    : Math.max(0, history.revisions.length - 1);
  let note =
    limit <= 0
      ? "Kubernetes keeps no old revisions of this deployment."
      : `Kubernetes keeps the last ${limit === 1 ? "old revision" : `${limit} old revisions`} of this deployment${
          old >= limit ? "; older ones were deleted." : "."
        }`;
  const n = history.without_number;
  if (n > 0) {
    note += ` ${plural(n, "ReplicaSet", "ReplicaSets")} without a revision number ${n === 1 ? "is" : "are"} not shown.`;
  }
  return note;
}

/** The history of a deployment with one revision only. */
export const ONLY_CURRENT =
  "Only the current revision. Earlier ones were deleted, or this deployment has not changed since it was created.";

/** `2 h ago`, `yesterday`, `3 days ago`; empty for an unknown time. */
export function relativeTime(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (iso === "" || Number.isNaN(then)) return EMPTY;
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

/** The exact time, for the title of a relative one; empty for an unknown time. */
export function exactTime(iso: string, locale?: string, timeZone?: string): string {
  const date = new Date(iso);
  if (iso === "" || Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(date);
}

/**
 * What the row of `opened` compares (§3.2): an older revision with the
 * current one (the newest when none is marked), the current one with the
 * revision before it. Null when there is nothing to compare with.
 */
export function comparisonTarget(history: DeploymentHistory, opened: number): ComparisonTarget | null {
  const revisions = history.revisions;
  const index = revisions.findIndex((r) => r.revision === opened);
  if (index < 0) return null;
  const marked = revisions.find((r) => r.current);
  const current = marked ?? revisions[0];
  if (current.revision !== opened) {
    return { opened, from: opened, to: current.revision, relation: marked ? "current" : "newest" };
  }
  const before = revisions[index + 1];
  return before === undefined ? null : { opened, from: before.revision, to: opened, relation: "before" };
}

/** `Compared with revision 7, current`. */
export function comparedWithLine(target: ComparisonTarget): string {
  if (target.relation === "current") return `Compared with revision ${target.to}, current`;
  if (target.relation === "newest") return `Compared with revision ${target.to}, the newest`;
  return `Compared with revision ${target.from}, before it`;
}

/** What the modal says when the two templates are the same. */
export function sameTemplateSentence(target: ComparisonTarget): string {
  if (target.relation === "current") return `Revision ${target.opened} has the same pod template as the current one.`;
  if (target.relation === "newest") {
    return `Revision ${target.opened} has the same pod template as revision ${target.to}, the newest.`;
  }
  return `Revision ${target.opened} has the same pod template as revision ${target.from}.`;
}

/** The comparison's field changes as grid rows, container by container; a container without changes says so. */
export function comparisonRows(comparison: RevisionComparison): ChangeRow[] {
  const id = (name: string, init: boolean) => (init ? `init:${name}` : name);
  const row = (c: FieldChange): ChangeRow => ({
    key: `${id(c.container, c.init)}/${c.label}`,
    container: c.container,
    tag: c.init ? "init" : null,
    label: c.label,
    before: c.before,
    after: c.after,
  });
  const rows: ChangeRow[] = [];
  const shown = new Set<FieldChange>();
  for (const container of comparison.containers) {
    const own = comparison.changes.filter((c) => c.container === container.name && c.init === container.init);
    own.forEach((c) => shown.add(c));
    if (own.length === 0) {
      rows.push({ key: id(container.name, container.init), container: container.name, tag: container.init ? "init" : null, unchanged: true });
    } else {
      rows.push(...own.map(row));
    }
  }
  rows.push(...comparison.changes.filter((c) => !shown.has(c)).map(row));
  return rows;
}

/** The YAML hunks, the hunks of one path together under it. */
export function hunkGroups(other: DiffHunk[]): { path: string; hunks: DiffLine[][] }[] {
  const groups: { path: string; hunks: DiffLine[][] }[] = [];
  for (const hunk of other) {
    const group = groups.find((g) => g.path === hunk.path);
    if (group) group.hunks.push(hunk.lines);
    else groups.push({ path: hunk.path, hunks: [hunk.lines] });
  }
  return groups;
}

/** The core's refusal to list ReplicaSets: a state of the section, not an error to retry. */
export function isNotAllowed(message: string): boolean {
  return message.startsWith("Not allowed to list ReplicaSets");
}

// --- The rollback (#663 §3.2, §3.3, §5, §6) ---

/** Why Kubernetes would ignore the rollback, on the button (§3.2). */
export const PAUSED_REASON = "The deployment is paused. Resume it before rolling back.";

/**
 * Whether the comparison offers "Roll back to revision N", and why it is off
 * when it is: only against what runs now (the current revision's own row has
 * none), off on a read-only cluster (`lock`, #662) and on a paused deployment.
 */
export function rollbackReason(
  history: DeploymentHistory,
  target: ComparisonTarget,
  lock: string | null,
): { offered: boolean; blocked: string | null } {
  if (target.relation !== "current") return { offered: false, blocked: null };
  return { offered: true, blocked: lock ?? (history.paused ? PAUSED_REASON : null) };
}

/** The number the revision rolled back to takes: one above the highest kept. */
export function nextRevision(history: DeploymentHistory): number {
  return Math.max(0, ...history.revisions.map((r) => r.revision)) + 1;
}

/** `Roll back to revision 5 · api`: the number before the name, so a long name never hides it. */
export function rollbackTitle(name: string, revision: number): string {
  return `Roll back to revision ${revision} · ${name}`;
}

/** `Revision 5 becomes revision 8, the current one.` */
export function newRevisionSentence(revision: number, next: number): string {
  return `Revision ${revision} becomes revision ${next}, the current one.`;
}

/** The YAML differences the review counts instead of repeating; null when none. */
export function otherDifferences(n: number): string | null {
  if (n <= 0) return null;
  return `(and ${plural(n, "other difference", "other differences")} in the pod template)`;
}

/** What the tool that manages the workload does after a rollback (§5): the facts of `managerSentence`, rollback words. */
export function rollbackManagerSentence(manager: ManagerInfo): string {
  switch (manager.kind) {
    case "argo_cd":
      return "Argo CD manages this workload. If self-heal is on, it will put the current revision back at its next sync.";
    case "flux_kustomization":
      return "Flux manages this workload. It will put the current revision back at its next reconciliation.";
    case "flux_helm_release":
      return "Flux manages this workload through a Helm release. The rollback stays until the next upgrade of the release, or less if drift detection is on.";
    case "helm": {
      const who = manager.release === null ? "A Helm release" : `Helm release \`${manager.release}\``;
      return `${who} manages this workload. Helm does not see the rollback: the release still records the current revision, and its next upgrade replaces this one.`;
    }
    case "possibly_managed":
      return "This workload carries labels that GitOps tools use, but no tool was recognised. If one applies it, the rollback will be undone.";
    case "none":
      return "Nothing that manages this workload was recognised. The rollback stays until something applies the deployment again.";
  }
}

/** A rollout still running or stalled: the rollback replaces it. Null when none runs. */
export function rolloutInProgressSentence(deployment: DeploymentInfo): string | null {
  const rollout = deploymentStatus(deployment).rollout;
  if (rollout === null) return null;
  const updated = Math.min(rollout.updated, rollout.desired);
  return `A rollout is in progress (${updated} of ${plural(rollout.desired, "pod", "pods")} updated). Rolling back replaces it.`;
}

/** `memory limit`, `` `api` memory limit `` when the values span containers. */
function overrideLabel(f: OverrideField, named: boolean): string {
  const label = changeLabel(f);
  return named ? `\`${f.container}\` ${inSentence(label)}` : label;
}

/** A value, or what not set reads as: `no limit`, `no request`. */
function overrideValue(f: OverrideField): string {
  return f.value ?? `no ${f.field}`;
}

/** `a`, `a and b`, `a, b and c`. */
function listed(parts: string[]): string {
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * What the rollback does to the override mark of #650 (§6), when it does
 * anything: the values CubeLite changed go back, so the mark no longer
 * applies, or come back, so it applies again. Null when the mark is not touched.
 */
export function overrideSentence(change: OverrideChange | null): string | null {
  if (change === null) return null;
  const fields = change.fields;
  if (fields.length === 0) {
    return change.applies
      ? "The requests and limits go back to the values CubeLite set: the override mark applies again."
      : "The requests and limits go back to values CubeLite did not set: the override mark no longer applies.";
  }
  const named = new Set(fields.map((f) => f.container)).size > 1;
  const parts = fields.map((f, i) => {
    const label = overrideLabel(f, named);
    const value = overrideValue(f);
    if (i === 0) return `${label} goes back to ${value}`;
    return `${named ? label : inSentence(label)} to ${value}`;
  });
  const what = listed(parts);
  if (change.applies) {
    return `${what}, ${fields.length === 1 ? "the value" : "the values"} CubeLite set: the override mark applies again.`;
  }
  // The edit's name is its verb: raised, lowered, set, removed, changed.
  const verb: OverrideEdit = fields.length === 1 ? fields[0].edit : "changed";
  return `${what}, which CubeLite had ${verb}: the override mark no longer applies.`;
}

/**
 * The toast of a rollback, with the number the revision takes. `where` is
 * `elsewhere()`'s: the cluster is named when it is no longer on screen (#685).
 */
export function rollbackToast(name: string, revision: number, where: string, next: number): string {
  return `${name} rolled back to revision ${revision}${where} (now revision ${next})`;
}
