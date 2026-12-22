import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { anchorsIn, keepInPlace } from "./keep-in-place";

// jsdom has no layout: each element's box is given here, in the page's pixels.
// The scroller shows 100 to 300, and the boxes are as they lie at the offset `start`.
const boxes = new Map<string, [top: number, height: number]>();
const at = (id: string) => document.getElementById(id)!;
let resize: () => void;
let disconnected = false;
let start = 0;

/** Scrolls to `to`; the boxes above are given for there. */
function startAt(to: number) {
  start = to;
  at("scroller").scrollTop = to;
}

beforeEach(() => {
  disconnected = false;
  start = 0;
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
    const scrolled = this.id === "scroller" ? 0 : at("scroller").scrollTop - start;
    return new DOMRect(0, top - scrolled, 100, height);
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

/** Everything from `ids` moves down by `by` pixels, which the content grows by. */
function push(by: number, ...ids: string[]) {
  for (const id of ids) boxes.set(id, [boxes.get(id)![0] + by, boxes.get(id)![1]]);
  const [top, height] = boxes.get("content")!;
  boxes.set("content", [top, height + by]);
}
const ids = () => anchorsIn(at("scroller"), at("content")).map((el) => el.id);

describe("anchorsIn", () => {
  it("is the first element in view, then what follows it, then what it lies in", () => {
    expect(ids()).toEqual(["more", "footer", "row", "history"]);
    boxes.set("history", [-60, 150]);
    expect(ids()).toEqual(["more", "footer"]);
  });

  it("puts the focused control first, only while it is in view", () => {
    at("restart").focus();
    expect(ids()).toEqual(["restart", "more", "footer", "row", "history"]);
    push(200, "restart");
    expect(ids()).toEqual(["more", "footer", "row", "history"]);
  });
});

describe("keepInPlace", () => {
  it("scrolls by what the focused control was moved", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("restart").focus();
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(90);
  });

  it("holds what the scroll last brought into view", () => {
    startAt(50);
    keepInPlace(at("content"));
    boxes.set("history", [-60, 150]);
    at("scroller").dispatchEvent(new Event("scroll"));
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(90);
  });

  it("holds what follows when the element it held is replaced, not what lies around it", () => {
    startAt(50);
    keepInPlace(at("content"));
    // The first row in view, by its own start: a loading row.
    boxes.set("row", [110, 40]);
    boxes.set("history", [0, 150]);
    at("scroller").dispatchEvent(new Event("scroll"));
    at("row").remove();
    boxes.set("history", [0, 190]);
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(90);
  });

  it("falls back on what it lies in when nothing else is left", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("scroller").dispatchEvent(new Event("scroll"));
    for (const id of ["row", "more", "footer"]) at(id).remove();
    push(-20, "history");
    resize();
    expect(at("scroller").scrollTop).toBe(30);
  });

  it("makes up for a change whose frame starts with a scroll, and keeps the scroll", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("restart").focus();
    push(40, "more", "go", "footer", "restart");
    at("scroller").scrollTop += 5;
    at("scroller").dispatchEvent(new Event("scroll"));
    resize();
    expect(at("scroller").scrollTop).toBe(95);
  });

  it("does not undo a scroll made since, when the content resizes in the same frame", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("restart").focus();
    at("scroller").scrollTop += 4;
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(94);
  });

  it("does not make up late, at the next scroll, for a change it was not told of", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("restart").focus();
    // As much more above as there is less below: the content is as tall as before.
    push(40, "more", "go", "footer", "restart");
    boxes.set("content", [0, 400]);
    at("scroller").scrollTop += 5;
    at("scroller").dispatchEvent(new Event("scroll"));
    expect(at("scroller").scrollTop).toBe(55);
  });

  it("counts once a shrink the browser has already taken some way back", () => {
    startAt(50);
    keepInPlace(at("content"));
    at("restart").focus();
    // 30 less above; the end of the content allows 35, so the browser went back 15.
    push(-30, "more", "go", "footer", "restart");
    Object.defineProperty(at("scroller"), "scrollHeight", { value: 235 });
    Object.defineProperty(at("scroller"), "clientHeight", { value: 200 });
    at("scroller").scrollTop = 35;
    resize();
    expect(at("scroller").scrollTop).toBe(20);
  });

  it("holds nothing at the top", () => {
    keepInPlace(at("content"));
    at("restart").focus();
    push(40, "more", "go", "footer", "restart");
    resize();
    expect(at("scroller").scrollTop).toBe(0);
  });

  it("does not move for a resize that moved nothing", () => {
    startAt(50);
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
    startAt(50);
    const stop = keepInPlace(at("content"))!;
    at("restart").focus();
    stop();
    expect(disconnected).toBe(true);
    push(40, "more", "go", "footer", "restart");
    at("scroller").dispatchEvent(new Event("scroll"));
    at("go").focus();
    expect(at("scroller").scrollTop).toBe(50);
  });
});
