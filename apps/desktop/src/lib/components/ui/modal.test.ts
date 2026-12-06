import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { createRawSnippet, tick } from "svelte";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import Modal from "./Modal.svelte";

const text = (value: string) => createRawSnippet(() => ({ render: () => `<p>${value}</p>` }));

/** The scrolling body: the element that holds the children. */
const body = () => screen.getByText("the body").parentElement!;

describe("Modal", () => {
  it("cuts a long title on one line by default, and wraps it on request", () => {
    const plain = render(Modal, { props: { title: "Plain", onClose: vi.fn(), children: text("the body") } });
    expect(screen.getByRole("heading", { level: 2 })).toHaveClass("truncate");
    plain.unmount();
    render(Modal, { props: { title: "Drain aks-a-very-long-node-name", wrapTitle: true, onClose: vi.fn(), children: text("the body") } });
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading).not.toHaveClass("truncate");
    expect(heading).toHaveClass("[overflow-wrap:anywhere]");
  });

  it("by default has no region between the body and the footer, and its body is no keyboard stop", () => {
    render(Modal, { props: { title: "Plain", onClose: vi.fn(), children: text("the body"), footer: text("the footer") } });
    expect(document.querySelector("[data-modal-pinned]")).toBeNull();
    expect(body()).not.toHaveAttribute("tabindex");
    expect(body()).not.toHaveAttribute("role");
    expect(body()).not.toHaveAttribute("aria-label");
    expect(screen.queryByRole("region")).toBeNull();
    // The footer follows the body directly.
    expect(body().nextElementSibling?.tagName).toBe("FOOTER");
  });

  it("holds what must stay in view between the scrolling body and the footer, outside the body's scroll", () => {
    render(Modal, {
      props: {
        title: "Pinned",
        onClose: vi.fn(),
        children: text("the body"),
        pinned: text("the check"),
        footer: text("the footer"),
      },
    });
    const pinned = document.querySelector<HTMLElement>("[data-modal-pinned]")!;
    expect(pinned).toHaveTextContent("the check");
    expect(body()).not.toContainElement(pinned);
    expect(body().nextElementSibling).toBe(pinned);
    expect(pinned.nextElementSibling?.tagName).toBe("FOOTER");
    // It does not grow without end: past its cap it scrolls on its own.
    expect(pinned.className).toMatch(/\bmax-h-/);
    expect(pinned).toHaveClass("overflow-y-auto");
    // Without a label it is no region and no keyboard stop.
    expect(pinned).not.toHaveAttribute("role");
    expect(pinned).not.toHaveAttribute("tabindex");
  });

  it("makes the scrolling body a labelled keyboard stop on request", () => {
    render(Modal, {
      props: { title: "Long", onClose: vi.fn(), children: text("the body"), scrollLabel: "Containers and nodes" },
    });
    const region = screen.getByRole("region", { name: "Containers and nodes" });
    expect(region).toBe(body());
    expect(region).toHaveAttribute("tabindex", "0");
  });

  it("names the pinned region on request", () => {
    render(Modal, {
      props: { title: "Named", onClose: vi.fn(), children: text("the body"), pinned: text("the check"), pinnedLabel: "Check" },
    });
    expect(screen.getByRole("region", { name: "Check" })).toHaveTextContent("the check");
  });
});

