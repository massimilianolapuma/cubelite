# Design tokens — CubeLite (Tonal)

`design/tokens.json` is the single source of truth for the colours, type, shape, density and
motion of the desktop app. A generator turns it into the generated regions of
`apps/desktop/src/app.css`; a lint keeps the components on it; a test suite checks its contrast.

- Spec: `docs/superpowers/specs/2026-11-10-tonal-design-system-design.md`
- Design system (usage rules, components): https://claude.ai/artifact/NhxxZZksmWfXA5FyA2vr3d
- `design/design_handoff_cubelite_ui/` is the v2 handoff, kept for history only.

---

## Structure

```
design/
├── tokens.json          ← All tokens (v3, Tonal)
├── build-css.ts         ← Pure builders: tokens → the generated regions of app.css
├── build-css.test.ts    ← Generator tests, including "app.css is in sync"
├── type-style.ts        ← Parser for the compact typography syntax
├── type-style.test.ts   ← Parser tests
├── export-tokens.ts     ← CLI: reads tokens.json, rewrites app.css (`pnpm design:tokens`)
└── README.md            ← This file
```

---

## `tokens.json`

Top-level groups: `color`, `identity`, `spacing`, `radius`, `shadow`, `font`, `density`,
`contrast`, `motion`. A key starting with `$` is metadata (`$description`, `$type`, …) and is never emitted.

### Colour roles (`color`)

Each role carries one OKLCH value per theme, `[lightness, chroma, hue]`:

```json
"surface-container": { "$dark": [0.215, 0.036, "tint"], "$light": [0.99, 0.005, "tint"] }
```

A hue of `"tint"` follows the active cluster: the generator writes `oklch(L C var(--cl-tint-h))`.
A number is a fixed hue (the state and data colours). Anything else (a typo such as `"Tint"`, a
missing value) stops the generator with the role's name.

| Group | Roles |
|---|---|
| Surfaces (tinted) | `surface-window`, `surface-sunken`, `surface-container`, `surface-container-high`, `surface-container-top`, `surface-overlay` |
| Lines (tinted) | `outline` (decorative hairlines), `outline-strong` (control borders, 3:1) |
| Text (tinted) | `text`, `text-muted`, `text-subtle` |
| Primary (tinted) | `primary` / `on-primary`, `primary-container` / `on-primary-container` |
| State (fixed hues) | `success`, `warning`, `error`, their `*-container` / `on-*-container` pairs, `error-solid` / `on-error-solid` |
| Data (fixed hues) | `data-1` … `data-5`: chart series, log sources, JSON values |

Every role becomes a Tailwind colour (`bg-surface-container`, `text-text-muted`,
`border-outline-strong`, `fill-success`, …) and the variable `var(--color-<role>)`.

**Write the full name.** Tailwind v4 emits a theme variable only if its full name appears
literally somewhere in the sources: `var(--color-data-${n})` or `` `text-${role}` `` built at run
time leaves the colour undefined and nothing is drawn. Keep a literal table instead
(`var(--color-data-1)`, …).

### Tint and identity (`identity`)

`identity.hues` maps each cluster identity to a hue: blue 240 (the `default`), magenta 345, teal
190, violet 310, indigo 275. They stay between 185 and 345: red, amber and green mean a state,
never a cluster (the contrast suite checks this).

A cluster shows its identity as a **tint**, never as a colour of its own:

- `--cl-tint-h` is set inline on `<html>` from the active cluster (`applyTint` in
  `apps/desktop/src/lib/appearance.ts`); the All Clusters dashboard and onboarding keep the
  default. Changing cluster cross-fades every tinted colour (`--cl-tint-h` is a registered
  `@property`).
- A subtree that belongs to another cluster (rail avatar, dashboard card, palette row, the log
  pop-out) carries `data-tint` and `style={tintStyle(color)}` (`--cl-tint-h: var(--cl-hue-teal)`):
  every role is declared again on `[data-tint]`, so `bg-primary` inside it is that cluster's
  primary.

### Typography (`font`)

