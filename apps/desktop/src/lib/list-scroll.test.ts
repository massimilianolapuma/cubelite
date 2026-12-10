import { describe, expect, it } from "vitest";
import { revealLeft, scrollHints } from "./list-scroll";

// What a list's sideways scroll shows (#679): columns hidden on the right fade
// the right edge; once scrolled, the sticky name column shows its edge.
describe("scrollHints", () => {
  it("shows nothing when every column fits", () => {
    expect(scrollHints({ scrollLeft: 0, clientWidth: 900, scrollWidth: 900 })).toEqual({ start: false, end: false });
    expect(scrollHints({ scrollLeft: 0, clientWidth: 900, scrollWidth: 600 })).toEqual({ start: false, end: false });
  });

  it("shows the right edge only while the list is at its start", () => {
    expect(scrollHints({ scrollLeft: 0, clientWidth: 452, scrollWidth: 680 })).toEqual({ start: false, end: true });
  });

  it("shows both edges in the middle", () => {
    expect(scrollHints({ scrollLeft: 100, clientWidth: 452, scrollWidth: 680 })).toEqual({ start: true, end: true });
  });

  it("shows the name column's edge only at the end", () => {
    expect(scrollHints({ scrollLeft: 228, clientWidth: 452, scrollWidth: 680 })).toEqual({ start: true, end: false });
  });

  it("takes a sub-pixel remainder for the end, and for a fit", () => {
    // A fractional column width can leave the scroll a fraction short of the end.
    expect(scrollHints({ scrollLeft: 227.5, clientWidth: 452, scrollWidth: 680 })).toEqual({ start: true, end: false });
    expect(scrollHints({ scrollLeft: 0, clientWidth: 452, scrollWidth: 452.6 })).toEqual({ start: false, end: false });
  });

  it("shows the edge as soon as the list leaves its start", () => {
    expect(scrollHints({ scrollLeft: 0.5, clientWidth: 452, scrollWidth: 680 })).toEqual({ start: true, end: true });
  });

  it("hides no column when only the rows' trailing padding is out of view", () => {
    // 6 px hidden on the right, all of it the rows' 12 px padding: the last column is whole.
    expect(scrollHints({ scrollLeft: 0, clientWidth: 674, scrollWidth: 680, trailing: 12 })).toEqual({
      start: false,
      end: false,
    });
    expect(scrollHints({ scrollLeft: 0, clientWidth: 667.5, scrollWidth: 680, trailing: 12 })).toEqual({
      start: false,
      end: false,
    });
    // Past the padding, a column is cut.
    expect(scrollHints({ scrollLeft: 0, clientWidth: 660, scrollWidth: 680, trailing: 12 })).toEqual({
      start: false,
      end: true,
    });
    // Scrolled into the padding: the name column's edge shows, nothing is hidden on the right.
    expect(scrollHints({ scrollLeft: 4, clientWidth: 667, scrollWidth: 680, trailing: 12 })).toEqual({
      start: true,
      end: false,
    });
  });
});

// The open log tab is brought whole into view (#768): the strip scrolls as
// little as it can, keeps the tab clear of its edges, and shows the start of a
// tab wider than itself.
describe("revealLeft", () => {
  const strip = { clientWidth: 484, scrollWidth: 1200, insetStart: 8, insetEnd: 32 };

  it("stays put when the tab is already in view", () => {
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 100, end: 300 })).toBe(0);
    expect(revealLeft({ ...strip, scrollLeft: 200, start: 300, end: 600 })).toBe(200);
  });

  it("scrolls forward until the tab's end clears the end edge", () => {
    // 983 to 1083: the fourth tab of the issue, out of sight at scrollLeft 0.
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 983, end: 1083 })).toBe(1083 + 32 - 484);
    // A tab cut by the end edge, or lying under its fade, comes out of it.
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 400, end: 470 })).toBe(470 + 32 - 484);
  });

  it("scrolls back until the tab's start clears the start edge", () => {
    expect(revealLeft({ ...strip, scrollLeft: 500, start: 200, end: 400 })).toBe(192);
    expect(revealLeft({ ...strip, scrollLeft: 500, start: 0, end: 200 })).toBe(0);
  });

  it("shows the start of a tab wider than the strip", () => {
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 300, end: 900 })).toBe(292);
    expect(revealLeft({ ...strip, scrollLeft: 800, start: 300, end: 900 })).toBe(292);
  });

  // WebKit drops the fraction of a scroll offset where Chromium rounds it: a
  // fractional target could leave the tab a pixel under an edge.
  it("rounds outward: up when scrolling forward, down when scrolling back", () => {
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 400.2, end: 470.3 })).toBe(19);
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 400.2, end: 469.9 })).toBe(18);
    expect(revealLeft({ ...strip, scrollLeft: 500, start: 200.8, end: 400 })).toBe(192);
    expect(revealLeft({ ...strip, scrollLeft: 500, start: 200.2, end: 400 })).toBe(192);
    // A tab already in view leaves a fractional offset as it is.
    expect(revealLeft({ ...strip, scrollLeft: 100.5, start: 200, end: 300 })).toBe(100.5);
  });

  it("never asks for more than the strip can scroll", () => {
    expect(revealLeft({ ...strip, scrollLeft: 0, start: 1100, end: 1200 })).toBe(1200 - 484);
    expect(revealLeft({ ...strip, scrollWidth: 300, scrollLeft: 0, start: 200, end: 290 })).toBe(0);
  });
});
