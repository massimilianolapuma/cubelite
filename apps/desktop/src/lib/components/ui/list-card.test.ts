import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import ListCard from "./ListCard.svelte";
import type { ListState } from "#lib/list-state.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { lists } from "#lib/stores/lists.svelte.ts";

const html = (value: string) => createRawSnippet(() => ({ render: () => value }));

function card(state: ListState, extra: Record<string, unknown> = {}) {
  return render(ListCard, {
    props: {
      title: "Pods",
      list: "pods",
      nouns: ["pod", "pods"] as const,
      columns: ["2fr", "1fr"],
      state,
      shown: 3,
      total: 3,
      head: html("<span>Name</span>"),
      children: html('<div data-testid="row">api-1</div>'),
      ...extra,
    },
  });
}

beforeEach(() => {
  lists.resetSession();
  lists.groupByNamespace = false;
  app.namespaces = null;
  app.view = "pods";
});

describe("ListCard", () => {
  it("shows the title, the count, the column header and the rows when ready", () => {
    card({ kind: "ready" });
    expect(screen.getByRole("heading", { level: 1, name: "Pods" })).toBeInTheDocument();
    expect(screen.getByTestId("list-count")).toHaveTextContent(/^3$/);
    // The number alone means nothing to a screen reader: the phrase is real text beside it.
    expect(screen.getByTestId("list-count")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("list-count-label")).toHaveTextContent("3 pods");
    expect(screen.getByText("Name")).toBeInTheDocument();
    expect(screen.getByTestId("row")).toBeInTheDocument();
  });

  it("hands the column tracks to the rows as one variable", () => {
    card({ kind: "ready" });
    expect(screen.getByTestId("list-scroller").getAttribute("style")).toContain("--list-cols: 2fr 1fr");
  });

  it("counts shown of total while a filter hides rows", () => {
    card({ kind: "ready" }, { shown: 2, total: 5 });
    expect(screen.getByTestId("list-count")).toHaveTextContent("2 of 5");
    expect(screen.getByTestId("list-count-label")).toHaveTextContent("2 of 5 pods");
  });

  it("says one pod, not one pods", () => {
    card({ kind: "ready" }, { shown: 1, total: 1 });
    expect(screen.getByTestId("list-count-label")).toHaveTextContent(/^1 pod$/);
  });

  it("shows placeholder rows while loading: no rows, no count, no empty message", () => {
    card({ kind: "loading" }, { shown: 0, total: 0 });
    const status = screen.getByRole("status", { name: "Loading pods" });
    expect(status).toHaveAttribute("aria-busy", "true");
    expect(status.querySelectorAll("[data-placeholder]")).toHaveLength(6);
    expect(screen.queryByTestId("row")).not.toBeInTheDocument();
    expect(screen.queryByTestId("list-count")).not.toBeInTheDocument();
    expect(screen.queryByText(/^No pods/)).not.toBeInTheDocument();
  });

  it("shows the empty state as a heading and one line", () => {
    card({ kind: "empty", title: "No pods in payments", hint: "Look elsewhere." }, { shown: 0, total: 0 });
    expect(screen.getByRole("heading", { level: 2, name: "No pods in payments" })).toBeInTheDocument();
    expect(screen.getByText("Look elsewhere.")).toBeInTheDocument();
    expect(screen.queryByTestId("row")).not.toBeInTheDocument();
  });

  it("offers Clear filter when the filter matches nothing", async () => {
    const onClear = vi.fn();
    card({ kind: "filtered", title: 'No pods match "abc"' }, { shown: 0, total: 3, onClear });
    expect(screen.getByRole("heading", { level: 2, name: 'No pods match "abc"' })).toBeInTheDocument();
    expect(screen.getByTestId("list-count")).toHaveTextContent("0 of 3");
    await fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(onClear).toHaveBeenCalledOnce();
  });

  it("shows a failed load as an alert with the server's message and Retry", async () => {
    const onRetry = vi.fn();
    card({ kind: "error", title: "Could not load pods", message: "connection reset" }, { onRetry });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could not load pods");
    expect(alert).toHaveTextContent("connection reset");
    expect(alert.querySelector("svg[data-glyph]")).toHaveAttribute("data-glyph", "err");
    await fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("row")).not.toBeInTheDocument();
  });

  it("marks Retry busy while the retry is in flight", () => {
    card({ kind: "error", title: "Could not load pods", message: "x" }, { onRetry: vi.fn(), busy: true });
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-busy", "true");
  });

  it("says a list is forbidden with the unknown shape, and offers no retry", () => {
    card({ kind: "forbidden", title: "You are not allowed to list pods in payments." }, { onRetry: vi.fn() });
    const block = screen.getByText("You are not allowed to list pods in payments.").closest("[data-list-state]")!;
    expect(block).toHaveAttribute("data-list-state", "forbidden");
    expect(block.querySelector("svg[data-glyph]")).toHaveAttribute("data-glyph", "unknown");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("says a kind is not available on this cluster with the unknown shape", () => {
    card({ kind: "unavailable" });
    const block = screen.getByText("Not available on this cluster").closest("[data-list-state]")!;
    expect(block.querySelector("svg[data-glyph]")).toHaveAttribute("data-glyph", "unknown");
  });

  it("renders the status chips as a named group and presses them for this list", async () => {
    card(
      { kind: "ready" },
      {
        chips: [
          { key: "err", label: "Failing", state: "err", count: 1, pressed: false },
          { key: "ok", label: "Running", state: "ok", count: 2, pressed: false },
        ],
      },
    );
    const group = screen.getByRole("group", { name: "Filter by status" });
    const failing = within(group).getByRole("button", { name: /Failing/ });
    expect(failing).toHaveAttribute("aria-pressed", "false");
    expect(failing).toHaveTextContent("1");
    await fireEvent.click(failing);
    expect(lists.pressed("pods")).toEqual(["err"]);
  });

  it("shows chips only with the rows they count: not while loading, not over an error", () => {
    const chips = [{ key: "err", label: "Failing", state: "err", count: 1, pressed: false }];
    const loading = card({ kind: "loading" }, { chips });
    expect(screen.queryByRole("group", { name: "Filter by status" })).not.toBeInTheDocument();
    loading.unmount();
    card({ kind: "error", title: "Could not load pods", message: "x" }, { chips });
    expect(screen.queryByRole("group", { name: "Filter by status" })).not.toBeInTheDocument();
  });

  it("keeps the chips over a filter that matches nothing, so a pressed one can be released", () => {
    card(
      { kind: "filtered", title: "No pods with the selected status" },
      { shown: 0, chips: [{ key: "err", label: "Failing", state: "err", count: 0, pressed: true }] },
    );
    expect(screen.getByRole("group", { name: "Filter by status" })).toBeInTheDocument();
  });

  it("has no chip group when there are no chips", () => {
    card({ kind: "ready" });
    expect(screen.queryByRole("group", { name: "Filter by status" })).not.toBeInTheDocument();
  });

  it("offers Group by namespace only for a namespaced list that can show more than one namespace", () => {
    const first = card({ kind: "ready" });
    expect(screen.getByRole("button", { name: "Group by namespace" })).toBeInTheDocument();
    first.unmount();

    const scoped = card({ kind: "ready" }, { groupable: false });
    expect(screen.queryByRole("button", { name: "Group by namespace" })).not.toBeInTheDocument();
    scoped.unmount();

    app.namespaces = ["billing", "payments"];
    const several = card({ kind: "ready" });
    expect(screen.getByRole("button", { name: "Group by namespace" })).toBeInTheDocument();
    several.unmount();

    app.namespaces = ["payments"];
    card({ kind: "ready" });
    expect(screen.queryByRole("button", { name: "Group by namespace" })).not.toBeInTheDocument();
  });
});

// jsdom has no layout: the scroller's sizes are set by hand, then a scroll
// event makes the card measure again (#679).
function sized(el: HTMLElement, sizes: { scrollLeft: number; clientWidth: number; scrollWidth: number }) {
  for (const [prop, value] of Object.entries(sizes)) {
    Object.defineProperty(el, prop, { configurable: true, get: () => value });
  }
  return fireEvent.scroll(el);
}

describe("ListCard sideways scroll", () => {
  it("marks columns hidden on either side of the scroller, and nothing when they fit", async () => {
    card({ kind: "ready" });
    const scroller = screen.getByTestId("list-scroller");

    await sized(scroller, { scrollLeft: 0, clientWidth: 900, scrollWidth: 900 });
    expect(scroller).not.toHaveAttribute("data-hidden-start");
    expect(scroller).not.toHaveAttribute("data-hidden-end");

    await sized(scroller, { scrollLeft: 0, clientWidth: 452, scrollWidth: 680 });
    expect(scroller).not.toHaveAttribute("data-hidden-start");
    expect(scroller).toHaveAttribute("data-hidden-end");

    await sized(scroller, { scrollLeft: 100, clientWidth: 452, scrollWidth: 680 });
    expect(scroller).toHaveAttribute("data-hidden-start");
    expect(scroller).toHaveAttribute("data-hidden-end");

    await sized(scroller, { scrollLeft: 228, clientWidth: 452, scrollWidth: 680 });
    expect(scroller).toHaveAttribute("data-hidden-start");
    expect(scroller).not.toHaveAttribute("data-hidden-end");
  });

  it("measures again when the columns change, with no scroll and no resize", async () => {
    const { rerender } = card({ kind: "ready" });
    const scroller = screen.getByTestId("list-scroller");
    expect(scroller).not.toHaveAttribute("data-hidden-end");
    // A column shown: the rows need more room, the scroller keeps its size.
    for (const [prop, value] of Object.entries({ scrollLeft: 0, clientWidth: 452, scrollWidth: 680 })) {
      Object.defineProperty(scroller, prop, { configurable: true, get: () => value });
    }
    await rerender({ columns: ["2fr", "1fr", "1fr", "1fr"] });
    expect(scroller).toHaveAttribute("data-hidden-end");
    expect(screen.getByTestId("list-fade-end")).toHaveAttribute("data-shown", "true");
  });

  it("shows no fade when only the rows' trailing padding is out of view", async () => {
    card({ kind: "ready", }, { head: html('<span class="list-sticky">Name</span>') });
    const scroller = screen.getByTestId("list-scroller");
    // jsdom has no stylesheet: the header's padding is set on the element.
    (scroller.querySelector(".list-head") as HTMLElement).style.paddingRight = "12px";
    await sized(scroller, { scrollLeft: 0, clientWidth: 674, scrollWidth: 680 });
    expect(scroller).not.toHaveAttribute("data-hidden-end");
    await sized(scroller, { scrollLeft: 0, clientWidth: 660, scrollWidth: 680 });
    expect(scroller).toHaveAttribute("data-hidden-end");
  });

  it("shows the start edge once scrolled, and the end fade while columns are hidden on the right", async () => {
    card({ kind: "ready" });
    const scroller = screen.getByTestId("list-scroller");
    const start = screen.getByTestId("list-fade-start");
    const end = screen.getByTestId("list-fade-end");
    await sized(scroller, { scrollLeft: 0, clientWidth: 452, scrollWidth: 680 });
    expect(start).toHaveAttribute("data-shown", "false");
    expect(end).toHaveAttribute("data-shown", "true");
    await sized(scroller, { scrollLeft: 228, clientWidth: 452, scrollWidth: 680 });
    expect(start).toHaveAttribute("data-shown", "true");
    expect(end).toHaveAttribute("data-shown", "false");
  });

  it("draws both edges as decoration only", () => {
    card({ kind: "ready" });
    for (const id of ["list-fade-start", "list-fade-end"]) {
      expect(screen.getByTestId(id)).toHaveAttribute("aria-hidden", "true");
    }
  });
});
