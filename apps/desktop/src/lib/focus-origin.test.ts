import { describe, it, expect, afterEach } from "vitest";
import { focusOrigin } from "./focus-origin";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("focusOrigin", () => {
  it("is null when nothing has the focus", () => {
    expect(focusOrigin()).toBeNull();
  });

  it("is the focused element outside a menu", () => {
    document.body.innerHTML = `<button id="b">Go</button>`;
    const b = document.getElementById("b")!;
    b.focus();
    expect(focusOrigin()).toBe(b);
  });

  it("is the button that opened the menu, through a submenu", () => {
    document.body.innerHTML = `
      <button id="chip" aria-controls="root">chip</button>
      <div role="menu" id="root">
        <div role="menuitem" id="sub" tabindex="-1" aria-controls="inner">Make writable for</div>
      </div>
      <div role="menu" id="inner"><div role="menuitem" id="five" tabindex="-1">5 minutes</div></div>`;
    document.getElementById("five")!.focus();
    expect(focusOrigin()).toBe(document.getElementById("chip"));
  });

  it("is the item itself when its menu names no trigger", () => {
    document.body.innerHTML = `<div role="menu" id="m"><div role="menuitem" id="i" tabindex="-1">x</div></div>`;
    const item = document.getElementById("i")!;
    item.focus();
    expect(focusOrigin()).toBe(item);
  });

  // WebKit does not focus a button on click, and a menu takes the focus a frame
  // after it is drawn: until then the focus is on nothing, or where it was (#786).
  it("is the button of an open menu that has not taken the focus yet", () => {
    document.body.innerHTML = `
      <input id="before" />
      <button id="more" aria-controls="root">more</button>
      <div role="menu" id="root" data-state="open"><div role="menuitem" tabindex="-1">Wrap lines</div></div>`;
    const more = document.getElementById("more");
    expect(document.activeElement).toBe(document.body);
    expect(focusOrigin()).toBe(more);
    document.getElementById("before")!.focus();
    expect(focusOrigin()).toBe(more);
  });

  it("does not take a menu that is closing for an open one", () => {
    document.body.innerHTML = `
      <button id="b">Go</button>
      <button aria-controls="root">more</button>
      <div role="menu" id="root" data-state="closed"></div>`;
    const b = document.getElementById("b")!;
    b.focus();
    expect(focusOrigin()).toBe(b);
  });
});
