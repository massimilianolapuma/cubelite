import { describe, it, expect, afterEach, vi } from "vitest";
import { tick } from "svelte";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  streamPodLog: vi.fn(async () => "1"),
  stopLogs: vi.fn(async () => {}),
  getPodContainers: vi.fn(async () => []),
}));

import LogTabStrip from "./LogTabStrip.svelte";
import { logPanel } from "#lib/stores/logPanel.svelte.ts";

describe("LogTabStrip", () => {
  afterEach(async () => {
    for (const s of [...logPanel.sessions]) await logPanel.closeSession(s.key);
  });

  it("renders one tab per session and marks the active one", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    await logPanel.openFor({ namespace: "default", name: "web-1" });
    render(LogTabStrip);
    expect(screen.getByText("api-0")).toBeInTheDocument();
    expect(screen.getByText("web-1")).toBeInTheDocument();
  });

  it("clicking a tab focuses its session", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    await logPanel.openFor({ namespace: "default", name: "web-1" });
    render(LogTabStrip);
    expect(logPanel.activeKey).toBe("default/web-1");

    await fireEvent.click(screen.getByText("api-0"));
    expect(logPanel.activeKey).toBe("default/api-0");
  });

  it("clicking a tab's close button closes that session", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    await logPanel.openFor({ namespace: "default", name: "web-1" });
    render(LogTabStrip);

    await fireEvent.click(screen.getByLabelText("Close web-1 logs"));
    await waitFor(() =>
      expect(logPanel.sessions.map((s) => s.key)).toEqual(["default/api-0"]),
    );
  });

  // Tonal §9.3: the stream state is a shape and a word, not a coloured dot.
  it("shows each session's stream state as a shape and a word", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    await logPanel.openFor({ namespace: "default", name: "web-1" });
    logPanel.sessions[0]!.status = "error";
    logPanel.sessions[1]!.status = "streaming";
    render(LogTabStrip);
    const failing = screen.getByRole("button", { name: /^(?!Close ).*api-0/ });
    expect(failing).toHaveAccessibleName(/Error/);
    expect(failing.querySelector('[data-glyph="err"]')).not.toBeNull();
    const streaming = screen.getByRole("button", { name: /^(?!Close ).*web-1/ });
    expect(streaming).toHaveAccessibleName(/Streaming/);
    expect(streaming.querySelector('[data-glyph="ok"]')).not.toBeNull();
  });

  it("marks the active tab as the current one", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    await logPanel.openFor({ namespace: "default", name: "web-1" });
    render(LogTabStrip);
    expect(screen.getByRole("button", { name: /^(?!Close ).*web-1/ })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /^(?!Close ).*api-0/ })).not.toHaveAttribute("aria-current");
  });

  it("keeps the strip's own collapse and close-panel controls", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    render(LogTabStrip);
    expect(screen.getByLabelText("Collapse log panel")).toBeInTheDocument();
    expect(screen.getByLabelText("Close active session")).toBeInTheDocument();

    await fireEvent.click(screen.getByLabelText("Close active session"));
    await waitFor(() => expect(logPanel.sessions).toHaveLength(0));
  });
  // #768: the tabs scroll beside the panel's own controls, which stay at the
  // strip's end whatever the number of tabs.
  it("keeps Collapse and Close outside the scrolling tabs", async () => {
    await logPanel.openFor({ namespace: "default", name: "api-0" });
    render(LogTabStrip);
    const tabs = screen.getByTestId("log-tabs");
    expect(tabs.querySelector("[data-log-tab]")).not.toBeNull();
    expect(tabs).not.toContainElement(screen.getByLabelText("Collapse log panel"));
    expect(tabs).not.toContainElement(screen.getByLabelText("Close active session"));
  });

  // #768: jsdom has no layout, so the strip is laid out here by hand: an 800 px
  // scroller holding 300 px tabs 4 px apart. The browser's own run is in
  // tests/e2e/log-tabs.spec.ts.
  describe("brings the open tab into view", () => {
    const restore: (() => void)[] = [];
    const stub = <K extends keyof HTMLElement>(key: K, desc: PropertyDescriptor) => {
      const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
      Object.defineProperty(HTMLElement.prototype, key, { configurable: true, ...desc });
      restore.push(() =>
        own ? Object.defineProperty(HTMLElement.prototype, key, own) : delete (HTMLElement.prototype as Partial<HTMLElement>)[key],
      );
    };
    afterEach(() => {
      for (const undo of restore.splice(0).reverse()) undo();
    });

    function layOut() {
      const scrolled = new WeakMap<HTMLElement, number>();
      const isStrip = (el: HTMLElement) => el.dataset.testid === "log-tabs";
      stub("scrollLeft", {
        get(this: HTMLElement) {
          return scrolled.get(this) ?? 0;
        },
        set(this: HTMLElement, v: number) {
          scrolled.set(this, v);
        },
      });
      stub("scrollTo", {
        value(this: HTMLElement, to: ScrollToOptions) {
          if (to.left !== undefined) this.scrollLeft = to.left;
        },
      });
      stub("scrollWidth", {
        get(this: HTMLElement) {
          return isStrip(this) ? this.querySelectorAll("[data-log-tab]").length * 304 - 4 : 0;
        },
      });
      stub("getBoundingClientRect", {
        value(this: HTMLElement) {
          const strip = this.closest<HTMLElement>('[data-testid="log-tabs"]');
          if (this.hasAttribute("data-log-tab") && strip) {
            const i = [...strip.querySelectorAll("[data-log-tab]")].indexOf(this);
            const left = i * 304 - strip.scrollLeft;
            return DOMRect.fromRect({ x: left, y: 0, width: 300, height: 32 });
          }
          return DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 40 });
        },
      });
    }

    it("when a log opens, and when another tab becomes active", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      // The third tab, 608 to 908: its end at the strip's end.
      expect(strip.scrollLeft).toBe(108);

      await logPanel.openFor({ namespace: "default", name: "web-1" });
      await tick();
      expect(strip.scrollLeft).toBe(1212 - 800);

      logPanel.focus("default/api-0");
      await tick();
      expect(strip.scrollLeft).toBe(0);

      // The previous one closed: the last one left takes over.
      logPanel.focus("default/web-1");
      await tick();
      await logPanel.closeSession("default/web-1");
      await tick();
      expect(logPanel.activeKey).toBe("default/web-0");
      expect(strip.scrollLeft).toBe(908 - 800);
    });

    it("when one of a tab's controls takes focus", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0", "web-1"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      expect(strip.scrollLeft).toBe(412);
      screen.getByLabelText("Close api-0 logs").focus();
      expect(strip.scrollLeft).toBe(0);
      screen.getByRole("button", { name: /^(?!Close ).*web-0/ }).focus();
      expect(strip.scrollLeft).toBe(108);
      // Focus is not a click: the open tab stays the open one.
      expect(logPanel.activeKey).toBe("default/web-1");
    });
  });
});
