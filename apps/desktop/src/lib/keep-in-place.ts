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
 * top: what arrives there is shown from its start.
 */
export function keepInPlace(content: HTMLElement): (() => void) | undefined {
  const scroller = content.parentElement;
  if (scroller === null) return undefined;
  scroller.style.setProperty("overflow-anchor", "none");

  /** What to hold, best first, and where each was: the first still in the page counts. */
  let anchors: { el: Element; top: number }[] = [];
  const note = () => (anchors = anchorsIn(scroller, content).map((el) => ({ el, top: topIn(scroller, el) })));

  // Reported after layout and before the frame is painted: no jump is seen. The
  // scroller is watched too: its height decides what is in view.
  const resized = new ResizeObserver(() => {
    const held = anchors.find(({ el }) => content.contains(el));
    if (held !== undefined && scroller.scrollTop > 0) {
      const moved = topIn(scroller, held.el) - held.top;
      if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
    }
    note();
  });
  resized.observe(content);
  resized.observe(scroller);
  scroller.addEventListener("scroll", note, { passive: true });
  scroller.addEventListener("focusin", note);
  return () => {
    resized.disconnect();
    scroller.style.removeProperty("overflow-anchor");
    scroller.removeEventListener("scroll", note);
    scroller.removeEventListener("focusin", note);
  };
}

function topIn(scroller: Element, el: Element): number {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

/**
 * The focused control if it is in view, then the first element that starts in
 * view, then the elements it lies in: one of those is left when it is replaced.
 */
export function anchorsIn(scroller: HTMLElement, content: HTMLElement): Element[] {
  const { top, bottom } = scroller.getBoundingClientRect();
  const found: Element[] = [];
  let within: Element = content;
  for (;;) {
    const next = [...within.children].find((el) => {
      const box = el.getBoundingClientRect();
      return box.height > 0 && box.bottom > top && box.top < bottom;
    });
    if (next === undefined) break;
    found.unshift(next);
    if (next.getBoundingClientRect().top >= top) break;
    within = next;
  }
  const active = document.activeElement;
  if (active !== null && active !== content && content.contains(active)) {
    const box = active.getBoundingClientRect();
    if (box.bottom > top && box.top < bottom) found.unshift(active);
  }
  return found;
}
