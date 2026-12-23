/**
 * What this session has learned about the namespaces of each cluster (#764),
 * for the namespace menu: the names typed there, the remembered ones it no
 * longer has (#704), and whether the cluster refused a list of all namespaces.
 * Kept by context, so one cluster's names never show on another and are there
 * again after a switch back. Not saved.
 */

import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { normalize } from "#lib/namespace-scope.ts";

class NamespaceAccessStore {
  readonly #typed = new SvelteMap<string, readonly string[]>();
  readonly #leftOut = new SvelteMap<string, readonly string[]>();
  readonly #allRefused = new SvelteSet<string>();

  /** The names typed on `cluster`, in the order they were typed. */
  typedOn(cluster: string): readonly string[] {
    return this.#typed.get(cluster) ?? [];
  }

  /** Keep a name typed on `cluster`. */
  remember(cluster: string, namespace: string): void {
    const names = this.typedOn(cluster);
    if (!names.includes(namespace)) this.#typed.set(cluster, [...names, namespace]);
  }

  /** The last list of the pods of all namespaces that `cluster` answered was refused. */
  allRefused(cluster: string): boolean {
    return this.#allRefused.has(cluster);
  }

  setAllRefused(cluster: string, refused: boolean): void {
    if (refused) this.#allRefused.add(cluster);
    else this.#allRefused.delete(cluster);
  }

  /** The remembered namespaces left out on `cluster` because it no longer has them (#704 §5.6), A to Z. */
  leftOutOn(cluster: string): readonly string[] {
    return this.#leftOut.get(cluster) ?? [];
  }

  /** Those of a later restore join the earlier ones. */
  addLeftOut(cluster: string, names: readonly string[]): void {
    this.#leftOut.set(cluster, normalize([...this.leftOutOn(cluster), ...names]) ?? []);
  }

  /** `cluster` means another server now: what the old one showed is not known of it. */
  forget(cluster: string): void {
    this.#typed.delete(cluster);
    this.#leftOut.delete(cluster);
    this.#allRefused.delete(cluster);
  }

  reset(): void {
    this.#typed.clear();
    this.#leftOut.clear();
    this.#allRefused.clear();
  }
}

export const namespaceAccess = new NamespaceAccessStore();
