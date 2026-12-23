import type { NamespaceFailure, ScopedList } from "#lib/tauri.ts";

/** What a list command answers in a test: its items, and the namespaces that did not answer. */
export function scoped<T>(items: T[], failed: NamespaceFailure[] = []): ScopedList<T> {
  return { items, failed };
}
