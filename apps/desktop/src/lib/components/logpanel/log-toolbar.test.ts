import { describe, it, expect, afterEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { closeMenus } from "#lib/escape-key.ts";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  streamPodLog: vi.fn(async () => "1"),
  stopLogs: vi.fn(async () => {}),
  getPodContainers: vi.fn(async () => []),
  exportLog: vi.fn(async () => "/tmp/x.log"),
}));
vi.mock("../../stores/logWindows.svelte", () => ({
  logWindows: { detach: vi.fn(async () => {}) },
}));

import LogToolbar from "./LogToolbar.svelte";
import { logWindows } from "../../stores/logWindows.svelte";
import { LogSession, ALL_CONTAINERS } from "#lib/stores/logSession.svelte.ts";
import { logPanel } from "#lib/stores/logPanel.svelte.ts";
import { SEARCH_DEBOUNCE_MS } from "#lib/stores/logSearch.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import type { ContainerDetail } from "#lib/tauri.ts";

function container(overrides: Partial<ContainerDetail> = {}): ContainerDetail {
  return {
    name: "worker",
    init: false,
    sidecar: false,
    restarts: 0,
    ready: true,
    state: "running",
    state_reason: null,
    last_terminated_reason: null,
    last_terminated_at: null,
    ...overrides,
  };
}

/**
 * Fake timeouts only, for the search debounce. End with `realTimeouts`, not
 * `vi.useRealTimers` alone (#779).
 */
function fakeTimeouts() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

/**
 * Back to real timers, with no animation frame left on the fake clock (#779).
 * jsdom runs its frames on `setTimeout` (31.1 and later), one timer a frame,
 * and sets no other while one is pending: a frame asked for under the fake
 * clock would wait for a timer that `useRealTimers` drops, and no frame would
 * run again in this window. A bits-ui menu waits for a frame to finish opening
 * and closing (#748), so every menu test after that would fail. A frame may ask
 * for the next one, hence the loop; it is bounded in case something asks forever.
 */
function realTimeouts() {
  for (let i = 0; i < 20 && vi.getTimerCount() > 0; i++) vi.runOnlyPendingTimers();
  vi.useRealTimers();
}

/**
 * jsdom lays nothing out, so bits-ui (tabbable) takes every element for hidden
 * and gives the focus back to no toggle when its menu closes: give these a box.
 */
function laidOut<T extends HTMLElement>(...elements: T[]): T[] {
  for (const el of elements) el.getClientRects = () => [new DOMRect(0, 0, 40, 24)] as unknown as DOMRectList;
  return elements;
}

function sessionWith(messages: string[]): LogSession {
  const s = new LogSession("default", "api-0");
  s.ring.append(
    messages.map((m) => ({
      pod: "api-0",
      namespace: "default",
      time: null,
      level: "info" as const,
      message: m,
    })),
  );
  return s;
}

describe("LogToolbar", () => {
  it("hides the previous chip when the container has no restarts", () => {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ restarts: 0 })];
    s.container = "worker";
    render(LogToolbar, { props: { session: s } });
    expect(screen.queryByText("prev")).toBeNull();
  });

  it("shows the previous chip when restarts > 0", () => {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ restarts: 3 })];
    s.container = "worker";
    render(LogToolbar, { props: { session: s } });
    expect(screen.getByText("prev")).toBeInTheDocument();
  });
});

