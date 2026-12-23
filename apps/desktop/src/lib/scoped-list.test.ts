import { describe, expect, it } from "vitest";
import { ask, chunks, kept, settle } from "./scoped-list";
import type { NamespaceFailure, ScopedList } from "#lib/tauri.ts";

const ok = <T>(items: T[], failed: NamespaceFailure[] = []): PromiseSettledResult<ScopedList<T>> => ({
  status: "fulfilled",
  value: { items, failed },
});
const lost = (reason: unknown): PromiseSettledResult<ScopedList<{ namespace: string }>> => ({ status: "rejected", reason });
const refused = (namespace: string): NamespaceFailure => ({ namespace, message: `refused in ${namespace}`, forbidden: true });
const failed = (namespace: string, message = "connection reset"): NamespaceFailure => ({ namespace, message, forbidden: false });
const row = (namespace: string) => ({ namespace });
/** kube's text of an answered error. */
const api = (code: number, reason: string) =>
  `kubernetes client error: ApiError: pods: ${reason} (Status { status: Some(Failure), code: ${code}, reason: "${reason}" })`;

describe("settle: what a list command's answer means for the list", () => {
  it("every namespace answered: rows, nothing missing", () => {
    expect(settle(["a", "b"], ok([row("a")]))).toMatchObject({ items: [row("a")], missing: [], failure: null, answered: true });
    expect(settle(null, ok([row("a")]))).toMatchObject({ items: [row("a")], missing: [], failure: null, answered: true });
  });

  it("some failed: the rows of the others, and who is missing", () => {
    const missing = [refused("b"), failed("c")];
    expect(settle(["a", "b", "c"], ok([row("a")], missing))).toMatchObject({ items: [row("a")], missing, failure: null, answered: true });
  });

  it("some failed and the others are empty: an answer, not a failed list", () => {
    expect(settle(["a", "b"], ok([], [refused("b")]))).toMatchObject({ items: [], missing: [refused("b")], failure: null });
  });

  it("all refused: a refused list, which is an answer of the cluster", () => {
    expect(settle(["a", "b"], ok([], [refused("a"), refused("b")]))).toMatchObject({
      items: null,
      missing: [],
      failure: { message: "refused in a", forbidden: true, refusedIn: ["a", "b"] },
      answered: true,
    });
  });

  it("all failed, some refused: the first failure that is not a refusal, and still an answer", () => {
    expect(settle(["a", "b", "c"], ok([], [refused("a"), failed("b"), failed("c", "timeout")]))).toMatchObject({
      items: null,
      missing: [],
      failure: { message: "connection reset", forbidden: false, refusedIn: ["a"] },
      answered: true,
    });
  });

  it("all failed, none refused: nothing answered", () => {
    expect(settle(["a", "b"], ok([], [failed("a"), failed("b")]))).toMatchObject({
      failure: { message: "connection reset", forbidden: false, refusedIn: [] },
      answered: false,
    });
  });

  it("one namespace: its failure is the list's", () => {
    expect(settle(["a"], ok([], [refused("a")]))).toMatchObject({ items: null, missing: [], failure: { forbidden: true }, answered: true });
    expect(settle(["a"], ok([], [failed("a")]))).toMatchObject({ items: null, missing: [], failure: { forbidden: false }, answered: false });
  });

  it("takes a refusal from the backend's word, never from the text", () => {
    // A proxy's own 403 is not the API server's, whatever its text says.
    expect(settle(["a"], ok([], [failed("a", "proxy: 403 Forbidden")]))).toMatchObject({ failure: { forbidden: false }, answered: false });
  });

  it("all namespaces: the call rejects, and its text says which failure it is", () => {
    expect(settle(null, lost(api(403, "Forbidden")))).toMatchObject({ items: null, failure: { forbidden: true }, answered: true });
    expect(settle(null, lost(new Error("connection reset")))).toMatchObject({
      failure: { message: "connection reset", forbidden: false },
      answered: false,
    });
    expect(settle(null, lost(api(401, "Unauthorized")))).toMatchObject({ failure: { forbidden: false }, answered: false });
  });

  it("a transport failure that quotes a 403 is not the cluster's answer", () => {
    const text = "kubernetes client error: ServiceError: proxy answered 403 Forbidden";
    expect(settle(null, lost(text))).toMatchObject({ failure: { forbidden: true }, answered: false });
    expect(kept([row("a")], settle(null, lost(text)))).toEqual([row("a")]);
  });

  it("asks, and never rejects: neither for an answer that does nor for a call that throws", async () => {
    expect(await ask(["a"], async () => ({ items: [row("a")], failed: [] }))).toMatchObject({ items: [row("a")] });
    expect(await ask(null, () => Promise.reject(new Error("no")))).toMatchObject({ failure: { message: "no" } });
    expect(
      await ask(null, () => {
        throw new Error("no command");
      }),
    ).toMatchObject({ failure: { message: "no command" } });
  });

  it("a set whose call rejects never reached the cluster", () => {
    expect(settle(["a", "b"], lost("no client"))).toMatchObject({ items: null, missing: [], failure: { message: "no client" }, answered: false });
  });
});

describe("kept: the rows a list holds after an answer", () => {
  const before = [row("a"), row("b"), row("z")];
  it("the answer's own, never beside those of a namespace that failed", () => {
    expect(kept(before, settle(["a", "b"], ok([row("a")], [failed("b")])))).toEqual([row("a")]);
  });
  it("none of a refused list", () => {
    expect(kept(before, settle(null, lost(api(403, "Forbidden"))))).toEqual([]);
    expect(kept(before, settle(["a"], ok([], [refused("a")])))).toEqual([]);
    expect(kept(before, settle(["a", "b"], ok([], [refused("a"), refused("b")])))).toEqual([]);
  });
  it("one namespace or all, unreachable: those of the last good load", () => {
    expect(kept(before, settle(null, lost("timeout")))).toBe(before);
    expect(kept(before, settle(["a"], ok([], [failed("a")])))).toBe(before);
  });
  it("a set of which nothing answered: those of its namespaces, without the refused", () => {
    expect(kept(before, settle(["a", "b"], ok([], [refused("a"), failed("b")])))).toEqual([row("b")]);
    expect(kept(before, settle(["a", "b"], lost("no client")))).toEqual([row("a"), row("b")]);
  });
});

describe("chunks", () => {
  it("splits what a set may not hold, and leaves nothing out", () => {
    const names = Array.from({ length: 401 }, (_, i) => `ns-${i}`);
    expect(chunks(names, 200).map((c) => c.length)).toEqual([200, 200, 1]);
    expect(chunks(names, 200).flat()).toEqual(names);
    expect(chunks(names.slice(0, 200), 200)).toHaveLength(1);
    expect(chunks([], 200)).toEqual([]);
  });
});
