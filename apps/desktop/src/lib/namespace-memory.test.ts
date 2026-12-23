import { describe, expect, it } from "vitest";
import { leftOutText, leftOutToast, readMemory, toSaved } from "./namespace-memory";

const names = (n: number) => Array.from({ length: n }, (_, i) => `ns-${String(i).padStart(3, "0")}`);
const read = (saved: unknown) => [...readMemory(saved)];

describe("readMemory", () => {
  it("reads a set, sorted and once each, and all namespaces", () => {
    expect(read({ prod: { names: ["shop-web", "shop-api", "shop-web"] }, lab: { names: null } })).toEqual([
      ["prod", ["shop-api", "shop-web"]],
      ["lab", null],
    ]);
  });

  it.each<[string, unknown]>([
    ["no names", {}],
    ["an empty list", { names: [] }],
    ["no name that can be one", { names: ["Shop", "*", 3] }],
    ["a text", { names: "shop" }],
    ["a bare list", ["shop"]],
    ["null", null],
    ["more than 200", { names: names(201) }],
    // `names: null` alone would be "all", the opposite of what was saved.
    ["a mode of a later version", { names: null, except: ["kube-system"] }],
  ])("ignores an entry with %s, and keeps the others", (_what, bad) => {
    expect(read({ bad, good: { names: ["a"] } })).toEqual([["good", ["a"]]]);
  });

  it("drops the invalid names of a list that has valid ones", () => {
    expect(read({ prod: { names: ["a", "B", 7, "a,b", null] } })).toEqual([["prod", ["a"]]]);
    expect(readMemory({ prod: { names: names(200) } }).get("prod")).toHaveLength(200);
  });

  it.each([null, 3, "x", [], [{ names: ["a"] }]])("reads nothing from %j", (saved) => {
    expect(read(saved)).toEqual([]);
  });

  it("round trips contexts named as object keys", () => {
    const memory = new Map([
      ["constructor", ["a"]],
      ["__proto__", ["b"]],
      ["toString", null],
    ] as const);
    expect(readMemory(JSON.parse(JSON.stringify(toSaved(memory))))).toEqual(memory);
    expect(readMemory({}).has("constructor")).toBe(false);
  });
});

describe("the words for the namespaces that are gone", () => {
  it("in the menu", () => {
    expect(leftOutText(["shop-old"])).toBe("shop-old is no longer on this cluster, so it was left out.");
    expect(leftOutText(["a", "b"])).toBe("a and b are no longer on this cluster, so they were left out.");
    expect(leftOutText(["a", "b", "c"])).toBe("a, b and c are no longer on this cluster, so they were left out.");
    expect(leftOutText(names(60))).toBe("ns-000, ns-001, ns-002 and 57 more are no longer on this cluster, so they were left out.");
  });

  it("in the toast", () => {
    expect(leftOutToast("aks", ["shop-old"], ["shop-api", "shop-web"])).toBe(
      "shop-old is no longer on aks, so it was left out. Showing shop-api and shop-web.",
    );
    expect(leftOutToast("aks", ["x"], names(5))).toContain("Showing ns-000, ns-001, ns-002 and 2 more.");
    expect(leftOutToast("aks", ["shop-old", "shop-tmp"], null)).toBe(
      "None of the namespaces remembered for aks exist any more (shop-old and shop-tmp). Showing all namespaces.",
    );
    expect(leftOutToast("aks", ["shop-old"], null)).toBe(
      "The namespace remembered for aks no longer exists (shop-old). Showing all namespaces.",
    );
    // What is shown is another toast's to say.
    expect(leftOutToast("aks", ["shop-old"], undefined)).toBe("The namespace remembered for aks no longer exists (shop-old).");
  });
});
