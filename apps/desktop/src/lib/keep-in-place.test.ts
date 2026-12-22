import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchorsIn, keepInPlace } from "./keep-in-place";

// jsdom has no layout: each element's box is given here, in the page's pixels.
// The scroller shows 100 to 300.
const boxes = new Map<string, [top: number, height: number]>();
const at = (id: string) => document.getElementById(id)!;
let resize: () => void;
let disconnected = false;

beforeEach(() => {
  disconnected = false;
  document.body.innerHTML = `
    <div id="scroller"><div id="content">
      <section id="history"><p id="row">rows</p></section>
      <section id="more"><button id="go">Go</button></section>
      <footer id="footer"><button id="restart">Restart</button></footer>
    </div></div>`;
  boxes.clear();
  const layout: [string, number, number][] = [
    ["scroller", 100, 200],
    ["content", 0, 400],
    ["history", 0, 150],
    ["row", 60, 60],
    ["more", 150, 100],
    ["go", 160, 30],
    ["footer", 250, 40],
    ["restart", 255, 30],
  ];
  for (const [id, top, height] of layout) boxes.set(id, [top, height]);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const [top, height] = boxes.get(this.id) ?? [0, 0];
    return new DOMRect(0, top, 100, height);
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(report: () => void) {
        resize = report;
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** Everything from `ids` moves down by `by` pixels. */
const push = (by: number, ...ids: string[]) =>
  ids.forEach((id) => boxes.set(id, [boxes.get(id)![0] + by, boxes.get(id)![1]]));
const ids = () => anchorsIn(at("scroller"), at("content")).map((el) => el.id);

describe("anchorsIn", () => {
  it("is the first element in view, then those it lies in", () => {
    expect(ids()).toEqual(["row", "history"]);
    boxes.set("history", [-60, 150]);
    expect(ids()).toEqual(["more"]);
  });

  it("puts the focused control first, only while it is in view", () => {
    at("restart").focus();
    expect(ids()).toEqual(["restart", "row", "history"]);
    push(200, "restart");
    expect(ids()).toEqual(["row", "history"]);
  });
});

describe("keepInPlace", () => {
  it("scrolls by what the focused control was moved", () => {
    at("scroller").scrollTop = 50;
    keepInPlace(at("content"));
    at("restart").focus();
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(90);
  });

  it("holds what the scroll last brought into view", () => {
    at("scroller").scrollTop = 50;
    keepInPlace(at("content"));
    boxes.set("history", [-60, 150]);
    at("scroller").dispatchEvent(new Event("scroll"));
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(90);
  });

  it("falls back on what is left when the element it held is replaced", () => {
    at("scroller").scrollTop = 50;
    keepInPlace(at("content"));
    at("scroller").dispatchEvent(new Event("scroll"));
    at("row").remove();
    push(-20, "history");
    resize();
    expect(at("scroller").scrollTop).toBe(30);
  });

  it("holds nothing at the top", () => {
    keepInPlace(at("content"));
    at("restart").focus();
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(0);
  });

  it("does not move for a resize that moved nothing", () => {
    at("scroller").scrollTop = 50;
    keepInPlace(at("content"));
    at("restart").focus();
    resize();
    expect(at("scroller").scrollTop).toBe(50);
  });

  it("turns the engine's own anchoring off while it holds, so that the two never add up", () => {
    const set = vi.spyOn(at("scroller").style, "setProperty");
    const unset = vi.spyOn(at("scroller").style, "removeProperty");
    const stop = keepInPlace(at("content"))!;
    expect(set).toHaveBeenCalledWith("overflow-anchor", "none");
    stop();
    expect(unset).toHaveBeenCalledWith("overflow-anchor");
  });

  it("stops watching when the content goes", () => {
    const stop = keepInPlace(at("content"))!;
    stop();
    expect(disconnected).toBe(true);
  });
});
