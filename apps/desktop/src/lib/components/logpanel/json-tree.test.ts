import { describe, it, expect, vi, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/svelte";
import { toEcs } from "#lib/log-ecs.ts";
import EcsFieldTable from "./EcsFieldTable.svelte";
import JsonTree from "./JsonTree.svelte";

const obj = {
  a: "str",
  n: 2,
  ok: true,
  z: null,
  nest: { deep: { deeper: { deepest: 1 } } },
  list: [7, 8, 9],
};
const raw = JSON.stringify(obj);

afterEach(() => vi.restoreAllMocks());

describe("JsonTree", () => {
  it("renders scalars with their type token", () => {
    render(JsonTree, { props: { value: obj, raw } });
    expect(screen.getByText('"str"')).toHaveAttribute("data-json", "string");
    expect(screen.getByText("2")).toHaveAttribute("data-json", "number");
    expect(screen.getByText("true")).toHaveAttribute("data-json", "boolean");
    expect(screen.getByText("null")).toHaveAttribute("data-json", "null");
  });
  it("caps default expansion at depth 2 for deep objects", () => {
    render(JsonTree, { props: { value: obj, raw } });
    expect(screen.getByText("deep")).toBeInTheDocument();
    expect(screen.getByText("{1 keys}")).toBeInTheDocument();
    expect(screen.queryByText("deepest")).toBeNull();
  });
  it("expands a collapsed node on click", async () => {
    render(JsonTree, { props: { value: obj, raw } });
    const toggle = screen.getAllByRole("button", { expanded: false })[0];
    await fireEvent.click(toggle);
    expect(screen.getByText("deeper")).toBeInTheDocument();
    expect(screen.queryByText("deepest")).toBeNull();
  });
  it("shows [N items] for collapsed arrays", () => {
    render(JsonTree, { props: { value: { l: { m: [1, 2] } }, raw: "{}" } });
    expect(screen.getByText("[2 items]")).toBeInTheDocument();
  });
  it("Copy JSON writes the pretty text and Copy raw writes the raw line", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    render(JsonTree, { props: { value: { a: 1 }, raw: '{"a":1}' } });
    await fireEvent.click(screen.getByRole("button", { name: "Copy JSON" }));
    expect(writeText).toHaveBeenLastCalledWith('{\n  "a": 1\n}');
    await fireEvent.click(screen.getByRole("button", { name: "Copy raw" }));
    expect(writeText).toHaveBeenLastCalledWith('{"a":1}');
  });
  it("copy buttons swallow clipboard errors", async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
    });
    render(JsonTree, { props: { value: { a: 1 }, raw: "{}" } });
    await expect(
      fireEvent.click(screen.getByRole("button", { name: "Copy JSON" })),
    ).resolves.not.toThrow();
  });
  it("does not render copy buttons on nested instances", () => {
    render(JsonTree, { props: { value: { a: 1 }, raw: "{}", depth: 1 } });
    expect(screen.queryByRole("button", { name: "Copy JSON" })).toBeNull();
  });

  it("indents 12px per nesting level (relative padding, effective 36px at depth 3)", async () => {
    render(JsonTree, { props: { value: obj, raw } });
    await fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]);
    await fireEvent.click(screen.getAllByRole("button", { expanded: false })[0]);
    const row = screen.getByText("deepest").closest<HTMLElement>("div[style]")!;
    expect(row.style.paddingLeft).toBe("12px");
    let total = 0;
    for (let el: HTMLElement | null = row; el; el = el.parentElement) {
      total += parseInt(el.style.paddingLeft || "0", 10);
    }
    expect(total).toBe(36);
  });
  it("shows [i] indices for array elements and their keys", () => {
    render(JsonTree, { props: { value: [{ k: "x" }, { k: "y" }], raw: "{}" } });
    // Indices are bracketed and carry no colon; keys of their objects do.
    const indices = screen.getAllByText(/^\[\d+\]$/);
    expect(indices.map((el) => el.textContent)).toEqual(["[0]", "[1]"]);
    for (const index of indices) expect(index.nextElementSibling?.textContent).not.toBe(":");
    expect(screen.getAllByText("k")).toHaveLength(2);
  });
  it("lets long scalar values wrap", () => {
    render(JsonTree, { props: { value: { msg: "x".repeat(300) }, raw: "{}" } });
    expect(screen.getByText(`"${"x".repeat(300)}"`)).toHaveClass("break-words");
  });
  it("renders empty containers as plain values without a toggle", () => {
    render(JsonTree, { props: { value: { a: {}, b: [] }, raw: "{}" } });
    expect(screen.getByText("{}")).toBeInTheDocument();
    expect(screen.getByText("[]")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Toggle a" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Toggle b" })).toBeNull();
  });
});

