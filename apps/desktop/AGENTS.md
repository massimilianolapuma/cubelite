# AGENTS.md — Desktop App

Owner: **desktop-agent** (logic, tests) / **design-agent** (UI visuals)

This file defines agent boundaries and rules for the Tauri + Svelte 5 desktop app.

---

## Agents

| Agent | Responsibility |
|---|---|
| `desktop-agent` | Tauri commands, Svelte logic, TypeScript types, tests |
| `design-agent` | Design tokens (`design/tokens.json`), the `src/lib/components/ui/` components, accessibility |

---

## Owned Paths

```
apps/desktop/
├── src/
│   ├── routes/              ← SvelteKit pages
│   ├── lib/
│   │   ├── components/      ← Svelte components (design-agent)
│   │   ├── stores/          ← Svelte state (desktop-agent)
│   │   └── tauri.ts         ← Tauri command wrappers (desktop-agent)
│   └── app.css              ← Tailwind base / design tokens (design-agent)
├── src-tauri/               ← Rust Tauri backend (desktop-agent, coordinate with core-agent)
├── tests/                   ← Playwright e2e (desktop-agent)
└── package.json
```

---

## Required Tools Before Commit

```bash
pnpm --filter desktop lint      # ESLint + Svelte check
pnpm --filter desktop test      # Vitest unit tests
pnpm --filter desktop test:e2e  # Playwright e2e
```

---

## Browser engines in the e2e suite

| Playwright engine | Stands for |
|---|---|
| `chromium` (default) | the Windows app (WebView2) |
| `webkit` | the macOS app (WKWebView) and the Linux app (WebKitGTK) |

Playwright's WebKit is its own build: close to WKWebView and WebKitGTK, but the same as neither
(version, fonts, scrollbars). A green run does not replace a look at the real app. The project uses
Playwright's Safari device, whose user agent says Mac, so it runs the app's macOS paths: ⌘ instead of
Ctrl, and the strip for the window controls.

On macOS, WebKit's Tab passes over buttons and a clicked button takes no focus, as in every Mac app.
Specs use the helpers of `tests/e2e/fixtures.ts` for what differs: `pressMod` (⌘ or Ctrl), `pressTab`
(reaches every control), `focusVisible`, `focusScrolled`, `needsForcedColours`.

```bash
pnpm --filter desktop exec playwright install webkit             # once, about 100 MB
scripts/gates.sh --webkit                                        # every gate, plus e2e-webkit
E2E_BROWSER=webkit pnpm --filter desktop test:e2e lists.spec.ts  # one spec
```

A case that differs in WebKit gets a stated expectation for that engine, with the reason in a
comment, when the test itself is engine-specific. When the app is wrong there, it gets an issue and
`test.fixme(browserName === "webkit", "#<issue>: …")`. Never weaken the Chromium expectation.

---

## Prohibited Actions

- No `any` type in TypeScript — use `unknown` and narrow
- No `localStorage` for secrets — use Tauri Store or OS keychain via Rust
- No `console.log` in committed code — use `debug` or remove
- No modifications to `crates/` from this agent
- No overriding the internals of a `src/lib/components/ui/` component from outside — compose via props and snippets, or change the component itself

---

## Tauri Command Conventions

```typescript
// src/lib/tauri.ts
import { invoke } from '@tauri-apps/api/core';

export async function listContexts(): Promise<ContextEntry[]> {
  return invoke<ContextEntry[]>('list_contexts');
}
```

- One wrapper function per Tauri command
- Return type must match Rust `#[tauri::command]` serde output
- Handle errors: functions return `Promise<T>` — callers use `try/catch`

---

## Handoff Protocol

When a new Tauri command is needed:

1. `desktop-agent` defines the TypeScript interface and expected payload
2. Post: `@core-agent: new command \`list_contexts\` needed, TypeScript interface defined in PR`
3. `core-agent` implements the Rust `#[tauri::command]` in `src-tauri/`