`font.family`: `sans` = Inter (interface), `mono` = JetBrains Mono (values the cluster produced),
`display` = Space Grotesk (titles, status heroes, key numbers). The fonts are bundled with the
`@fontsource` packages imported at the top of `app.css` (offline, no network).

`font.style.*` uses a compact syntax, `"<weight> <size>px <sans|mono|display>[ · ls <em>em]"`, plus
an optional `$lineHeight` and `$color` (a colour role). The generator emits one
`@utility type-<name>` per style; a size under 10 px, an unknown flag (there is no `uppercase`:
labels are sentence case) or an unknown colour role stops it.

| Style | Value | Use |
|---|---|---|
| `display` | 600 34px display · ls −.02em | view title and its count |
| `stat` | 600 32px display | the numbers that explain a state |
| `headline` | 600 22px display · ls −.01em | status hero, dialog titles, empty states |
| `title` | 600 15px sans | card titles, primary button |
| `body` | 500 14px sans | navigation, buttons, chips, rows |
| `body-sm` | 400 13px sans | descriptions, helper text, toasts |
| `label` | 600 12px sans, `text-subtle` | column headers, section and field labels |
| `micro` | 500 11px sans | keyboard hints, counters |
| `data` | 500 13px mono | resource names, values |
| `data-sm` | 500 12px mono | numeric cells, counts, versions |
| `log` | 400 12px mono | log lines, YAML, terminal |

### Shape, space, density, motion

- `radius`: `xs` 6 · `sm` 10 · `md` 16 · `lg` 20 · `xl` 28 · `full` (pills).
- `spacing`: `1…8` on a 4 px scale.
- `shadow`: `overlay` only, under `surface-overlay`. Cards have no shadow and no border.
- `density`: `--row-h`, `--nav-h`, `--control-h`, `--control-inline-h`, `--chip-h`,
  `--control-primary-h`; `<html data-density="compact">` swaps each for its `-compact` value (the
  rule at the end of `app.css`).
- `motion`: animation timings, emitted as `--motion-*`. Under `prefers-reduced-motion: reduce`
  every animation and transition is off (see "More contrast, forced colours, reduced motion").
- `contrast.more`: under `prefers-contrast: more` each role listed takes another role's value
  (`text-subtle` → `text-muted`), on `:root` and every `[data-tint]` subtree, in both themes.
  Cards, tiles and overlays carry the `card` class (`app.css`), which gains an `outline-strong`
  edge with more contrast and in forced colours.

A token the generator emits must be read somewhere (`var(--x)`, `h-(--x)` or, for a shadow, its
`shadow-x` utility): the generator tests fail on one that nothing reads.

---

## The generator

```
pnpm design:tokens     # tsx design/export-tokens.ts — rewrites app.css
pnpm design:test       # tsx --test design/*.test.ts
```

`build-css.ts` rewrites only what lies between the `/* @generated:<name>-start */` and
`/* @generated:<name>-end */` markers of `app.css`; everything else in the file is hand-written and
kept:

| Region | Content |
|---|---|
| `theme` | Tailwind `@theme`: fonts, `--color-<role>: var(--cl-color-<role>)` for every role, shadows, spacing, radius |
| `layer` | `@layer base`: the `--cl-color-*` values on `:root, [data-tint]` (light) and `.dark, .dark [data-tint]` (dark); `--cl-tint-h` and `--cl-hue-*` on `:root`; the `--color-*` roles declared again on `[data-tint]`; density and motion variables; the `prefers-contrast: more` swaps |
| `type` | one `@utility type-<style>` per typography style |

`@theme` lands on `:root`, where `var(--cl-color-*)` is already resolved to the window's tint; that
is why a tinted subtree needs the roles declared again on `[data-tint]`.

There is no shadcn HSL bridge (`--background`, `--foreground`, …): nothing reads one. bits-ui is
used directly and reads no CSS variable.

### Updating tokens

1. Edit `design/tokens.json`.
2. Run `pnpm design:tokens`.
3. Run `pnpm design:test` (the generator tests fail if `app.css` is out of sync) and
   `pnpm --filter desktop test` (the contrast suite).
4. Commit `tokens.json` and `apps/desktop/src/app.css` together.

