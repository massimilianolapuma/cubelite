import { describe, expect, it } from "vitest";
import type { LogLine } from "#lib/tauri.ts";
import { joinParts } from "./log-export.ts";

const line = (message: string, more: Partial<LogLine> = {}): LogLine => ({
  pod: "p-0", namespace: "default", time: "T", level: "info", message, ...more,
});
const part = (n: number, message: string, container?: string, continues = true): LogLine =>
  line(message, { part: n, continues: continues || undefined, container });
const texts = (lines: LogLine[]) => lines.map((l) => l.message);

describe("joinParts", () => {
  it("joins the parts of each container, mixed as they came", () => {
    const joined = joinParts([
      part(1, "a1 ", "app"),
      part(1, "b1 ", "proxy"),
      line("whole", { container: "init" }),
      part(2, "a2 ", "app"),
      part(2, "b2", "proxy", false),
      part(3, "a3", "app", false),
      line("next", { container: "app" }),
    ]);
    expect(texts(joined)).toEqual(["a1 a2 a3", "b1 b2", "whole", "next"]);
    expect(joined.some((l) => "part" in l || "continues" in l)).toBe(false);
    expect(joined[0]).toMatchObject({ time: "T", level: "info", container: "app" });
  });

  it("marks a part whose beginning is missing, and joins the rest to it", () => {
    expect(texts(joinParts([part(3, "c"), part(4, "d", undefined, false), line("e")]))).toEqual(["[part 3] cd", "e"]);
  });

  it("does not join across a line that was sent again from its beginning", () => {
    expect(texts(joinParts([part(1, "a"), part(2, "b"), part(1, "a"), part(2, "b"), part(3, "c", undefined, false)]))).toEqual([
      "ab",
      "abc",
    ]);
    expect(texts(joinParts([part(1, "a"), line("whole"), part(2, "b", undefined, false)]))).toEqual(["a", "whole", "[part 2] b"]);
  });

  it("keeps the whole line when one of its parts is wanted", () => {
    const lines = [line("no"), part(1, "a"), part(2, "match"), part(3, "c", undefined, false), line("match too")];
    expect(texts(joinParts(lines, (l) => l.message.includes("match")))).toEqual(["amatchc", "match too"]);
  });
});
