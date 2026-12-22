import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keepRingWhole } from "./keep-ring-whole";

// #784. jsdom has no layout: the scroller is 200 px tall at y = 100, its content
// 1000 px, and a control's box follows the scroll offset.
const TOP = 100;
const HEIGHT = 200;

let scroller: HTMLElement;
let detach: () => void;

/** A 32 px control at `y` in the content, with the ring of `.focus-ring`. */
function control(y: number, { height = 32, outline = "2px solid red", offset = "2px" } = {}): HTMLElement {
  const el = document.createElement("input");
  el.style.outline = outline;
  el.style.outlineOffset = offset;
  el.getBoundingClientRect = () => new DOMRect(0, TOP + y - scroller.scrollTop, 100, height);
  scroller.append(el);
  return el;
}

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));

/** The frames the handler waits, and one more. */
async function settled(): Promise<void> {
  for (let i = 0; i < 3; i++) await frame();
}

beforeEach(() => {
  scroller = document.createElement("div");
  document.body.append(scroller);
  scroller.getBoundingClientRect = () => new DOMRect(0, TOP, 300, HEIGHT);
  Object.defineProperty(scroller, "clientHeight", { value: HEIGHT });
  Object.defineProperty(scroller, "scrollHeight", { value: 1000 });
  detach = keepRingWhole(scroller);
});

afterEach(() => {
  detach();
  document.body.replaceChildren();
});

describe("keepRingWhole", () => {
  it.each([
    ["flush with the bottom edge", 300, 132, 136],
    ["flush with the top edge", 300, 300, 296],
    ["itself cut at the bottom", 300, 120, 136],
    ["with a fraction of a pixel, rounded so that none is missing", 300.4, 132, 137],
  ])("scrolls by the missing pixels alone: a control %s", async (_, y, from, to) => {
    const el = control(y);
    scroller.scrollTop = from;
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(to);
  });

  it("looks only after the browser's own scroll, which WebKit makes a frame late", async () => {
    const el = control(300);
    el.focus();
    // At the end of the frame that follows the focus.
    await frame();
    scroller.scrollTop = 132;
    await settled();
    expect(scroller.scrollTop).toBe(136);
  });

  it.each([
    ["the ring is whole", 300, 200, {}],
    ["the ring just fits at the bottom", 300, 136, {}],
    ["the ring just fits at the top", 300, 296, {}],
    ["less than half a pixel is missing", 300.4, 136, {}],
    ["no ring is drawn", 300, 120, { outline: "none" }],
    ["the ring is drawn inside the control", 300, 132, { offset: "-2px" }],
    ["the ring is taller than the scroller", 300, 250, { height: 198 }],
    ["the control is out of view", 300, 600, {}],
  ])("does not scroll when %s", async (_, y, from, look) => {
    const el = control(y, look);
    scroller.scrollTop = from;
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(from);
  });

  it("does not scroll under a pressed pointer, and does again from the keyboard", async () => {
    const el = control(300);
    scroller.scrollTop = 132;
    el.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(132);

    // Released outside the window, so no pointerup: a key ends the press.
    el.blur();
    window.dispatchEvent(new Event("keydown"));
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(136);
  });

  it.each(["wheel", "pointerdown"])("gives way to a %s that comes before it has looked", async (type) => {
    const el = control(300);
    scroller.scrollTop = 132;
    el.focus();
    scroller.dispatchEvent(new Event(type));
    await settled();
    expect(scroller.scrollTop).toBe(132);
  });

  it("looks once: a later scroll of the user's stays where it is", async () => {
    const el = control(300);
    el.focus();
    await settled();
    scroller.scrollTop = 120;
    await settled();
    expect(scroller.scrollTop).toBe(120);
  });

  it("leaves a control the user scrolled away where it is when the window comes back", async () => {
    const el = control(300);
    el.focus();
    await settled();
    scroller.scrollTop = 120;
    // The window gives the focus back to the element that had it.
    window.dispatchEvent(new Event("blur"));
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await settled();
    expect(scroller.scrollTop).toBe(120);
    // Only that once: the next focus on it is the user's.
    el.blur();
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(136);
  });

  it("looks only at the control that has the focus in the end", async () => {
    const first = control(300);
    const second = control(200);
    scroller.scrollTop = 132;
    first.focus();
    await frame();
    second.focus();
    await settled();
    expect(scroller.scrollTop).toBe(132);
    first.focus();
    first.blur();
    await settled();
    expect(scroller.scrollTop).toBe(132);
  });

  it("does nothing once detached", async () => {
    const el = control(300);
    scroller.scrollTop = 132;
    el.focus();
    detach();
    await settled();
    el.blur();
    el.focus();
    await settled();
    expect(scroller.scrollTop).toBe(132);
  });
});
