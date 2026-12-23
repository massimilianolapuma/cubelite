/**
 * The words for the namespaces a list lacks (#704 §8): some answered, these did
 * not. Said once above the rows, and once on the Overview, so what is on screen
 * never passes for all there is.
 */

import { joined } from "#lib/namespace-scope.ts";
import type { NamespaceFailure } from "#lib/tauri.ts";

/** One sentence: `before`, the names (and "N more"), `after`. */
export interface NotShown {
  /** The same sentence's, whatever namespaces it names: opened details and the focus stay with it. */
  key: string;
  before: string;
  /** The names said, `more` of them left to the details. */
  names: readonly string[];
  more: number;
  after: string;
  /** Asking again may help: not for a refusal. */
  retry: boolean;
  /** Every namespace, when the sentence does not say it all; `message`, why that one failed. */
  details: readonly { namespace: string; message: string | null }[] | null;
}

/** Up to this many namespaces are named; the details have the others. */
const NAMES_SAID = 3;
/** A reason longer than this is cut: kube's errors quote the whole request. */
const REASON_SAID = 120;

/** The part of a sentence between `before` and `after`: "a, b, c and 77 more". */
export function saidNames({ names, more }: Pick<NotShown, "names" | "more">): string {
  return more > 0 ? `${names.join(", ")} and ${more} more` : joined(names, "and");
}

/** The sentence as text. */
export function spoken(s: NotShown): string {
  return `${s.before}${saidNames(s)}${s.after}`;
}

function sentence(
  key: string,
  before: string,
  failures: readonly NamespaceFailure[],
  after: string,
  { retry = false, reasons = false } = {},
): NotShown {
  const more = Math.max(0, failures.length - NAMES_SAID);
  const details =
    more > 0 || reasons
      ? failures.map(({ namespace, message, forbidden }) => ({ namespace, message: forbidden ? null : message }))
      : null;
  return { key, before, names: failures.slice(0, NAMES_SAID).map((f) => f.namespace), more, after, retry, details };
}

/** What a list says of `missing`: the refused namespaces, then those that failed. */
export function notShown(plural: string, missing: readonly NamespaceFailure[]): NotShown[] {
  const refused = missing.filter((f) => f.forbidden);
  const failed = missing.filter((f) => !f.forbidden);
  const before = `Not shown: ${plural} in `;
  const said: NotShown[] = [];
  if (refused.length > 0) said.push(sentence("refused", before, refused, ". You are not allowed to list them."));
  if (failed.length > 0) {
    const reason = failed[0].message.trim().replace(/\.$/, "");
    const cut = reason.length > REASON_SAID;
    const after = cut ? `: ${reason.slice(0, REASON_SAID).trimEnd()}…` : `: ${reason}.`;
    const reasons = cut || failed.some((f) => f.message !== failed[0].message);
    said.push(sentence("failed", before, failed, after, { retry: true, reasons }));
  }
  return said;
}

/**
 * What the Overview's figures leave out. Lists that lack the same namespaces
 * share a sentence, and when every list does, the names are enough.
 */
export function notCounted(lists: readonly { plural: string; missing: readonly NamespaceFailure[] }[]): NotShown[] {
  const said: NotShown[] = [];
  for (const forbidden of [true, false]) {
    const groups = new Map<string, { plurals: string[]; failures: NamespaceFailure[] }>();
    for (const { plural, missing } of lists) {
      const failures = missing.filter((f) => f.forbidden === forbidden);
      if (failures.length === 0) continue;
      const names = failures.map((f) => f.namespace).join(",");
      const group = groups.get(names) ?? { plurals: [], failures };
      group.plurals.push(plural);
      groups.set(names, group);
    }
    for (const { plurals, failures } of groups.values()) {
      const of = plurals.length === lists.length ? "" : `${joined(plurals, "and")} in `;
      const why = forbidden ? "not allowed" : "not loaded";
      said.push(sentence(`${why} ${plurals[0]}`, `Not counted: ${of}`, failures, ` (${why}).`));
    }
  }
  return said;
}

/**
 * The lists the Overview has no fresh figures of: their load failed as a whole,
 * and not for a refusal, which their own place says. `stale`: the figures shown
 * are those of the last load that worked.
 */
export function notRead(lists: readonly { plural: string; stale: boolean }[]): NotShown[] {
  return [false, true].flatMap((stale) => {
    const names = lists.filter((l) => l.stale === stale).map((l) => l.plural);
    if (names.length === 0) return [];
    const before = stale ? "Not up to date: " : "Not loaded: ";
    return [{ key: before, before, names, more: 0, after: ".", retry: false, details: null }];
  });
}
