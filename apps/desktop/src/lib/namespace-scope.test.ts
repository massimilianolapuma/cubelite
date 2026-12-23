import { describe, expect, it } from "vitest";
import { backendNamespace, describe as words, includes, normalize, selectionKey, single } from "./namespace-scope";

describe("normalize", () => {
  it("sorts and dedupes", () => {
    expect(normalize(["shop-web", "shop-api", "shop-web"])).toEqual(["shop-api", "shop-web"]);
  });
  it("drops what cannot be a namespace name", () => {
    expect(normalize(["shop-api", "", "Shop", "a,b", "*", "../x"])).toEqual(["shop-api"]);
  });
  it("is never empty: no name left is all namespaces", () => {
    expect(normalize([])).toBeNull();
    expect(normalize(["*"])).toBeNull();
    expect(normalize(null)).toBeNull();
  });
  it("leaves what it was given as it was", () => {
    const given = ["b", "a"];
    normalize(given);
    expect(given).toEqual(["b", "a"]);
  });
});

describe("selectionKey", () => {
  it("is the same for the same names, whatever order they were chosen in", () => {
    expect(selectionKey(normalize(["b", "a"]))).toBe(selectionKey(normalize(["a", "b", "a"])));
    expect(selectionKey(["a", "b"])).toBe("a,b");
    expect(selectionKey(["a"])).toBe("a");
  });
  it("tells all from any namespace", () => {
    expect(selectionKey(null)).toBe("*");
  });
});

describe("single", () => {
  it("is the one name, and nothing for all or several", () => {
    expect(single(["a"])).toBe("a");
    expect(single(null)).toBeNull();
    expect(single(["a", "b"])).toBeNull();
  });
});

describe("includes", () => {
  it("every namespace is in all; only its names are in a set", () => {
    expect(includes(null, "x")).toBe(true);
    expect(includes(["a", "b"], "b")).toBe(true);
    expect(includes(["a", "b"], "x")).toBe(false);
  });
});

describe("describe", () => {
  it.each([
    [null, "all", "all namespaces", 0],
    [["shop-api"], "shop-api", "shop-api", 1],
    [["shop-api", "shop-web"], "shop-api +1", "shop-api and shop-web", 2],
    [["shop-api", "shop-web", "shop-workers"], "shop-api +2", "shop-api, shop-web and shop-workers", 3],
    [["a", "b", "c", "d", "e"], "a +4", "a, b, c, d and e", 5],
    [
      ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
      "a +11",
      "12 selected, a, b, c and 9 more",
      12,
    ],
    [["n".repeat(63), "o"], `${"n".repeat(63)} +1`, `${"n".repeat(63)} and o`, 2],
  ])("%j", (selection, short, long, count) => {
    expect(words(selection)).toEqual({ short, long, count });
  });
});

describe("backendNamespace: what a command that takes one namespace is asked for", () => {
  it("nothing for all, the name for one", () => {
    expect(backendNamespace(null)).toBeUndefined();
    expect(backendNamespace(["a"])).toBe("a");
  });
  it("refuses several rather than asking for all: that would show the rows of namespaces nobody selected", () => {
    expect(() => backendNamespace(["a", "b"])).toThrow(/2 namespaces/);
  });
});
