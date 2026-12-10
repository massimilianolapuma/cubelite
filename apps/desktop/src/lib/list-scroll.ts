/**
 * What a list's sideways scroll shows (#679, Tonal §8.1). A list whose columns
 * need more room than its card scrolls sideways with the name column sticky,
 * and its scroll bar can sit below the window; so while columns are hidden on
 * the right the list's right edge fades (`end`), and once it has scrolled the
 * edge the columns pass under is marked (`start`).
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
  trailing = 0,
}: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  /** The rows' padding after their last column: hiding it hides no column. */
  trailing?: number;
}): ScrollHints {
  if (scrollWidth - clientWidth <= SUBPIXEL) return { start: false, end: false };
  const hidden = scrollWidth - (scrollLeft + clientWidth);
  return { start: scrollLeft > 0, end: hidden > trailing + SUBPIXEL };
}

/**
 * Where a sideways scroller should stand so that an item lies whole in view
 * (#768: the open log tab). It moves as little as it can, keeps the item
 * `insetStart` / `insetEnd` clear of the edges (where the hints above are
 * drawn), and shows the start of an item wider than itself. `start` and `end`
 * are the item's edges in the scrolled content. A new offset is rounded
 * outward (up going forward, down going back): WebKit drops the fraction of a
 * scroll offset where Chromium rounds it, which could leave the item a pixel
 * under an edge.
 */
export function revealLeft({
  scrollLeft,
  clientWidth,
  scrollWidth,
  start,
  end,
  insetStart = 0,
  insetEnd = 0,
}: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  start: number;
  end: number;
  insetStart?: number;
  insetEnd?: number;
}): number {
  let left = scrollLeft;
  if (end + insetEnd > left + clientWidth) left = end + insetEnd - clientWidth;
  if (start - insetStart < left) left = start - insetStart;
  if (left > scrollLeft) left = Math.ceil(left);
  else if (left < scrollLeft) left = Math.floor(left);
  return Math.max(0, Math.min(left, scrollWidth - clientWidth));
}
