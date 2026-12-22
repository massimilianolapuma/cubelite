/**
 * Class strings shared by controls that are not components of their own
 * (bits-ui parts, native inputs). Tonal design system, spec §7.
 */

/** Dropdown and context menu panel. */
export const MENU_CONTENT =
  "card animate-popin z-50 rounded-lg bg-surface-overlay p-1.5 shadow-overlay";

/**
 * One row of a menu. `data-highlighted` is bits-ui's keyboard and hover state;
 * `.menu-item` (app.css) paints it as a layer of the text colour, which shows on
 * the overlay where a surface tone one step away does not.
 */
export const MENU_ITEM =
  "menu-item flex cursor-default items-center gap-3 rounded-md px-3 py-2 type-body text-text-muted outline-none data-highlighted:text-text";

/**
 * Text input inside a form, without a width: outlined, so it reads as a field on any surface.
 * 36 px in both densities: forms live in dialogs, where 44 px fields would
 * double the length of Preferences.
 */
export const FIELD_BASE =
  "focus-ring h-(--control-h-compact) min-w-0 rounded-md border border-outline-strong bg-transparent px-3 type-body-sm text-text placeholder:text-text-subtle";

/** A form field that takes its row's width. */
export const FIELD = `${FIELD_BASE} w-full`;

/**
 * Native select inside a form, without a width. `.select-arrow` (app.css) takes
 * the engine's own drawing away and draws the arrow: with it, WebKit drops the
 * field's radius and padding on macOS, and on Linux draws a second box behind
 * the field's (#782). The popup stays native.
 */
export const FIELD_SELECT = `${FIELD_BASE} select-arrow pl-4`;

/**
 * Native checkbox in a form. `.checkbox` (app.css) draws the box and the tick:
 * the browser's own outline is 3:1 on the overlay in Chromium and in WebKit on
 * macOS, but 1.6 to 1.9:1 in WebKit on Linux (#785). It has no mixed state.
 */
export const CHECKBOX = "checkbox focus-ring h-4 w-4 shrink-0";

/**
 * Round icon toggle (pin, group by namespace). Pressed is the full primary fill:
 * the tonal container is one step from the resting surface and would not show.
 */
export function iconToggle(pressed: boolean): string {
  return `focus-ring flex h-(--control-inline-h) w-(--control-inline-h) shrink-0 items-center justify-center rounded-full disabled:opacity-45 ${
    pressed
      ? "bg-primary text-on-primary "
      : "bg-surface-container-high text-text-muted hover:brightness-110"
  }`;
}

/**
 * The edge of a filled field: a 1 px `outline-strong` ring drawn inside, so it
 * takes no room. The fill alone is 1.2:1 from the card; the edge reaches 3:1
 * (WCAG 1.4.11, spec §4.2: outline-strong is the input border).
 */
const FIELD_EDGE = "inset-ring inset-ring-outline-strong";

/**
 * Filter field in a list's title row: a filled pill, as tall as the chips
 * beside it, with a field's edge.
 */
export const SEARCH_FIELD = `focus-ring h-(--chip-h) w-56 max-w-full min-w-0 rounded-full bg-surface-container-high ${FIELD_EDGE} px-4 type-body-sm text-text placeholder:text-text-subtle`;

/**
 * Column header of a list: stays at the top of the card's scroller, above what
 * scrolls under it, `LIST_PINNED` included. Its cells and the rows share the
 * card's `--list-cols` tracks.
 */
export const LIST_HEAD =
  "list-head sticky top-0 z-[12] grid grid-cols-(--list-cols) items-center gap-x-3 bg-surface-container px-3 py-2 type-label text-text-muted";

/**
 * One row of a list (Tonal §7): fixed height, rounded, no separators. `.list-row`
 * (app.css) paints hover and, with `data-selected="true"`, the selection.
 */
export const LIST_ROW =
  "list-row grid h-(--row-h) w-full shrink-0 grid-cols-(--list-cols) items-center gap-x-3 rounded-md px-3 text-left";

/**
 * A row that opens something. Its focus ring is drawn by `.list-row` above the
 * cells, where the sticky name cell cannot cover it.
 */
export const LIST_ROW_ACTION = `${LIST_ROW} cursor-default`;

