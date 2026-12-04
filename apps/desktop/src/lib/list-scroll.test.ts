import { describe, expect, it } from "vitest";
import { scrollHints } from "./list-scroll";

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