// Keyboard focus (#628, #676, #723): in on open, kept inside, back on close.
describe("Modal focus", () => {
  const buttons = (...labels: string[]) =>
    createRawSnippet(() => ({
      render: () => `<div>${labels.map((l) => `<button type="button">${l}</button>`).join("")}</div>`,
    }));

  /** A control of the page behind the dialog, focused as the one that opens it. */
  function page(label = "Open") {
    const host = document.createElement("div");
    host.setAttribute("data-testid", "page");
    const opener = document.createElement("button");
    opener.textContent = label;
    host.append(opener);
    document.body.append(host);
    opener.focus();
    return { host, opener };
  }

  /** Tab (Shift+Tab with `back`) on the focused element; true when the dialog took it over. */
  function tab(back = false): boolean {
    const target = document.activeElement ?? document.body;
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: back, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  const flush = async () => {
    await tick();
    await Promise.resolve();
  };

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
  });

  it("moves focus to its heading when it opens", async () => {
    page();
    render(Modal, { props: { title: "Plain", onClose: vi.fn(), children: buttons("One", "Two") } });
    await flush();
    expect(screen.getByRole("heading", { name: "Plain" })).toHaveFocus();
  });

  it("keeps a focus the dialog's content chose for itself", async () => {
    page();
    const chosen = createRawSnippet(() => ({
      render: () => `<div><button type="button">First</button><button type="button">Cancel</button></div>`,
      // As a dialog's own onMount does, once its content is in the page.
      setup: (node: Element) => queueMicrotask(() => node.querySelectorAll("button")[1]?.focus()),
    }));
    render(Modal, { props: { title: "Chosen", onClose: vi.fn(), children: chosen } });
    await flush();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("Tab from the last control goes to the first, Shift+Tab from the first to the last", async () => {
    page();
    render(Modal, { props: { title: "Cycle", onClose: vi.fn(), children: buttons("One", "Two") } });
    await flush();
    const close = screen.getByRole("button", { name: "Close" });
    const last = screen.getByRole("button", { name: "Two" });

    last.focus();
    expect(tab()).toBe(true);
    expect(close).toHaveFocus();

    expect(tab(true)).toBe(true);
    expect(last).toHaveFocus();
  });

  it("Shift+Tab from the heading goes to the last control, not to the page behind", async () => {
    page();
    render(Modal, { props: { title: "Heading", onClose: vi.fn(), children: buttons("One", "Two") } });
    await flush();
    const heading = screen.getByRole("heading", { name: "Heading" });
    expect(heading).toHaveFocus();
    expect(tab(true)).toBe(true);
    expect(screen.getByRole("button", { name: "Two" })).toHaveFocus();
  });

  it("leaves Tab alone between two controls of the dialog", async () => {
    page();
    render(Modal, { props: { title: "Middle", onClose: vi.fn(), children: buttons("One", "Two") } });
    await flush();
    const one = screen.getByRole("button", { name: "One" });
    one.focus();
    // The browser moves on from here by itself: Two after it, Close before it.
    expect(tab()).toBe(false);
    expect(tab(true)).toBe(false);
  });

  it("makes the page behind inert while it is open, and gives it back on close", async () => {
    const { host } = page();
    const { unmount } = render(Modal, { props: { title: "Inert", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    expect(host).toHaveAttribute("inert");
    // The dialog and its backdrop stay live: a click on the backdrop closes it.
    const dialog = screen.getByRole("dialog", { name: "Inert" });
    expect(dialog.closest("[inert]")).toBeNull();
    expect(document.querySelector("[data-modal-depth]")!.closest("[inert]")).toBeNull();
    unmount();
    await flush();
    expect(host).not.toHaveAttribute("inert");
  });

  it("leaves alone what was inert before it opened", async () => {
    const { host } = page();
    const already = document.createElement("div");
    already.setAttribute("inert", "");
    document.body.append(already);
    const { unmount } = render(Modal, { props: { title: "Before", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    unmount();
    await flush();
    expect(host).not.toHaveAttribute("inert");
    expect(already).toHaveAttribute("inert");
  });

  it("keeps the toasts live: they are no part of the page it makes inert", async () => {
    const { host } = page();
    const toasts = document.createElement("div");
    toasts.setAttribute("data-modal-keep", "");
    toasts.innerHTML = '<button type="button">Undo</button>';
    document.body.append(toasts);
    render(Modal, { props: { title: "Toasts", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    expect(host).toHaveAttribute("inert");
    expect(toasts).not.toHaveAttribute("inert");
    expect(toasts.closest("[inert]")).toBeNull();
  });

  it("gives focus back to the control that opened it", async () => {
    const { opener } = page();
    const { unmount } = render(Modal, { props: { title: "Back", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    expect(opener).not.toHaveFocus();
    unmount();
    await flush();
    expect(opener).toHaveFocus();
  });

  it("does not move focus on close when that control is gone", async () => {
    const { host } = page();
    const { unmount } = render(Modal, { props: { title: "Gone", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    host.remove();
    unmount();
    await flush();
    expect(document.activeElement).toBe(document.body);
  });

  it("does not take focus back from where the dialog's owner put it on close", async () => {
    const { opener } = page();
    const elsewhere = document.createElement("button");
    elsewhere.textContent = "Elsewhere";
    document.body.append(elsewhere);
    const { unmount } = render(Modal, { props: { title: "Owner", onClose: vi.fn(), children: buttons("One") } });
    await flush();
    unmount();
    elsewhere.focus();
    await flush();
    expect(elsewhere).toHaveFocus();
    expect(opener).not.toHaveFocus();
  });

  it("a dialog opened from another owns the focus, and hands it back to the one below", async () => {
    const { host } = page();
    render(Modal, { props: { title: "Outer", onClose: vi.fn(), children: buttons("Ask") } });
    await flush();
    const outer = screen.getByRole("dialog", { name: "Outer" });
    const ask = screen.getByRole("button", { name: "Ask" });
    ask.focus();

    const inner = render(Modal, { props: { title: "Inner", onClose: vi.fn(), children: buttons("Yes", "No") } });
    await flush();
    expect(screen.getByRole("heading", { name: "Inner" })).toHaveFocus();
    expect(outer.closest("[inert]")).not.toBeNull();
    expect(host).toHaveAttribute("inert");
    // Tab cycles in the inner dialog only.
    const no = screen.getByRole("button", { name: "No" });
    no.focus();
    tab();
    expect(within(screen.getByRole("dialog", { name: "Inner" })).getByRole("button", { name: "Close" })).toHaveFocus();

    inner.unmount();
    await flush();
    expect(outer.closest("[inert]")).toBeNull();
    expect(host).toHaveAttribute("inert");
    expect(ask).toHaveFocus();
  });

  for (const order of ["inner first", "outer first"] as const) {
    it(`two dialogs closed in the same tick (${order}) give the page back and the focus to the first opener`, async () => {
      const { host, opener } = page();
      const outer = render(Modal, { props: { title: "Outer", onClose: vi.fn(), children: buttons("Ask") } });
      await flush();
      screen.getByRole("button", { name: "Ask" }).focus();
      const inner = render(Modal, { props: { title: "Inner", onClose: vi.fn(), children: buttons("Yes") } });
      await flush();
      expect(host).toHaveAttribute("inert");

      // One tick: both go before any focus return runs.
      if (order === "inner first") {
        inner.unmount();
        outer.unmount();
      } else {
        outer.unmount();
        inner.unmount();
      }
      await flush();
      expect(document.querySelectorAll("[inert]")).toHaveLength(0);
      expect(opener).toHaveFocus();
    });
  }
});
