/**
 * The stacking order of an overlay opened over `depth` others (a modal over a
 * modal, the command palette over Preferences, #629). The first keeps the
 * z-40 / z-50 pair; each one above takes the next pair, so that its backdrop
 * covers the card below it, which is dimmed and out of the pointer's reach.
 */
export function overlayZ(depth: number): { backdrop: number; card: number } {
  return { backdrop: depth === 0 ? 40 : 49 + 2 * depth, card: 50 + 2 * depth };
}
