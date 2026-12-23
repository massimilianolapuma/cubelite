/**
 * Namespaces of a cluster whose namespace list the user may not read (#764):
 * which ones the menu offers, what a typed text means, and the words for the
 * namespace the app falls back to.
 */

/** A DNS-1123 label, what a namespace name must be (`names.rs` checks the same). */
export function isNamespaceName(text: string): boolean {
  return text.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(text);
}

/** What the menu says of a text that is not a namespace name. */
export const NAMESPACE_NAME_RULE =
  "A namespace name has lowercase letters, digits and '-' (not first or last), up to 63 characters.";

/** The rows without a namespace list: the context's own first, if it is a name at all, the others A to Z. */
export function offeredNamespaces(from: {
  /** The namespace of the kubeconfig context. */
  context: string;
  /** The selected one; null for all. */
  selected: string | null;
  /** Those typed on this cluster since the app started. */
  typed: readonly string[];
}): string[] {
  const others = new Set(from.selected === null ? from.typed : [...from.typed, from.selected]);
  others.delete(from.context);
  return [...(isNamespaceName(from.context) ? [from.context] : []), ...[...others].sort((a, b) => a.localeCompare(b))];
}

export interface NamespaceMatch {
  /** The text typed, without the spaces around it. */
  text: string;
  /** The names that contain it; all of them for an empty text. */
  shown: string[];
  /** The text as a name to add: valid and not listed yet; null otherwise. */
  add: string | null;
  /** There is a text and it cannot be a namespace name. */
  invalid: boolean;
}

/** What a typed text finds among `names`, and whether it is a name to add. */
export function matchNamespaces(names: readonly string[], typed: string): NamespaceMatch {
  const text = typed.trim();
  const needle = text.toLowerCase();
  const valid = isNamespaceName(text);
  return {
    text,
    shown: names.filter((n) => n.includes(needle)),
    add: valid && !names.includes(text) ? text : null,
    invalid: text !== "" && !valid,
  };
}

/**
 * Why `namespace` is shown and not all of them. `refused`: its pods are not
 * allowed either. A context that names no namespace is read as "default", so
 * that one is not said to be in the kubeconfig.
 */
export function fallbackText(cluster: string, namespace: string, refused: boolean): string {
  const origin =
    namespace === "default"
      ? "the namespace kubectl uses for this context"
      : "the namespace of this context in the kubeconfig";
  const all = `You are not allowed to list pods in every namespace of ${cluster}`;
  return refused ? `${all}, nor in ${namespace}, ${origin}.` : `${all}. Showing ${namespace}, ${origin}.`;
}
