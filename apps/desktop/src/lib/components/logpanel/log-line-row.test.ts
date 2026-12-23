import { beforeEach, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/svelte";

vi.mock("#lib/log-json.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("#lib/log-json.ts")>();
  return {
    ...original,
    parseJsonLine: (message: string) => {
      if (message.includes("breaks")) throw new RangeError("Maximum call stack size exceeded");
      return original.parseJsonLine(message);
    },
  };
});

vi.mock("./JsonTree.svelte", async () => await import("../ui/test-fixtures/Throws.svelte"));

import LogLineRow from "./LogLineRow.svelte";

const logged = vi.spyOn(console, "error").mockImplementation(() => {});
beforeEach(() => logged.mockClear());

const line = (id: number, message: string) => ({
  id, pod: "api-0", namespace: "default", time: null, level: "info" as const, message,
});
const NOTE = "could not be read as JSON, shown as text";

// The log panel's rows are places in the list: once the buffer is full, the
// same row shows one line after another.
it("a row that failed reads the next line it is given", async () => {
  const props = { timestamps: false, wrap: true, mode: "json" as const };
  const { rerender } = render(LogLineRow, { props: { ...props, line: line(1, '{"msg":"fine"}') } });
  expect(screen.getByTestId("json-row")).toHaveTextContent("fine");
  await rerender({ line: line(2, "breaks one") });
  expect(screen.getByText(NOTE)).toBeInTheDocument();
  await rerender({ line: line(3, "breaks two") });
  expect(screen.getByText(NOTE).parentElement).toHaveTextContent("breaks two");
  await rerender({ line: line(4, '{"msg":"fine again"}') });
  expect(screen.queryByText(NOTE)).toBeNull();
  expect(screen.getByTestId("json-row")).toHaveTextContent("fine again");
});

it("a row that cannot be drawn shows its text, then the next line as ever", async () => {
  const props = { timestamps: false, wrap: true, mode: "json" as const };
  const { rerender } = render(LogLineRow, { props: { ...props, line: line(1, '{"msg":"fine"}') } });
  await rerender({ expanded: true });
  expect(screen.getByText(NOTE).parentElement).toHaveTextContent('{"msg":"fine"}');
  await rerender({ line: line(2, '{"msg":"next"}'), expanded: false });
  expect(screen.queryByText(NOTE)).toBeNull();
  expect(screen.getByTestId("json-row")).toHaveTextContent("next");
});

it("a failure is written to the console once per row, without the line", async () => {
  const props = { timestamps: false, wrap: true, mode: "json" as const };
  const { rerender } = render(LogLineRow, { props: { ...props, line: line(1, "breaks token=s3cret") } });
  await rerender({ container: "app" });
  await rerender({ line: { ...line(1, "breaks token=s3cret") } });
  expect(logged).toHaveBeenCalledTimes(1);
  await rerender({ line: line(2, '{"msg":"token=s3cret"}') });
  await rerender({ expanded: true });
  expect(logged).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(logged.mock.calls.map((c) => c.map(String)))).not.toContain("s3cret");
  expect(logged.mock.calls[0].join(" ")).toContain("RangeError");
});

it("a row that cannot be drawn in Raw mode says so too", async () => {
  const broken = {
    ...line(1, "plain text"),
    get part(): number {
      throw new Error("cannot be drawn");
    },
  };
  render(LogLineRow, { props: { timestamps: false, wrap: true, mode: "raw", line: broken } });
  expect(screen.getByText("could not be drawn as usual, shown as text").parentElement).toHaveTextContent("plain text");
  expect(logged).toHaveBeenCalledTimes(1);
});

