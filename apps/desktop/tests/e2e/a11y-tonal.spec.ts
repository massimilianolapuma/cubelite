// Tonal phase 9 (#632): the accessibility pass on the rendered page (spec §9.1).
// Media features (more contrast, forced colours, reduced motion) and focus
// rings only exist in a real browser: jsdom can emulate none of them.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, pressTab, focusVisible, focusScrolled, needsForcedColours, inWebKit } from "./fixtures";
import { CONFIGMAPS, FIXTURES, SECRETS, tauriMockScript } from "./tauri-mock";

type Theme = "dark" | "light";
const THEMES: Theme[] = ["dark", "light"];

type HangWindow = { __hang: string[] };

/**
 * `hang`: commands that do not answer, so their spinner or placeholder stays on
 * screen. `window.__hang` can be changed later (`hangFrom`), once the app has
 * started; a held call answers as soon as its command leaves the list.
 */
async function boot(
  page: Page,
  theme: Theme = "dark",
  hang: string[] = [],
  overrides: Partial<typeof FIXTURES> = {},
) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript((cmds) => {
    type Internals = { invoke: (cmd: string, args: unknown) => unknown };
    const w = window as unknown as { __TAURI_INTERNALS__: Internals } & HangWindow;
    w.__hang = cmds;
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    const held = (cmd: string, args: unknown) =>
      new Promise((resolve) => {
        const timer = setInterval(() => {
          if (w.__hang.includes(cmd)) return;
          clearInterval(timer);
          resolve(invoke(cmd, args));
        }, 20);
      });
    w.__TAURI_INTERNALS__.invoke = (cmd, args) => (w.__hang.includes(cmd) ? held(cmd, args) : invoke(cmd, args));
  }, hang);
  await page.addInitScript((t) => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", JSON.stringify(t));
    // prod-aks teal, staging magenta: the rail shows two tints besides the window's.
    window.localStorage.setItem("cubelite.identityColors", JSON.stringify({ "prod-aks": "teal", staging: "magenta" }));
  }, theme);
  await page.goto("/");
}

/** A Prometheus endpoint for prod-aks: the panels get their Metrics section. Call before `boot`. */
async function withPrometheus(page: Page) {
  await page.addInitScript(() =>
    window.localStorage.setItem(
      "cubelite.prometheus.endpoints",
      JSON.stringify({
        "prod-aks": {
          target: { kind: "in-cluster", namespace: "monitoring", service: "prometheus-operated", port: 9090, https: false },
          cluster: null,
          grafanaDatasource: null,
          grafanaUrl: null,
          skipTlsVerify: false,
        },
      }),
    ),
  );
}

/**
 * The elements inside `scope` whose own text matches `pattern` and that a
 * sighted user sees: laid out wider than a pixel (not `sr-only`) and visible.
 */
async function shownText(scope: Locator, pattern: RegExp): Promise<string[]> {
  return scope.evaluate(
    (root, [source, flags]) => {
      const re = new RegExp(source, flags);
      const out: string[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement;
        if (!el || !re.test(node.textContent ?? "") || getComputedStyle(el).visibility !== "visible") continue;
        // `sr-only` shrinks an ancestor to a pixel and clips what it holds.
        let shown = true;
        for (let a: Element | null = el; a && shown; a = a === root ? null : a.parentElement) {
          const box = a.getBoundingClientRect();
          shown = box.width > 2 && box.height > 2;
        }
        if (shown) out.push(node.textContent!.trim());
      }
      return out;
    },
    [pattern.source, pattern.flags] as const,
  );
}

/** The Pods list with api-0 selected: the content card, the panel and its tiles. */
async function podsWithPanel(page: Page) {
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await page.getByText("api-0", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * The Secrets list with api-credentials' DB_PASSWORD revealed (#661): its key
 * rows, the sunken block they sit in, the Reveal / Hide button of a key, the
 * Copy buttons (text and base64) and the Secret's .env button.
 */
async function secretKeyRows(page: Page) {
  const aside = page.getByRole("complementary");
  const nav = aside.getByText("Secrets", { exact: true });
  if (!(await nav.isVisible())) await aside.getByRole("button", { name: /^Config \d+$/ }).click();
  await nav.click();
  const block = page.getByRole("group", { name: "Keys of api-credentials" });
  await expect(block).toBeVisible();
  await block.getByRole("button", { name: "Reveal DB_PASSWORD" }).click();
  await expect(block.getByRole("button", { name: "Hide DB_PASSWORD" })).toBeVisible();
  return {
    block,
    hide: block.getByRole("button", { name: "Hide DB_PASSWORD" }),
    reveal: block.getByRole("button", { name: "Reveal API_KEY" }),
    copy: block.getByRole("button", { name: "Copy DB_USER" }),
    base64: block.getByRole("button", { name: "Copy ca.crt as base64" }),
    env: page.getByRole("button", { name: "Download api-credentials as .env" }),
  };
}

/**
 * The ConfigMaps list with app-config's application.yaml shown (#668): its
 * key rows, unmasked, and the Show / Hide and Copy buttons of its keys.
 */
async function configMapKeyRows(page: Page) {
  const aside = page.getByRole("complementary");
  const nav = aside.getByText("ConfigMaps", { exact: true });
  if (!(await nav.isVisible())) await aside.getByRole("button", { name: /^Config \d+$/ }).click();
  await nav.click();
  const block = page.getByRole("group", { name: "Keys of app-config" });
  await expect(block).toBeVisible();
  await block.getByRole("button", { name: "Show application.yaml" }).click();
  await expect(block.getByRole("button", { name: "Hide application.yaml" })).toBeVisible();
  return {
    block,
    hide: block.getByRole("button", { name: "Hide application.yaml" }),
    show: block.getByRole("button", { name: "Show LOG_LEVEL" }),
    copy: block.getByRole("button", { name: "Copy LOG_LEVEL" }),
    base64: block.getByRole("button", { name: "Copy logo.png as base64" }),
  };
}

/** The .env confirmation of api-credentials, open, and its warning. */
async function envDialog(page: Page) {
  await page.getByRole("button", { name: "Download api-credentials as .env" }).click();
  const dialog = page.getByRole("dialog", { name: "Download api-credentials as .env" });
  await expect(dialog).toBeVisible();
  return { dialog, warning: dialog.locator("[data-env-warning]") };
}

/**
 * Deployments with a namespace refused and one that failed (#704 §8), so the
 * line has its glyph, "N more", its Retry and, opened, the names.
 */
async function notShownLine(page: Page, theme: Theme) {
  const names = ["default", "a", "b", "c", "d", "lost"];
  await boot(page, theme, [], {
    namespaces: names.map((name) => ({ name, phase: "Active" })),
    rbac: { "prod-aks": { allowed: ["default", "lost"], namespaces: true, allPods: true } },
    failing: { "prod-aks": { lost: "connection reset" } },
  });
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).first().click();
  const line = page.getByTestId("not-shown");
  await expect(line).toContainText("You are not allowed to list them.");
  const more = line.getByRole("button", { name: "1 more namespace" });
  await more.click();
  const names4 = page.getByRole("region", { name: "Namespaces left out" });
  await expect(names4).toBeVisible();
  return { line, more, retry: line.getByRole("button", { name: "Retry" }), names: names4 };
}

/** The first background of `el` or an ancestor that is not transparent. */
const ground = (el: Locator) =>
  el.evaluate((n) => {
    for (let at: Element | null = n; at; at = at.parentElement) {
      const c = getComputedStyle(at).backgroundColor;
      if (c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c;
    }
    return "rgb(255, 255, 255)";
  });

/** The colour `value` resolves to inside `scope` (a tinted subtree resolves its own tint). */
async function resolvedIn(scope: Locator, value: string): Promise<string> {
  return scope.evaluate((el, v) => {
    const probe = document.createElement("span");
    probe.style.color = v;
    el.append(probe);
    const out = getComputedStyle(probe).color;
    probe.remove();
    return out;
  }, value);
}

async function edge(el: Locator) {
  return el.evaluate((node) => {
    const s = getComputedStyle(node);
    return { style: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor };
  });
}

/**
 * Every card, tile and overlay of the main surfaces, opened one after another:
 * calls `check` with a name and the element while it is on screen.
 */
async function eachCard(page: Page, check: (name: string, el: Locator) => Promise<void>) {
  const panel = await podsWithPanel(page);
  await check("content card", page.locator("main"));
  await check("detail panel", panel);
  await check("tile", panel.locator("[data-tone]").first());
  await check("panel card", panel.locator("[data-container]").first());

  await page.getByRole("button", { name: /^prod-aks AKS/ }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await check("menu", menu);
  await menu.getByRole("menuitem", { name: "Copy server address" }).click();
  const toast = page.getByRole("status").locator("[data-tone]").first();
  await expect(toast).toBeVisible();
  await check("toast", toast);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Search & switch/ }).click();
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  await check("palette", palette);
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  await page.getByLabel("Preferences").click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  await check("modal", prefs);
}

test.describe("more contrast (prefers-contrast: more)", () => {
  for (const theme of THEMES) {
    test(`${theme}: subtle text reads as muted text, on the window and in a tinted subtree`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme);
      await podsWithPanel(page);
      const body = page.locator("body");
      // A rail avatar carries another cluster's tint.
      const tinted = page.locator('[data-tint][data-testid="identity-avatar"]').nth(1);
      for (const scope of [body, tinted]) {
        expect(await resolvedIn(scope, "var(--color-text-subtle)")).toBe(
          await resolvedIn(scope, "var(--color-text-muted)"),
        );
      }
      // Text written in the subtle role (the list's count) now paints in the muted one.
      const count = page.getByTestId("list-count");
      expect(await count.evaluate((el) => getComputedStyle(el).color)).toBe(
        await resolvedIn(body, "var(--color-text-muted)"),
      );
    });

    test(`${theme}: every card, tile and overlay gains an outline-strong edge`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme);
      await eachCard(page, async (name, el) => {
        expect(await edge(el), name).toEqual({
          style: "solid",
          width: "1px",
          color: await resolvedIn(el, "var(--color-outline-strong)"),
        });
      });
    });
  }

  for (const theme of THEMES) {
    test(`${theme}: a Secret's key rows get the card edge, and the hidden mark reads as muted text (#661)`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme, [], { secrets: SECRETS });
      const { block } = await secretKeyRows(page);
      expect(await edge(block)).toEqual({
        style: "solid",
        width: "1px",
        color: await resolvedIn(block, "var(--color-outline-strong)"),
      });
      const dots = block.locator('[data-key-row="API_KEY"]').getByText("••••••••");
      expect(await dots.evaluate((el) => getComputedStyle(el).color)).toBe(
        await resolvedIn(block, "var(--color-text-muted)"),
      );
    });
  }

  for (const theme of THEMES) {
    test(`${theme}: a ConfigMap's key rows get the card edge (#668)`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme, [], { configmaps: CONFIGMAPS });
      const { block } = await configMapKeyRows(page);
      expect(await edge(block)).toEqual({
        style: "solid",
        width: "1px",
        color: await resolvedIn(block, "var(--color-outline-strong)"),
      });
    });
  }

  for (const theme of THEMES) {
    test(`${theme}: the "Not shown" line reads as muted text, and its names get the card edge (#704)`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      const { line, names } = await notShownLine(page, theme);
      expect(await line.locator("p").first().evaluate((el) => getComputedStyle(el).color)).toBe(
        await resolvedIn(line, "var(--color-text-muted)"),
      );
      expect(await edge(names)).toEqual({
        style: "solid",
        width: "1px",
        color: await resolvedIn(names, "var(--color-outline-strong)"),
      });
    });
  }

  for (const theme of THEMES) {
    test(`${theme}: the .env confirmation and its warning get the card edge (#661)`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme, [], { secrets: SECRETS });
      await secretKeyRows(page);
      const { dialog, warning } = await envDialog(page);
      for (const [name, el] of [
        ["dialog", dialog],
        ["warning", warning],
      ] as const) {
        expect(await edge(el), name).toEqual({
          style: "solid",
          width: "1px",
          color: await resolvedIn(el, "var(--color-outline-strong)"),
        });
      }
    });
  }

  test("with no preference, subtle text and the cards are as before", async ({ page }) => {
    await page.emulateMedia({ contrast: "no-preference" });
    await boot(page, "dark");
    const body = page.locator("body");
    expect(await resolvedIn(body, "var(--color-text-subtle)")).not.toBe(
      await resolvedIn(body, "var(--color-text-muted)"),
    );
    await eachCard(page, async (name, el) => {
      expect((await edge(el)).style, name).toBe("none");
    });
  });
});

