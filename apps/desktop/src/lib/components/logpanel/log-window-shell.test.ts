import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent } from "@testing-library/svelte";

type CloseEvent = { preventDefault: () => void };
const page = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => unknown>(),
  closeRequested: null as ((event: { preventDefault: () => void }) => Promise<void>) | null,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => unknown) => {
    page.listeners.set(name, handler);
    return () => {};
  }),
  emit: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: vi.fn(async (handler: (event: CloseEvent) => Promise<void>) => {
      page.closeRequested = handler;
      return () => {};
    }),
    destroy: vi.fn(async () => Promise.reject(new Error("window.destroy not allowed"))),
  }),
}));
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  streamPodLog: vi.fn(async () => "1"),
  closeLogWindow: vi.fn(async () => {}),
  stopLogs: vi.fn(async () => {}),
  getPodContainers: vi.fn(async () => []),
}));
vi.mock("../../stores/logWindows.svelte", () => ({
  logWindows: { detach: vi.fn(async () => {}) },
}));

import { emit } from "@tauri-apps/api/event";
import LogWindowShell from "./LogWindowShell.svelte";
import { closeLogWindow } from "#lib/tauri.ts";
import { LogSession } from "#lib/stores/logSession.svelte.ts";
import { logPanel } from "#lib/stores/logPanel.svelte.ts";

function withSession(): void {
  const s = new LogSession("default", "api-0");
  logPanel.sessions = [s];
  logPanel.activeKey = s.key;
}

describe("LogWindowShell shortcuts (#351)", () => {
  afterEach(() => {
    logPanel.sessions = [];
    logPanel.activeKey = null;
  });

  it("mod+F focuses the pop-out's log search", async () => {
    withSession();
    render(LogWindowShell, { windowKey: "default/api-0" });
    const search = screen.getByPlaceholderText(/Search…/);
    expect(search).not.toHaveFocus();
    // jsdom is not macOS, so the modifier is Ctrl.
    const notPrevented = await fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(notPrevented).toBe(false);
    expect(search).toHaveFocus();
  });

  it("leaves other shortcuts to the browser", async () => {
    withSession();
    render(LogWindowShell, { windowKey: "default/api-0" });
    expect(await fireEvent.keyDown(window, { key: "k", ctrlKey: true })).toBe(true);
    expect(await fireEvent.keyDown(window, { key: "l", ctrlKey: true })).toBe(true);
    expect(await fireEvent.keyDown(window, { key: "f" })).toBe(true);
  });

  // Tonal §9.3: the pop-out's stream state is a shape and a word, not a coloured dot.
  it("shows the stream state as a shape and a word", async () => {
    withSession();
    logPanel.active!.status = "reconnecting";
    render(LogWindowShell, { windowKey: "default/api-0" });
    const state = screen.getByTestId("logwindow-state");
    expect(state).toHaveTextContent("Reconnecting");
    expect(state.querySelector('[data-glyph="warn"]')).not.toBeNull();
  });

  it("does nothing before the session arrives", async () => {
    render(LogWindowShell, { windowKey: "default/api-0" });
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    expect(await fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(true);
  });
});

// The pop-out has no permission on windows: the backend closes its caller.
describe("LogWindowShell closing", () => {
  beforeEach(() => {
    page.closeRequested = null; // of a window an earlier test opened
  });
  afterEach(() => {
    logPanel.sessions = [];
    logPanel.activeKey = null;
    page.listeners.clear();
    vi.clearAllMocks();
  });

  async function opened(): Promise<void> {
    withSession();
    render(LogWindowShell, { windowKey: "default/api-0" });
    await vi.waitFor(() => expect(page.closeRequested).not.toBeNull());
  }

  it("a close gives the log back to the main window first, then closes this window once", async () => {
    await opened();
    const preventDefault = vi.fn();
    await page.closeRequested!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith("log-window-reattach", expect.anything());
    expect(closeLogWindow).toHaveBeenCalledOnce();
  });

  it("close-all closes it without giving the log back", async () => {
    await opened();
    await page.listeners.get("log-window-close-all")!({ payload: null });
    expect(emit).not.toHaveBeenCalledWith("log-window-reattach", expect.anything());
    expect(closeLogWindow).toHaveBeenCalledOnce();
  });

  it("a window with no log yet, or reloaded, closes too", async () => {
    render(LogWindowShell, { windowKey: "default/api-0" });
    await vi.waitFor(() => expect(page.closeRequested).not.toBeNull());
    await page.closeRequested!({ preventDefault: vi.fn() });
    expect(closeLogWindow).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalledWith("log-window-reattach", expect.anything());
  });

  it("a second close while it leaves never falls back to the window's own destroy", async () => {
    await opened();
    await page.closeRequested!({ preventDefault: vi.fn() });
    const preventDefault = vi.fn();
    await page.closeRequested!({ preventDefault });
    expect(preventDefault, "or the page would destroy the window itself").toHaveBeenCalledOnce();
    expect(closeLogWindow).toHaveBeenCalledTimes(2);
  });
});