describe("big integers (#455)", () => {
  it("renders a bigint as a number and copies it exact", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const big = 12345678901234567890n;
    render(JsonTree, { props: { value: { id: big, n: 1 }, raw: '{"id":12345678901234567890,"n":1}' } });
    const cell = screen.getByText("12345678901234567890");
    expect(cell).toHaveAttribute("data-json", "number");
    await fireEvent.click(screen.getByRole("button", { name: "Copy JSON" }));
    expect(writeText).toHaveBeenLastCalledWith('{\n  "id": 12345678901234567890,\n  "n": 1\n}');
  });
});

describe("an expanded line of thousands of fields", () => {
  const many = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`f${String(i).padStart(4, "0")}`, `v${i}`]));

  it("the tree shows 500, and 500 more each time it is asked", async () => {
    render(JsonTree, { props: { value: many, raw: "{}" } });
    expect(screen.getAllByText(/^"v\d+"$/)).toHaveLength(500);
    await fireEvent.click(screen.getByRole("button", { name: "Show more (700 left)" }));
    expect(screen.getAllByText(/^"v\d+"$/)).toHaveLength(1000);
    await fireEvent.click(screen.getByRole("button", { name: "Show more (200 left)" }));
    expect(screen.getAllByText(/^"v\d+"$/)).toHaveLength(1200);
    expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();
  });

  it("the field table does the same", async () => {
    const doc = toEcs({ pod: "p", namespace: "n", time: null, level: "info", message: JSON.stringify(many) });
    const { container } = render(EcsFieldTable, { props: { doc, raw: "{}" } });
    const rows = () => container.querySelectorAll("tr[data-field]").length;
    expect(rows()).toBe(500);
    await fireEvent.click(screen.getByRole("button", { name: `Show more (${doc.fields.length - 500} left)` }));
    expect(rows()).toBe(1000);
  });

  it("the focus goes to the first new row, not lost with the button", async () => {
    render(JsonTree, { props: { value: many, raw: "{}" } });
    for (const key of ["f0500", "f1000"]) {
      const more = screen.getByRole("button", { name: /^Show more/ });
      more.focus();
      await fireEvent.click(more);
      await waitFor(() => expect(document.activeElement).toHaveTextContent(key));
      expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    }
    cleanup();
    const doc = toEcs({ pod: "p", namespace: "n", time: null, level: "info", message: JSON.stringify(many) });
    const { container } = render(EcsFieldTable, { props: { doc, raw: "{}" } });
    await fireEvent.click(screen.getByRole("button", { name: /^Show more/ }));
    await waitFor(() => expect(document.activeElement).toBe(container.querySelectorAll("tr[data-field]")[500]));
  });

  it("the children start closed when together they hold over 500 fields", async () => {
    const children = (count: number, each: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${i}`, Array.from({ length: each }, (_, n) => n)]));
    const { container } = render(JsonTree, { props: { value: children(501, 100), raw: "{}" } });
    expect(screen.queryAllByRole("button", { expanded: true })).toHaveLength(0);
    expect(container.querySelectorAll("*").length).toBeLessThan(5000);
    // One opens on its own.
    await fireEvent.click(screen.getByRole("button", { name: "Toggle c7" }));
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
    cleanup();
    // Up to 500 they are open, as in any ordinary line.
    render(JsonTree, { props: { value: children(5, 100), raw: "{}" } });
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(5);
  });
});