/** The colour a system colour keyword (Highlight, CanvasText…) resolves to on this page. */
const sys = (page: Page, keyword: string) => resolvedIn(page.locator("body"), keyword);

const bg = (el: Locator) => el.evaluate((n) => getComputedStyle(n).backgroundColor);
/**
 * A filled item must opt out of the forcing: otherwise the browser paints a
 * Canvas backplate behind each run of its text, and HighlightText (or
 * ButtonFace) on that backplate cannot be read.
 */
const unforced = async (el: Locator) =>
  expect(await el.evaluate((n) => getComputedStyle(n).forcedColorAdjust)).toBe("none");
const fg = (el: Locator) => el.evaluate((n) => getComputedStyle(n).color);
async function border(el: Locator) {
  return el.evaluate((n) => {
    const s = getComputedStyle(n);
    return { style: s.borderTopStyle, width: parseFloat(s.borderTopWidth) };
  });
}

/**
 * An edge drawn in a system colour: a border or an outline, at least 1 px, of
 * the element or (`pseudo`) of its ::after.
 */
async function systemEdge(el: Locator, pseudo: string | null = null): Promise<string> {
  return el.evaluate((n, p) => {
    const s = getComputedStyle(n, p);
    if (s.borderTopStyle === "solid" && parseFloat(s.borderTopWidth) >= 1) return s.borderTopColor;
    if (s.outlineStyle === "solid" && parseFloat(s.outlineWidth) >= 1) return s.outlineColor;
    return "none";
  }, pseudo);
}

