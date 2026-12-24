/**
 * The clusters the user has opened, by context name, server and the kubeconfig
 * files that supply the context, its cluster and its user. Only those are
 * probed in the background: a probe runs the kubeconfig's exec plugin and sends
 * its credentials, and a file dropped in ~/.kube is merged without being asked
 * about. The name alone would not do: another file can give it another server,
 * or the same one with a plugin of its own. Saved, so that a restart goes on
 * checking what was opened before.
 *
 * Another CA is another cluster at that server. The rest of the connection (its
 * exec plugin with the environment, the proxy) is not kept, as only an opaque
 * value of this run stands for it: edited inside a file that was opened from, it
 * runs as it does for kubectl, since who can write that file is already trusted.
 */

import type { ContextInfo, ExpectedCluster } from "#lib/tauri.ts";
import { persisted, settings } from "./settings.svelte";

interface OpenedContext {
  name: string;
  /** Null when its cluster is defined nowhere. */
  server: string | null;
  /** The digest of its CA; null for none. */
  ca: string | null;
  /** The files that define it, its cluster and its user; null where none does. */
  source: string | null;
  clusterSource: string | null;
  userSource: string | null;
}

type Context = Pick<ContextInfo, "name" | keyof ExpectedCluster>;

function isOpenedContext(v: unknown): v is OpenedContext {
  if (typeof v !== "object" || v === null) return false;
  const { name, server, ca, source, clusterSource, userSource } = v as Partial<OpenedContext>;
  return (
    typeof name === "string" &&
    [server, ca, source, clusterSource, userSource].every((part) => part === null || typeof part === "string")
  );
}

/** What of a context's meaning is kept: a change of any of these makes it another cluster. */
function entryOf(context: Context): OpenedContext {
  return {
    name: context.name,
    server: context.cluster_server ?? null,
    ca: context.cluster_ca ?? null,
    source: context.source ?? null,
    clusterSource: context.cluster_source ?? null,
    userSource: context.user_source ?? null,
  };
}

/** `a` and `b` are the same cluster, reached in the same way with the same files' credentials. */
export function sameContext(a: Context, b: Context): boolean {
  return same(entryOf(a), entryOf(b)) && (a.connection_mark ?? null) === (b.connection_mark ?? null);
}

const same = (a: OpenedContext, b: OpenedContext) =>
  a.name === b.name &&
  a.server === b.server &&
  a.ca === b.ca &&
  a.source === b.source &&
  a.clusterSource === b.clusterSource &&
  a.userSource === b.userSource;

/** Each entry is read on its own, so that a bad one does not lose the others. Null: nothing saved yet. */
const isSaved = (v: unknown): v is unknown[] | null => v === null || Array.isArray(v);

class OpenedContextsStore {
  readonly #saved = persisted<unknown[] | null>("openedContexts", null, isSaved);
  readonly #opened = $derived((this.#saved.value ?? []).filter(isOpenedContext));

  /** The user has opened this context, on the server and from the files it has now. */
  has(context: Context): boolean {
    const entry = entryOf(context);
    return this.#opened.some((c) => same(c, entry));
  }

  /** The app connects to this context: from now on it is one the user has opened. */
  record(context: Context): void {
    if (this.has(context)) return;
    const entry = entryOf(context);
    const { name, server, ca } = entry;
    // The name was another cluster's: when that one was last seen is not said of this one.
    const before = this.#opened.filter((c) => c.name === name);
    if (before.length > 0 && !before.some((c) => c.server === server && c.ca === ca) && Object.hasOwn(settings.lastSeen.value, name)) {
      const seen = { ...settings.lastSeen.value };
      delete seen[name];
      settings.lastSeen.value = seen;
    }
    this.#saved.value = [...this.#opened, entry];
  }

  /**
   * The first contexts read after the upgrade to this list: those that had
   * answered a probe count as opened, on the server and from the files they have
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
