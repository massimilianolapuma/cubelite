import type { KubeconfigLoadError, KubeconfigOrigin, KubeconfigSource } from "#lib/tauri.ts";

/** Append `added` to `current`: trimmed, non-blank, deduplicated, order kept. */
export function addPaths(current: string[], added: readonly string[]): string[] {
  const out = [...current];
  for (const raw of added) {
    const p = raw.trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

export function removePath(current: string[], path: string): string[] {
  return current.filter((p) => p !== path);
}

/** The macOS "seed then edit" rule: an empty custom list starts from the resolved files. */
export function seedIfEmpty(custom: string[], resolved: readonly string[]): string[] {
  return custom.length > 0 ? custom : [...resolved];
}

const LOAD_ERROR_KINDS: readonly unknown[] = ["missing", "unreadable"];
const ORIGINS: readonly unknown[] = ["custom", "env", "default"];

/**
 * `kubeconfig_sources`' typed error (#740), matched on its fields, never on
 * the text: `kind` "missing" is "no context found" (#630), "unreadable" a file
 * that cannot be read.
 */
export function isKubeconfigLoadError(e: unknown): e is KubeconfigLoadError {
  if (typeof e !== "object" || e === null) return false;
  const { kind, origin, spec, message } = e as Record<string, unknown>;
  return (
    LOAD_ERROR_KINDS.includes(kind) &&
    ORIGINS.includes(origin) &&
    typeof spec === "string" &&
    typeof message === "string"
  );
}

export function originLabel(origin: KubeconfigOrigin): string {
  switch (origin) {
    case "custom":
      return "Custom list";
    case "env":
      return "From KUBECONFIG";
    default:
      return "From ~/.kube";
  }
}

/**
 * Clusters and users `source` defines differently from an earlier file, as
 * `cluster <name>` / `user <name>` labels in that order.
 */
export function redefinedEntries(
  source: Pick<KubeconfigSource, "redefined_clusters" | "redefined_users">,
): string[] {
  return [
    ...(source.redefined_clusters ?? []).map((name) => `cluster ${name}`),
    ...(source.redefined_users ?? []).map((name) => `user ${name}`),
  ];
}
