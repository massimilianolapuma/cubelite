/**
 * What the namespace menu lists and what its rows do to the selection (#704):
 * pure, the menu itself is `ui/NamespaceMenu.svelte`.
 */

import { ALL_NAMESPACES_KEY, joined, MAX_NAMESPACES, normalize, type NamespaceSelection } from "#lib/namespace-scope.ts";

/** From this many on, the menu says that all namespaces may be lighter: each has lists and watches of its own. */
export const MANY_NAMESPACES = 20;

export type NamespaceRow =
  /** All namespaces: exclusive, it clears the others. */
  | { kind: "all"; key: string }
  /** Checks, or unchecks, every namespace the filter shows. */
  | { kind: "shown"; key: string; names: readonly string[] }
  /** Adds the typed name, where the namespaces cannot be listed. */
  | { kind: "add"; key: string; name: string }
  /** `top`: selected when the menu opened. */
  | { kind: "namespace"; key: string; name: string; top: boolean };

/** The selection with `names` checked, or unchecked; without the last one it is all namespaces. */
export function withNames(selection: NamespaceSelection, names: readonly string[], checked: boolean): NamespaceSelection {
  if (checked) return normalize([...(selection ?? []), ...names]);
  const gone = new Set(names);
  return normalize((selection ?? []).filter((name) => !gone.has(name)));
}

/** All of `names` are checked. */
export function allChecked(selection: NamespaceSelection, names: readonly string[]): boolean {
  const checked = new Set(selection ?? []);
  return names.every((name) => checked.has(name));
}

/** `lists` as one, each name once, in the order of a selection: A to Z by code point. */
export function sortedNames(...lists: (readonly string[])[]): string[] {
  return [...(normalize(lists.flat()) ?? [])];
}

/**
 * The rows of the menu. `names`: every name it knows, in order. `opened`: the
 * ones selected when it opened, which come first and stay there: a row does not
 * move under the pointer when it is checked. `shown`: the names the filter
 * leaves, all of them without one.
 */
export function menuRows(from: {
  shown: readonly string[];
  opened: readonly string[];
  filtering: boolean;
  add: string | null;
}): NamespaceRow[] {
  const top = new Set(from.opened);
  const row = (name: string): NamespaceRow => ({ kind: "namespace", key: `ns/${name}`, name, top: top.has(name) });
  const rows: NamespaceRow[] = [];
  if (!from.filtering) rows.push({ kind: "all", key: ALL_NAMESPACES_KEY });
  if (from.add !== null) rows.push({ kind: "add", key: "add", name: from.add });
  // Of one name, its own box does the same.
  if (from.filtering && from.shown.length > 1) rows.push({ kind: "shown", key: "shown", names: from.shown });
  rows.push(...from.shown.filter((name) => top.has(name)).map(row), ...from.shown.filter((name) => !top.has(name)).map(row));
  return rows;
}

/** A line goes between two rows of a different sort: the choices, the selected ones, the others. */
export function separated(row: NamespaceRow, previous: NamespaceRow | undefined): boolean {
  const sort = (r: NamespaceRow) => (r.kind === "namespace" ? `ns/${r.top}` : "choice");
  return previous !== undefined && sort(row) !== sort(previous);
}

/** The footer's first words. */
export function selectedWords(selection: NamespaceSelection): string {
  return selection === null ? "All namespaces" : `${selection.length} selected`;
}

/** The same for a screen reader, which hears it after each change. */
export function selectedAloud(selection: NamespaceSelection): string {
  if (selection === null) return "All namespaces";
  return selection.length === 1 ? "1 namespace selected" : `${selection.length} namespaces selected`;
}

/** What Enter and Space do on the highlighted row, for the footer. */
export function keyWords(row: NamespaceRow | undefined, on: boolean): string[] {
  if (row === undefined) return [];
  if (row.kind === "add") return ["Enter or Space add it"];
  if (row.kind === "shown") return [`Enter or Space ${on ? "uncheck" : "check"} them`];
  // It is left by checking a namespace: checked, Space does nothing to it.
  if (row.kind === "all") return ["Enter show all", ...(on ? [] : ["Space check"])];
  return ["Enter only this", on ? "Space remove" : "Space add"];
}

/**
 * Why a change to `count` namespaces was not made. The core refuses a longer
 * set, so this is the one thing the menu does not do; it says what does.
 * `allRefused`: all namespaces is no way out for this user.
 */
export function limitText(count: number, filtering: boolean, allRefused: boolean): string {
  const all = filtering ? "clear the filter and choose All namespaces" : "choose All namespaces";
  const way = allRefused ? "To see others, uncheck some first." : `To see more, ${all}.`;
  return `Not checked: that would be ${count} namespaces, and ${MAX_NAMESPACES} is the most that can be selected. ${way}`;
}

/** What a large set costs; `allRefused`: all namespaces is no way out for this user. */
export function manyText(count: number, allRefused: boolean): string {
  const cost = `${count} namespaces are listed and watched one by one.`;
  return allRefused ? cost : `${cost} All namespaces may be lighter here.`;
}

/** Every selected name, for the chip's tooltip. */
export function tooltip(selection: NamespaceSelection): string {
  return selection === null ? "All namespaces" : joined(selection, "and");
}
