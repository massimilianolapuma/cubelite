/**
 * Where the focus goes back after a dialog opened from where it is now: the
 * focused element, or, for an item of a menu, the button that opened the menu
 * (through a submenu, the outermost one): the item goes with its menu. Null
 * when nothing has the focus and no menu is open.
 *
 * An open menu owns the focus even before it has it: it takes it a frame after
 * it is drawn, and WebKit does not focus the clicked button meanwhile (#786).
 *
 * Call it while the menu is still open (in the item's select handler): a
 * closed bits-ui menu no longer names its trigger (`aria-controls`).
 */
export function focusOrigin(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  const inMenu = active?.closest('[role="menu"]') != null;
  const start = inMenu ? active : (document.querySelector('[role="menu"][data-state="open"]') ?? active);
  if (!(start instanceof HTMLElement) || start === document.body) return null;
  let at = start;
  for (;;) {
    const menu = at.closest<HTMLElement>('[role="menu"]');
    if (!menu?.id) return at;
    const trigger = document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(menu.id)}"]`);
    if (trigger === null) return at;
    at = trigger;
  }
}
