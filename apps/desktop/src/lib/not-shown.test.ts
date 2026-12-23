import { describe, expect, it } from "vitest";
import { notCounted, notRead, notShown, spoken } from "./not-shown";
import type { NamespaceFailure } from "#lib/tauri.ts";

const refused = (namespace: string): NamespaceFailure => ({ namespace, message: "pods is forbidden", forbidden: true });
const failed = (namespace: string, message = "connection reset"): NamespaceFailure => ({ namespace, message, forbidden: false });
const many = (n: number) => Array.from({ length: n }, (_, i) => refused(`team-${i}`));

describe("notShown: what a list says of the namespaces that did not answer (§8)", () => {
  it("says nothing when every namespace answered", () => {
    expect(notShown("pods", [])).toEqual([]);
  });

  it("names the refused ones and says why", () => {
    const line = notShown("pods", [refused("payments"), refused("billing")]);
    expect(line.map(spoken)).toEqual(["Not shown: pods in payments and billing. You are not allowed to list them."]);
    expect(line[0]).toMatchObject({ retry: false, details: null });
  });

  it("gives the reason of another failure, and that one can be tried again", () => {
    const line = notShown("pods", [failed("payments")]);
    expect(line.map(spoken)).toEqual(["Not shown: pods in payments: connection reset."]);
    expect(line[0]).toMatchObject({ retry: true, details: null });
  });

  it("does not double the full stop of a message that has one", () => {
    expect(spoken(notShown("pods", [failed("payments", "It timed out.")])[0])).toBe("Not shown: pods in payments: It timed out.");
  });

  it("keeps refusals and other failures apart: only one of them is worth a retry", () => {
    const line = notShown("pods", [failed("billing"), refused("payments")]);
    expect(line.map((s) => [spoken(s), s.retry])).toEqual([
      ["Not shown: pods in payments. You are not allowed to list them.", false],
      ["Not shown: pods in billing: connection reset.", true],
    ]);
  });

  it("names three of many and counts the rest; the details have all of them", () => {
    const [line] = notShown("deployments", many(80));
    expect(spoken(line)).toBe("Not shown: deployments in team-0, team-1, team-2 and 77 more. You are not allowed to list them.");
    expect(line.more).toBe(77);
    expect(line.details).toHaveLength(80);
    expect(line.details?.[79]).toEqual({ namespace: "team-79", message: null });
  });

  it.each([
    [3, "team-0, team-1 and team-2"],
    [4, "team-0, team-1, team-2 and 1 more"],
  ])("%i names read as %s", (n, names) => {
    expect(spoken(notShown("pods", many(n))[0])).toContain(` in ${names}.`);
  });

  it("different reasons: the first in the line, each in the details", () => {
    const [line] = notShown("pods", [failed("a"), failed("b", "timeout")]);
    expect(spoken(line)).toBe("Not shown: pods in a and b: connection reset.");
    expect(line.details).toEqual([
      { namespace: "a", message: "connection reset" },
      { namespace: "b", message: "timeout" },
    ]);
  });

  it("a long reason is cut in the line and whole in the details", () => {
    const long = `kubernetes client error: ${"x".repeat(300)}`;
    const [line] = notShown("pods", [failed("a", long)]);
    expect(spoken(line).length).toBeLessThan(200);
    expect(spoken(line)).toMatch(/…$/);
    expect(line.details).toEqual([{ namespace: "a", message: long }]);
  });
});

describe("notRead: the lists the Overview has no fresh figures of", () => {
  it("says which failed, and which show an earlier load", () => {
    const said = notRead([
      { plural: "pods", stale: true },
      { plural: "deployments", stale: false },
      { plural: "events", stale: false },
    ]);
    expect(said.map(spoken)).toEqual(["Not loaded: deployments and events.", "Not up to date: pods."]);
    expect(said.some((s) => s.retry || s.details !== null)).toBe(false);
    expect(notRead([])).toEqual([]);
  });
});

describe("notCounted: what the Overview's figures leave out (§8)", () => {
  const of = (lists: [string, NamespaceFailure[]][]) => notCounted(lists.map(([plural, missing]) => ({ plural, missing }))).map(spoken);

  it("says nothing when everything was counted", () => {
    expect(of([["pods", []], ["deployments", []]])).toEqual([]);
  });
  it("names the refused namespaces once when every figure lacks them", () => {
    expect(of([["pods", [refused("payments")]], ["deployments", [refused("payments")]]])).toEqual(["Not counted: payments (not allowed)."]);
  });
  it("takes a namespace named like a property every object has", () => {
    expect(of([["pods", [refused("constructor")]]])).toEqual(["Not counted: constructor (not allowed)."]);
  });
  it("says of what, when only some figures lack them", () => {
    expect(
      of([["pods", []], ["deployments", [refused("payments")]], ["events", [refused("payments")]], ["secrets", [refused("billing")]]]),
    ).toEqual([
      "Not counted: deployments and events in payments (not allowed).",
      "Not counted: secrets in billing (not allowed).",
    ]);
  });
  it("tells a failure from a refusal", () => {
    expect(of([["pods", [refused("payments"), failed("billing")]]])).toEqual([
      "Not counted: payments (not allowed).",
      "Not counted: billing (not loaded).",
    ]);
  });
  it("counts the names after three", () => {
    expect(of([["pods", many(5)]])).toEqual(["Not counted: team-0, team-1, team-2 and 2 more (not allowed)."]);
  });

  it("a sentence keeps its key while its namespaces change, and no two share one", () => {
    const keys = (...lists: { plural: string; missing: NamespaceFailure[] }[]) => notCounted(lists).map((s) => s.key);
    const refusedIn = (...names: string[]) => names.map((namespace) => ({ namespace, message: "no", forbidden: true }));
    const before = keys({ plural: "pods", missing: [] }, { plural: "deployments", missing: refusedIn("a", "b", "c", "d", "e") });
    expect(keys({ plural: "pods", missing: [] }, { plural: "deployments", missing: refusedIn("a", "b") })).toEqual(before);
    // Nor when a list loaded later lacks the same ones.
    expect(keys({ plural: "deployments", missing: refusedIn("a") }, { plural: "secrets", missing: refusedIn("a") })).toEqual(before);
    const apart = keys({ plural: "pods", missing: refusedIn("a") }, { plural: "deployments", missing: refusedIn("b") });
    expect(new Set(apart).size).toBe(2);
  });
});
