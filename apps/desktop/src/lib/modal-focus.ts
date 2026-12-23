/**
 * Keyboard focus for a modal dialog (#628, #676, #723): focus goes in when it
 * opens, stays in while it is open and goes back to its opener when it closes.
 *
 * While a dialog is open the rest of the page is `inert`: out of the pointer's,
 * the keyboard's and assistive technology's reach. The dialog may sit anywhere
 * in the document (the YAML window is rendered inside a detail panel), so what
 * is made inert is every sibling of the dialog and of each of its ancestors up
 * to `<body>`: everything but the path to the dialog. A dialog opened from
 * another stacks above it and owns the focus; the one below is inert until it
 * closes. Inert alone would let Tab leave the last control for the browser's
 * own UI, so Tab and Shift+Tab also wrap at the dialog's edges.
 *
 * Between two stops the browser moves the focus, so each engine keeps its own
 * idea of what Tab stops at. That is not always every control: on macOS WebKit's
 * Tab passes over buttons and links, unless the system's Keyboard navigation is
 * on or Option is held. Past the last stop it does accept it drops the focus on
 * `<body>`, though the dialog has more controls: there the focus is put back
 * where a wrap would have taken it (#781).
 *
 * The command palette is a layer of its own (#629): opened over a dialog, it
 * holds the keyboard and the dialog is inert until it closes. What else opened
 * later than the dialog (a select's list portaled to `<body>`) is not made
 * inert, and keeps its own focus handling.
 *
 * The toasts (`data-modal-keep`) are not made inert either: they report what the
 * dialog just did, inert would silence their live region for a screen reader,
 * and they are drawn above the backdrop, so the pointer can still dismiss one or
 * run its action. The keyboard cannot reach them while a dialog is open: Tab
 * wraps inside the dialog. That is accepted (#628 review): once the dialog is
 * closed, Tab reaches them again.
 */

/** A layer that stays live under a dialog: the toasts, which report what it did. */
const KEEP = "[data-modal-keep]";
const SKIP = new Set(["script", "style", "template", "link", "meta"]);

interface Layer {
  dialog: HTMLElement;
  /** Live beside the dialog: its backdrop, which closes it on a click. */
  keep: readonly Element[];
  /** Where focus goes in the dialog when nothing in it has it (its title). */
  initial: () => HTMLElement | null;
}

/** The open dialogs, innermost last. */
const layers: Layer[] = [];
/** What this module made inert, and only that: it gives back nothing it did not take. */
const madeInert = new Set<Element>();

function applyInert(): void {
  for (const el of madeInert) el.removeAttribute("inert");
  madeInert.clear();
  const top = layers.at(-1);
  if (top === undefined) return;
  let node: Element = top.dialog;
  while (node !== document.body && node.parentElement !== null) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || top.keep.includes(sibling)) continue;
      if (SKIP.has(sibling.localName) || sibling.hasAttribute("inert") || sibling.matches(KEEP)) continue;
      sibling.setAttribute("inert", "");
      madeInert.add(sibling);
    }
    node = node.parentElement;
  }
}

const TABBABLE = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "summary",
  "iframe",
  "[tabindex]",
  "[contenteditable]:not([contenteditable='false'])",
].join(",");

/** The elements of `root` that Tab stops at, in document order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => {
    if (el.tabIndex < 0 || el.matches(":disabled") || el.closest("[inert]") !== null) return false;
    // Not drawn (display: none, a closed <details>). jsdom has no layout to tell.
    if (hasLayout() && typeof el.checkVisibility === "function" && !el.checkVisibility()) return false;
    // Tab stops once in a group of radios: at the checked one, if there is one.
    if (el instanceof HTMLInputElement && el.type === "radio" && el.name !== "" && !el.checked) {
      const group = root.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(el.name)}"]`);
      if ([...group].some((r) => r.checked)) return false;
    }
    return true;
  });
}

/** A real browser lays the page out; jsdom gives every element empty boxes. */
function hasLayout(): boolean {
  return document.documentElement.getClientRects().length > 0;
}

/** Focus is on nothing: on `<body>`, or on something out of reach. */
function focusLost(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active.closest("[inert]") !== null;
}

/**
 * Tab wraps to `el`. Its ring shows: WebKit draws none for a scripted focus when
 * the pointer opened the dialog, though the key pressed is Tab.
 */
function wrapTo(el: HTMLElement | undefined): void {
  const visible: FocusOptions & { focusVisible: boolean } = { focusVisible: true };
  el?.focus(visible);
}