test.describe("forced colours (forced-colors: active)", () => {
  // The window's theme and the system's palette are independent: check both pairs that differ.
  for (const [theme, scheme] of [
    ["dark", "light"],
    ["light", "dark"],
  ] as const) {
    test(`${theme} app on a ${scheme} system palette: selection, current items and pressed controls are system colours`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme);
      const panel = await podsWithPanel(page);
      const [highlight, highlightText, canvasText] = [
        await sys(page, "Highlight"),
        await sys(page, "HighlightText"),
        await sys(page, "CanvasText"),
      ];

      // Selected list row: the row and every cell in it, the sticky name cell too
      // (it covers the cells that scroll under it, with a fill of its own).
      const row = page.locator('.list-row[data-selected="true"]');
      expect(await bg(row)).toBe(highlight);
      await unforced(row);
      expect(await bg(row.locator(":scope > .sticky"))).toBe(highlight);
      expect(await fg(row.getByText("api-0", { exact: true }))).toBe(highlightText);
      expect(await fg(row.getByText("Running"))).toBe(highlightText);
      // A glyph follows its text instead of keeping its state's colour.
      expect(await fg(row.locator("[data-glyph]").first())).toBe(highlightText);
      // An unselected row's badge keeps a shape: its fill is gone, its edge is not.
      const pending = page.locator('.list-row:not([data-selected="true"]) [data-state="warn"]');
      expect(await border(pending)).toEqual({ style: "solid", width: 1 });
      expect(await fg(pending.locator("[data-glyph]"))).toBe(canvasText);

      // Current nav row and the active rail avatar.
      const nav = page.locator('[data-nav][data-active="true"]');
      expect(await bg(nav)).toBe(highlight);
      expect(await fg(nav.getByText("Pods", { exact: true }))).toBe(highlightText);
      await unforced(nav);
      const avatars = page.getByTestId("identity-avatar");
      const active = avatars.and(page.locator('[data-active="true"]'));
      expect(await bg(active)).toBe(highlight);
      expect(await fg(active)).toBe(highlightText);
      await unforced(active);
      expect(await border(avatars.and(page.locator('[data-active="false"]')).first())).toEqual({
        style: "solid",
        width: 1,
      });

      // Pressed chip.
      const chips = page.getByRole("group", { name: "Filter by status" });
      await chips.getByRole("button", { name: /Running/ }).click();
      expect(await bg(chips.getByRole("button", { pressed: true }))).toBe(highlight);
      await unforced(chips.getByRole("button", { pressed: true }));
      expect(await border(chips.getByRole("button", { pressed: false }).first())).toEqual({ style: "solid", width: 1 });

      // Primary and tonal buttons differ by more than a fill: primary is inverted, tonal outlined.
      const openLogs = panel.getByRole("button", { name: "Open logs" });
      expect(await bg(openLogs)).toBe(await sys(page, "ButtonText"));
      expect(await fg(openLogs)).toBe(await sys(page, "ButtonFace"));
      await unforced(openLogs);
      expect(await border(panel.getByRole("button", { name: "Restart" }))).toEqual({ style: "solid", width: 1 });

      // An icon given a role colour of its own follows its text too.
      const chip = page.getByRole("button", { name: /^prod-aks AKS/ });
      expect(await fg(chip.locator("svg.lucide-chevron-down"))).toBe(canvasText);

      // Fields keep their edge.
      expect(await border(page.getByPlaceholder("Filter pods…"))).toEqual({ style: "solid", width: 1 });

      // A focus ring on an item that opted out of the forcing would keep its
      // tinted primary: it takes a system colour instead.
      const ringOf = (el: Locator, pseudo: string | null = null) =>
        el.evaluate((n, p) => getComputedStyle(n, p).outlineColor, pseudo);
      await focusVisible(page, openLogs);
      expect(await ringOf(openLogs), "primary button").toBe(await sys(page, "ButtonText"));
      const pressed = chips.getByRole("button", { pressed: true });
      await focusVisible(page, pressed);
      expect(await ringOf(pressed), "pressed chip").toBe(canvasText);
      await focusVisible(page, row);
      expect(await ringOf(row, "::after"), "selected row").toBe(highlightText);

      // The "you are here" bar (#645) of the selected row, the current nav row and
      // the active log tab reads on Highlight: it takes HighlightText.
      expect((await here(row))?.colour, "selected row's bar").toBe(highlightText);
      expect((await here(nav))?.colour, "current nav row's bar").toBe(highlightText);
      await openLogs.click();
      const tab = page.locator('[data-log-tab][data-active="true"]');
      expect(await bg(tab)).toBe(highlight);
      expect((await here(tab))?.colour, "active log tab's bar").toBe(highlightText);
      // Each bar lies inside its Highlight fill, clear of the edge: against the canvas a
      // HighlightText bar would read as a notch cut out of the item.
      for (const [label, el] of [
        ["selected row", row],
        ["current nav row", nav],
        ["active log tab", tab],
      ] as const) {
        const b = (await here(el))!.box;
        const r = (await el.boundingBox())!;
        const inset = Math.min(b.left - r.x, b.top - r.y, r.x + r.width - b.right, r.y + r.height - b.bottom);
        expect(inset, `${label}: the bar inside its fill`).toBeGreaterThanOrEqual(1);
      }
    });

    test(`${theme} app on a ${scheme} system palette: Preferences, menus, palette and meters`, async ({ page }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme);
      const highlight = await sys(page, "Highlight");

      // Meters on All Clusters: the fill takes a system colour (the track's edge is
      // its own outline-strong border, there in every mode).
      const disc = page.getByRole("button", { name: "All Clusters" });
      await disc.click();
      expect(await bg(disc), "All Clusters, the page shown").toBe(highlight);
      expect((await here(disc))?.colour, "its bar").toBe(await sys(page, "HighlightText"));
      const meter = page.locator("[data-level]").first();
      await expect(meter).toBeVisible();
      expect(await bg(meter.getByTestId("meter-fill"))).toBe(await sys(page, "CanvasText"));

      // The highlighted menu item.
      await page.getByRole("button", { name: /^prod-aks AKS/ }).click();
      const item = page.getByRole("menuitem", { name: "Reconnect" });
      await item.hover();
      expect(await bg(item)).toBe(highlight);
      await page.keyboard.press("Escape");

      // The palette's highlighted row.
      await page.getByRole("button", { name: /Search & switch/ }).click();
      const selected = page.getByTestId("command-palette").locator("[data-selected]").first();
      await expect(selected).toBeVisible();
      expect(await bg(selected)).toBe(highlight);
      await page.keyboard.press("Escape");

      // Preferences: selected segment, switch on and off, a swatch, a disabled segment.
      await page.getByLabel("Preferences").click();
      const prefs = page.getByRole("dialog", { name: "Preferences" });
      const theme_ = prefs.getByRole("radiogroup", { name: "Theme" });
      expect(await bg(theme_.getByRole("radio", { checked: true }))).toBe(highlight);
      await unforced(theme_.getByRole("radio", { checked: true }));
      const tls = prefs.getByRole("switch", { name: "Skip TLS verification" });
      const hints = prefs.getByRole("switch", { name: "Show integration hints in panels" });
      for (const sw of [tls, hints]) {
        const on = (await sw.getAttribute("aria-checked")) === "true";
        const knob = sw.locator("[data-knob]");
        expect(await bg(knob)).toBe(await sys(page, on ? "HighlightText" : "ButtonText"));
        if (on) expect(await bg(sw)).toBe(highlight);
      }

      // Cluster colour swatches: the colour is the information, so each keeps its
      // own, names it in a tooltip and keeps an edge; the chosen one keeps its check.
      const swatches = prefs.getByRole("radiogroup", { name: "Color for prod-aks" }).getByRole("radio");
      await expect(swatches).toHaveCount(5);
      const fills = new Set<string>();
      for (const swatch of await swatches.all()) {
        await unforced(swatch);
        expect(await swatch.getAttribute("title")).toBe(await swatch.getAttribute("aria-label"));
        expect(await border(swatch)).toEqual({ style: "solid", width: 1 });
        fills.add(await bg(swatch));
      }
      expect(fills.size, "five different colours").toBe(5);
      expect(fills.has(highlight)).toBe(false);
      await expect(swatches.and(page.locator('[aria-checked="true"]')).locator("[data-swatch-mark]")).toHaveCount(1);
    });

    test(`${theme} app on a ${scheme} system palette: every button-like control and key has an edge`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await withPrometheus(page);
      await boot(page, theme);
      const system = [await sys(page, "CanvasText"), await sys(page, "ButtonText")];
      const edged = async (el: Locator, name: string) => {
        await expect(el, name).toBeVisible();
        expect(system, `${name} has a system-colour edge`).toContain(await systemEdge(el));
      };
      // Top bar: the scope chips, the search button and its key.
      await edged(page.getByRole("button", { name: /^prod-aks AKS/ }), "cluster chip");
      await edged(page.getByRole("button", { name: /^Namespace/ }), "namespace chip");
      const search = page.getByRole("button", { name: /Search & switch/ });
      await edged(search, "search button");
      await edged(search.locator("kbd"), "key");
      await edged(page.getByRole("button", { name: "Go to resource" }), "sidebar search");

      // Text and icon buttons of the panel, the log toolbar's chips and icons.
      const panel = await podsWithPanel(page);
      await edged(panel.getByRole("button", { name: "Delete" }), "text button");
      await edged(panel.getByRole("button", { name: "Close" }), "icon button");
      await panel.getByRole("button", { name: "Open logs" }).click();
      const logs = page.getByLabel("Pod logs panel");
      await edged(logs.getByRole("button", { name: /^worker/ }), "container chip");
      await edged(logs.getByTitle(/Following/), "follow chip");
      await edged(logs.getByRole("button", { name: "More log options" }), "toolbar icon");

      // Preferences: the integration buttons.
      await page.getByLabel("Preferences").click();
      const prefs = page.getByRole("dialog", { name: "Preferences" });
      for (const name of ["Detect", "Test connection"]) {
        await edged(prefs.getByRole("button", { name, exact: true }).first(), name);
      }
      await edged(prefs.getByRole("button", { name: "Close" }), "dialog close");
      await page.keyboard.press("Escape");

      // The palette's field: the palette is its edge, the field draws no box of its own.
      await page.getByRole("button", { name: /Search & switch/ }).click();
      const input = page.getByTestId("command-palette").getByRole("combobox");
      expect((await border(input)).width).toBe(0);
    });

    test(`${theme} app on a ${scheme} system palette: a Secret's key rows keep their block, buttons and words (#661)`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme, [], { secrets: SECRETS });
      const { block, hide, reveal, copy, base64, env } = await secretKeyRows(page);
      const canvasText = await sys(page, "CanvasText");
      // The sunken fill is gone: the block keeps an edge, each button its own.
      expect((await edge(block)).style).toBe("solid");
      for (const [name, button] of [
        ["Hide", hide],
        ["Reveal", reveal],
        ["Copy", copy],
        ["Copy base64", base64],
        [".env", env],
      ] as const) {
        // At rest: the button just pressed keeps the focus and the pointer.
        await page.mouse.move(0, 0);
        await button.evaluate((n) => (n as HTMLElement).blur());
        expect([canvasText, await sys(page, "ButtonText")], `${name} has a system-colour edge`).toContain(
          await systemEdge(button),
        );
      }
      // The shown value and the words of the other rows take the system's text colour.
      const value = block.locator('[data-key-row="DB_PASSWORD"] [data-key-shown]');
      expect(await fg(value)).toBe(canvasText);
      expect(await fg(block.locator('[data-key-row="ca.crt"]').getByText("binary"))).toBe(canvasText);
    });

    test(`${theme} app on a ${scheme} system palette: a ConfigMap's key rows keep their block, buttons and words (#668)`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme, [], { configmaps: CONFIGMAPS });
      const { block, hide, show, copy, base64 } = await configMapKeyRows(page);
      const canvasText = await sys(page, "CanvasText");
      expect((await edge(block)).style).toBe("solid");
      for (const [name, button] of [
        ["Hide", hide],
        ["Show", show],
        ["Copy", copy],
        ["Copy base64", base64],
      ] as const) {
        await page.mouse.move(0, 0);
        await button.evaluate((n) => (n as HTMLElement).blur());
        expect([canvasText, await sys(page, "ButtonText")], `${name} has a system-colour edge`).toContain(
          await systemEdge(button),
        );
      }
      const value = block.locator('[data-key-row="application.yaml"] [data-key-shown]');
      expect(await fg(value)).toBe(canvasText);
      expect(await fg(block.locator('[data-key-row="logo.png"]').getByText("binary"))).toBe(canvasText);
    });

    test(`${theme} app on a ${scheme} system palette: the "Not shown" line keeps its glyph, words and controls (#704)`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      const { line, more, retry, names } = await notShownLine(page, theme);
      const canvasText = await sys(page, "CanvasText");
      expect(await fg(line.locator("p").first())).toBe(canvasText);
      const glyph = line.locator('[data-glyph="warn"]').first();
      await expect(glyph).toBeVisible();
      expect(await glyph.evaluate((n) => getComputedStyle(n).fill)).toBe(canvasText);
      await page.mouse.move(0, 0);
      for (const [name, button] of [
        ["more", more],
        ["Retry", retry],
      ] as const) {
        await button.evaluate((n) => (n as HTMLElement).blur());
        expect([canvasText, await sys(page, "ButtonText")], `${name} has a system-colour edge`).toContain(await systemEdge(button));
      }
      expect((await edge(names)).style).toBe("solid");
    });

    test(`${theme} app on a ${scheme} system palette: the .env warning keeps its edge, glyph and words (#661)`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme, [], { secrets: SECRETS });
      await secretKeyRows(page);
      const { warning } = await envDialog(page);
      const canvasText = await sys(page, "CanvasText");
      // The warning container's fill is gone: an edge, the triangle and the words stay.
      expect((await edge(warning)).style).toBe("solid");
      expect(await fg(warning)).toBe(canvasText);
      const glyph = warning.locator('[data-glyph="warn"]');
      await expect(glyph).toBeVisible();
      expect(await glyph.evaluate((n) => getComputedStyle(n).fill)).toBe(canvasText);
    });

    test(`${theme} app on a ${scheme} system palette: list and nav rows show hover`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme);
      await podsWithPanel(page);
      const highlight = await sys(page, "Highlight");
      const row = page.locator(".list-row").filter({ hasText: "worker-0" });
      await row.hover();
      // Above the cells, where the sticky name cell cannot cover it.
      expect(await systemEdge(row, "::after"), "list row").toBe(highlight);
      const nav = page.getByRole("complementary").locator("[data-nav]").filter({ hasText: "Deployments" }).first();
      await nav.hover();
      expect(await systemEdge(nav), "nav row").toBe(highlight);
      const section = page.getByRole("complementary").locator("[data-section-toggle]").filter({ hasText: "Workloads" });
      await section.hover();
      expect(await systemEdge(section), "section row").toBe(highlight);
      await page.mouse.move(0, 0);
      expect(await systemEdge(nav), "nav row at rest").toBe("none");
    });

    test(`${theme} app on a ${scheme} system palette: chart lines are the text colour, told apart by their dash`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await withPrometheus(page);
      await boot(page, theme);
      const canvasText = await sys(page, "CanvasText");
      const stroke = (el: Locator) =>
        el.evaluate((n) => ({ colour: getComputedStyle(n).stroke, dash: getComputedStyle(n).strokeDasharray }));

      // The list's sparkline.
      await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
      const spark = page.getByRole("img", { name: "CPU, last hour" }).first();
      await expect(spark).toBeVisible();
      expect((await stroke(spark.locator("path"))).colour, "sparkline").toBe(canvasText);

      const panel = await podsWithPanel(page);
      const section = panel.getByTestId("metrics-section");
      await section.scrollIntoViewIfNeeded();
      const charts = section.getByTestId("metrics-chart");
      await expect(charts).toHaveCount(4);
      // CPU: one series (a container) and two references; Network: two series (rx, tx).
      for (const [index, seriesCount] of [
        [0, 1],
        [3, 2],
      ]) {
        const chart = charts.nth(index);
        const lines = chart.locator("svg[role=img] path");
        const keys = chart.locator("svg[aria-hidden] line");
        const n = await lines.count();
        expect(await keys.count()).toBe(n);
        const looks: { colour: string; dash: string }[] = [];
        for (let i = 0; i < n; i++) {
          const line = await stroke(lines.nth(i));
          expect(line.colour, `line ${i}`).toBe(canvasText);
          // The legend key is drawn as its line.
          expect(await stroke(keys.nth(i)), `key ${i}`).toEqual(line);
          looks.push(line);
        }
        // Series (CPU: one per container; Network: rx and tx) each have their own dash;
        // the request and limit references share one no series has.
        const series = looks.slice(0, seriesCount).map((l) => l.dash);
        const refs = looks.slice(series.length).map((l) => l.dash);
        expect(new Set(series).size).toBe(series.length);
        for (const ref of refs) expect(series).not.toContain(ref);
        // The baseline guide too.
        expect((await stroke(chart.locator("[data-chart-guide]").first())).colour, "guide").toBe(canvasText);
      }
    });

    test(`${theme} app on a ${scheme} system palette: cards keep an edge`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme);
      await eachCard(page, async (name, el) => {
        expect((await edge(el)).style, name).toBe("solid");
      });
    });
  }
});

