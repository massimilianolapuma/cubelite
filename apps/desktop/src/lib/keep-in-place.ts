/**
 * Scroll anchoring for `scroller` (#788): what the user is looking at stays where
 * it is when something above it grows or shrinks, such as a section whose answer
 * arrives late. Engines have their own (`overflow-anchor`), but WebKit's does not
 * act in the detail panel, though it does on a plain page and claims support:
 * asking the engine is no use. So this one is used in every engine, and the
 * engine's is turned off here, that the two never add up.
 *
 * An attachment for the one element that holds all the scroller's content; its
 * parent is the scroller. As with the engines' own, nothing is held at the very
 * top: what arrives there is shown from its start. Unlike theirs, it does not see
 * a change that leaves the content's total height as it was.
 */
export function keepInPlace(content: HTMLElement): (() => void) | undefined {
  const scroller = content.parentElement;
  if (scroller === null) return undefined;
  scroller.style.setProperty("overflow-anchor", "none");

  /** What to hold, best first, and where in the content each was: the first still there counts. */
  let anchors: { el: Element; y: number }[] = [];
  /** The scroll offset and the content's height they were noted at. */
  let noted = 0;
  let height = 0;

  // Places are kept in the content, not on the screen: a scroll, the user's or a
  // script's, does not change them, so only what the content did is made up for.
  const hold = () => {
    const held = anchors.find(({ el }) => content.contains(el));
    const now = content.getBoundingClientRect().height;
    // As tall as before: what may have moved did so unseen, some time ago, and
    // putting it back now would be a jump of its own.
    if (held !== undefined && scroller.scrollTop > 0 && now !== height) {
      const moved = placeIn(scroller, held.el) - held.y;
      if (Math.abs(moved) >= 1) {
        // Content that shrank may have left the scroll past its end: the browser has
        // then taken some of the way back already.
        const atEnd = scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
        scroller.scrollTop =
          moved < 0 && atEnd ? Math.min(scroller.scrollTop, noted + moved) : scroller.scrollTop + moved;
      }
    }
    anchors = anchorsIn(scroller, content).map((el) => ({ el, y: placeIn(scroller, el) }));
    noted = scroller.scrollTop;
    height = now;
  };

  // Resizes are reported after layout and before the frame is painted: no jump is
  // seen. A scroll is reported earlier in the frame, when the content may have
  // changed already: it makes up for that too, before it notes the new places. The
  // scroller is watched as well: its height decides what is in view.
  const resized = new ResizeObserver(hold);
  resized.observe(content);
  resized.observe(scroller);
  scroller.addEventListener("scroll", hold, { passive: true });
  scroller.addEventListener("focusin", hold);
  return () => {
    resized.disconnect();
    scroller.style.removeProperty("overflow-anchor");
    scroller.removeEventListener("scroll", hold);
    scroller.removeEventListener("focusin", hold);
  };
}

/** Where `el` starts in the content of `scroller`, whatever the scroll. */
function placeIn(scroller: Element, el: Element): number {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/**
 * The focused control if it is in view; the first element that starts in view;
 * what follows it in view, nearest first, for when that one is replaced (the rows
 * that stand in for an answer); last, the elements it lies in, which start above
 * the view and may be what grows.
 */
export function anchorsIn(scroller: HTMLElement, content: HTMLElement): Element[] {
  const { top, bottom } = scroller.getBoundingClientRect();
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.height > 0 && box.bottom > top && box.top < bottom;
  };
  const first: Element[] = [];
  const after: Element[] = [];
  const around: Element[] = [];
  let within: Element = content;
  for (;;) {
    const [next, ...rest] = [...within.children].filter(visible);
    if (next === undefined) break;
    after.unshift(...rest);
    if (next.getBoundingClientRect().top >= top) {
      first.push(next);
      break;
    }
    around.unshift(next);
    within = next;
  }
  const active = document.activeElement;
  const focused = active !== null && active !== content && content.contains(active) && visible(active) ? [active] : [];
  return [...focused, ...first, ...after, ...around];
}
