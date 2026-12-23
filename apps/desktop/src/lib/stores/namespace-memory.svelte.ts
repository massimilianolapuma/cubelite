/**
 * "Remember namespaces" (#704 §10): one switch for the app, and the selection
 * of each cluster while it is on. Who writes says on which cluster; with the
 * switch off nothing is written and nothing comes back. A preference of this
 * window's, so in localStorage: the pop-out log windows share it and must not
 * write here.
 */

import { readMemory, toSaved, withEntry } from "#lib/namespace-memory.ts";
import type { NamespaceSelection } from "#lib/namespace-scope.ts";
import { persisted } from "./settings.svelte";

const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
/** Anything: each entry is read on its own, so that a bad one does not lose the others. */
const isAnything = (v: unknown): v is unknown => v !== undefined;

class NamespaceMemoryStore {
  readonly #on = persisted<boolean>("namespaces.remember", false, isBoolean);
  readonly #saved = persisted<unknown>("namespaces.byContext", {}, isAnything);
  readonly #memory = $derived(readMemory(this.#on.value ? this.#saved.value : {}));

  get on(): boolean {
    return this.#on.value;
  }

  turnOn(): void {
    this.#on.value = true;
  }

  /** Off remembers nothing, also for a later on. */
  turnOff(): void {
    this.#on.value = false;
    this.#saved.reset();
  }

  /** How many clusters have something remembered. */
  get count(): number {
    return this.#memory.size;
  }

  /** The selection remembered for `cluster`, null for all namespaces; undefined for none. */
  recall(cluster: string): NamespaceSelection | undefined {
    return this.#memory.get(cluster);
  }

  /** `cluster` shows `names` from now on: a choice, or what the app fell back to. */
  store(cluster: string, names: NamespaceSelection): void {
    if (this.on) this.#saved.value = toSaved(withEntry(this.#memory, cluster, names));
  }

  /**
   * `cluster` no longer has `gone`: what is remembered for it goes on without
   * them, and with none left the cluster opens on the default. Only from the
   * entry as it is now: one stored or forgotten since has none of them.
   */
  leaveOut(cluster: string, gone: readonly string[]): void {
    const names = this.recall(cluster) ?? [];
    const left = names.filter((name) => !gone.includes(name));
    if (left.length === names.length) return;
    this.#saved.value = toSaved(withEntry(this.#memory, cluster, left.length > 0 ? left : undefined));
  }

  /** Empties it; the switch stays on, and the next change is remembered. */
  forgetAll(): void {
    this.#saved.reset();
  }
}

export const namespaceMemory = new NamespaceMemoryStore();