/** Every element of the page that animates or has a transition, by a short description. */
async function moving(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    // A transition runs only for a property it names and with a duration above zero.
    const list = (v: string) => v.split(",").map((x) => x.trim());
    const busy = (s: CSSStyleDeclaration) => {
      const props = list(s.transitionProperty);
      const times = list(s.transitionDuration).map(parseFloat);
      const transition = props.some((p, i) => p !== "none" && times[i % times.length] > 0);
      return transition || list(s.animationName).some((n) => n !== "none");
    };
    const out: string[] = [];
    for (const el of document.querySelectorAll("*")) {
      for (const pseudo of [null, "::before", "::after"]) {
        const s = getComputedStyle(el, pseudo);
        if (busy(s)) out.push(`${el.tagName.toLowerCase()}${pseudo ?? ""}.${String(el.getAttribute("class")).slice(0, 60)}`);
      }
    }
    return out;
  });
}

test.describe("reduced motion (prefers-reduced-motion: reduce)", () => {
  test("nothing moves: placeholders, overlays, panel, toasts, spinners, chevrons and the tint", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await boot(page);
    expect(await moving(page), "overview").toEqual([]);

    // Placeholder rows while a list loads: still, not pulsing.
    await page.evaluate(() => ((window as unknown as HangWindow).__hang = ["list_pods"]));
    await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
    await page.getByRole("button", { name: /^Namespace/ }).click();
    await page.getByRole("menuitemradio", { name: /kube-system/ }).click();
    await expect(page.locator("[data-placeholder]").first()).toBeVisible();
    expect(await moving(page), "loading list").toEqual([]);

    // A section opened in the sidebar (its chevron turns), the cluster menu and a toast.
    await page.getByRole("complementary").getByRole("button", { name: /Workloads/ }).click();
    await page.getByRole("button", { name: /^prod-aks AKS/ }).click();
    await page.getByRole("menuitem", { name: "Copy server address" }).click();
    await expect(page.getByRole("status").locator("[data-tone]").first()).toBeVisible();
    expect(await moving(page), "menu and toast").toEqual([]);

    await page.getByRole("button", { name: /Search & switch/ }).click();
    await expect(page.getByTestId("command-palette")).toBeVisible();
    expect(await moving(page), "palette").toEqual([]);
    await page.keyboard.press("Escape");

    await page.getByLabel("Preferences").click();
    await expect(page.getByRole("dialog", { name: "Preferences" })).toBeVisible();
    expect(await moving(page), "preferences").toEqual([]);
  });

  test("the detail panel, the log panel and a cluster switch do not move", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.addInitScript(tauriMockScript());
    await page.addInitScript(() => window.localStorage.setItem("cubelite.onboardingSeen", "true"));
    await page.goto("/");
    await podsWithPanel(page);
    await page.getByRole("button", { name: "Open logs" }).click();
    await expect(page.getByLabel("Pod logs panel")).toBeVisible();
    expect(await moving(page), "panel overlaid, log panel open").toEqual([]);
    await page.getByRole("list", { name: "Contexts" }).getByRole("button", { name: /^staging,/ }).click();
    expect(await moving(page), "cluster switch").toEqual([]);
  });

  test("a spinner stops and keeps its word", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await withPrometheus(page);
    await boot(page, "dark", ["apply_resource_yaml", "prometheus_metrics", "delete_pod"]);
    const panel = await podsWithPanel(page);

    // First load: a still circle by the heading, and the words once, in the section's body.
    const section = panel.getByTestId("metrics-section");
    await section.scrollIntoViewIfNeeded();
    await expect(section.locator('[data-loading][data-active="true"]')).toBeVisible();
    expect(await shownText(section, /loading metrics/i)).toEqual(["loading metrics…"]);

    // A pending button with an icon fades its label as one without: the still
    // circle in place of the icon is not enough on its own.
    const restart = panel.getByRole("button", { name: "Restart" });
    await restart.click();
    await expect(restart).toHaveAttribute("aria-busy", "true");
    expect(Number(await restart.getByText("Restart").evaluate((el) => getComputedStyle(el).opacity))).toBe(0.45);

    // A pending button with no icon of its own keeps its label in view.
    await panel.getByRole("button", { name: "YAML" }).click();
    const yaml = page.getByRole("dialog", { name: "api-0.yaml" });
    await yaml.getByRole("button", { name: "Edit" }).click();
    const apply = yaml.getByRole("button", { name: "Apply" });
    await apply.click();
    await expect(apply).toHaveAttribute("aria-busy", "true");
    const label = apply.getByText("Apply");
    expect(Number(await label.evaluate((el) => getComputedStyle(el).opacity))).toBe(0.45);
    expect(await moving(page), "pending").toEqual([]);
  });

  // A reload keeps the charts on screen: the header above them must not move
  // while it runs (#632 review), whatever the motion preference.
  for (const motion of ["reduce", "no-preference"] as const) {
    for (const subject of ["pod", "node"] as const) {
      test(`${motion}: the ${subject} Metrics header holds still while a range reloads`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: motion });
        await withPrometheus(page);
        await boot(page);
        let section: Locator;
        if (subject === "pod") {
          section = (await podsWithPanel(page)).getByTestId("metrics-section");
        } else {
          await page.getByRole("complementary").getByText("Nodes", { exact: true }).click();
          await page.getByText("node-1", { exact: true }).click();
          section = page.getByRole("dialog", { name: "node-1" }).getByTestId("node-metrics-section");
        }
        await section.scrollIntoViewIfNeeded();
        const chart = section.getByTestId("metrics-chart").first();
        await expect(chart).toBeVisible();
        const range = section.getByRole("radiogroup", { name: "Metrics range" });
        // The range control's top, right edge and height (its width follows the
        // bold selected segment), and the first chart's whole box.
        const boxes = async () => {
          const r = (await range.boundingBox())!;
          return { range: { top: r.y, right: Math.round(r.x + r.width), height: r.height }, chart: await chart.boundingBox() };
        };
        const before = await boxes();

        await page.evaluate(() => ((window as unknown as HangWindow).__hang = ["prometheus_metrics", "prometheus_node_metrics"]));
        await range.getByRole("radio", { name: "6h" }).click();
        const busy = section.locator('[data-loading][data-active="true"]');
        await expect(busy).toBeVisible();
        const reloading = await boxes();
        // Told by more than a still circle, once: the words with reduced motion.
        expect(await shownText(section, /loading metrics/i)).toEqual(motion === "reduce" ? ["Loading metrics"] : []);

        // The rows do not move when the reload starts...
        expect(reloading.range.top, "top while reloading").toBe(before.range.top);
        expect(reloading.range.height, "height while reloading").toBe(before.range.height);
        expect(reloading.chart, "chart while reloading").toEqual(before.chart);

        // ...and nothing moves when it ends. The right edge is compared with the
        // same segment selected on both sides: the bold segment changes the
        // control's width, and where a row is tight that shifts the edge by a
        // fraction of a pixel, which has nothing to do with loading.
        await page.evaluate(() => ((window as unknown as HangWindow).__hang = []));
        await expect(busy).toHaveCount(0);
        expect(await boxes(), "after the reload").toEqual(reloading);
      });
    }
  }

  test("with motion allowed, the spinner turns and the label gives way to it", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await boot(page, "dark", ["apply_resource_yaml"]);
    const panel = await podsWithPanel(page);
    await panel.getByRole("button", { name: "YAML" }).click();
    const yaml = page.getByRole("dialog", { name: "api-0.yaml" });
    await yaml.getByRole("button", { name: "Edit" }).click();
    const apply = yaml.getByRole("button", { name: "Apply" });
    await apply.click();
    await expect(apply).toHaveAttribute("aria-busy", "true");
    expect(await apply.getByText("Apply").evaluate((el) => getComputedStyle(el).opacity)).toBe("0");
    expect(await apply.locator("svg").evaluate((el) => getComputedStyle(el).animationName)).toBe("spin");
  });
});

