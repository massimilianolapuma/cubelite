import { describe, it, expect, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { holdFocus } from "#lib/modal-focus.ts";

/** A dialog with a title (focusable from script) and a button. */
function dialog(label: string): { el: HTMLElement; title: HTMLElement; button: HTMLButtonElement } {
  const el = document.createElement("div");
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", label);
  const title = document.createElement("h2");
  title.tabIndex = -1;
  title.textContent = label;
  const button = document.createElement("button");
  button.textContent = `${label} action`;
  el.append(title, button);
  document.body.append(el);
  return { el, title, button };
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

afterEach(() => {
  document.body.replaceChildren();
});

describe("holdFocus on release", () => {
  it("gives the focus back to the opener when it is still in the page", async () => {
    const below = dialog("Below");
    const releaseBelow = holdFocus(below.el, { opener: null, initial: () => below.title });
    await settle();
    below.button.focus();
    const above = dialog("Above");
    const releaseAbove = holdFocus(above.el, { opener: below.button, initial: () => above.title });
    await settle();
    expect(above.title).toHaveFocus();

    above.el.remove();
    releaseAbove();
    await settle();
    expect(below.button).toHaveFocus();
    releaseBelow();
  });

  // #630: Open Preferences on the onboarding's empty clusters step is gone once
  // contexts arrive; closing Preferences must not leave the focus on <body>.
  it("focuses the dialog underneath when the opener has left the page", async () => {
    const below = dialog("Below");
    const releaseBelow = holdFocus(below.el, { opener: null, initial: () => below.title });
    await settle();
    below.button.focus();
    const above = dialog("Above");
    const releaseAbove = holdFocus(above.el, { opener: below.button, initial: () => above.title });
    await settle();

    below.button.remove();
    above.el.remove();
    releaseAbove();
    await settle();
    expect(below.title).toHaveFocus();
    releaseBelow();
  });

  it("focuses the dialog underneath when there was no opener", async () => {
    const below = dialog("Below");
    const releaseBelow = holdFocus(below.el, { opener: null, initial: () => below.title });
    await settle();
    const above = dialog("Above");
    const releaseAbove = holdFocus(above.el, { opener: null, initial: () => above.title });
    await settle();

    above.el.remove();
    releaseAbove();
    await settle();
    expect(below.title).toHaveFocus();
    releaseBelow();
  });

  it("leaves the focus alone when the dialog's owner has put it somewhere", async () => {
    const below = dialog("Below");
    const releaseBelow = holdFocus(below.el, { opener: null, initial: () => below.title });
    await settle();
    below.button.focus();
    const above = dialog("Above");
    const releaseAbove = holdFocus(above.el, { opener: below.button, initial: () => above.title });
    await settle();

    below.button.remove();
    above.el.remove();
    const elsewhere = document.createElement("button");
    below.el.append(elsewhere);
    releaseAbove();
    elsewhere.focus();
    await settle();
    expect(elsewhere).toHaveFocus();
    releaseBelow();
  });
});

// #781: the browser moves the focus between two stops. jsdom moves nothing on
// Tab, so each test does what the browser would.
describe("Tab in a dialog", () => {
  /** A dialog with three buttons that holds the focus, and its release. */
  async function open() {
    const { el, title, button: first } = dialog("Dialog");
    const middle = document.createElement("button");
    const last = document.createElement("button");
    el.append(middle, last);
    const release = holdFocus(el, { opener: null, initial: () => title });
    await settle();
    return { el, title, first, middle, last, release };
  }

  function key(type: "keydown" | "keyup", init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent(type, { key: "Tab", bubbles: true, cancelable: true, ...init });
    (document.activeElement ?? document.body).dispatchEvent(event);
    return event;
  }

  /** The browser found no further stop: the focus is on <body>. */
  function drop() {
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
  }

  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  it.each([
    ["Tab", "first", {}],
    ["Shift+Tab", "last", { shiftKey: true }],
    ["Option+Tab", "first", { altKey: true }],
    ["Option+Shift+Tab", "last", { altKey: true, shiftKey: true }],
  ] as const)("%s that ends on the body goes to the %s stop, by the time the key is up", async (_, stop, init) => {
    const d = await open();
    d.middle.focus();
    // Not at an edge of the dialog: the browser's move.
    expect(key("keydown", init).defaultPrevented).toBe(false);
    drop();
    key("keyup", init);
    expect(d[stop]).toHaveFocus();
    d.release();
  });

  it("puts the focus back before the next frame is drawn while the key is held", async () => {
    const d = await open();
    d.middle.focus();
    key("keydown");
    drop();
    await frame();
    expect(d.first).toHaveFocus();
    d.release();
  });

  it("leaves the focus where the browser moved it", async () => {
    const d = await open();
    d.first.focus();
    key("keydown");
    d.middle.focus();
    key("keyup");
    await frame();
    expect(d.middle).toHaveFocus();
    d.release();
  });

  it("leaves the focus to a dialog that opened meanwhile", async () => {
    const d = await open();
    d.middle.focus();
    key("keydown");
    drop();
    const above = dialog("Above");
    const releaseAbove = holdFocus(above.el, { opener: null, initial: () => above.title });
    await frame();
    expect(above.title).toHaveFocus();
    above.el.remove();
    releaseAbove();
    d.release();
  });

  it("does nothing once the dialog has closed", async () => {
    const d = await open();
    d.middle.focus();
    key("keydown");
    drop();
    d.release();
    await frame();
    expect(document.body).toHaveFocus();
  });

  it("wraps Option+Tab at both ends", async () => {
    const d = await open();
    d.last.focus();
    expect(key("keydown", { altKey: true }).defaultPrevented).toBe(true);
    expect(d.first).toHaveFocus();
    expect(key("keydown", { altKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(d.last).toHaveFocus();
    d.release();
  });

  it.each([["Ctrl", { ctrlKey: true }], ["Meta", { metaKey: true }]] as const)("ignores %s+Tab", async (_, init) => {
    const d = await open();
    d.last.focus();
    expect(key("keydown", init).defaultPrevented).toBe(false);
    drop();
    key("keyup", init);
    await frame();
    expect(document.body).toHaveFocus();
    d.release();
  });
});
