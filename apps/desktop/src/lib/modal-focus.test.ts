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