A new colour role must be added to the contrast matrix (or listed as exempt with a reason), or
the suite fails.

---

## The lint

`scripts/design-lint.sh` (bash 4 or later; on macOS `/opt/homebrew/bin/bash`) keeps the app on the
tokens. It fails on:

- in `apps/desktop/src/**/*.svelte`: `text-[Npx]` classes (use a `type-*` style) and raw hex
  colours (use a role; issue references such as `#317` and HTML entities are allowed);
- in `apps/desktop/src` and `apps/desktop/tests` (Svelte, TypeScript, JavaScript, CSS outside the
  generated regions): every name the Tonal restyle retired.

| Retired | Use instead |
|---|---|
| `surface-panel`, `surface-surface` | `surface-container` |
| `surface-raised`, `surface-row-hover` | `surface-container-high` |
| `border-default`, `border-faint` · `border-strong` | `outline` · `outline-strong` |
| `text-primary`, `text-data-bright` (as `text-text-…`, `--color-text-…`) | `text` |
| `text-secondary`, `text-log` | `text-muted` |
| `text-tertiary` | `text-subtle` |
| `text-disabled` | `text-subtle` at reduced opacity (no contrast requirement) |
| `accent` | `primary` |
| `accent-alt-violet`, `accent-alt-teal`, `cluster-*` for data | `data-1` … `data-5` |
| `cluster-*` for a cluster's identity | a `data-tint` subtree |
| `status-ok` · `warn` · `err` · `err-solid` · `info` | `success` · `warning` · `error` · `error-solid` · `text-muted` |
| `--alpha-selection-bg`, `--alpha-active-nav-bg` | `primary-container` |
| `--alpha-pill-*`, `--alpha-log-*-row` | the state's `*-container` |
| `type-subtitle` | `type-title` |
| `type-caption` | `type-body-sm` (running text) or `type-label` (a label) |
| `type-colhead`, `type-section` | `type-label` |
| `rounded-2xl`, `--radius-2xl` | `rounded-xl` |
| `shadow-drawer`, `--shadow-drawer` | none (cards have no shadow; `shadow-overlay` under overlays) |
| `--control-height` | `--control-h` |
| `--row-pad-default`, `--row-pad-compact` | `--row-h` |
| `--icon-2xs` … `--icon-2xl` | a size class (`h-4 w-4`) |
| `--min-hit-target` | the `hit-target` class (`app.css`) |

A colour name is matched only right after a colour utility (`bg-`, `text-`, `border-t-`, `fill-`,
`inset-ring-`, …) or `--color-` / `--cl-color-`, itself not part of a longer word. So `text-primary`
alone (the primary role used as text) is allowed, and so are attributes and words that merely end
in a retired stem (`data-accent`, `data-testid="conn-status-ok"`, "pre-accent").

`scripts/design-lint.test.sh` runs the lint on throwaway trees: a clean one, and one per rule and
per retired name. Both run in CI (Design Lint job) and in `scripts/gates.sh` (`lint-test`,
`design-lint`).

---

## Contrast

`apps/desktop/src/design/tokens-contrast.test.ts` computes WCAG contrast from `tokens.json`
(OKLCH → sRGB, clipped to the gamut as a browser paints it, `apps/desktop/src/design/wcag.ts`) for
**both themes on the five identity hues**:

- 4.5:1 — `text`, `text-muted`, `text-subtle`, `primary`, `success`, `warning`, `error` on every
  surface; each `on-*` on its fill; `data-1` … `data-5` on the sunken and container surfaces;
- 3:1 — `success` on `primary-container` (the healthy glyph on a selected row).

