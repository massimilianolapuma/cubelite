import { describe, expect, it } from "vitest";
import { lineBytes, newest } from "./log-budget.ts";

const line = (message: string) => ({ message });
const shown = (lines: { message: string }[]) => lines.map((l) => l.message[0]).join("");

describe("newest", () => {
  const lines = ["a", "b", "c", "d"].map((c) => line(c.repeat(1000)));
  const each = lineBytes(lines[0]);

  it("drops the oldest lines past the byte limit", () => {
    expect(shown(newest(lines, 10, each * 4))).toBe("abcd");
    expect(shown(newest(lines, 10, each * 4 - 1))).toBe("bcd");
    expect(shown(newest(lines, 10, each * 2))).toBe("cd");
  });

  it("drops the oldest lines past the line limit", () => {
    expect(shown(newest(lines, 3, each * 4))).toBe("bcd");
  });

  it("keeps the last line, whatever its size", () => {
    expect(shown(newest(lines, 10, 1))).toBe("d");
    expect(newest([], 10, 1)).toEqual([]);
  });

  it("counts a line with no text too", () => {
    expect(newest(Array.from({ length: 100 }, () => line("")), 1000, lineBytes(line("")) * 10)).toHaveLength(10);
  });
});