/** WCAG contrast of two CSS colours as the browser paints them (oklch, color-mix…). */
async function contrast(page: Page, a: string, b: string): Promise<number> {
  return page.evaluate(
    ([x, y]) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      const lum = (c: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, bl] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) =>
          v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
        );
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      };
      const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p);
      return (hi + 0.05) / (lo + 0.05);
    },
    [a, b] as const,
  );
}

/** The colour of an element's inset ring (an inset box-shadow with a spread, no blur). */
const ring = (el: Locator) =>
  el.evaluate((n) => {
    const shadows = getComputedStyle(n).boxShadow.split(/,(?![^(]*\))/);
    const drawn = shadows.find((sh) => /inset/.test(sh) && /\s0px\s0px\s0px\s[1-9][\d.]*px/.test(sh));
    return drawn?.match(/^\s*(\w+\([^)]*\)|#\w+|\w+)/)?.[1] ?? "transparent";
  });
/**
 * The "you are here" bar (#645) drawn by `el` or an element inside it, as a
 * ::before or ::after with a fill: its colour, its thin side and its box in the
 * viewport; null when there is none.
 */
const here = (el: Locator) =>
  el.evaluate((root) => {
    for (const n of [root, ...root.querySelectorAll("*")]) {
      for (const pseudo of ["::before", "::after"]) {
        const s = getComputedStyle(n, pseudo);
        if (s.content === "none" || s.content === "normal" || s.display === "none") continue;
        if (s.backgroundColor === "rgba(0, 0, 0, 0)" || s.backgroundColor === "transparent") continue;
        const [w, h] = [parseFloat(s.width), parseFloat(s.height)];
        if (!(Math.min(w, h) > 0 && Math.min(w, h) <= 4 && Math.max(w, h) >= 8)) continue;
        const r = n.getBoundingClientRect();
        const top = r.top + n.clientTop + parseFloat(s.top);
        const left = r.left + n.clientLeft + parseFloat(s.left);
        return {
          colour: s.backgroundColor,
          size: Math.min(w, h),
          box: { top, left, bottom: top + h, right: left + w },
        };
      }
    }
    return null;
  });

type Box = { top: number; left: number; bottom: number; right: number };
/** The gap between two boxes, in px: negative when they overlap. */
const apart = (a: Box, b: Box) => Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom);

/** The colour of an element's top border; transparent when it has none. */
const borderColour = (el: Locator) =>
  el.evaluate((n) => {
    const s = getComputedStyle(n);
    return parseFloat(s.borderTopWidth) >= 1 && s.borderTopStyle !== "none" ? s.borderTopColor : "transparent";
  });

