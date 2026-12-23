import { describe, expect, it } from "vitest";
import { allChecked, limitText, manyText, menuRows, selectedAloud, selectedWords, separated, sortedNames, tooltip, withNames } from "./namespace-menu";

const rows = (from: Partial<Parameters<typeof menuRows>[0]>) =>
  menuRows({ shown: ["a", "b", "c"], opened: [], filtering: false, add: null, ...from });
const keys = (from: Partial<Parameters<typeof menuRows>[0]>) => rows(from).map((r) => r.key);

describe("withNames", () => {
  it("checking the first one while all are shown starts a set of one", () => {
    expect(withNames(null, ["b"], true)).toEqual(["b"]);
  });
  it("adds in order, each once, and removes", () => {
    expect(withNames(["b"], ["c", "a", "b"], true)).toEqual(["a", "b", "c"]);
    expect(withNames(["a", "b", "c"], ["a", "c", "z"], false)).toEqual(["b"]);
  });
  it("without the last one it is all namespaces", () => {
    expect(withNames(["b"], ["b"], false)).toBeNull();
    expect(withNames(null, ["b"], false)).toBeNull();
  });
});

describe("what is checked", () => {
  it("under all namespaces, no name is", () => {
    expect([allChecked(null, ["a"]), allChecked(["a", "b"], ["a"]), allChecked(["a"], ["a", "b"])]).toEqual([false, true, false]);
  });
});

describe("menuRows", () => {
  it("lists all namespaces, the ones selected at opening, then the others", () => {
    expect(keys({ opened: ["b"] })).toEqual(["*", "ns/b", "ns/a", "ns/c"]);
  });
  it("while filtering, the row for all that is shown takes the place of all namespaces", () => {
    expect(keys({ filtering: true, opened: ["c"] })).toEqual(["shown", "ns/c", "ns/a", "ns/b"]);
    expect(rows({ filtering: true })[0]).toMatchObject({ names: ["a", "b", "c"] });
  });
  it("one name found has no such row: its own box does the same", () => {
    expect(keys({ filtering: true, shown: ["a"] })).toEqual(["ns/a"]);
  });
  it("a name to add comes first", () => {
    expect(keys({ filtering: true, add: "team" })).toEqual(["add", "shown", "ns/a", "ns/b", "ns/c"]);
  });
  it("a line parts the choices, the selected and the others", () => {
    const all = rows({ opened: ["b"] });
    expect(all.map((r, i) => separated(r, all[i - 1]))).toEqual([false, true, true, false]);
  });
});

describe("sortedNames", () => {
  it("joins the lists in the order of a selection, each name once", () => {
    expect(sortedNames(["b", "a-b", "a"], ["constructor", "a"])).toEqual(["a", "a-b", "b", "constructor"]);
    expect(sortedNames([])).toEqual([]);
  });
});

describe("the words", () => {
  it("count what is selected", () => {
    expect([null, ["a"], ["a", "b", "c"]].map(selectedWords)).toEqual(["All namespaces", "1 selected", "3 selected"]);
    expect([null, ["a"], ["a", "b"]].map(selectedAloud)).toEqual([
      "All namespaces",
      "1 namespace selected",
      "2 namespaces selected",
    ]);
  });
  it("name every one in the tooltip", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => `n${i}`);
    expect(tooltip(null)).toBe("All namespaces");
    for (const name of twelve) expect(tooltip(twelve)).toContain(name);
  });
  it("say the limit and the way past it, where it is", () => {
    expect(limitText(201, false, false)).toBe(
      "Not checked: that would be 201 namespaces, and 200 is the most that can be selected. To see more, choose All namespaces.",
    );
    expect(limitText(201, true, false)).toContain("clear the filter and choose All namespaces");
    for (const filtering of [true, false]) {
      expect(limitText(201, filtering, true)).toBe(
        "Not checked: that would be 201 namespaces, and 200 is the most that can be selected. To see others, uncheck some first.",
      );
    }
  });
  it("do not offer all namespaces to a user the cluster refuses it to", () => {
    expect(manyText(24, false)).toBe("24 namespaces are listed and watched one by one. All namespaces may be lighter here.");
    expect(manyText(24, true)).toBe("24 namespaces are listed and watched one by one.");
  });
});
