/**
 * What the answer of a list command means for the list that asked (#704): its
 * rows, who is missing from them, or that the list failed. The one place that
 * reads a `ScopedList`, so every list tells a partial failure the same way.
 */

import { errorMessage } from "#lib/errors.ts";
import { includes, single, type NamespaceSelection } from "#lib/namespace-scope.ts";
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
  refusedIn: readonly string[];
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
    const failure = { message, forbidden: isForbiddenError(message), refusedIn: [] };
    return { asked, items: null, missing: [], failure, answered: isRefusal(message) };
  }
  const { items, failed } = result.value;
  if (asked === null || failed.length < asked.length) return { asked, items, missing: failed, failure: null, answered: true };
  const refusedIn = failed.filter((f) => f.forbidden).map((f) => f.namespace);
  const other = failed.find((f) => !f.forbidden);
  const failure = { message: (other ?? failed[0]).message, forbidden: other === undefined, refusedIn };
  return { asked, items: null, missing: [], failure, answered: refusedIn.length > 0 };
}

/** Asks a list command for `asked` and reads its answer, however it ends. Never rejects. */
export async function ask<T>(asked: NamespaceSelection, call: () => Promise<ScopedList<T>>): Promise<ScopedAnswer<T>> {
  const [result] = await Promise.allSettled([(async () => call())()]);
  return settle(asked, result);
}

/**
 * The rows a list holds after `answer`. Those it got; none when it was refused
 * (they would be another namespace's, or no longer the user's to see); else
 * those of the last good load, under the error.
 */
export function kept<T extends { namespace: string }>(previous: T[], answer: ScopedAnswer<T>): T[] {
  const { asked, items, failure } = answer;
  if (failure === null) return items;
  if (failure.forbidden && answer.answered) return [];
  if (asked === null || single(asked) !== null) return previous;
  return previous.filter((row) => includes(asked, row.namespace) && !failure.refusedIn.includes(row.namespace));
}

/** `names` in parts of at most `size`. */
export function chunks(names: readonly string[], size: number): string[][] {
  const parts: string[][] = [];
  for (let at = 0; at < names.length; at += size) parts.push(names.slice(at, at + size));
  return parts;
}