test.describe("non-text contrast (WCAG 1.4.11) of the controls the token matrix cannot see", () => {
  for (const theme of THEMES) {
    test(`${theme}: a pressed chip's ring and a meter track's edge reach 3:1`, async ({ page }) => {
      await boot(page, theme);
      const panel = await podsWithPanel(page);
      const card = await bg(page.locator("main"));
      const chips = page.getByRole("group", { name: "Filter by status" });
      for (const name of [/Running/, /Pending/]) {
        const chip = chips.getByRole("button", { name });
        await chip.click();
        await expect(chip).toHaveAttribute("aria-pressed", "true");
        const edge = await ring(chip);
        expect(edge, `${name} has a ring`).not.toBe("transparent");
        expect(await contrast(page, edge, await bg(chip)), `${name} ring on its fill`).toBeGreaterThanOrEqual(3);
        expect(await contrast(page, edge, card), `${name} ring on the card`).toBeGreaterThanOrEqual(3);
        await chip.click();
      }

      // A meter track on the panel's card (no metrics: an empty track) and on a dashboard card.
      const track = panel.locator("[data-meter-track]").first();
      const panelCard = await bg(track.locator("xpath=ancestor::*[contains(@class,'card')][1]"));
      expect(await borderColour(track)).not.toBe("transparent");
      expect(await contrast(page, await borderColour(track), panelCard)).toBeGreaterThanOrEqual(3);
      await page.getByRole("button", { name: "All Clusters" }).click();
      const dashTrack = page.locator("[data-meter-track]").first();
      await expect(dashTrack).toBeVisible();
      const dashCard = await bg(dashTrack.locator("xpath=ancestor::*[contains(@class,'card')][1]"));
      expect(await borderColour(dashTrack)).not.toBe("transparent");
      expect(await contrast(page, await borderColour(dashTrack), dashCard)).toBeGreaterThanOrEqual(3);
    });

    test(`${theme}: the Reveal, Hide, Copy and .env buttons of a Secret have a 3:1 edge on their ground (#661)`, async ({
      page,
    }) => {
      await boot(page, theme, [], { secrets: SECRETS });
      const { hide, reveal, copy, base64, env } = await secretKeyRows(page);
      for (const [name, button] of [
        ["Hide", hide],
        ["Reveal", reveal],
        ["Copy", copy],
        ["Copy base64", base64],
        [".env", env],
      ] as const) {
        // The sunken block for a key's buttons, the list's card for .env.
        const under = await ground(button.locator("xpath=.."));
        const edgeColour = await borderColour(button);
        expect(edgeColour, `${name} has an edge`).not.toBe("transparent");
        expect(await contrast(page, edgeColour, under), `${name} edge on its ground`).toBeGreaterThanOrEqual(3);
        // Its label reads there too.
        expect(await contrast(page, await fg(button), under), `${name} label`).toBeGreaterThanOrEqual(4.5);
      }
    });

    test(`${theme}: the Show, Hide and Copy buttons of a ConfigMap have a 3:1 edge on their ground (#668)`, async ({
      page,
    }) => {
      await boot(page, theme, [], { configmaps: CONFIGMAPS });
      const { hide, show, copy, base64 } = await configMapKeyRows(page);
      for (const [name, button] of [
        ["Hide", hide],
        ["Show", show],
        ["Copy", copy],
        ["Copy base64", base64],
      ] as const) {
        const under = await ground(button.locator("xpath=.."));
        const edgeColour = await borderColour(button);
        expect(edgeColour, `${name} has an edge`).not.toBe("transparent");
        expect(await contrast(page, edgeColour, under), `${name} edge on its ground`).toBeGreaterThanOrEqual(3);
        expect(await contrast(page, await fg(button), under), `${name} label`).toBeGreaterThanOrEqual(4.5);
      }
    });

    test(`${theme}: a pressed log toolbar toggle has a ring, not a fill alone`, async ({ page }) => {
      await boot(page, theme);
      await podsWithPanel(page);
      await page.getByRole("button", { name: "Open logs" }).click();
      const logs = page.getByLabel("Pod logs panel");
      await expect(logs).toBeVisible();
      const ground = await bg(logs.getByTestId("log-toolbar").locator("xpath=ancestor::*[contains(@class,'card')][1]"));
      await logs.getByPlaceholder(/^Search/).fill("GET");
      // The worker container has restarts: the previous-instance toggle shows.
      for (const toggle of [logs.getByTitle("Previous instance"), logs.getByTitle("Show only matching lines")]) {
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "true");
        const edge = await ring(toggle);
        expect(edge, "pressed has a ring").not.toBe("transparent");
        expect(await contrast(page, edge, await bg(toggle)), "ring on its fill").toBeGreaterThanOrEqual(3);
        expect(await contrast(page, edge, ground), "ring on the toolbar").toBeGreaterThanOrEqual(3);
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-pressed", "false");
        expect(await ring(toggle), "resting has no ring").toBe("transparent");
      }
    });

    // #769: the same bar for the dashboard's disc on the rail and for the profile
    // whose pins Preferences shows. It lies inside their round ends.
    test(`${theme}: the All Clusters disc and the selected profile carry the bar too, and nothing moves`, async ({ page }) => {
      await boot(page, theme);
      const check = async (el: Locator, under: Locator, name: string) => {
        const before = (await el.boundingBox())!;
        expect(await here(el), `${name} before`).toBeNull();
        await el.click();
        await page.mouse.move(0, 0);
        expect(await el.boundingBox(), `${name}: box`).toEqual(before);
        const bar = (await here(el))!;
        expect(bar, `${name} has a bar`).not.toBeNull();
        expect(bar.size).toBe(3);
        expect(await contrast(page, bar.colour, await bg(el)), `${name}: bar on its fill`).toBeGreaterThanOrEqual(3);
        expect(await contrast(page, bar.colour, await ground(under)), `${name}: bar on the ground`).toBeGreaterThanOrEqual(3);
        const r = before.height / 2;
        const corner = Math.hypot(before.x + r - bar.box.left, bar.box.bottom - (before.y + r));
        expect(corner, `${name}: the bar inside its fill`).toBeLessThanOrEqual(r - 0.5);
      };
      const rail = page.getByRole("navigation", { name: "Clusters" });
      const disc = rail.getByRole("button", { name: "All Clusters" });
      for (const density of ["comfortable", "compact"]) {
        // Any page of a cluster: the dashboard is not the one shown.
        await rail.getByRole("button", { name: /^prod-aks/ }).click();
        await page.evaluate((d) => (document.documentElement.dataset.density = d), density);
        await check(disc, rail, `disc, ${density}`);
        await expect(disc).toHaveAttribute("aria-current", "page");
      }

      await page.getByLabel("Preferences").click();
      const prefs = page.getByRole("dialog", { name: "Preferences" });
      await prefs.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));
      const id = await prefs.locator('[data-profile][aria-pressed="false"]').first().getAttribute("data-profile");
      const profile = prefs.locator(`button[data-profile="${id}"]`);
      await profile.scrollIntoViewIfNeeded();
      await check(profile, prefs, "profile");
      await expect(profile).toHaveAttribute("aria-pressed", "true");
    });

    // #645: where you are is a 3 px primary bar, not the fill alone (1.2–2.2:1 from the ground).
    test(`${theme}: the selected row, the current sidebar row and the active log tab carry a primary bar, and nothing moves`, async ({
      page,
    }) => {
      await boot(page, theme);
      const aside = page.getByRole("complementary");
      const pods = aside.locator("[data-nav]").filter({ hasText: /^Pods/ }).first();
      const podsLabel = pods.getByText("Pods", { exact: true });
      const [podsBefore, podsLabelBefore] = [await pods.boundingBox(), await podsLabel.boundingBox()];
      expect(await here(pods), "Pods before it is current").toBeNull();
      await aside.getByText("Pods", { exact: true }).click();
      await expect(pods).toHaveAttribute("data-active", "true");

      // The selected row: same place and height, and its name in the same place, as
      // before it was selected (the panel it opens narrows the card, not the row's height).
      const row = (name: string) => page.locator("main .list-row").filter({ has: page.getByText(name, { exact: true }) });
      const api = row("api-0");
      const name = api.getByText("api-0", { exact: true });
      const place = async (l: Locator) => {
        const b = (await l.boundingBox())!;
        return { x: b.x, y: b.y, height: b.height };
      };
      const [rowBefore, nameBefore] = [await place(api), await place(name)];
      expect(await here(api), "api-0 before it is selected").toBeNull();
      await api.click();
      await expect(page.getByRole("dialog", { name: "api-0" })).toBeVisible();
      await expect(api).toHaveAttribute("data-selected", "true");
      expect(await place(api), "selected row box").toEqual(rowBefore);
      expect(await place(name), "selected row name").toEqual(nameBefore);
      expect(await here(row("worker-0")), "an unselected row").toBeNull();
      const card = await bg(page.locator("main"));
      const rowBar = await here(api);
      expect(rowBar, "selected row has a bar").not.toBeNull();
      expect(rowBar!.size).toBe(3);
      expect(await contrast(page, rowBar!.colour, await bg(api)), "row bar on its fill").toBeGreaterThanOrEqual(3);
      expect(await contrast(page, rowBar!.colour, card), "row bar on the card").toBeGreaterThanOrEqual(3);
      // Hovered and focused, it stays; the ring is drawn as well.
      await api.hover();
      expect(await here(api), "hovered selected row").not.toBeNull();
      await focusVisible(page, api);
      expect(await here(api), "focused selected row").not.toBeNull();
      expect(await api.evaluate((n) => getComputedStyle(n, "::after").outlineStyle)).toBe("solid");
      // Compact: the row keeps the height of the others and the bar stays inside it.
      await page.evaluate(() => (document.documentElement.dataset.density = "compact"));
      const [sel, other] = [(await api.boundingBox())!, (await row("worker-0").boundingBox())!];
      expect(sel.height).toBe(other.height);
      const compactBar = await here(api);
      expect(compactBar).not.toBeNull();
      expect(compactBar!.box.top).toBeGreaterThanOrEqual(sel.y);
      expect(compactBar!.box.bottom).toBeLessThanOrEqual(sel.y + sel.height);
      await page.evaluate(() => (document.documentElement.dataset.density = "comfortable"));

      // The current sidebar row.
      expect(await pods.boundingBox(), "current sidebar row box").toEqual(podsBefore);
      expect(await podsLabel.boundingBox(), "current sidebar row label").toEqual(podsLabelBefore);
      const navBar = await here(pods);
      expect(navBar, "current sidebar row has a bar").not.toBeNull();
      expect(navBar!.size).toBe(3);
      expect(await contrast(page, navBar!.colour, await bg(pods)), "sidebar bar on its fill").toBeGreaterThanOrEqual(3);
      expect(await contrast(page, navBar!.colour, await ground(aside)), "sidebar bar on the sidebar").toBeGreaterThanOrEqual(3);
      expect(await here(aside.locator('[data-nav][data-active="false"]').first()), "another sidebar row").toBeNull();

      // The active log tab: two sessions, the same tab active and not.
      await page.getByRole("button", { name: "Open logs" }).click();
      await row("worker-0").click();
      await expect(page.getByRole("dialog", { name: "worker-0" })).toBeVisible();
      await page.getByRole("button", { name: "Open logs" }).click();
      const tabs = page.getByTestId("log-tabs");
      const apiTab = tabs.locator("[data-log-tab]").filter({ hasText: "api-0" });
      await expect(tabs.locator("[data-log-tab]")).toHaveCount(2);
      await expect(apiTab).toHaveAttribute("data-active", "false");
      const tabLabel = apiTab.getByText("api-0", { exact: true });
      const [tabBefore, tabLabelBefore] = [await apiTab.boundingBox(), await tabLabel.boundingBox()];
      expect(await here(apiTab), "an inactive tab").toBeNull();
      const tabButton = apiTab.getByRole("button", { name: /api-0/ }).first();
      await tabButton.click();
      await expect(apiTab).toHaveAttribute("data-active", "true");
      expect(await apiTab.boundingBox(), "active tab box").toEqual(tabBefore);
      expect(await tabLabel.boundingBox(), "active tab label").toEqual(tabLabelBefore);
      // In both densities the tab's focus ring and its close button keep clear of the
      // bar: at least 1 px of the fill between ring and bar, no overlap with the button.
      for (const density of ["comfortable", "compact"]) {
        await page.evaluate((d) => (document.documentElement.dataset.density = d), density);
        await focusVisible(page, tabButton);
        const bar = (await here(apiTab))!.box;
        const ringBox = await tabButton.evaluate((n) => {
          const s = getComputedStyle(n);
          const grow = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset);
          const r = n.getBoundingClientRect();
          return { top: r.top - grow, left: r.left - grow, bottom: r.bottom + grow, right: r.right + grow };
        });
        const closeBox = await apiTab.getByRole("button", { name: "Close api-0 logs" }).evaluate((n) => {
          const r = n.getBoundingClientRect();
          return { top: r.top, left: r.left, bottom: r.bottom, right: r.right };
        });
        expect(apart(ringBox, bar), `${density}: fill between the focus ring and the bar`).toBeGreaterThanOrEqual(1);
        expect(apart(closeBox, bar), `${density}: the close button clear of the bar`).toBeGreaterThanOrEqual(0);
      }
      await page.evaluate(() => (document.documentElement.dataset.density = "comfortable"));
      const tabBar = await here(apiTab);
      expect(tabBar, "active tab has a bar").not.toBeNull();
      expect(tabBar!.size).toBe(3);
      expect(await contrast(page, tabBar!.colour, await bg(apiTab)), "tab bar on its fill").toBeGreaterThanOrEqual(3);
      expect(await contrast(page, tabBar!.colour, await ground(tabs)), "tab bar on the strip").toBeGreaterThanOrEqual(3);
    });

    // #645: in a namespace group the name keeps its indent in the row's first cell,
    // which draws the bar: the same selected and not, in a resource list and a generic kind.
    test(`${theme}: grouped by namespace, a selected row keeps its name's indent and has its bar`, async ({ page }) => {
      await page.addInitScript(() => window.localStorage.setItem("cubelite.lists.groupByNamespace", "true"));
      await boot(page, theme);
      const aside = page.getByRole("complementary");
      const check = async (label: string, name: string, open: () => Promise<void>) => {
        await open();
        const row = page.locator("main .list-row").filter({ has: page.getByText(name, { exact: true }) });
        const text = row.getByText(name, { exact: true });
        const offset = async () => (await text.boundingBox())!.x - (await row.boundingBox())!.x;
        // The row's 12 px padding and the group's 18 px indent.
        expect(await offset(), `${label}: indent of a name in a group`).toBeCloseTo(30, 0);
        const before = { offset: await offset(), y: (await text.boundingBox())!.y };
        await row.click();
        await expect(row).toHaveAttribute("data-selected", "true");
        expect({ offset: await offset(), y: (await text.boundingBox())!.y }, `${label}: name selected`).toEqual(before);
        const bar = await here(row);
        expect(bar, `${label}: bar`).not.toBeNull();
        expect(bar!.box.right, `${label}: bar clear of the name`).toBeLessThan((await text.boundingBox())!.x);
        await page.keyboard.press("Escape");
      };
      await check("Pods", "api-0", async () => {
        await aside.getByText("Pods", { exact: true }).click();
        await expect(page.getByRole("main").getByText("api-0", { exact: true })).toBeVisible();
      });
      await check("DaemonSets", "fluent-bit", async () => {
        await aside.getByRole("button", { name: /^Workloads/ }).click();
        await aside.getByText("DaemonSets", { exact: true }).click();
        await expect(page.getByRole("heading", { level: 1, name: "DaemonSets" })).toBeVisible();
      });
    });

    // By the computed style, one of each kind; every select as painted is in native-controls.spec.ts.
    test(`${theme}: toolbar text fields and selects have a 3:1 edge`, async ({ page }) => {
      await boot(page, theme);
      const fields: Locator[] = [];
      const check = async (el: Locator, name: string) => {
        await expect(el, name).toBeVisible();
        // What the field sits on: its nearest ancestor with a fill of its own.
        const ground = await el.evaluate((n) => {
          for (let a = n.parentElement; a; a = a.parentElement) {
            const c = getComputedStyle(a).backgroundColor;
            if (c !== "rgba(0, 0, 0, 0)" && c !== "transparent") return c;
          }
          return getComputedStyle(document.body).backgroundColor;
        });
        const edge = (await borderColour(el)) !== "transparent" ? await borderColour(el) : await ring(el);
        expect(edge, `${name} has an edge`).not.toBe("transparent");
        expect(await contrast(page, edge, ground), `${name} edge on its card`).toBeGreaterThanOrEqual(3);
        fields.push(el);
      };
      const panel = await podsWithPanel(page);
      await check(page.getByPlaceholder("Filter pods…"), "list filter");
      await panel.getByRole("button", { name: "Open logs" }).click();
      const logs = page.getByLabel("Pod logs panel");
      await check(logs.getByPlaceholder(/^Search/), "log search");
      await check(logs.getByRole("combobox", { name: "Tail lines" }), "tail select");
      await page.getByRole("complementary").getByText("Logs", { exact: true }).click();
      const view = page.getByTestId("log-toolbar").first();
      await check(view.getByRole("combobox", { name: "Workload" }), "workload select");
      await check(view.getByRole("textbox", { name: "Label selector" }), "label selector");
      await check(view.getByRole("textbox", { name: "Filter lines" }), "line filter");
      // The sidebar's custom resource filter, on the window.
      await page.getByRole("complementary").getByRole("button", { name: /Custom Resources/ }).click();
      await check(page.getByRole("textbox", { name: "Filter custom resources" }), "custom resource filter");
      expect(fields).toHaveLength(7);
    });
  }
});