A second table, `CONTROLS`, holds the edge, indicator or glyph that identifies each control to
3:1 against what it sits on (WCAG 1.4.11), on the same hues and themes: a field's
`outline-strong` edge (forms, and the filled toolbar fields and selects, on their fill and on the
card or window), the switch, a checkbox (its edge, and its fill and tick when checked), the box or
round mark of a menu's option (on the highlighted row, unchecked, its edge is the text's colour, and `text-subtle` is
`text-muted` there: it would be 4.2:1), the
selected segment's and a pressed chip's or log toolbar toggle's `primary` ring (on its fill and on
the card), icon glyphs, a pressed icon toggle, the meter track's edge and fills, the bar that says
where you are (below), and the focus ring on every surface and row. A control named by its own
text (a chip's label) is identified by that text, held to 4.5:1 above.

Every colour role must appear in one of the tables or in the exempt list with a reason. What the
tables cannot see (a ring drawn on a real fill, a meter on its card, the controls in forced
colours) is checked in the browser by `apps/desktop/tests/e2e/a11y-tonal.spec.ts`.

### Where you are

Five states are told by a tonal fill only 1.2–2.2:1 from what is around it: the selected list
row, the current sidebar row, the open log tab, the All Clusters disc of the rail while its
dashboard is the page shown, and the profile whose pins Preferences shows (the last two marked
`data-here`, #769). For these the fill is not the only cue: each carries a 3 px `primary` bar
(`app.css`, #645), 4.4:1 or more on its fill and on the card, the window, the dialog or the tab
strip. The bar sits at the start edge, half the item's height: 4 px in on a
row, a sidebar row, the disc and a profile, 3 px in on a log tab, so 2 px of the fill stay between it and the focus ring
of the tab's name. It is drawn over the item's own room: no text moves and nothing changes size
between selected and not. A row's bar is drawn by its first cell, which stays in view while the
columns scroll sideways (that cell reaches back over the row's start padding, so the name keeps its
gap from the edge there too; a namespace group's indent is on the name inside it). In forced
colours it takes `HighlightText`, inside the `Highlight` fill. A selected or current state added
later takes the same bar, not a stronger fill (a fill 3:1 from the card leaves its text under 4.5:1
and the state glyphs under 3:1) and not a ring (a `primary` ring means pressed, and the focus ring
is one too).

### More contrast, forced colours, reduced motion

- **More contrast** (`prefers-contrast: more`): `contrast.more` in `tokens.json` swaps
  `text-subtle` for `text-muted` (generated, on `:root` and every `[data-tint]`); the `card`
  class gains a 1 px `outline-strong` outline drawn inside.
- **Forced colours** (`forced-colors: active`, the block at the end of `app.css`): no state may
  live in a fill or a shadow, which the system palette replaces. Selected rows, current items,
  pressed and checked controls take `Highlight` / `HighlightText` and opt out of the forcing so
  their text gets no backplate; fields, toggles, avatars, badges, swatches and tonal buttons get
  a `CanvasText` border; the one primary action is inverted (`ButtonText` fill); SVG glyphs and
  icons follow their text. Chart lines and legend keys take `CanvasText` and each series a dash of
  its rank (`FORCED_DASHES` in `lib/metrics.ts`, set as `--forced-dash`), reference lines keep
  their own. Cluster colour swatches keep their colour. Button-like controls whose fill was
  their edge (class `forced-edge`, the text and danger buttons) and `kbd` get a system-colour
  outline drawn inside, and list rows and the sidebar's rows a `Highlight` one on hover, in the utilities layer
  so a focus ring wins over them. A native select's arrow is a gradient (`.select-arrow`, in
  `FIELD_SELECT` and `TOOLBAR_SELECT`), which the browser drops: there the select takes its own
  arrow back. The checkbox (`.checkbox`, in `CHECKBOX`) is drawn by the app: its edge is
  `CanvasText`, checked it takes `Highlight` with a `HighlightText` tick, disabled `GrayText`. The box
  of an option in the namespace menu is the same class with `data-checked`; the mark of the option that
  excludes the others is round (`.round-mark`), with a `Highlight` dot when checked, `HighlightText` on
  the highlighted row. The edges of a list's sideways scroll (`.list-fade-start`,
  `.list-fade-end`) lose their fade, which the browser drops, and keep their 1 px line in `CanvasText`. A focus ring on an item that opted out of the forcing takes a
  system colour.
- **Reduced motion**: one rule near the end of `app.css` turns every transition and animation
  off. A spinner then stands still, so `ui/Loading.svelte` shows its words beside it (it keeps
  their room whether it is active or not, so nothing next to it moves) and a pending `Button`
  fades its label to 45 %.
