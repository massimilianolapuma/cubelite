/**
 * Which namespaces the app shows (#704): all of them, or a set of names. Pure;
 * the selection itself is `app.namespaces`, its identity `app.namespaceKey`.
 */

import { isNamespaceName } from "#lib/namespaces.ts";

/** null = all namespaces; otherwise one or more names, sorted, unique. Never empty. */
export type NamespaceSelection = readonly string[] | null;

/** The key of all namespaces; `*` can never be a namespace name. */
export const ALL_NAMESPACES_KEY = "*";

/**
 * `names` as a selection: sorted, each once, without what cannot be a
 * namespace name. No name left is all namespaces.
 */
export function normalize(names: readonly string[] | null): NamespaceSelection {
  // By code point, not by locale: the order is part of the key.
  const valid = [...new Set(names ?? [])].filter(isNamespaceName).sort();
  return valid.length > 0 ? valid : null;
}

/** The identity of a selection, and so of a load for it. No name holds a comma. */
export function selectionKey(selection: NamespaceSelection): string {
  return selection === null ? ALL_NAMESPACES_KEY : selection.join(",");
}

/** The one namespace selected; null for all or several, when rows of more than one can show. */
export function single(selection: NamespaceSelection): string | null {
  return selection?.length === 1 ? selection[0] : null;
}

/** Whether rows of `namespace` belong to the selection. */
export function includes(selection: NamespaceSelection, namespace: string): boolean {
  return selection === null || selection.includes(namespace);
}

/** "a", "a and b", "a, b or c". */
export function joined(names: readonly string[], word: "and" | "or"): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`;
}

/** Up to this many names are all said; of more, the first few and how many follow. */
const NAMES_SAID = 5;
const NAMES_SAID_OF_MANY = 3;

export interface SelectionWords {
  /** For the narrow chip: "all", "shop-api", "shop-api +2". */
  short: string;
  /** In full: "all namespaces", "shop-api, shop-web and shop-workers". */
  long: string;
  /** How many names are selected; 0 for all. */
  count: number;
}

/** The selection in words. */
export function describe(selection: NamespaceSelection): SelectionWords {
  if (selection === null) return { short: "all", long: "all namespaces", count: 0 };
  const count = selection.length;
  const short = count === 1 ? selection[0] : `${selection[0]} +${count - 1}`;
  const long =
    count <= NAMES_SAID
      ? joined(selection, "and")
      : `${count} selected, ${selection.slice(0, NAMES_SAID_OF_MANY).join(", ")} and ${count - NAMES_SAID_OF_MANY} more`;
  return { short, long, count };
}

/**
 * The namespace to ask a backend command for, while commands take one or all
 * (undefined). The only place a selection becomes that: delivery 2 of #704
 * gives the commands the whole selection and removes it. Several namespaces
 * throw: asking for all instead would list namespaces nobody selected.
 */
export function backendNamespace(selection: readonly string[]): string;
export function backendNamespace(selection: NamespaceSelection): string | undefined;
export function backendNamespace(selection: NamespaceSelection): string | undefined {
  if (selection === null) return undefined;
  if (selection.length === 1) return selection[0];
  throw new Error(`Listing ${selection.length} namespaces at once is not supported yet.`);
}