/**
 * The ancestor that cuts the focused element's ring, or "" when the ring is
 * whole: the ring's box (the element grown by its outline width and offset; an
 * inset ring on ::after grows nothing) must lie inside the visible box of every
 * ancestor that clips (a scroller, an overflow-hidden box).
 */
async function activeRingCut(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return "";
    const own = getComputedStyle(el);
    const drawn = own.outlineStyle !== "none" ? own : getComputedStyle(el, "::after");
    const grow = Math.max(0, parseFloat(drawn.outlineWidth) + parseFloat(drawn.outlineOffset));
    const b = el.getBoundingClientRect();
    const box = { left: b.left - grow, top: b.top - grow, right: b.right + grow, bottom: b.bottom + grow };
    // A fixed box (a dialog) escapes the overflow of everything above it.
    for (
      let a = getComputedStyle(el).position === "fixed" ? null : el.parentElement;
      a && a !== document.body;
      a = getComputedStyle(a).position === "fixed" ? null : a.parentElement
    ) {
      const cs = getComputedStyle(a);
      const clipX = cs.overflowX !== "visible";
      const clipY = cs.overflowY !== "visible";
      if (!clipX && !clipY) continue;
      const ab = a.getBoundingClientRect();
      const left = ab.left + a.clientLeft;
      const top = ab.top + a.clientTop;
      const outX = clipX && (box.left < left - 0.5 || box.right > left + a.clientWidth + 0.5);
      const outY = clipY && (box.top < top - 0.5 || box.bottom > top + a.clientHeight + 0.5);
      if (outX || outY) return `${a.tagName.toLowerCase()}.${String(a.getAttribute("class")).slice(0, 50)}`;
    }
    return "";
  });
}

/**
 * Presses Tab up to `max` times, or until the focus comes back to an element it
 * has already visited, and returns how many elements inside `scope` took the
 * focus, those that showed no visible ring (a solid outline of 2 px or more, on
 * the element or, for a list row, on its ::after, drawn above the sticky cell),
 * and those whose ring a scroller or another clipping ancestor cut
 * (`activeRingCut`).
 */
async function tabWalk(
  page: Page,
  scope: string,
  max = 80,
): Promise<{ visited: number; missing: string[]; clipped: string[] }> {
  const missing: string[] = [];
  const clipped: string[] = [];
  let visited = 0;
  for (let i = 0; i < max; i++) {
    await pressTab(page);
    if (inWebKit(page)) await focusScrolled(page);
    const r = await page.evaluate((sel) => {
      const el = document.activeElement as HTMLElement | null;
      const root = document.querySelector(sel);
      if (!el || !root || !root.contains(el) || el === document.body)
        return { inside: false, again: false, name: "", ok: true };
      const again = el.dataset.walked === "true";
      el.dataset.walked = "true";
      const ring = (s: CSSStyleDeclaration) =>
        s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2 && s.outlineColor !== "rgba(0, 0, 0, 0)";
      const ok = ring(getComputedStyle(el)) || ring(getComputedStyle(el, "::after"));
      const name =
        el.getAttribute("aria-label") ??
        el.getAttribute("placeholder") ??
        (el.textContent?.trim().slice(0, 40) || el.tagName.toLowerCase());
      return { inside: true, again, name: `${el.tagName.toLowerCase()} "${name}"`, ok };
    }, scope);
    if (!r.inside) continue;
    if (r.again) break;
    visited++;
    if (!r.ok) missing.push(r.name);
    const cut = await activeRingCut(page);
    if (cut) clipped.push(`${r.name} cut by ${cut}`);
  }
  return { visited, missing, clipped };
}

/** Walks `scope` with Tab and requires a whole ring on every control it reaches. */
async function ringsIn(page: Page, scope: string, label: string, min: number, max = 80) {
  const walk = await tabWalk(page, scope, max);
  expect(walk.visited, `${label}: controls reached`).toBeGreaterThanOrEqual(min);
  expect(walk.missing, `${label}: no ring`).toEqual([]);
  expect(walk.clipped, `${label}: ring cut`).toEqual([]);
}

test.describe("focus: every control shows the ring from the keyboard", () => {
  test("shell, list, detail panel and log panel", async ({ page }) => {
    await boot(page);
    await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
    await page.getByText("api-0", { exact: true }).click();
    await page.getByRole("button", { name: "Open logs" }).click();
    await expect(page.getByLabel("Pod logs panel")).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // The rail, the sidebar, the top bar, the list, the panel and the log toolbar.
    await ringsIn(page, "body", "pods", 41, 200);
  });

  test("a detail panel that scrolls keeps every ring whole", async ({ page }) => {
    await withPrometheus(page);
    await boot(page);
    await page.setViewportSize({ width: 1440, height: 560 });
    const panel = await podsWithPanel(page);
    // The walk starts once the panel has its full height. The Metrics section
    // loads when it scrolls into view: charts that arrive after a control took
    // the focus push it under the scroller's edge, which is a late load, not a
    // cut ring (#641).
    const metrics = panel.getByTestId("metrics-section");
    await metrics.scrollIntoViewIfNeeded();
    await expect(metrics.getByTestId("metrics-chart").first()).toBeVisible();
    await expect(metrics.locator('[data-loading][data-active="true"]')).toHaveCount(0);
    await ringsIn(page, '[role="dialog"][aria-label="api-0"]', "panel", 10, 120);

    // A control half under the scroller's edge is scrolled just into view when
    // Tab reaches it, flush with the edge: its ring must still show whole.
    const body = panel.locator("[data-panel-body]");
    const range = panel.getByRole("radiogroup", { name: "Metrics range" });
    const split = panel.getByRole("radiogroup", { name: "Per container or total" });
    await focusVisible(page, range.getByRole("radio").last());
    await body.evaluate((b, s) => {
      const half = s.getBoundingClientRect();
      b.scrollTop += half.bottom - b.getBoundingClientRect().bottom - half.height / 2;
    }, await split.elementHandle());
    await pressTab(page);
    await expect(split.getByRole("radio").first()).toBeFocused();
    expect(await activeRingCut(page)).toBe("");
  });

  test("Preferences, the palette and a dialog", async ({ page }) => {
    await boot(page);
    await page.getByLabel("Preferences").click();
    // Each control scrolls into view as it takes the focus: its ring must not
    // be cut by the dialog's scroller.
    await ringsIn(page, '[role="dialog"][aria-label="Preferences"]', "preferences", 21, 150);
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: /Search & switch/ }).click();
    // The palette takes the focus into its search field a moment after it
    // opens. The walk starts from there: the field has no ring of its own (the
    // highlighted row carries it), so a Tab pressed before the focus arrives
    // would land on the field and count it (#641).
    const field = page.getByTestId("command-palette").locator("input");
    await expect(field).toBeFocused();
    // Tab goes round inside the palette (#629): the walk ends back on the field.
    await field.evaluate((el) => (el.dataset.walked = "true"));
    await ringsIn(page, '[data-testid="command-palette"]', "palette", 1, 10);
    await page.keyboard.press("Escape");

    const panel = await podsWithPanel(page);
    await panel.getByRole("button", { name: "YAML" }).click();
    await ringsIn(page, '[role="dialog"][aria-label="api-0.yaml"]', "yaml", 1, 80);
    await page.keyboard.press("Escape");
    await panel.getByRole("button", { name: "Delete" }).click();
    await ringsIn(page, '[role="dialog"][aria-label="Delete Pod"]', "delete", 1, 80);
  });

  test("the resources editor, at 800 × 600 where its body scrolls", async ({ page }) => {
    await boot(page);
    await page.setViewportSize({ width: 800, height: 600 });
    await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
    await page.getByRole("button", { name: /^api/ }).first().click();
    await page.getByRole("dialog", { name: "api" }).getByRole("button", { name: "Adjust" }).click();
    const editor = '[role="dialog"][aria-label="Adjust resources · api"]';
    await expect(page.locator(editor).getByRole("list", { name: "Findings" })).toBeVisible();
    // Close, eight fields, three quick steps, the node disclosure, Cancel.
    await ringsIn(page, editor, "resources editor", 13, 80);
  });

  test("Overview, All Clusters and the Logs view", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    await withPrometheus(page);
    await boot(page);
    await page.setViewportSize({ width: 1440, height: 700 });
    await expect(page.getByRole("heading", { level: 1, name: /Overview/ })).toBeVisible();
    await ringsIn(page, "main", "overview", 5);

    await page.getByRole("complementary").getByText("Logs", { exact: true }).click();
    await expect(page.getByTestId("log-toolbar").first()).toBeVisible();
    await ringsIn(page, "main", "logs view", 6);

    await page.getByRole("button", { name: "All Clusters" }).click();
    await expect(page.locator("[data-meter-track]").first()).toBeVisible();
    await ringsIn(page, "main", "all clusters", 2);
  });

  test("onboarding", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.addInitScript(tauriMockScript());
    await page.addInitScript(() => window.localStorage.setItem("cubelite.theme", '"dark"'));
    await page.goto("/");
    const dialog = '[role="dialog"][aria-label="Welcome to CubeLite"]';
    await expect(page.locator(dialog)).toBeVisible();
    for (let step = 0; step < 3; step++) {
      // The onboarding keeps the focus inside it (#628): the walk comes back round
      // to its first control within a few presses, and never leaves it.
      await ringsIn(page, dialog, `onboarding step ${step + 1}`, 1, 6);
      for (let press = 1; press <= 4; press++) {
        await page.keyboard.press("Tab");
        const inside = await page.locator(dialog).evaluate((el) => el.contains(document.activeElement));
        expect(inside, `onboarding step ${step + 1}, Tab ${press}`).toBe(true);
      }
      await page.evaluate((sel) => document.querySelectorAll(`${sel} [data-walked]`).forEach((n) => n.removeAttribute("data-walked")), dialog);
      if (step < 2) await page.locator(dialog).getByRole("button", { name: "Continue" }).click();
    }
  });
});

