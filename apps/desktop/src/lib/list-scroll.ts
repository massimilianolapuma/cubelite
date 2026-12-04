/**
 * What a list's sideways scroll shows (#679, Tonal §8.1). A list whose columns
 * need more room than its card scrolls sideways with the name column sticky,
 * and its scroll bar can sit below the window; so while columns are hidden on
 * the right the list's right edge fades (`end`), and once it has scrolled the
 * name column shows its edge over the columns passing under it (`start`).
 */
export interface ScrollHints {
  /** Columns have scrolled away to the left, under the name column. */
  start: boolean;
  /** Columns are hidden to the right. */
  end: boolean;
}

/** Room a fractional column width can leave between the scroll and its end. */
const SUBPIXEL = 1;

export function scrollHints({
  scrollLeft,
  clientWidth,
  scrollWidth,
}: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): ScrollHints {
  if (scrollWidth - clientWidth <= SUBPIXEL) return { start: false, end: false };
  return { start: scrollLeft > 0, end: scrollLeft + clientWidth < scrollWidth - SUBPIXEL };
}
