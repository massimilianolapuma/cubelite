import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { get } from "svelte/store";
import type { SvelteVirtualizer } from "@tanstack/svelte-virtual";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  streamPodLog: vi.fn(async () => "1"),
  stopLogs: vi.fn(async () => {}),
  getPodContainers: vi.fn(async () => []),
}));

const virtualizers: unknown[] = [];
vi.mock("@tanstack/svelte-virtual", async (importOriginal) => {
  const m = await importOriginal<typeof import("@tanstack/svelte-virtual")>();
  return {
    ...m,
    createVirtualizer: ((o: Parameters<typeof m.createVirtualizer>[0]) => {
      const store = m.createVirtualizer(o);
      virtualizers.push(store);
      return store;
    }) as typeof m.createVirtualizer,
  };
});

import LogBody from "./LogBody.svelte";
import { LogSession, ALL_CONTAINERS } from "#lib/stores/logSession.svelte.ts";
import { logPanel } from "#lib/stores/logPanel.svelte.ts";
import { SEARCH_DEBOUNCE_MS } from "#lib/stores/logSearch.svelte.ts";
import type { ContainerDetail, LogLevel } from "#lib/tauri.ts";

function sessionWith(messages: string[], level: LogLevel = "info"): LogSession {
  const s = new LogSession("default", "api-0");
  s.ring.append(
    messages.map((m) => ({
      pod: "api-0",
      namespace: "default",
      time: "2026-08-04T10:00:00Z",
      level,
      message: m,
    })),
  );
  s.markSeen();
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("LogBody", () => {
  it("renders rows for buffered lines", async () => {
    render(LogBody, { props: { session: sessionWith(["hello-log-line"]) } });
    expect(await screen.findByText("hello-log-line")).toBeInTheDocument();
  });

  it("shows the empty state when the buffer is empty", () => {
    render(LogBody, { props: { session: sessionWith([]) } });
    expect(screen.getByText("Waiting for log lines…")).toBeInTheDocument();
  });

  it("shows the new-lines pill when paused and lines arrive", async () => {
    const s = sessionWith(["a"]);
    s.toggleFollow(); // pause
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "b" },
    ]);
    render(LogBody, { props: { session: s } });
    expect(await screen.findByText("↓ 1 new line")).toBeInTheDocument();
  });

  it.each(["raw", "json", "ecs"] as const)("marks the parts of a line over the limit (%s)", async (mode) => {
    const s = sessionWith(["{first"]);
    const part = { pod: "api-0", namespace: "default", time: null, level: "info" as const };
    s.ring.append([
      { ...part, message: "one", part: 1, continues: true },
      { ...part, message: "two", part: 2, continues: true },
      { ...part, message: "three", part: 3 },
    ]);
    logPanel.viewMode = mode;
    render(LogBody, { props: { session: s } });
    const marks = await screen.findAllByTitle("This line is over 256 KiB, so it is shown in parts.");
    expect(marks.map((m) => m.textContent)).toEqual(["part 1, continues", "part 2, continues", "part 3, end"]);
    expect(marks.map((m) => m.closest("[data-level]")?.textContent?.includes("one"))).toEqual([true, false, false]);
    logPanel.viewMode = "raw";
  });

  // Tonal §8.5: the level is a word in its own column, and the row says which
  // level it shows (WARN and ERROR rows carry a wash of their container).
  it("shows the level as a word and marks the row with it", async () => {
    render(LogBody, { props: { session: sessionWith(["disk on fire"], "error") } });
    const row = (await screen.findByText("disk on fire")).closest("[data-level]");
    expect(row).toHaveAttribute("data-level", "error");
    expect(within(row as HTMLElement).getByText("error")).toHaveAttribute("data-level-word");
  });

  it("shows the paused pill with the number of lines buffered", async () => {
    const s = sessionWith(["a"]);
    s.toggleFollow();
    s.ring.append([
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "b" },
      { pod: "api-0", namespace: "default", time: null, level: "info", message: "c" },
    ]);
    render(LogBody, { props: { session: s } });
    expect(await screen.findByRole("button", { name: "↓ 2 new lines" })).toBeInTheDocument();
  });

  it("shows the reconnecting banner with attempt count and retry-now", async () => {
    const s = sessionWith(["a"]);
    s.status = "reconnecting";
    s.reconnectAttempt = 3;
    s.nextRetryAt = Date.now() + 4000;
    const retry = vi.spyOn(s, "retryNow");
    const { getByText } = render(LogBody, { props: { session: s } });
    expect(getByText(/Reconnecting: attempt 3/)).toBeInTheDocument();
    await getByText("Retry now").click();
    expect(retry).toHaveBeenCalled();
  });

  describe("merged mode source column", () => {
    const containers: ContainerDetail[] = [
      { name: "worker", init: false } as ContainerDetail,
      { name: "envoy", init: false } as ContainerDetail,
    ];

    it("shows the container name tagged with its source number when merged", async () => {
      const s = new LogSession("default", "api-0", ALL_CONTAINERS);
      s.containers = containers;
      s.ring.append([
        {
          pod: "api-0",
          namespace: "default",
          time: "2026-08-04T10:00:00Z",
          level: "info",
          message: "hello-from-envoy",
          container: "envoy",
        },
      ]);
      s.markSeen();

      render(LogBody, { props: { session: s } });

      const sourceLabel = await screen.findByText("envoy");
      expect(sourceLabel).toBeInTheDocument();
      // envoy is the second regular container: data-2 (the colour itself is
      // checked on the rendered page, see logs-tonal.spec.ts).
      expect(sourceLabel).toHaveAttribute("data-source", "2");
    });

    it("omits the source column in single-container mode", async () => {
      const s = sessionWith(["plain-line"]);
      render(LogBody, { props: { session: s } });
      await screen.findByText("plain-line");
      expect(screen.queryByText("envoy")).toBeNull();
    });
  });

  describe("search", () => {
    afterEach(() => {
      logPanel.search.clear();
    });

    it("filter mode hides non-matching lines", async () => {
      const s = sessionWith(["alpha", "beta", "alpha two"]);
      logPanel.search.attach(() => s.ring.lines);
      vi.useFakeTimers();
      logPanel.search.setQuery("alpha");
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      vi.useRealTimers();
      logPanel.search.filterMode = true;
      render(LogBody, { props: { session: s } });
      // Two rows match ("alpha" and the "alpha" segment of "alpha two"), both
      // rendered as <mark>, so assert the match count rather than a single node.
      expect(await screen.findAllByText("alpha")).toHaveLength(2);
      expect(screen.queryByText("beta")).toBeNull();
    });

    it("highlights the query and marks the active match", async () => {
      const s = sessionWith(["needle here", "no match", "needle again"]);
      logPanel.search.attach(() => s.ring.lines);
      vi.useFakeTimers();
      logPanel.search.setQuery("needle");
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      vi.useRealTimers();
      render(LogBody, { props: { session: s } });
      const [active, other] = await screen.findAllByText("needle");
      expect(active.tagName).toBe("MARK");
      expect(active).toHaveAttribute("data-active", "true");
      expect(other.tagName).toBe("MARK");
      expect(other).toHaveAttribute("data-active", "false");
    });

    it("shows a no-matches message when filter mode yields nothing", async () => {
      const s = sessionWith(["alpha", "beta"]);
      logPanel.search.attach(() => s.ring.lines);
      vi.useFakeTimers();
      logPanel.search.setQuery("zzz");
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      vi.useRealTimers();
      logPanel.search.filterMode = true;
      render(LogBody, { props: { session: s } });
      expect(
        await screen.findByText('No matches for "zzz". Esc clears the search'),
      ).toBeInTheDocument();
      expect(screen.queryByText("alpha")).toBeNull();
    });

    it("navigating to a match pauses follow", async () => {
      const s = sessionWith(["alpha", "beta", "alpha two"]);
      logPanel.search.attach(() => s.ring.lines);
      vi.useFakeTimers();
      logPanel.search.setQuery("alpha");
      vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
      vi.useRealTimers();
      expect(s.following).toBe(true);

      render(LogBody, { props: { session: s } });
      await screen.findAllByText("alpha"); // let the initial mount settle

      logPanel.search.next(); // same store call Enter-nav in the toolbar makes
      await waitFor(() => expect(s.following).toBe(false));
    });
  });
});

