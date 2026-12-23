import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";

/**
 * The app's own Esc, from the window (Tonal §9.3): it cancels a cluster switch
 * in progress, or closes the topmost overlay (palette, modal, Preferences,
 * onboarding, panel). Returns whether the key is spent.
 *
 * An open menu comes before all of them (#635). A bits-ui menu closes on Esc
 * from its own listener on the document, which runs before the window's and
 * marks the event handled (`preventDefault`): such a key is spent already, and
 * what lies under the menu stays open.
 */
export function handleEscape(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  // The connecting overlay sits above everything else; Esc cancels the switch.
  if (app.connecting !== null) {
    event.preventDefault();
    void clusters.cancelSwitch();
    return true;
  }
  if (app.closeTopOverlay()) {
    event.preventDefault();
    return true;
  }
  return false;
}

/**
 * Close the open menu, if there is one, and nothing else (#629): the command
 * palette opens over it, and an open menu would stay drawn above the palette's
 * backdrop, out of reach. A bits-ui menu closes on Esc from its own listener on
 * the document (one Esc closes a submenu and the menu it hangs from); the key
 * is sent to the document alone, so it never reaches the window's Esc, which
 * would close an overlay. The namespace menu has a field and is not a menu to
 * bits-ui, and its Esc clears the field first: it is closed by its state, which
 * applies what was checked in it, and its button takes the focus at once, for
 * the palette to give it back to.
 */
export function closeMenus(): void {
  if (document.querySelector('[role="menu"]') === null) {
    if (!app.namespaceMenuOpen) return;
    document.querySelector<HTMLElement>("[data-namespace-chip]")?.focus();
    app.namespaceMenuOpen = false;
    return;
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: false, cancelable: true }));
}
