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

    /** Width of each tab, by pod name; 300 px when not listed. */
    let widths: Record<string, number> = {};
    const widthOf = (tab: Element) => {
      const pod = /^Close (.*) logs$/.exec(tab.querySelector("[aria-label^='Close ']")?.getAttribute("aria-label") ?? "")?.[1];
      return (pod && widths[pod]) || 300;
    };

    // A ResizeObserver the test drives, which keeps what it observes.
    class FakeResizeObserver {
      static last: FakeResizeObserver | null = null;
      observed = new Set<Element>();
      constructor(private callback: ResizeObserverCallback) {
        FakeResizeObserver.last = this;
      }
      observe(target: Element) {
        this.observed.add(target);
      }
      unobserve(target: Element) {
        this.observed.delete(target);
      }
      disconnect() {
        this.observed.clear();
      }
      fire(...targets: Element[]) {
        this.callback(
          targets.map((target) => ({ target }) as ResizeObserverEntry),
          this as unknown as ResizeObserver,
        );
      }
    }

    function layOut(tabWidths: Record<string, number> = {}) {
      widths = tabWidths;
      const scrolled = new WeakMap<HTMLElement, number>();
      const isStrip = (el: HTMLElement) => el.dataset.testid === "log-tabs";
      const tabsOf = (strip: HTMLElement) => [...strip.querySelectorAll("[data-log-tab]")];
      /** Left edge of a tab in the scrolled content. */
      const offset = (strip: HTMLElement, tab: Element) => {
        let x = 0;
        for (const t of tabsOf(strip)) {
          if (t === tab) return x;
          x += widthOf(t) + 4;
        }
        return x;
      };
      const original = globalThis.ResizeObserver;
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
      restore.push(() => {
        globalThis.ResizeObserver = original;
        FakeResizeObserver.last = null;
      });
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
          if (!isStrip(this)) return 0;
          const tabs = tabsOf(this);
          return tabs.reduce((sum, t) => sum + widthOf(t) + 4, 0) - (tabs.length ? 4 : 0);
        },
      });
      // A tab, its name button (from 12 px in to 32 px before its end) and its
      // close button (the last 28 to 4 px).
      stub("getBoundingClientRect", {
        value(this: HTMLElement) {
          const strip = this.closest<HTMLElement>('[data-testid="log-tabs"]');
          const tab = this.closest("[data-log-tab]");
          if (strip && tab) {
            const left = offset(strip, tab) - strip.scrollLeft;
            const width = widthOf(tab);
            if (this === tab) return DOMRect.fromRect({ x: left, y: 0, width, height: 32 });
            if (this.getAttribute("aria-label")?.startsWith("Close "))
              return DOMRect.fromRect({ x: left + width - 28, y: 4, width: 24, height: 24 });
            if (this.tagName === "BUTTON") return DOMRect.fromRect({ x: left + 12, y: 8, width: width - 44, height: 16 });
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
    // Closing another tab is no request to show the open one: the strip stays
    // where it is, so the next click lands where the pointer is.
    it("not when another tab closes", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0", "web-1"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      expect(strip.scrollLeft).toBe(412);
      strip.scrollLeft = 0;
      await logPanel.closeSession("default/api-0");
      await tick();
      expect(logPanel.activeKey).toBe("default/web-1");
      expect(strip.scrollLeft).toBe(0);
    });

    // The open tab asked for again (opened from a list, clicked) after the
    // strip was scrolled away by hand.
    it("when the open tab is asked for again", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0", "web-1"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      strip.scrollLeft = 0;
      await logPanel.openFor({ namespace: "default", name: "web-1" });
      await tick();
      expect(strip.scrollLeft).toBe(412);
      strip.scrollLeft = 0;
      await fireEvent.click(screen.getByRole("button", { name: /^(?!Close ).*web-1/ }));
      await tick();
      expect(strip.scrollLeft).toBe(412);
    });

    // A tab wider than the strip: its close button, focused, is shown, where
    // the tab's start would leave it out of sight.
    it("shows a focused control of a tab wider than the strip", async () => {
      layOut({ "api-1": 1000 });
      for (const name of ["api-0", "api-1", "web-0"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      // api-1 runs from 304 to 1304, its close button from 1276 to 1300.
      strip.scrollLeft = 0;
      screen.getByLabelText("Close api-1 logs").focus();
      expect(strip.scrollLeft).toBe(1300 + 0 - 800);
      // Its name button, 316 to 1276, itself wider than the strip: its start.
      screen.getByRole("button", { name: /^(?!Close ).*api-1/ }).focus();
      expect(strip.scrollLeft).toBe(316);
    });

    // The strip resized while the keyboard is on a tab that is not the open
    // one: that tab stays in view.
    it("keeps a keyboard-focused tab in view when the strip resizes", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0", "web-1"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      const strip = screen.getByTestId("log-tabs");
      await tick();
      screen.getByLabelText("Close api-0 logs").focus();
      expect(strip.scrollLeft).toBe(0);
      FakeResizeObserver.last!.fire(strip);
      expect(strip.scrollLeft).toBe(0);
      // With the focus elsewhere, the open tab again.
      screen.getByLabelText("Close api-0 logs").blur();
      FakeResizeObserver.last!.fire(strip);
      expect(strip.scrollLeft).toBe(412);
    });

    it("stops watching the size of a closed tab", async () => {
      layOut();
      for (const name of ["api-0", "api-1", "web-0"]) await logPanel.openFor({ namespace: "default", name });
      render(LogTabStrip);
      await tick();
      const strip = screen.getByTestId("log-tabs");
      const observed = () => FakeResizeObserver.last!.observed;
      const first = strip.querySelector("[data-log-tab]")!;
      expect(observed().has(first)).toBe(true);
      await logPanel.closeSession("default/api-0");
      await tick();
      expect(observed().has(first)).toBe(false);
      expect(observed().has(strip)).toBe(true);
      expect(observed().size).toBe(3);
    });
  });
});
