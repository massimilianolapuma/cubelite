import { describe, expect, it, vi } from "vitest";
import { hasUnbrokenRun, markRow, MAX_MARKS, type Segment } from "./log-marks.ts";

const hits = (segments: Segment[]) => segments.filter((s) => s.hit).map((s) => s.text);
const text = (segments: Segment[]) => segments.map((s) => s.text).join("");

describe("markRow", () => {
  it("splits each text at its matches, whatever the case", () => {
    expect(markRow(["One error, ERROR two", "none"], "error")).toEqual([
      [
        { text: "One ", hit: false },
        { text: "error", hit: true },
        { text: ", ", hit: false },
        { text: "ERROR", hit: true },
        { text: " two", hit: false },
      ],
      [{ text: "none", hit: false }],
    ]);
    expect(markRow(["a"], "")).toEqual([[{ text: "a", hit: false }]]);
  });

  it("marks the right characters after one that grows in lower case", () => {
    for (const src of ["İİİ error İ", "İerror", "😀İ error"]) {
      const [segments] = markRow([src], "ERROR");
      expect(hits(segments)).toEqual(["error"]);
      expect(text(segments)).toBe(src);
    }
    // A part of the character is the character; none is marked twice.
    for (const query of ["i", "İ", "\u0307"]) {
      const [segments] = markRow(["xİİy"], query);
      expect(hits(segments)).toEqual(["İ", "İ"]);
      expect(text(segments)).toBe("xİİy");
    }
  });

  it("stops after 1000 matches in a row, counted over all its texts", () => {
    const [first, second, third] = markRow(["e.".repeat(999), "eee", "e"], "e");
    expect(hits(first)).toHaveLength(MAX_MARKS - 1);
    expect(hits(second)).toHaveLength(1);
    expect(hits(third)).toHaveLength(0);
    expect(text(second) + text(third)).toBe("eeee");
  });

  it("cuts a very long text into pieces, never inside a character", () => {
    for (const src of ["x".repeat(200_000), "x" + "😀".repeat(100_000)]) {
      const [segments] = markRow([src], "");
      expect(Math.max(...segments.map((s) => s.text.length))).toBeLessThanOrEqual(32 * 1024);
      expect(text(segments)).toBe(src);
      expect(segments.every((s) => s.text.isWellFormed())).toBe(true);
    }
  });

  it("lowers a text once, however many matches it has", () => {
    const lower = vi.spyOn(String.prototype, "toLowerCase");
    markRow(["e.".repeat(500)], "e");
    const calls = lower.mock.calls.length;
    lower.mockRestore();
    expect(calls).toBe(2);
  });
});

describe("hasUnbrokenRun", () => {
  it("finds a run that does not wrap, and nothing in ordinary lines", () => {
    for (const run of ["[".repeat(20), "x" + "]}".repeat(10), "」".repeat(30)]) expect(hasUnbrokenRun(run)).toBe(true);
    for (const char of "¡¿：；´々※§\u00a0") expect(hasUnbrokenRun(char.repeat(20)), char).toBe(true);
    for (const line of [
      'GET /api/v1/items?limit=50 HTTP/1.1 200 "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"',
      '{"items":[1,2,3,[4,5,[6]]],"ok":true,"a":{"b":{"c":[]}}}',
      "    at com.example.OrderService.process(OrderService.java:142) ~[app.jar!/:1.0]",
      "=".repeat(80),
      "-".repeat(80),
      "x".repeat(500),
      "[".repeat(19),
    ])
      expect(hasUnbrokenRun(line)).toBe(false);
  });
});