describe("LogToolbar follow chip (Tonal §8.5)", () => {
  it("is a Following chip with the circle, and a Paused chip with the pause icon", async () => {
    const s = new LogSession("default", "api-0");
    render(LogToolbar, { props: { session: s } });
    const following = screen.getByRole("button", { name: "Following" });
    expect(following).toHaveAttribute("data-state", "following");
    expect(following.querySelector('[data-glyph="ok"]')).not.toBeNull();

    await fireEvent.click(following);
    expect(s.following).toBe(false);
    const paused = screen.getByRole("button", { name: "Paused" });
    expect(paused).toHaveAttribute("data-state", "paused");
    expect(paused.querySelector('[data-icon="pause"]')).not.toBeNull();
  });

  it("picks the tail size from a pill select", async () => {
    const s = new LogSession("default", "api-0");
    const setTail = vi.spyOn(s, "setTail").mockResolvedValue();
    render(LogToolbar, { props: { session: s } });
    const tail = screen.getByRole("combobox", { name: "Tail lines" });
    expect(tail).toHaveValue(String(s.tailLines));
    await fireEvent.change(tail, { target: { value: "5000" } });
    expect(setTail).toHaveBeenCalledWith(5000);
  });

  // "Load 500 earlier" raises the tail past the presets (1500, 2000…): the
  // select must still show it, not go blank.
  it("shows a tail size that is not one of the presets", async () => {
    const s = new LogSession("default", "api-0");
    s.tailLines = 1500;
    render(LogToolbar, { props: { session: s } });
    const tail = screen.getByRole("combobox", { name: "Tail lines" }) as HTMLSelectElement;
    expect(tail.selectedIndex).toBeGreaterThanOrEqual(0);
    expect(tail).toHaveValue("1500");
    expect(screen.getByRole("option", { name: "1500 lines" })).toBeInTheDocument();
    // The presets stay in order around it.
    expect([...tail.options].map((o) => o.value)).toEqual(["100", "500", "1000", "1500", "5000"]);
  });

  it("loads earlier lines from an icon button with its name", async () => {
    const s = new LogSession("default", "api-0");
    const loadEarlier = vi.spyOn(s, "loadEarlier").mockResolvedValue();
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByRole("button", { name: "Load 500 earlier" }));
    expect(loadEarlier).toHaveBeenCalled();
  });
});

describe("LogToolbar merged mode", () => {
  it("picker menu offers an 'all containers' entry after the container groups, which switches to the merged stream", async () => {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ name: "worker" }), container({ name: "init-a", init: true })];
    s.container = "worker";
    const switchSpy = vi.spyOn(s, "switchContainer").mockResolvedValue();
    render(LogToolbar, { props: { session: s } });

    await fireEvent.click(screen.getByText("worker"));
    const entry = screen.getByText("all containers");
    expect(screen.getByText("merged stream, color-tagged")).toBeInTheDocument();
    await fireEvent.click(entry);

    expect(switchSpy).toHaveBeenCalledWith(ALL_CONTAINERS);
  });

  it("hides the previous chip in merged mode even when the selected container has restarts", () => {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ name: "worker", restarts: 3 })];
    s.container = ALL_CONTAINERS;
    render(LogToolbar, { props: { session: s } });
    expect(screen.queryByText("prev")).toBeNull();
  });

  it("shows 'all containers' as the picker label in merged mode", () => {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ name: "worker" })];
    s.container = ALL_CONTAINERS;
    render(LogToolbar, { props: { session: s } });
    expect(screen.getByText("all containers")).toBeInTheDocument();
  });
});