const fields = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`f${i}`, i]));
it.each(["json", "ecs"] as const)("a collapsed row draws 50 fields and says what it leaves out (%s)", async (mode) => {
  const props = { timestamps: false, wrap: true, mode, line: line(1, JSON.stringify({ msg: "m", ...fields, deep: "needle" })) };
  const { container, rerender } = render(LogLineRow, { props });
  expect(container.querySelectorAll("*").length).toBeLessThan(400);
  const more = container.querySelector("[data-more]")!;
  expect(more.textContent?.trim()).toBe("… and 1,951 more fields");
  await rerender({ search: { query: "NEEDLE", active: true } });
  expect(more.textContent?.trim()).toBe("… and 1,951 more fields (match in deep)");
  expect(more.querySelector("mark")).toHaveAttribute("data-active", "true");
  await rerender({ search: { query: "f199", active: false } });
  expect(more.textContent?.trim()).toBe("… and 1,951 more fields (match in f199 and 10 others)");
  await rerender({ search: { query: "f1234", active: false } });
  expect(more.textContent?.trim()).toBe("… and 1,951 more fields (match in f1234)");
});

it("marks at most 1000 matches", () => {
  const props = { timestamps: false, wrap: true, mode: "raw" as const, line: line(1, "e.".repeat(5000)) };
  const { container } = render(LogLineRow, { props: { ...props, search: { query: "e", active: false } } });
  expect(container.querySelectorAll("mark")).toHaveLength(1000);
});

it("only a line with a run that does not wrap breaks anywhere", async () => {
  const props = { timestamps: false, wrap: true, mode: "raw" as const };
  const { container, rerender } = render(LogLineRow, { props: { ...props, line: line(1, "GET /items [200] (ok)") } });
  const anywhere = () => container.querySelectorAll('[class*="line-break:anywhere"]').length;
  expect(anywhere()).toBe(0);
  await rerender({ line: line(2, "[".repeat(300)) });
  expect(anywhere()).toBe(1);
  await rerender({ wrap: false });
  expect(anywhere()).toBe(0);
});

it("only a very long line that wraps is given places to break, for WebKit", async () => {
  const props = { timestamps: false, wrap: true, mode: "raw" as const, search: { query: "e", active: false } };
  const { container, rerender } = render(LogLineRow, { props: { ...props, line: line(1, "one error here") } });
  const places = () => container.querySelectorAll("wbr").length;
  expect(places()).toBe(0);
  // Between the pieces of the text and around its two matches.
  await rerender({ line: line(2, `xex${"x".repeat(70_000)}ex`) });
  expect(places()).toBe(6);
  expect(container.textContent).toContain(`xex${"x".repeat(70_000)}ex`);
  await rerender({ wrap: false });
  expect(places()).toBe(0);
});

it("the text that is drawn decides whether a line breaks anywhere", async () => {
  const props = { timestamps: false, wrap: true };
  const run = "[".repeat(40);
  const { container, rerender } = render(LogLineRow, { props: { ...props, mode: "raw", line: line(1, "short") } });
  const anywhere = () => container.querySelectorAll('[class*="line-break:anywhere"]').length;
  // A stored document is not what Raw mode shows, and a message is.
  await rerender({ line: { ...line(2, "short"), document: JSON.stringify({ message: "short", other: run }) } });
  expect(anywhere()).toBe(0);
  await rerender({ line: { ...line(3, run), document: '{"message":"short"}' } });
  expect(anywhere()).toBe(1);
  // In JSON mode the fields are drawn too, but only the first of them.
  const fields = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, i]));
  await rerender({ mode: "json", line: line(4, JSON.stringify({ msg: "m", a: run })) });
  expect(anywhere()).toBe(1);
  await rerender({ line: line(5, JSON.stringify({ msg: "m", ...fields, a: run })) });
  expect(anywhere()).toBe(0);
});

it.each(["json", "ecs"] as const)("a row ends with its last field (%s)", async (mode) => {
  const props = { timestamps: false, wrap: true, mode, line: line(1, '{"msg":"m","a":1,"b":2}') };
  const { container, rerender } = render(LogLineRow, { props });
  const text = () => container.querySelector(`[data-testid="${mode}-row"]`)!.textContent!;
  expect(text().endsWith("m a=1  b=2")).toBe(true);
  await rerender({ line: line(2, '{"msg":"m"}') });
  expect(text().endsWith("m")).toBe(true);
});
