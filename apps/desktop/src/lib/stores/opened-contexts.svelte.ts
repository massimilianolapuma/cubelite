/**
 * The clusters the user has opened, by context name, server and kubeconfig
 * file. Only those, and the active one, are probed in the background: a probe
 * runs the kubeconfig's exec plugin and sends its credentials, and a file
 * dropped in ~/.kube is merged without being asked about. The name alone would
 * not do: another file can give it another server, or the same one with a
 * plugin of its own. Saved, so that a restart goes on checking what was opened
 * before.
 *
 * An exec command edited inside a file that was opened from is not noticed, and
 * runs as it does for kubectl: who can write that file is already trusted.
 */

import type { ContextInfo } from "#lib/tauri.ts";
import { persisted, settings } from "./settings.svelte";

interface OpenedContext {
  name: string;
  server: string;
  /** The file that defines it; null when the backend does not say. */
  source: string | null;
}

type Context = Pick<ContextInfo, "name" | "cluster_server" | "source">;

function isOpenedContext(v: unknown): v is OpenedContext {
  if (typeof v !== "object" || v === null) return false;
  const { name, server, source } = v as Partial<OpenedContext>;
  return typeof name === "string" && typeof server === "string" && (source === null || typeof source === "string");
}
/** Each entry is read on its own, so that a bad one does not lose the others. Null: nothing saved yet. */
const isSaved = (v: unknown): v is unknown[] | null => v === null || Array.isArray(v);

class OpenedContextsStore {
  readonly #saved = persisted<unknown[] | null>("openedContexts", null, isSaved);
  readonly #opened = $derived((this.#saved.value ?? []).filter(isOpenedContext));

  /** The user has opened this context, on the server and from the file it has now. */
  has({ name, cluster_server, source = null }: Context): boolean {
    return this.#opened.some((c) => c.name === name && c.server === cluster_server && c.source === source);
  }

  /** The app connects to this context: from now on it is one the user has opened. */
  record(context: Context): void {
    const { name, cluster_server: server, source = null } = context;
    if (server === null || this.has(context)) return;
    // The name was another cluster's: when that one was last seen is not said of this one.
    const before = this.#opened.filter((c) => c.name === name);
    if (before.length > 0 && !before.some((c) => c.server === server) && Object.hasOwn(settings.lastSeen.value, name)) {
      const seen = { ...settings.lastSeen.value };
      delete seen[name];
      settings.lastSeen.value = seen;
    }
    this.#saved.value = [...this.#opened, { name, server, source }];
  }

  /**
   * The first contexts read after the upgrade to this list: those that had
   * answered a probe count as opened, on the server and from the file they have
   * now, so that their health does not go. Once: later contexts have to be opened.
   */
  seed(contexts: readonly Context[]): void {
    if (this.#saved.value !== null || contexts.length === 0) return;
    this.#saved.value = [];
    for (const c of contexts) if (Object.hasOwn(settings.lastSeen.value, c.name)) this.record(c);
  }

  /** For tests. */
  reset(): void {
    this.#saved.reset();
  }
}

export const openedContexts = new OpenedContextsStore();