describe("LogToolbar search", () => {
  afterEach(() => {
    logPanel.search.clear();
  });

  it("shows the match count after debounce and navigates with Enter/Shift+Enter", async () => {
    fakeTimeouts();
    try {
      const s = sessionWith(["alpha", "beta", "alpha two"]);
      logPanel.search.attach(() => s.ring.lines);
      render(LogToolbar, { props: { session: s } });
      const input = screen.getByPlaceholderText("Search… (⌘F)");

      await fireEvent.input(input, { target: { value: "alpha" } });
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 10);
      expect(screen.getByText("1/2")).toBeInTheDocument();

      await fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.getByText("2/2")).toBeInTheDocument();

      await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      expect(screen.getByText("1/2")).toBeInTheDocument();
    } finally {
      realTimeouts();
    }
  });

  it("recomputes matches as the stream grows, without another setQuery call", async () => {
    const s = sessionWith(["alpha"]);
    logPanel.search.attach(() => s.ring.lines);
    render(LogToolbar, { props: { session: s } });
    const input = screen.getByPlaceholderText("Search… (⌘F)");

    fakeTimeouts();
    await fireEvent.input(input, { target: { value: "alpha" } });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 10);
    realTimeouts();
    expect(screen.getByText("1/1")).toBeInTheDocument();

    // New matching lines arrive from the live tail — no further setQuery call.
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "alpha two" },
    ]);
    expect(await screen.findByText("1/2")).toBeInTheDocument();
  });

  it("does not recompute on every keystroke — the growth effect stays untracked from query/cursor", async () => {
    const s = sessionWith(["alpha"]);
    logPanel.search.attach(() => s.ring.lines);
    render(LogToolbar, { props: { session: s } });
    const input = screen.getByPlaceholderText("Search… (⌘F)");

    const recomputeSpy = vi.spyOn(logPanel.search, "recompute");
    recomputeSpy.mockClear();

    // Typing changes `search.query` (read internally by `recompute`). If the
    // growth-effect tracked that read, it would re-fire immediately here,
    // defeating `setQuery`'s own 150ms debounce.
    await fireEvent.input(input, { target: { value: "a" } });
    expect(recomputeSpy).not.toHaveBeenCalled();

    recomputeSpy.mockRestore();
  });

  it("shows 0 results for a query with no matches", async () => {
    fakeTimeouts();
    try {
      const s = sessionWith(["alpha"]);
      logPanel.search.attach(() => s.ring.lines);
      render(LogToolbar, { props: { session: s } });
      const input = screen.getByPlaceholderText("Search… (⌘F)");

      await fireEvent.input(input, { target: { value: "zzz" } });
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      expect(screen.getByText("0 results")).toBeInTheDocument();
    } finally {
      realTimeouts();
    }
  });

  it("toggles filter mode via the filter chip", async () => {
    fakeTimeouts();
    try {
      const s = sessionWith(["alpha", "beta"]);
      logPanel.search.attach(() => s.ring.lines);
      render(LogToolbar, { props: { session: s } });
      const input = screen.getByPlaceholderText("Search… (⌘F)");

      await fireEvent.input(input, { target: { value: "alpha" } });
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);

      expect(logPanel.search.filterMode).toBe(false);
      await fireEvent.click(screen.getByText("filter"));
      expect(logPanel.search.filterMode).toBe(true);
    } finally {
      realTimeouts();
    }
  });

  it("Escape clears the query first (without bubbling), then blurs on the next press", async () => {
    fakeTimeouts();
    const outerHandler = vi.fn();
    document.addEventListener("keydown", outerHandler);
    try {
      const s = sessionWith(["alpha"]);
      logPanel.search.attach(() => s.ring.lines);
      render(LogToolbar, { props: { session: s } });
      const input = screen.getByPlaceholderText("Search… (⌘F)") as HTMLInputElement;

      await fireEvent.input(input, { target: { value: "alpha" } });
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      expect(logPanel.search.query).toBe("alpha");

      await fireEvent.keyDown(input, { key: "Escape" });
      expect(logPanel.search.query).toBe("");
      expect(outerHandler).not.toHaveBeenCalled();

      input.focus();
      expect(document.activeElement).toBe(input);
      await fireEvent.keyDown(input, { key: "Escape" });
      expect(document.activeElement).not.toBe(input);
      expect(outerHandler).not.toHaveBeenCalled();
    } finally {
      realTimeouts();
      document.removeEventListener("keydown", outerHandler);
    }
  });
});

