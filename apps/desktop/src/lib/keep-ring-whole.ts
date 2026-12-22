import { revealLeft } from "./list-scroll.ts";

/** What `getBoundingClientRect` can be off by without a visible pixel missing. */
const SUBPIXEL = 0.5;

/**
 * How far to scroll `scroller` so that the focus ring of `el` is whole in its
 * visible box: only the pixels that are missing. 0 when it is whole already, when
 * no ring is drawn, when the ring is taller than the box, and when the control is
 * out of view altogether: the user, or whoever moved the focus, wants it there.
 */
export function missingRing(scroller: HTMLElement, el: HTMLElement): number {
  const style = getComputedStyle(el);
  if (style.outlineStyle === "none") return 0;
  const grow = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) || 0;
  const { clientHeight, scrollHeight, scrollTop } = scroller;
  const box = el.getBoundingClientRect();
  const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
  const top = box.top - edge;
  const bottom = box.bottom - edge;
  if (bottom <= 0 || top >= clientHeight) return 0;
  const start = top - grow;
  const end = bottom + grow;
  if (end - start > clientHeight) return 0;
  if (start >= -SUBPIXEL && end <= clientHeight + SUBPIXEL) return 0;
  // The same rule as sideways, along the other axis.
  const to = revealLeft({
    scrollLeft: scrollTop,
    clientWidth: clientHeight,
    scrollWidth: scrollHeight,
    start: scrollTop + start,
    end: scrollTop + end,
  });
  return to - scrollTop;
}

/**
 * An attachment for a scroller of controls: what takes the focus in it shows its
 * whole ring (#784). The browser's own scroll is not always enough. For most
 * controls it honours the scroller's `scroll-padding`, but WebKit brings a text
 * field into view by its selection, which ignores `scroll-padding` and
 * `scroll-margin` alike: on Linux the field ends flush with the edge it came from,
 * its ring under it. So once the browser has scrolled, this adds what is missing.
 *
 * It looks once for each focus, so it never holds the scroller against the user;
 * the focus a window gives back when it is active again is not a new one. While
 * the pointer is down it does not scroll: what is pressed stays under it.
 */
export function keepRingWhole(scroller: HTMLElement): () => void {
  let frame = 0;
  let pressed = false;
  /** What had the focus when the window lost it. */
  let away: Element | null = null;

  const cancel = () => cancelAnimationFrame(frame);
  const press = () => {
    pressed = true;
    cancel();
  };
  const release = () => (pressed = false);
  const leave = () => (away = document.activeElement);

  function onFocusin(event: FocusEvent): void {
    cancel();
    const el = event.target;
    const back = el === away;
    away = null;
    if (back || pressed || el === scroller || !(el instanceof HTMLElement)) return;
    // WebKit scrolls to a text field at the end of the next frame, after that
    // frame's callbacks: the one after it is the first to see where it went.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (document.activeElement !== el) return;
        const missing = missingRing(scroller, el);
        if (missing !== 0) scroller.scrollTop += missing;
      });
    });
  }

  scroller.addEventListener("focusin", onFocusin);
  scroller.addEventListener("wheel", cancel, { passive: true });
  scroller.addEventListener("pointerdown", press, true);
  const released = ["pointerup", "pointercancel", "keydown"] as const;
  for (const type of released) window.addEventListener(type, release, true);
  window.addEventListener("blur", leave);
  return () => {
    cancel();
    window.removeEventListener("blur", leave);
    scroller.removeEventListener("focusin", onFocusin);
    scroller.removeEventListener("wheel", cancel);
    scroller.removeEventListener("pointerdown", press, true);
    for (const type of released) window.removeEventListener(type, release, true);
  };
}
