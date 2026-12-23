/**
 * What the answer of a list command means for the list that asked (#704): its
 * rows, who is missing from them, or that the list failed. The one place that
 * reads a `ScopedList`, so every list tells a partial failure the same way.
 */

import { errorMessage } from "#lib/errors.ts";
import { includes, type NamespaceSelection } from "#lib/namespace-scope.ts";
import { isForbiddenError, isRefusal } from "#lib/overview-summary.ts";
import type { NamespaceFailure, ScopedList } from "#lib/tauri.ts";

/** Why a list has no rows to show. */
export interface ListFailure {
  message: string;
  /** The user may not list it: shown as a refusal, not as an error to retry. */
  forbidden: boolean;
}

export interface WholeFailure extends ListFailure {
  /** Of a set, the namespaces whose rows are not the user's to see. */
  refused: readonly NamespaceFailure[];
}

export type ScopedAnswer<T> = {
  asked: NamespaceSelection;
  /** The namespaces `items` lacks; empty when none answered: `failure` tells that. */
  missing: NamespaceFailure[];
  /** The cluster is there: it sent rows, or refused them (a 403) to this user. */
  answered: boolean;
} & (
  | { /** The rows of the namespaces that answered. */ items: T[]; failure: null }
  | { /** None answered. */ items: null; failure: WholeFailure }
);

/** Reads the settled call of a list command asked for `asked`. */
export function settle<T>(asked: NamespaceSelection, result: PromiseSettledResult<ScopedList<T>>): ScopedAnswer<T> {
  if (result.status === "rejected") {
    // All namespaces, or a call that never got to ask: only the text says why.
    const message = errorMessage(result.reason);
    const failure = { message, forbidden: isForbiddenError(message), refused: [] };
    return { asked, items: null, missing: [], failure, answered: isRefusal(message) };
  }
  const { items, failed } = result.value;
  if (asked === null || failed.length < asked.length) return { asked, items, missing: failed, failure: null, answered: true };
  const refused = failed.filter((f) => f.forbidden);
  const other = failed.find((f) => !f.forbidden);
  const failure = { message: (other ?? failed[0]).message, forbidden: other === undefined, refused };
  return { asked, items: null, missing: [], failure, answered: refused.length > 0 };
}

/** Asks a list command for `asked` and reads its answer, however it ends. Never rejects. */
export async function ask<T>(asked: NamespaceSelection, call: () => Promise<ScopedList<T>>): Promise<ScopedAnswer<T>> {
  const [result] = await Promise.allSettled([(async () => call())()]);
  return settle(asked, result);
}

/** What the rows a list holds were read for; no rows there is a reading too. */
export interface HeldFor {
  /** The selection. */
  of: NamespaceSelection;
  /** The namespaces of it the rows lack: they did not answer, or refused since. */
  without: readonly NamespaceFailure[];
}

/** No rows held: none was read, or they were dropped. */
export const NOTHING_HELD: HeldFor = { of: [], without: [] };

/**
 * The rows a list holds after `answer`, and what for. Those it got; none when
 * it was refused (they would be another namespace's, or no longer the user's to
 * see); else those of the last good load, under the error, when that load was
 * for all that is selected now: the rows of one namespace are not those of all.
 * `selected` is what the list is for: all namespaces may be asked one by one.
 */
export function kept<T extends { namespace: string }>(
  previous: T[],
  held: HeldFor,
  selected: NamespaceSelection,
  answer: ScopedAnswer<T>,
): { rows: T[]; held: HeldFor } {
  const { items, missing, failure } = answer;
  if (failure === null) return { rows: items, held: { of: selected, without: missing } };
  const none = { rows: [], held: NOTHING_HELD };
  if (failure.forbidden && answer.answered) return none;
  const covered = selected === null ? held.of === null : selected.every((ns) => includes(held.of, ns));
  if (!covered) return none;
  const isRefused = (ns: string) => failure.refused.some((f) => f.namespace === ns);
  const without = [
    ...held.without.filter((f) => includes(selected, f.namespace) && !isRefused(f.namespace)),
    ...failure.refused,
  ];
  // Nothing of what is selected was ever read.
  if (selected?.every((ns) => without.some((f) => f.namespace === ns))) return none;
  const rows = previous.filter((row) => includes(selected, row.namespace) && !isRefused(row.namespace));
  return { rows, held: { of: selected, without } };
}

/** `names` in parts of at most `size`. */
export function chunks(names: readonly string[], size: number): string[][] {
  const parts: string[][] = [];
  for (let at = 0; at < names.length; at += size) parts.push(names.slice(at, at + size));
  return parts;
}