describe("LogToolbar export", () => {
  afterEach(() => {
    logPanel.search.clear();
    toasts.items = [];
  });

  it("export visible writes via exportLog and toasts the path", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/Users/x/Downloads/api-0_worker.log");
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    s.ring.append([
      {
        pod: "api-0",
        namespace: "default",
        time: "2026-08-04T10:00:00Z",
        level: "info",
        message: "hello",
      },
    ]);
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export visible…"));

    expect(exportLog).toHaveBeenCalledWith("api-0_worker.log", expect.stringContaining("hello"));
    await waitFor(() =>
      expect(toasts.items[0]).toMatchObject({
        tone: "ok",
        message: "Exported to /Users/x/Downloads/api-0_worker.log",
      }),
    );
  });

  it("ECS mode exports NDJSON with a .ndjson filename (#492)", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/tmp/api-0_worker.ndjson");
    logPanel.viewMode = "ecs";
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    s.ring.append([
      { pod: "api-0", namespace: "default", time: "2026-08-04T10:00:00Z", level: "warn", message: "hello" },
    ]);
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export visible…"));
    logPanel.viewMode = "raw";

    const [filename, contents] = vi.mocked(exportLog).mock.calls.at(-1)!;
    expect(filename).toBe("api-0_worker.ndjson");
    expect(contents.endsWith("\n")).toBe(true);
    expect(JSON.parse(contents.trim())).toMatchObject({
      "@timestamp": "2026-08-04T10:00:00Z",
      log: { level: "warn" },
      message: "hello",
      kubernetes: { namespace: "default", pod: { name: "api-0" } },
      container: { name: "worker" },
    });
  });

  // Two containers mixed, a part without its beginning, and a filter that
  // only a middle part matches.
  const mixed = [
    { part: 2, container: "app", message: "tail of app" },
    { part: 1, continues: true, container: "app", message: '{"msg":"one ' },
    { part: 1, continues: true, container: "proxy", message: "proxy " },
    { part: 2, continues: true, container: "app", message: "needle " },
    { part: 2, container: "proxy", message: "end" },
    { part: 3, container: "app", message: 'three"}' },
  ];
  it.each([
    ["raw", "Export full buffer…", ["INFO [part 2] tail of app", 'INFO {"msg":"one needle three"}', "INFO proxy end"]],
    ["raw", "Export visible…", ['INFO {"msg":"one needle three"}']],
    ["ecs", "Export full buffer…", ["[part 2] tail of app", "one needle three", "proxy end"]],
    ["ecs", "Export visible…", ["one needle three"]],
  ] as const)("the parts of a long line are one line again (%s, %s)", async (mode, item, expected) => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/tmp/x");
    logPanel.viewMode = mode;
    const s = new LogSession("default", "api-0", ALL_CONTAINERS);
    s.ring.append(mixed.map((m) => ({ pod: "api-0", namespace: "default", time: null, level: "info" as const, ...m })));
    logPanel.search.attach(() => s.ring.lines);
    logPanel.search.query = "needle";
    logPanel.search.recompute(s.ring.lines);
    logPanel.search.filterMode = true;
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText(item));
    logPanel.viewMode = "raw";
    const lines = vi.mocked(exportLog).mock.calls.at(-1)![1].trim().split("\n");
    expect(mode === "ecs" ? lines.map((l) => JSON.parse(l).message) : lines).toEqual(expected);
  });

  it("export visible respects filter mode — only serializes matching lines", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/tmp/api-0_worker.log");
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "keep" },
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "drop-me" },
    ]);
    logPanel.search.attach(() => s.ring.lines);
    logPanel.search.query = "keep";
    logPanel.search.recompute(s.ring.lines);
    logPanel.search.filterMode = true;

    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export visible…"));

    const [, contents] = vi.mocked(exportLog).mock.calls.at(-1)!;
    expect(contents).toContain("keep");
    expect(contents).not.toContain("drop-me");
  });

  it("export full buffer serializes ring.lines regardless of filter mode, with a _full filename", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/Users/x/Downloads/api-0_worker_full.log");
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "keep" },
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "filtered-out" },
    ]);
    logPanel.search.attach(() => s.ring.lines);
    logPanel.search.query = "keep";
    logPanel.search.recompute(s.ring.lines);
    logPanel.search.filterMode = true;

    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export full buffer…"));

    expect(exportLog).toHaveBeenCalledWith(
      "api-0_worker_full.log",
      expect.stringContaining("filtered-out"),
    );
  });

  it("export visible uses an '_all' filename in merged mode", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/tmp/api-0_all.log");
    const s = new LogSession("default", "api-0");
    s.container = ALL_CONTAINERS;
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "hello" },
    ]);
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export visible…"));

    expect(exportLog).toHaveBeenCalledWith("api-0_all.log", expect.stringContaining("hello"));
  });

  it("export full buffer uses an '_all_full' filename in merged mode", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockResolvedValueOnce("/tmp/api-0_all_full.log");
    const s = new LogSession("default", "api-0");
    s.container = ALL_CONTAINERS;
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "hello" },
    ]);
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export full buffer…"));

    expect(exportLog).toHaveBeenCalledWith("api-0_all_full.log", expect.stringContaining("hello"));
  });

  it("toasts an error message when export fails", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockRejectedValueOnce(new Error("disk full"));
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "hello" },
    ]);
    render(LogToolbar, { props: { session: s } });
    await fireEvent.click(screen.getByLabelText("More log options"));
    await fireEvent.click(screen.getByText("Export visible…"));

    await waitFor(() => expect(toasts.items[0]?.tone).toBe("err"));
    expect(toasts.items[0]?.message).toContain("disk full");
  });
});

