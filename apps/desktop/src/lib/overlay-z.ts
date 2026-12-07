/** Overlays stack this deep at most; past it they share the top pair. */
const MAX_DEPTH = 24;

/**
 * The stacking order of an overlay opened over `depth` others (a modal over a
 * modal, the command palette over Preferences, #629). The first keeps the
 * z-40 / z-50 pair; each one above takes the next pair, so that its backdrop
 * covers the card below it, which is dimmed and out of the pointer's reach.
 * Always below `TOP_Z`.
 */
export function overlayZ(depth: number): { backdrop: number; card: number } {
  const d = Math.min(Math.max(depth, 0), MAX_DEPTH);
  return { backdrop: d === 0 ? 40 : 49 + 2 * d, card: 50 + 2 * d };
}

/**
 * Above every overlay: the connecting overlay of a cluster switch, which Esc
 * cancels before it closes anything else (Tonal §9.3, #629). It is written as
 * the utility `z-100` there (Tailwind emits only class names it reads whole).
 */
export const TOP_Z = 50 + 2 * MAX_DEPTH + 2;
