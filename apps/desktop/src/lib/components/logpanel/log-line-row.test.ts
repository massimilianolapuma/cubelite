import { expect, it, vi } from "vitest";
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