// The resources editor (#650 §3.2, §6.2) and the override banner in the three
// system settings. State is a shape and a word or a weight, never colour alone.
test.describe("the resources editor and the override banner", () => {
  /** api's panel, Adjust, and the editor once the cluster's values are checked. */
  async function editor(page: Page) {
    await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
    await page.getByRole("button", { name: /^api/ }).first().click();
    const panel = page.getByRole("dialog", { name: "api" });
    await panel.getByRole("button", { name: "Adjust" }).click();
    const dialog = page.getByRole("dialog", { name: "Adjust resources · api" });
    await expect(dialog.getByRole("list", { name: "Findings" })).toBeVisible();
    return { panel, dialog };
  }

  /** Raise the memory limit by half, review and apply: the panel then has its banner. */
  async function withBanner(page: Page) {
    const { panel, dialog } = await editor(page);
    await dialog.getByRole("button", { name: "Raise memory limit of worker by 50%" }).click();
    await dialog.getByRole("button", { name: "Review" }).click();
    await page.getByRole("dialog", { name: "Review · api" }).getByRole("button", { name: "Apply", exact: true }).click();
    const banner = panel.locator("[data-override-banner]");
    await expect(banner).toBeVisible();
    return banner;
  }

  for (const theme of THEMES) {
    test(`${theme}, more contrast: the editor's blocks, both steps and the banner keep their edge`, async ({ page }) => {
      await page.emulateMedia({ contrast: "more" });
      await boot(page, theme);
      const outlined = async (el: Locator, name: string) =>
        expect(await edge(el), name).toEqual({
          style: "solid",
          width: "1px",
          color: await resolvedIn(el, "var(--color-outline-strong)"),
        });
      const { dialog } = await editor(page);
      await outlined(dialog, "editor");
      for (const name of ["worker", "envoy"]) {
        await outlined(dialog.locator(`[data-editor-container="${name}"]`), `${name} block`);
      }
      await dialog.getByRole("button", { name: "Double memory limit of worker" }).click();
      await dialog.getByRole("button", { name: "Review" }).click();
      const review = page.getByRole("dialog", { name: "Review · api" });
      await outlined(review.getByRole("list", { name: "Changes" }).locator(".."), "changes");
      await page.keyboard.press("Escape");
      await expect(review).toHaveCount(0);
      await page.getByRole("dialog", { name: "api" }).getByRole("button", { name: "Adjust" }).click();
      const again = page.getByRole("dialog", { name: "Adjust resources · api" });
      await again.getByRole("button", { name: "Raise memory limit of worker by 50%" }).click();
      await again.getByRole("button", { name: "Review" }).click();
      await page.getByRole("dialog", { name: "Review · api" }).getByRole("button", { name: "Apply", exact: true }).click();
      await outlined(page.locator("[data-override-banner]"), "banner");
    });
  }

  for (const [theme, scheme] of [
    ["dark", "light"],
    ["light", "dark"],
  ] as const) {
    test(`${theme} app on a ${scheme} system palette: marks, glyphs and both node bars are system colours, buttons have an edge`, async ({
      page,
    }) => {
      await needsForcedColours(page);
      await page.emulateMedia({ forcedColors: "active", colorScheme: scheme });
      await boot(page, theme);
      const canvasText = await sys(page, "CanvasText");
      const system = [canvasText, await sys(page, "ButtonText")];
      const edged = async (el: Locator, name: string) => {
        await expect(el, name).toBeVisible();
        expect(system, `${name} has a system-colour edge`).toContain(await systemEdge(el));
      };
      const { dialog } = await editor(page);

      // A blocked value: the field keeps its edge and its square, the message its square.
      const memory = dialog.getByLabel("worker memory limit");
      await memory.fill("128Mi");
      await expect(memory).toHaveAttribute("aria-invalid", "true");
      expect(await border(memory)).toEqual({ style: "solid", width: 1 });
      const fieldMark = dialog.locator('[data-field="memory.limit"]').first().locator('[data-glyph="err"]');
      expect(await fg(fieldMark), "invalid mark").toBe(canvasText);
      // A changed value: its triangle and "was …".
      const cpu = dialog.getByLabel("worker CPU limit");
      await cpu.fill("750m");
      const changed = dialog.locator('[data-field="cpu.limit"][data-changed="true"]').first();
      expect(await fg(changed.locator('[data-glyph="warn"]')), "changed mark").toBe(canvasText);
      await expect(changed.getByText("was 500m")).toBeVisible();
      // Every finding's glyph.
      const glyphs = dialog.getByRole("list", { name: "Findings" }).locator("[data-glyph]");
      await expect(glyphs).toHaveCount(2);
      for (const glyph of await glyphs.all()) expect(await fg(glyph), "finding glyph").toBe(canvasText);

      // Both bars of the hosting node, filled in a system colour.
      await memory.fill("768Mi");
      await cpu.fill("500m");
      const node = dialog.getByTestId("node-node-1");
      await expect(node.locator("[data-meter-fill]")).toHaveCount(2);
      for (const fill of await node.locator("[data-meter-fill]").all()) expect(await bg(fill), "node bar").toBe(canvasText);

      // Quick steps (tonal), reset and the disclosure (text) and Cancel have an edge;
      // Review is the inverted primary.
      await edged(dialog.getByRole("button", { name: /^Raise .* of worker by 25%$/ }), "quick step");
      await edged(dialog.getByRole("button", { name: "Reset worker to the cluster's values" }), "reset");
      await edged(dialog.getByRole("button", { name: "1 other node" }), "disclosure");
      await edged(dialog.getByRole("button", { name: "Cancel" }), "cancel");
      const review = dialog.getByRole("button", { name: "Review" });
      await expect(review).toBeEnabled();
      expect(await bg(review)).toBe(await sys(page, "ButtonText"));

      // The banner: its triangle and its two buttons.
      await page.keyboard.press("Escape");
      const banner = await withBanner(page);
      expect(await fg(banner.locator('[data-glyph="warn"]')), "banner glyph").toBe(canvasText);
      await edged(banner.getByRole("button", { name: "Keep these values" }), "keep");
      await edged(banner.getByRole("button", { name: "Restore" }), "restore");
    });
  }

  test("reduced motion: nothing moves between reading the cluster and the fields", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await boot(page, "dark", ["resource_facts"]);
    await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
    await page.getByRole("button", { name: /^api/ }).first().click();
    await page.getByRole("dialog", { name: "api" }).getByRole("button", { name: "Adjust" }).click();
    const dialog = page.getByRole("dialog", { name: "Adjust resources · api" });
    await expect(dialog.getByText("Reading the cluster…")).toBeVisible();
    const context = dialog.getByTestId("editor-context");
    const before = await context.boundingBox();
    expect(await moving(page), "reading").toEqual([]);
    await page.evaluate(() => ((window as unknown as HangWindow).__hang = []));
    await expect(dialog.getByLabel("worker memory limit")).toHaveValue("512Mi");
    expect(await context.boundingBox(), "the header line stays").toEqual(before);
    expect(await moving(page), "loaded").toEqual([]);
    // Nor between the steps.
    await dialog.getByRole("button", { name: "Raise memory limit of worker by 50%" }).click();
    await dialog.getByRole("button", { name: "Review" }).click();
    const review = page.getByRole("dialog", { name: "Review · api" });
    await expect(review.getByRole("button", { name: "Apply", exact: true })).toBeEnabled();
    expect(await review.getByTestId("editor-context").boundingBox(), "on Review").toEqual(before);
    expect(await moving(page), "review").toEqual([]);
  });

  // Whatever the motion preference: the check answering must not move a field.
  for (const typed of ["128Mi", "1Gi"]) {
    test(`the fields hold still when the check of ${typed} answers`, async ({ page }) => {
      await boot(page);
      const { dialog } = await editor(page);
      await dialog.getByRole("button", { name: "1 other node" }).click();
      const boxes = () => dialog.locator("input").evaluateAll((els) => els.map((e) => JSON.stringify(e.getBoundingClientRect())));
      const nodeBox = () => dialog.getByTestId("node-node-1").boundingBox();
      // The body scrolls (the check sits under it): bring the field into view first,
      // so only a move of the layout shows below, not the scroll the typing makes.
      await dialog.getByLabel("worker memory limit").focus();
      await focusScrolled(page);
      const fields = await boxes();
      const node = await nodeBox();
      await page.evaluate(() => ((window as unknown as HangWindow).__hang = ["evaluate_resources"]));
      await dialog.getByLabel("worker memory limit").fill(typed);
      await expect(dialog.getByRole("list", { name: "Findings" })).toHaveAttribute("data-stale", "true");
      expect(await boxes(), "typed, the check pending").toEqual(fields);
      await page.evaluate(() => ((window as unknown as HangWindow).__hang = []));
      await expect(dialog.getByRole("list", { name: "Findings" })).toHaveAttribute("data-stale", "false");
      await expect(dialog.getByRole("list", { name: "Findings" })).not.toContainText("Fits:");
      expect(await boxes(), "the check answered").toEqual(fields);
      // The node rows stay where they were: the check moves their bars, not them.
      expect((await nodeBox())?.y).toBe(node?.y);
    });
  }
});