describe("row measuring", () => {
  // A wrapped or expanded row changes height: the virtualizer measures every
  // row it holds once more each time it says something changed, and a row that
  // is gone no longer.
  it("measures each row once per change of the virtualizer, a new one too, none once closed", async () => {
    const s = sessionWith(["one", "two"]);
    const { container, unmount } = render(LogBody, { props: { session: s } });
    await screen.findByText("two");
    const store = virtualizers.at(-1) as Parameters<typeof get>[0];
    const v = get(store) as SvelteVirtualizer<HTMLDivElement, HTMLDivElement>;
    const measured = vi.spyOn(v, "measureElement");
    const indexes = () => measured.mock.calls.map(([node]) => node?.dataset.index).filter((i) => i !== undefined);
    const rows = () => [...container.querySelectorAll<HTMLElement>("[data-index]")].map((r) => r.dataset.index);

    flushSync(() => v.setOptions({}));
    expect(rows()).toEqual(["0", "1"]);
    expect(indexes()).toEqual(["0", "1"]);

    s.ring.append([{ pod: "api-0", namespace: "default", time: null, level: "info", message: "three" }]);
    await screen.findByText("three");
    expect(indexes()).toContain("2");

    unmount();
    measured.mockClear();
    v.setOptions({});
    expect(indexes()).toEqual([]);
  });
});

