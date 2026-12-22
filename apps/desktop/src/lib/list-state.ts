/**
 * What a resource list shows instead of rows (Tonal spec §8.2, bug #606):
 * loading, empty, filtered to nothing, error, forbidden, not served. One
 * decision for every list, so a load in flight never reads as "nothing here"
 * and a failed load never reads as an empty list.
 */
import { isForbiddenError } from "#lib/overview-summary.ts";

export type ListState =
  | { kind: "ready" }
  | { kind: "loading" }
  | { kind: "unavailable" }
  /** `hint`: another namespace may be allowed; the list offers to choose one. */
  | { kind: "forbidden"; title: string; hint?: string }
  | { kind: "error"; title: string; message: string }
  | { kind: "empty"; title: string; hint: string }
  | { kind: "filtered"; title: string };

export type ListInput = {
  /** Row noun, e.g. ['pod', 'pods']. */
  nouns: readonly [singular: string, plural: string];
  /** Selected namespace; null = all namespaces. */
  namespace: string | null;
  /** false for cluster-scoped kinds: the namespace does not apply. */
  namespaced?: boolean;
  /** The app fell back to `namespace` and its pods are refused too (#764). */
  landed?: boolean;
  /** A load for the current cluster and namespace has finished. */
  loaded: boolean;
  /** Message of the last failed load, if the last load failed. */
  error: string | null;
  /** The cluster does not serve this kind. */
  unavailable?: boolean;
  /** Rows before the list's own filters. */
  total: number;
  /** Rows after them. */
  shown: number;
  /** The list's filter text. */
  filter?: string;
  /** A status chip is pressed. */
  chips?: boolean;
};

/** Beside a refusal another namespace may not have. */
export const CHOOSE_NAMESPACE = "Choose a namespace you can use in the top bar.";

/**
 * The error of the deployments of all namespaces when the namespace list is
 * refused (#764): they are asked for namespace by namespace, so none was.
 */
export const NEEDS_NAMESPACE_LIST =
  "Deployments of all namespaces need the namespace list, which you are not allowed to read.";

/** "You are not allowed to list pods in payments." */
export function forbiddenTitle(plural: string, namespace: string | null, namespaced = true): string {
  return `You are not allowed to list ${plural} ${scope({ namespace, namespaced })}.`;
}

function scope(input: Pick<ListInput, "namespace" | "namespaced">): string {
  if (input.namespaced === false) return "in this cluster";
  return input.namespace === null ? "in any namespace" : `in ${input.namespace}`;
}

export function listState(input: ListInput): ListState {
  const plural = input.nouns[1];
  if (input.unavailable) return { kind: "unavailable" };
  if (input.error === NEEDS_NAMESPACE_LIST) return { kind: "forbidden", title: input.error, hint: CHOOSE_NAMESPACE };
  if (input.error !== null) {
    if (!isForbiddenError(input.error)) {
      return { kind: "error", title: `Could not load ${plural}`, message: input.error };
    }
    const title = forbiddenTitle(plural, input.namespace, input.namespaced);
    const elsewhere = input.namespaced !== false && (input.namespace === null || input.landed === true);
    return elsewhere ? { kind: "forbidden", title, hint: CHOOSE_NAMESPACE } : { kind: "forbidden", title };
  }
  if (!input.loaded) return { kind: "loading" };
  if (input.total === 0) {
    const elsewhere = input.namespaced !== false && input.namespace !== null;
    return {
      kind: "empty",
      title: `No ${plural} ${scope(input)}`,
      hint: elsewhere
        ? "Other namespaces may have some: change the namespace in the top bar."
        : "They show up here as soon as one exists.",
    };
  }
  if (input.shown === 0) {
    const text = input.filter?.trim() ?? "";
    const match = text ? ` match "${text}"` : "";
    const status = input.chips ? " with the selected status" : "";
    return { kind: "filtered", title: `No ${plural}${match}${status}` };
  }
  return { kind: "ready" };
}