/**
 * Stays in view, as wide as the scroller, while the columns scroll sideways.
 * Above the edges of the sideways scroll (`.list-fade-*`, z 10 over the rows):
 * it is whole, nothing of it is hidden. Under the column header (z 12).
 */
export const LIST_PINNED = "sticky left-0 z-[11] w-[100cqw]";

/**
 * First cell of a row and of the column header: stays in view while the
 * columns scroll sideways. It takes its row's background, so the cells that
 * pass under it do not show through. ListCard draws the edge they pass under
 * at the right of the header's `.list-sticky` cell. As the first cell, app.css
 * stretches it back over the row's start padding, where it draws a selected
 * row's bar (#645): indent what is inside it, not the cell.
 */
export const LIST_STICKY = "list-sticky sticky left-0 z-[1] bg-inherit";

/** A block inside the detail panel: one surface above the panel's own, in both its modes. */
export const PANEL_CARD = "card rounded-lg bg-surface-container-top";

/** Heading of a section of the detail panel. */
export const PANEL_SECTION = "type-label mb-2 text-text-muted";

/**
 * Log toolbars (Tonal §8.5): the Logs view, the log panel and the pop-out
 * window share chips and pill fields as tall as the segmented groups beside
 * them, so a toolbar stays one row where it fits.
 */
export const TOOLBAR_CHIP =
  "focus-ring forced-edge type-body-sm relative inline-flex h-(--control-inline-h) max-w-full min-w-0 shrink-0 items-center gap-1.5 rounded-full px-3";

/** A resting toolbar chip: a quiet surface that opens or toggles something. */
export const TOOLBAR_CHIP_REST = `${TOOLBAR_CHIP} bg-surface-container-high text-text hover:brightness-110`;

/**
 * A toolbar chip that toggles (previous instance, filter mode). Pressed it takes
 * the tonal fill, a weight and the 1.5 px primary ring of a pressed chip
 * (`ui/Chip.svelte`): where the toolbar is narrow its label is read out only,
 * and the fill alone is 1.2–1.6:1 from the resting one.
 */
export function toolbarToggle(pressed: boolean): string {
  return `${TOOLBAR_CHIP} ${
    pressed
      ? "bg-primary-container font-semibold text-on-primary-container inset-ring-[1.5px] inset-ring-primary"
      : "bg-surface-container-high text-text-muted hover:brightness-110"
  }`;
}

/** Text fields and selects of a toolbar: a filled pill with a field's edge. */
const TOOLBAR_FILL = `focus-ring h-(--control-inline-h) rounded-full bg-surface-container-high ${FIELD_EDGE} type-body-sm text-text`;

/** Text field in a log toolbar: a filled pill. */
export const TOOLBAR_FIELD = `${TOOLBAR_FILL} w-44 max-w-full min-w-0 px-3.5 placeholder:text-text-subtle`;

/**
 * Text field that takes the room a toolbar row has left: from 6 rem up to
 * 15 rem. Its basis is the minimum, so it never pushes the row's other
 * controls onto a second row.
 */
export const TOOLBAR_FIELD_FLEX = `${TOOLBAR_FILL} min-w-24 max-w-60 grow basis-24 px-3.5 placeholder:text-text-subtle`;

/**
 * Native select in a log toolbar (its popup stays native). `.select-arrow` as in
 * `FIELD_SELECT`: WebKit draws no box-shadow, so no edge, on a select it themes.
 */
export const TOOLBAR_SELECT = `${TOOLBAR_FILL} select-arrow max-w-full min-w-0 pl-4.5`;

/** Icon-only control in a toolbar: a disc with a layer of its own colour on hover. */
export const TOOLBAR_ICON =
  "focus-ring forced-edge hover-layer relative flex h-(--control-inline-h) w-(--control-inline-h) shrink-0 items-center justify-center rounded-full text-text-muted";

/**
 * A menu of a log toolbar control, with `MENU_CONTENT`: as tall as the window
 * leaves it room, then it scrolls inside itself (#624). The height is what
 * bits-ui measures between the toggle and the window's edge.
 */
export const MENU_SCROLL = "max-h-(--bits-dropdown-menu-content-available-height) overflow-y-auto overscroll-contain";

/** A small text action inside a block, e.g. Copy JSON above an expanded log line. */
export const INLINE_ACTION = "focus-ring forced-edge hover-layer type-label rounded-full px-2.5 py-1 text-text-muted";