describe("JSON view (#454)", () => {
  const json = '{"level":"warn","msg":"order accepted","orderId":"A-1931","meta":{"a":1}}';
  afterEach(() => {
    logPanel.viewMode = "raw";
  });
  it("renders raw lines unchanged with the toggle on", async () => {
    logPanel.viewMode = "json";
    render(LogBody, { props: { session: sessionWith(["plain text"]) } });
    expect(await screen.findByText("plain text")).toBeInTheDocument();
    expect(screen.queryByTestId("json-row")).toBeNull();
  });
  it("humanises a JSON line: message, tail and JSON level", async () => {
    logPanel.viewMode = "json";
    render(LogBody, { props: { session: sessionWith([json]) } });
    const row = await screen.findByTestId("json-row");
    expect(row).toHaveTextContent("order accepted");
    expect(row).toHaveTextContent("orderId=A-1931");
    expect(row).toHaveTextContent('meta={"a":1}');
    expect(screen.getByText("warn")).toBeInTheDocument(); // badge from the JSON level, core level is info
    expect(row).toHaveAttribute("aria-expanded", "false");
  });
  it("leaves the JSON line raw with the toggle off", async () => {
    render(LogBody, { props: { session: sessionWith([json]) } });
    expect(await screen.findByText(json)).toBeInTheDocument();
  });
  it("click expands the tree and toggles session.expanded", async () => {
    logPanel.viewMode = "json";
    const s = sessionWith([json]);
    render(LogBody, { props: { session: s } });
    const row = await screen.findByTestId("json-row");
    await fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("json-tree")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy raw" })).toBeInTheDocument();
    expect(s.expanded.size).toBe(1);
    await fireEvent.click(row);
    expect(screen.queryByTestId("json-tree")).toBeNull();
  });
  it("expanding while following keeps follow and scrolls to the end", async () => {
    logPanel.viewMode = "json";
    const s = sessionWith([json]);
    expect(s.following).toBe(true);
    render(LogBody, { props: { session: s } });
    const row = await screen.findByTestId("json-row");
    const v = get(virtualizers[virtualizers.length - 1] as Parameters<typeof get>[0]) as {
      scrollToIndex: (i: number, o: unknown) => void;
    };
    const spy = vi.spyOn(v, "scrollToIndex");
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    await fireEvent.click(row);
    expect(s.following).toBe(true);
    await waitFor(() => expect(spy).toHaveBeenCalledWith(0, { align: "end" }));
  });
  it("highlights the search query inside the humanised message", async () => {
    logPanel.viewMode = "json";
    const s = sessionWith([json]);
    logPanel.search.attach(() => s.ring.lines);
    vi.useFakeTimers();
    logPanel.search.setQuery("accepted");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10);
    vi.useRealTimers();
    render(LogBody, { props: { session: s } });
    const mark = await screen.findByText("accepted");
    expect(mark.tagName).toBe("MARK");
  });
});

describe("ECS view (#492)", () => {
  const json = '{"level":"warn","msg":"order accepted","service":"shop-api","orderId":"A-1931","trace_id":"t1"}';
  afterEach(() => {
    logPanel.viewMode = "raw";
  });
  it("renders a JSON line as an ECS row: service chip, message, tail without metadata", async () => {
    logPanel.viewMode = "ecs";
    render(LogBody, { props: { session: sessionWith([json]) } });
    const row = await screen.findByTestId("ecs-row");
    expect(screen.getByTestId("ecs-service")).toHaveTextContent("shop-api");
    expect(row).toHaveTextContent("order accepted");
    expect(row).toHaveTextContent("order accepted trace.id=t1 orderId=A-1931");
    expect(row).not.toHaveTextContent("kubernetes.pod.name");
    expect(screen.getByText("warn")).toBeInTheDocument();
  });
  it("renders plain lines as expandable ECS rows", async () => {
    logPanel.viewMode = "ecs";
    render(LogBody, { props: { session: sessionWith(["plain text"]) } });
    const row = await screen.findByTestId("ecs-row");
    expect(row).toHaveTextContent("plain text");
    await fireEvent.click(row);
    const table = screen.getByTestId("ecs-table");
    expect(table.querySelector('[data-field="message"]')).toHaveTextContent("plain text");
    expect(table.querySelector('[data-field="kubernetes.pod.name"]')).toHaveTextContent("api-0added");
  });
  it("expands into a sorted field table with Copy ECS", async () => {
    logPanel.viewMode = "ecs";
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const s = sessionWith([json]);
    render(LogBody, { props: { session: s } });
    await fireEvent.click(await screen.findByTestId("ecs-row"));
    const keys = [...screen.getByTestId("ecs-table").querySelectorAll("tr")].map((tr) => tr.dataset.field);
    expect(keys[0]).toBe("@timestamp");
    expect(keys).toEqual([...keys].sort());
    expect(s.expanded.size).toBe(1);
    await fireEvent.click(screen.getByRole("button", { name: "Copy ECS" }));
    const copied = JSON.parse(writeText.mock.calls[0]![0]);
    expect(copied).toMatchObject({ log: { level: "warn" }, service: { name: "shop-api" }, trace: { id: "t1" } });
  });
});