describe("detach button (#298)", () => {
  it("renders ⧉ in panel context and calls logWindows.detach", async () => {
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    render(LogToolbar, { props: { session: s } });

    const button = screen.getByLabelText("Pop out log session");
    expect(button).toBeInTheDocument();

    await fireEvent.click(button);
    expect(logWindows.detach).toHaveBeenCalledWith(s.key);
  });

  it("is hidden when detached=true", () => {
    const s = new LogSession("default", "api-0");
    s.container = "worker";
    render(LogToolbar, { props: { session: s, detached: true } });

    expect(screen.queryByLabelText("Pop out log session")).toBeNull();
  });
});

describe("view mode control (#454, #492)", () => {
  afterEach(() => {
    logPanel.viewMode = "raw";
  });
  it("shows Raw, JSON and ECS, Raw selected by default", () => {
    render(LogToolbar, { props: { session: sessionWith(["x"]) } });
    expect(screen.getByRole("radio", { name: "Raw" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "JSON" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: "ECS" })).toHaveAttribute("aria-checked", "false");
  });
  it("selects a mode and persists it under logPanel.viewMode", async () => {
    render(LogToolbar, { props: { session: sessionWith(["x"]) } });
    await fireEvent.click(screen.getByRole("radio", { name: "ECS" }));
    expect(logPanel.viewMode).toBe("ecs");
    expect(screen.getByRole("radio", { name: "ECS" })).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("cubelite.logPanel.viewMode")).toBe('"ecs"');
  });
});

