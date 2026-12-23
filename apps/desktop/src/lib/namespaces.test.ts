import { describe, expect, it } from "vitest";
import { fallbackText, isNamespaceName, matchNamespaces, offeredNamespaces } from "./namespaces";

describe("isNamespaceName: a DNS-1123 label", () => {
  it.each(["a", "team-a", "0", "a".repeat(63), "kube-system"])("accepts %s", (name) => {
    expect(isNamespaceName(name)).toBe(true);
  });
  it.each(["", "Team-a", "team_a", "team.a", "-a", "a-", "a b", "a".repeat(64), "a\nb", "é"])("refuses %j", (name) => {
    expect(isNamespaceName(name)).toBe(false);
  });
});

describe("offeredNamespaces", () => {
  it("puts the context's first, then the selected and the typed ones A to Z, once each", () => {
    expect(offeredNamespaces({ context: "team-m", selected: ["team-b"], typed: ["team-z", "team-b", "team-a", "team-m"] })).toEqual([
      "team-m",
      "team-a",
      "team-b",
      "team-z",
    ]);
  });
  it("offers every selected one", () => {
    expect(offeredNamespaces({ context: "team-m", selected: ["team-a", "team-m", "team-z"], typed: ["team-b"] })).toEqual([
      "team-m",
      "team-a",
      "team-b",
      "team-z",
    ]);
  });
  it("does not offer a context's namespace that cannot be one", () => {
    expect(offeredNamespaces({ context: "Team_A", selected: null, typed: ["team-b"] })).toEqual(["team-b"]);
  });
  it("offers the context's alone when nothing else is known", () => {
    expect(offeredNamespaces({ context: "default", selected: null, typed: [] })).toEqual(["default"]);
  });
});

describe("matchNamespaces", () => {
  const names = ["team-a", "team-b"];
  it("offers to add a valid name that is not listed, before what matches it", () => {
    expect(matchNamespaces(names, " team ")).toEqual({ text: "team", shown: names, add: "team", invalid: false });
  });
  it("does not offer to add a listed name", () => {
    expect(matchNamespaces(names, "team-a")).toEqual({ text: "team-a", shown: ["team-a"], add: null, invalid: false });
  });
  it("matches whatever the case, and says an invalid name is one", () => {
    expect(matchNamespaces(names, "TEAM-B")).toEqual({ text: "TEAM-B", shown: ["team-b"], add: null, invalid: true });
  });
  it("shows everything for an empty text", () => {
    expect(matchNamespaces(names, "  ")).toEqual({ text: "", shown: names, add: null, invalid: false });
  });
});

describe("fallbackText", () => {
  it("names the cluster, the namespace and where it comes from", () => {
    expect(fallbackText("prod", "team-a", false)).toBe(
      "You are not allowed to list pods in every namespace of prod. Showing team-a, the namespace of this context in the kubeconfig.",
    );
  });
  it("does not claim the kubeconfig names default: it may name none", () => {
    expect(fallbackText("prod", "default", false)).toContain("Showing default, the namespace kubectl uses for this context.");
  });
});
