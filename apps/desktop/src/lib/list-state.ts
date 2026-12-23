/**
 * What a resource list shows instead of rows (Tonal spec §8.2, bug #606):
 * loading, empty, filtered to nothing, error, forbidden, not served. One
 * decision for every list, so a load in flight never reads as "nothing here"
 * and a failed load never reads as an empty list.
 */
import { joined, single, type NamespaceSelection } from "#lib/namespace-scope.ts";
import { isForbiddenError } from "#lib/overview-summary.ts";
import type { ListFailure } from "#lib/scoped-list.ts";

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
  /** The namespaces the list is for; null = all. */
  namespaces: NamespaceSelection;
  /** false for cluster-scoped kinds: the namespace does not apply. */
  namespaced?: boolean;
  /** The app fell back to the namespace shown and its pods are refused too (#764). */
  landed?: boolean;
  /** A load for the current cluster and namespaces has finished. */
  loaded: boolean;
  /** Why the last load failed, if it did; of a bare message the text says whether it is a refusal. */
  error: ListFailure | string | null;
  /** The namespaces `total` lacks: they did not answer (#704). */
  missing?: readonly { namespace: string }[];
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

/** Beside a refusal other namespaces may not have. */
export const CHOOSE_NAMESPACE = "Choose the namespaces you can use in the top bar.";

/**
 * The error of the deployments of all namespaces when the namespace list is
 * refused (#764): they are asked for namespace by namespace, so none was.
 */
export const NEEDS_NAMESPACE_LIST =
  "Deployments of all namespaces need the namespace list, which you are not allowed to read.";

/** "You are not allowed to list pods in payments." */
export function forbiddenTitle(plural: string, namespaces: NamespaceSelection, namespaced = true): string {
  return `You are not allowed to list ${plural} ${scope({ namespaces, namespaced })}.`;
}

/** Up to this many namespaces are named; more are counted. */
const NAMESPACES_NAMED = 3;

function scope({ namespaces, namespaced }: Pick<ListInput, "namespaces" | "namespaced">): string {
  if (namespaced === false) return "in this cluster";
  if (namespaces === null) return "in any namespace";
  return namespaces.length <= NAMESPACES_NAMED
    ? `in ${joined(namespaces, "or")}`
    : `in the ${namespaces.length} selected namespaces`;
}

const SOME_MISSING = "The namespaces not shown may have some.";

/** Where a list without `missing` was read. */
function answeredScope(namespaces: NamespaceSelection, missing: readonly { namespace: string }[]): string {
  if (namespaces === null) return "in the other namespaces";
  const answered = namespaces.filter((name) => !missing.some((m) => m.namespace === name));
  return answered.length <= NAMESPACES_NAMED
    ? `in ${joined(answered, "or")}`
    : `in the other ${answered.length} selected namespaces`;
}

export function listState(input: ListInput): ListState {
  const plural = input.nouns[1];
  if (input.unavailable) return { kind: "unavailable" };
  if (input.error !== null) {
    const { message, forbidden } =
      typeof input.error === "string" ? { message: input.error, forbidden: isForbiddenError(input.error) } : input.error;
    if (message === NEEDS_NAMESPACE_LIST) return { kind: "forbidden", title: message, hint: CHOOSE_NAMESPACE };
    if (!forbidden) return { kind: "error", title: `Could not load ${plural}`, message };
    const title = forbiddenTitle(plural, input.namespaces, input.namespaced);
    const elsewhere = input.namespaced !== false && (input.namespaces === null || input.landed === true);
    return elsewhere ? { kind: "forbidden", title, hint: CHOOSE_NAMESPACE } : { kind: "forbidden", title };
  }
  if (!input.loaded) return { kind: "loading" };
  if (input.total === 0 && input.missing?.length) {
    return { kind: "empty", title: `No ${plural} ${answeredScope(input.namespaces, input.missing)}`, hint: SOME_MISSING };
  }
  if (input.total === 0) {
    const elsewhere = input.namespaced !== false && input.namespaces !== null;
    const change = single(input.namespaces) === null ? "namespaces" : "namespace";
    return {
      kind: "empty",
      title: `No ${plural} ${scope(input)}`,
      hint: elsewhere
        ? `Other namespaces may have some: change the ${change} in the top bar.`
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