// Esc on a toolbar menu closes that menu and nothing under it (#635): the
// window's Esc must not close the pod panel. The key is marked handled before
// it reaches the window, and focus goes back to the menu's toggle.
describe("LogToolbar menus and Esc", () => {
  function setup(detached = false) {
    const s = new LogSession("default", "api-0");
    s.containers = [container({ name: "worker" }), container({ name: "sidecar" })];
    s.container = "worker";
    render(LogToolbar, { props: { session: s, detached } });
    const seen: boolean[] = [];
    const onWindow = (e: KeyboardEvent) => {
      if (e.key === "Escape") seen.push(e.defaultPrevented);
    };
    window.addEventListener("keydown", onWindow);
    return { seen, done: () => window.removeEventListener("keydown", onWindow) };
  }

  for (const detached of [false, true]) {
    const where = detached ? "in the pop-out" : "in the panel";

    it(`Esc closes the container picker ${where}, marks the key handled and focuses its toggle`, async () => {
      const { seen, done } = setup(detached);
      try {
        const [toggle] = laidOut(screen.getByRole("button", { name: /^worker/ }));
        await fireEvent.click(toggle);
        const item = await screen.findByRole("menuitem", { name: /^sidecar/ });
        item.focus();
        await fireEvent.keyDown(item, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menuitem", { name: /^sidecar/ })).toBeNull());
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        await waitFor(() => expect(toggle).toHaveFocus());
        expect(seen).toEqual([true]);
      } finally {
        done();
      }
    });

    it(`Esc closes More log options ${where}, marks the key handled and focuses its toggle`, async () => {
      const { seen, done } = setup(detached);
      try {
        const [toggle] = laidOut(screen.getByRole("button", { name: "More log options" }));
        await fireEvent.click(toggle);
        const item = await screen.findByRole("menuitemcheckbox", { name: /Timestamps/ });
        item.focus();
        await fireEvent.keyDown(item, { key: "Escape" });
        await waitFor(() => expect(screen.queryByRole("menuitemcheckbox", { name: /Timestamps/ })).toBeNull());
        expect(toggle).toHaveAttribute("aria-expanded", "false");
        await waitFor(() => expect(toggle).toHaveFocus());
        expect(seen).toEqual([true]);
      } finally {
        done();
      }
    });
  }

  // #629: the command palette closes an open menu as it opens (closeMenus).
  it("both menus are menus, named, which closeMenus closes without the window's Esc", async () => {
    const { seen, done } = setup();
    try {
      const picker = screen.getByRole("button", { name: /^worker/ });
      await fireEvent.click(picker);
      const menu = await screen.findByRole("menu", { name: "Container" });
      expect(within(menu).getByRole("menuitem", { name: /^sidecar/ })).toBeInTheDocument();
      closeMenus();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(picker).toHaveAttribute("aria-expanded", "false");

      const more = screen.getByRole("button", { name: "More log options" });
      await fireEvent.click(more);
      const overflow = await screen.findByRole("menu", { name: "More log options" });
      expect(within(overflow).getByRole("menuitemcheckbox", { name: /Timestamps/ })).toBeInTheDocument();
      expect(within(overflow).getByRole("menuitem", { name: "Export visible…" })).toBeInTheDocument();
      closeMenus();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(seen).toEqual([]);
    } finally {
      done();
    }
  });

  it("leaves Esc alone while no toolbar menu is open", async () => {
    const { seen, done } = setup();
    try {
      await fireEvent.keyDown(document.body, { key: "Escape" });
      expect(seen).toEqual([false]);
    } finally {
      done();
    }
  });
});

// #748: both toolbar menus follow the menu button pattern, as the app's other
// menus do: opened from the keyboard, the focus is on an item; the arrows move
// it (round the ends), Home and End jump; Enter and Space choose; Tab closes.
describe("LogToolbar menus from the keyboard (#748)", () => {
  afterEach(() => {
    logPanel.timestamps = true;
    logPanel.wrap = false;
  });

  function setup(detached: boolean) {
    const s = new LogSession("default", "api-0");
    s.containers = [
      container({ name: "worker" }),
      container({ name: "envoy", sidecar: true }),
      container({ name: "init-a", init: true }),
    ];
    s.container = "worker";
    const switchSpy = vi.spyOn(s, "switchContainer").mockResolvedValue();
    render(LogToolbar, { props: { session: s, detached } });
    laidOut(screen.getByRole("button", { name: /^worker/ }), screen.getByRole("button", { name: "More log options" }));
    return { s, switchSpy };
  }

  /** Presses `key` where the focus is, as a keyboard does. */
  async function press(key: string, init: KeyboardEventInit = {}) {
    await fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
    await tick();
  }

  /** Focuses `toggle` and presses `key` on it; Enter or Space left alone clicks it, as on a button. */
  async function openFrom(toggle: HTMLElement, key: string) {
    toggle.focus();
    const unhandled = await fireEvent.keyDown(toggle, { key });
    if (unhandled && (key === "Enter" || key === " ")) await fireEvent.click(toggle);
    await tick();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
    await screen.findByRole("menu");
  }

  /** The text of the menu item that has the focus; empty when no item has it. */
  const focusedName = () => {
    const el = document.activeElement;
    if (!el?.getAttribute("role")?.startsWith("menuitem")) return "";
    return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
  };

  for (const detached of [false, true]) {
    const where = detached ? "in the pop-out" : "in the panel";

    it(`Enter opens the container picker ${where} with the focus on its first item; arrows wrap, Home and End jump`, async () => {
      setup(detached);
      const toggle = screen.getByRole("button", { name: /^worker/ });
      await openFrom(toggle, "Enter");
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^worker/ })));

      await press("ArrowDown");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^envoy/ }));
      await press("ArrowDown");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^init-a/ }));
      await press("ArrowDown");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^all containers/ }));
      await press("ArrowDown");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^worker/ }));
      await press("ArrowUp");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^all containers/ }));
      await press("Home");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^worker/ }));
      await press("End");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^all containers/ }));
    });

    it(`Enter on a container ${where} picks it and closes the menu, the focus back on its toggle`, async () => {
      const { switchSpy } = setup(detached);
      const toggle = screen.getByRole("button", { name: /^worker/ });
      await openFrom(toggle, "ArrowDown");
      await waitFor(() => expect(focusedName()).toMatch(/^worker/));
      await press("ArrowDown");
      await press("Enter");
      expect(switchSpy).toHaveBeenCalledWith("envoy");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await waitFor(() => expect(toggle).toHaveFocus());
    });

    it(`a letter in the container picker ${where} moves to the first item that starts with it`, async () => {
      setup(detached);
      await openFrom(screen.getByRole("button", { name: /^worker/ }), "Enter");
      await waitFor(() => expect(focusedName()).toMatch(/^worker/));
      await press("a");
      expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: /^all containers/ }));
    });

    it(`Space opens More log options ${where} on Timestamps; Space toggles it and closes the menu`, async () => {
      setup(detached);
      logPanel.timestamps = true;
      const toggle = screen.getByRole("button", { name: "More log options" });
      await openFrom(toggle, " ");
      const timestamps = screen.getByRole("menuitemcheckbox", { name: /Timestamps/ });
      await waitFor(() => expect(document.activeElement).toBe(timestamps));
      expect(timestamps).toHaveAttribute("aria-checked", "true");

      await press(" ");
      expect(logPanel.timestamps).toBe(false);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect(toggle).toHaveFocus());

      await openFrom(toggle, "Enter");
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("menuitemcheckbox", { name: /Timestamps/ })),
      );
      expect(document.activeElement).toHaveAttribute("aria-checked", "false");
    });

    it(`More log options ${where}: arrows wrap, Home and End jump, Enter toggles Wrap lines`, async () => {
      setup(detached);
      const toggle = screen.getByRole("button", { name: "More log options" });
      await openFrom(toggle, "Enter");
      await waitFor(() => expect(focusedName()).toBe("Timestamps"));
      await press("ArrowUp");
      expect(focusedName()).toBe("Clear buffer");
      await press("Home");
      expect(focusedName()).toBe("Timestamps");
      await press("End");
      expect(focusedName()).toBe("Clear buffer");
      await press("ArrowDown");
      expect(focusedName()).toBe("Timestamps");
      await press("ArrowDown");
      expect(focusedName()).toBe("Wrap lines");
      await press("Enter");
      expect(logPanel.wrap).toBe(true);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    });

    it(`Tab closes either menu ${where} and moves the focus on past its toggle`, async () => {
      setup(detached);
      // What follows the toolbar on the page, and every control of it, laid out.
      const after = document.body.appendChild(document.createElement("button"));
      after.textContent = "next";
      laidOut(after, ...screen.getByTestId("log-toolbar").querySelectorAll<HTMLElement>("button, input, select"));
      try {
        const picker = screen.getByRole("button", { name: /^worker/ });
        const more = screen.getByRole("button", { name: "More log options" });
        for (const [toggle, next] of [
          [picker, screen.getByRole("radio", { name: "Live" })],
          [more, after],
        ] as const) {
          await openFrom(toggle, "Enter");
          const menu = screen.getByRole("menu");
          await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
          await press("Tab");
          await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
          expect(toggle).toHaveAttribute("aria-expanded", "false");
          await waitFor(() => expect(next).toHaveFocus());
        }
      } finally {
        after.remove();
      }
    });
  }

  it("Enter on Export visible… exports", async () => {
    const { exportLog } = await import("#lib/tauri.ts");
    vi.mocked(exportLog).mockClear();
    setup(false);
    await openFrom(screen.getByRole("button", { name: "More log options" }), "Enter");
    await waitFor(() => expect(focusedName()).toBe("Timestamps"));
    await press("ArrowDown");
    await press("ArrowDown");
    expect(focusedName()).toBe("Export visible…");
    await press("Enter");
    expect(exportLog).toHaveBeenCalledWith("api-0_worker.log", expect.any(String));
  });
});

