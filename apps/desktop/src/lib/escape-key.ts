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
