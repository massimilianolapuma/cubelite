/**
 * The namespaces remembered for each cluster (#704 §10): how they are saved,
 * and the words for those that are gone when a cluster reopens. Pure; the
 * memory itself is `stores/namespace-memory.svelte.ts`.
 */

import { saidNames } from "#lib/not-shown.ts";
import { fits, joined, normalize, type NamespaceSelection } from "#lib/namespace-scope.ts";

/** Context name → its selection, as saved. A list of several, so not a bare array: another mode can join `names`. */
export type SavedNamespaces = Record<string, { names: readonly string[] | null }>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * One saved entry as a selection; undefined for one that cannot be read, never
 * "all namespaces" in its place. A key beside `names` is a mode this version
 * does not know: read without it, the entry would show something else.
 */
function readEntry(entry: unknown): NamespaceSelection | undefined {
  if (!isRecord(entry) || !Object.hasOwn(entry, "names") || Object.keys(entry).length !== 1) return undefined;
  if (entry.names === null) return null;
  if (!Array.isArray(entry.names)) return undefined;
  const names = normalize(entry.names.filter((name): name is string => typeof name === "string"));
  return names !== null && fits(names) ? names : undefined;
}

/**
 * What is saved, by context, each entry on its own: one that cannot be read is
 * left out and the others stay. A Map: a context may be named `constructor` or
 * `__proto__` (#609).
 */
export function readMemory(saved: unknown): Map<string, NamespaceSelection> {
  const memory = new Map<string, NamespaceSelection>();
  if (!isRecord(saved)) return memory;
  for (const [context, entry] of Object.entries(saved)) {
    const names = readEntry(entry);
    if (names !== undefined) memory.set(context, names);
  }
  return memory;
}

/** The form `readMemory` reads; every context is a property of its own, `__proto__` too. */
export function toSaved(memory: ReadonlyMap<string, NamespaceSelection>): SavedNamespaces {
  return Object.fromEntries([...memory].map(([context, names]) => [context, { names }]));
}

/** `memory` with `names` for `context`; without that context for undefined. A new one: it is not changed. */
export function withEntry(
  memory: ReadonlyMap<string, NamespaceSelection>,
  context: string,
  names: NamespaceSelection | undefined,
): ReadonlyMap<string, NamespaceSelection> {
  const next = new Map(memory);
  if (names === undefined) next.delete(context);
  else next.set(context, names);
  return next;
}

export function clusterCount(count: number): string {
  return count === 1 ? "1 cluster" : `${count} clusters`;
}

/** Up to this many are named; of more, these and how many follow. */
const NAMES_SAID = 3;

function some(names: readonly string[]): string {
  return saidNames({ names: names.slice(0, NAMES_SAID), more: Math.max(0, names.length - NAMES_SAID) });
}

/** `where`: "this cluster", or its name. `every`: all the names, however many. */
export function leftOutText(names: readonly string[], where = "this cluster", every = false): string {
  const [are, they] = names.length === 1 ? ["is", "it was"] : ["are", "they were"];
  return `${every ? joined(names, "and") : some(names)} ${are} no longer on ${where}, so ${they} left out.`;
}

/**
 * The toast at a restore that left `gone` out. `left`: what is shown instead;
 * undefined when another toast says it.
 */
export function leftOutToast(cluster: string, gone: readonly string[], left: NamespaceSelection | undefined): string {
  if (left) return `${leftOutText(gone, cluster)} Showing ${some(left)}.`;
  const none =
    gone.length === 1
      ? `The namespace remembered for ${cluster} no longer exists (${gone[0]}).`
      : `None of the namespaces remembered for ${cluster} exist any more (${some(gone)}).`;
  return left === null ? `${none} Showing all namespaces.` : none;
}