// #748 review: an open menu holds the focus (bits-ui traps it), so ⌘F / Ctrl+F
// (logPanel.focusSearch, from the window or the pop-out) closes it first: the
// search field gets the focus, and no menu is left over it.
describe("LogToolbar search shortcut with a menu open (#748)", () => {
  for (const detached of [false, true]) {
    const where = detached ? "in the pop-out" : "in the panel";

    for (const which of ["container picker", "More log options"] as const) {
      it(`focusSearch with the ${which} open ${where} closes the menu and focuses the search field`, async () => {
        const s = new LogSession("default", "api-0");
        s.containers = [container({ name: "worker" }), container({ name: "envoy", sidecar: true })];
        s.container = "worker";
        render(LogToolbar, { props: { session: s, detached } });
        const toggle =
          which === "More log options"
            ? screen.getByRole("button", { name: "More log options" })
            : screen.getByRole("button", { name: /^worker/ });
        laidOut(toggle);
        toggle.focus();
        await fireEvent.keyDown(toggle, { key: "Enter" });
        const menu = await screen.findByRole("menu");
        await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

        logPanel.focusSearch();

        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        const search = screen.getByPlaceholderText("Search… (⌘F)");
        await waitFor(() => expect(search).toHaveFocus());
        // It keeps it: nothing gives the focus back to the toggle afterwards.
        await new Promise((r) => setTimeout(r, 50));
        expect(search).toHaveFocus();
        expect(toggle).toHaveAttribute("aria-expanded", "false");
      });
    }
  }

  it("focusSearch with no menu open focuses the search field at once", () => {
    render(LogToolbar, { props: { session: sessionWith(["x"]) } });
    logPanel.focusSearch();
    expect(screen.getByPlaceholderText("Search… (⌘F)")).toHaveFocus();
  });
});