/** A Tab left to the browser: its direction, and the frame that looks where it went. */
let leftToBrowser: { back: boolean; frame: number } | null = null;

/**
 * Leave this Tab to the browser, and put the focus back in the dialog if it ends
 * on nothing. The browser moves the focus after the keydown and before the keyup;
 * a held key has no keyup, there the next frame looks, before it is drawn. Not in
 * `focusout`: WebKit is not done then, and goes on to take the focus off the page.
 */
function watchTab(back: boolean): void {
  if (leftToBrowser !== null) cancelAnimationFrame(leftToBrowser.frame);
  leftToBrowser = { back, frame: requestAnimationFrame(catchFocus) };
}

function catchFocus(): void {
  if (leftToBrowser === null) return;
  const { back, frame } = leftToBrowser;
  cancelAnimationFrame(frame);
  leftToBrowser = null;
  const top = layers.at(-1);
  if (top === undefined || !focusLost()) return;
  const stops = tabbables(top.dialog);
  wrapTo(back ? stops.at(-1) : stops[0]);
}

function onKeydown(event: KeyboardEvent): void {
  // With Alt too: Option+Tab is how a Mac's Tab reaches every control.
  if (event.key !== "Tab" || event.defaultPrevented || event.ctrlKey || event.metaKey) return;
  const top = layers.at(-1);
  if (top === undefined) return;
  const { dialog } = top;
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && dialog.contains(active);
  // Focus in something that opened over the dialog (a select's list): that
  // keeps its own handling. On nothing at all: back into the dialog.
  if (!inside && !focusLost()) return;

  const stops = tabbables(dialog);
  const first = stops[0];
  const last = stops.at(-1);
  if (first === undefined || last === undefined) {
    event.preventDefault();
    return;
  }
  if (event.shiftKey) {
    const before = inside && stops.some((el) => active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
    if (before && active !== first) {
      watchTab(event.shiftKey);
      return;
    }
    event.preventDefault();
    wrapTo(last);
  } else {
    const after = inside && stops.some((el) => active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (after && active !== last) {
      watchTab(event.shiftKey);
      return;
    }
    event.preventDefault();
    wrapTo(first);
  }
}

/**
 * Hold the keyboard in `dialog` from now until the returned function is called.
 *
 * - `initial` is where focus goes when the dialog opens, unless something in
 *   the dialog took it already (a dialog's own choice, as Cancel of a confirmation).
 * - `opener` is where focus goes back on close, if it is still in the page and
 *   focus has not been put somewhere else meanwhile (by the dialog's owner).
 *   An opener that has left the page meanwhile (a button its dialog swapped for
 *   other content, #630) hands the focus to the dialog still open underneath,
 *   at its `initial` target, rather than to `<body>`. A function is asked on
 *   close: for an opener that may be drawn anew while the dialog is open.
 */
export function holdFocus(
  dialog: HTMLElement,
  options: {
    opener: HTMLElement | null | (() => HTMLElement | null);
    initial: () => HTMLElement | null;
    keep?: readonly Element[];
  },
): () => void {
  const layer: Layer = { dialog, keep: options.keep ?? [], initial: options.initial };
  layers.push(layer);
  if (layers.length === 1) {
    document.addEventListener("keydown", onKeydown);
    document.addEventListener("keyup", catchFocus);
  }
  applyInert();

  // After the dialog's content has mounted and had its own say.
  queueMicrotask(() => {
    if (layers.at(-1) !== layer || !dialog.isConnected) return;
    const active = document.activeElement;
    if (active !== null && dialog.contains(active)) return;
    options.initial()?.focus({ preventScroll: true });
  });

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const i = layers.lastIndexOf(layer);
    if (i !== -1) layers.splice(i, 1);
    if (layers.length === 0) {
      document.removeEventListener("keydown", onKeydown);
      document.removeEventListener("keyup", catchFocus);
    }
    applyInert();
    // Once the dialog has left the page; its owner may have moved focus by then.
    queueMicrotask(() => {
      const active = document.activeElement;
      const lost = active === null || active === document.body || !active.isConnected || dialog.contains(active);
      if (!lost) return;
      const opener = typeof options.opener === "function" ? options.opener() : options.opener;
      if (opener !== null && opener.isConnected && opener.closest("[inert]") === null) {
        opener.focus({ preventScroll: true });
        return;
      }
      const below = layers.at(-1);
      if (below === undefined || !below.dialog.isConnected) return;
      below.initial()?.focus({ preventScroll: true });
    });
  };
}
