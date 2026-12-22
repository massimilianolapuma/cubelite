// The native controls as each engine paints them. WebKit draws a select that
// keeps its theme without the shadow, the radius and the padding the stylesheet
// gives it (#782), and on Linux a checkbox with too faint an edge (#785): what
// counts is read from the pixels, not the styles.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, focusVisible, needsForcedColours } from "./fixtures";
import { painted, pixelContrast } from "./pixels";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const LONG = "payments-settlement-reconciliation-worker-with-a-very-long-name";
// Two device pixels to a CSS one, as on a Mac's own screen (see `painted`).
const SCALE = 2;
test.use({ deviceScaleFactor: SCALE });

const TINTS = ["blue", "magenta", "teal", "violet", "indigo"];

const ELASTIC = {
  "prod-aks": {
    target: { kind: "in-cluster", namespace: "logging", service: "es", port: 9200, https: true },
    indexPattern: "logs-*",
    preset: "ecs",
    kibanaUrl: "https://kibana.example",
    skipTlsVerify: false,
  },
};

const PROMETHEUS = {
  "prod-aks": {
    target: { kind: "in-cluster", namespace: "monitoring", service: "prometheus-operated", port: 9090, https: false },
    cluster: null,
    grafanaDatasource: null,
    grafanaUrl: null,
    skipTlsVerify: false,
  },
};

async function boot(page: Page, theme: string, tint = "teal") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    tauriMockScript({ deployments: [...FIXTURES.deployments, { ...FIXTURES.deployments[0], name: LONG }] }),
  );
  await page.addInitScript(
    ([t, tint, elastic, prometheus]) => {
      // Test connection finds two clusters, which fills "Clusters found".
      type Internals = { invoke: (cmd: string, ...rest: unknown[]) => unknown };
      const internals = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
      const invoke = internals.invoke.bind(internals);
      internals.invoke = (cmd, ...rest) =>
        cmd === "prometheus_test"
          ? Promise.resolve({ version: "2.54.1", cadvisor: true, kubeStateMetrics: true, clusters: ["one", "two"] })
          : invoke(cmd, ...rest);
      localStorage.setItem("cubelite.onboardingSeen", "true");
      localStorage.setItem("cubelite.theme", JSON.stringify(t));
      localStorage.setItem("cubelite.identityColors", JSON.stringify({ "prod-aks": tint }));
      localStorage.setItem("cubelite.elastic.endpoints", elastic);
      localStorage.setItem("cubelite.prometheus.endpoints", prometheus);
    },
    [theme, tint, JSON.stringify(ELASTIC), JSON.stringify(PROMETHEUS)] as const,
  );
  await page.goto("/");
}

/**
 * One select as painted: rounded (its corners show what is behind it), a 3:1
 * edge on both sides, no second box inside the edge, an arrow of 3:1 on the
 * fill, and nothing of the value between the text's end and the arrow.
 */
async function checkSelect(page: Page, el: Locator, name: string) {
  await expect(el, name).toBeVisible();
  const k = SCALE;
  const m = 4 * k;
  const px = await painted(page, el, 4);
  const [right, bottom, mid] = [px.width - m - 1, px.height - m - 1, Math.floor(px.height / 2)];
  const ground = px.at(1, mid);
  for (const [x, y] of [[m, m], [right, m], [m, bottom], [right, bottom]])
    expect(pixelContrast(px.at(x, y), ground), `${name}: corner ${x},${y} is rounded off`).toBeLessThan(1.1);
  // The strongest pixel against `on` in a band of columns of the middle rows.
  const strongest = (from: number, to: number, on: number[]) => {
    let [contrast, pixel] = [1, on];
    for (let x = from; x <= to; x++)
      for (let y = mid - 6 * k; y < mid + 6 * k; y++) {
        const c = pixelContrast(px.at(x, y), on);
        if (c > contrast) [contrast, pixel] = [c, px.at(x, y)];
      }
    return { contrast, pixel };
  };
  const edge = (from: number, to: number) => {
    let max = 1;
    for (let x = from; x <= to; x++) max = Math.max(max, pixelContrast(px.at(x, mid), ground));
    return max;
  };
  expect(edge(m - 1, m + k), `${name}: left edge`).toBeGreaterThanOrEqual(3);
  expect(edge(right - k, right + 1), `${name}: right edge`).toBeGreaterThanOrEqual(3);

  const fill = px.at(m + 6 * k, mid);
  const arrow = strongest(right - 11 * k, right - 4 * k, fill);
  expect(arrow.contrast, `${name}: arrow`).toBeGreaterThanOrEqual(3);
  expect(strongest(right - 17 * k, right - 14 * k, fill).contrast, `${name}: a gap between the value and the arrow`).toBeLessThan(1.1);
  return arrow.pixel;
}

/** The computed text colour of `el` as `[r, g, b]`, whatever colour space it is written in. */
const textColour = (el: Locator) =>
  el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.fillStyle = getComputedStyle(node).color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  });

/** Every select of the log toolbars, each on screen when `check` is called. */
async function eachToolbarSelect(page: Page, check: (el: Locator, name: string) => Promise<unknown>) {
  const aside = page.getByRole("complementary");
  await aside.getByText("Pods", { exact: true }).click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("button", { name: "Open logs" }).click();
  const panel = page.getByLabel("Pod logs panel");
  await check(panel.getByRole("combobox", { name: "Tail lines" }), "panel, tail lines");
  await panel.getByTestId("logpanel-source").getByRole("radio", { name: "History" }).click();
  await check(panel.getByRole("combobox", { name: "History range" }), "panel, history range");
  // The Log view select takes the place of three segments in a narrow toolbar.
  await page.setViewportSize({ width: 800, height: 600 });
  await check(panel.getByRole("combobox", { name: "Log view" }), "panel, log view");
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.keyboard.press("Escape");
  await aside.getByText("Logs", { exact: true }).click();
  const view = page.getByTestId("log-toolbar").first();
  const workload = view.getByRole("combobox", { name: "Workload" });
  await workload.selectOption(`deployment:default/${LONG}`);
  await check(workload, "view, workload with a long name");
  await page.getByTestId("logs-source").getByRole("radio", { name: "History" }).click();
  await check(view.getByRole("combobox", { name: "History range" }), "view, history range");
}

/** Every select of Preferences. */
async function eachFormSelect(page: Page, check: (el: Locator, name: string) => Promise<unknown>) {
  await page.getByLabel("Preferences").click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  // Boxes are read once the dialog has landed (it pops in with a 6 px rise).
  await prefs.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));
  await check(prefs.getByRole("combobox", { name: "Environment of prod-aks" }), "environment");
  await check(prefs.getByRole("combobox", { name: "Default sort field" }), "sort field");
  await check(prefs.getByRole("combobox", { name: "Log shipper" }), "log shipper");
  await check(prefs.getByTestId("elastic-prefs").getByRole("combobox", { name: "Authentication" }), "Elasticsearch authentication");
  const prometheus = prefs.getByTestId("prometheus-prefs");
  await prometheus.getByRole("button", { name: "Test connection" }).click();
  await check(prometheus.getByRole("combobox", { name: "Clusters found" }), "clusters found");
  await prometheus.getByRole("radio", { name: "External" }).click();
  await check(prometheus.getByRole("combobox", { name: "Authentication" }), "Prometheus authentication");
  // A select added to the dialog later is checked here too.
  const labels = await prefs.locator("select:visible").evaluateAll((all) => all.map((n) => n.getAttribute("aria-label")));
  const known = /^(Environment of .+|Default sort field|Log shipper|Authentication|Clusters found)$/;
  expect(labels.filter((label) => !known.test(label ?? "")), "selects this test does not check").toEqual([]);
}

for (const theme of ["dark", "light"]) {
  test(`${theme}: every toolbar select is a pill with a 3:1 edge and an arrow (#782)`, async ({ page }) => {
    await boot(page, theme);
    await eachToolbarSelect(page, (el, name) => checkSelect(page, el, name));
  });

  test(`${theme}: every form select is one rounded box with a 3:1 edge and an arrow (#782)`, async ({ page }) => {
    await boot(page, theme);
    await eachFormSelect(page, (el, name) => checkSelect(page, el, name));
  });

  test(`${theme}: the arrow of a select takes the colour of its text, in every tint (#782)`, async ({ page }) => {
    for (const tint of TINTS) {
      await boot(page, theme, tint);
      await page.getByRole("complementary").getByText("Logs", { exact: true }).click();
      const workload = page.getByRole("combobox", { name: "Workload" });
      const arrow = await checkSelect(page, workload, tint);
      expect(pixelContrast(arrow, await textColour(workload)), `${tint}: arrow against text`).toBeLessThan(1.1);
    }
  });

  test(`forced colours, ${theme} palette: every select keeps its edge and its arrow (#782)`, async ({ page }) => {
    await needsForcedColours(page);
    await page.emulateMedia({ forcedColors: "active", colorScheme: theme as "dark" | "light" });
    await boot(page, theme);
    await eachToolbarSelect(page, (el, name) => checkSelect(page, el, name));
    await page.keyboard.press("Escape");
    await eachFormSelect(page, (el, name) => checkSelect(page, el, name));
  });
}

/** The "Start read-only" checkboxes of Preferences: one on (Production), the others off. */
async function checkboxes(page: Page) {
  await page.getByLabel("Preferences").click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  await prefs.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));
  const [on, off] = [prefs.getByRole("checkbox", { name: "Production" }), prefs.getByRole("checkbox", { name: "Staging" })];
  await expect(on).toBeChecked();
  await expect(off).not.toBeChecked();
  return { prefs, on, off };
}

/** A checkbox as painted: the contrast of its edge, its middle and the tick, in device pixels. */
async function box(page: Page, el: Locator) {
  const px = await painted(page, el, 4);
  const m = 4 * SCALE;
  const mid = Math.floor(px.height / 2);
  const ground = px.at(1, 1);
  const inner: number[][] = [];
  for (let y = m + 4 * SCALE; y < px.height - m - 4 * SCALE; y++)
    for (let x = m + 4 * SCALE; x < px.width - m - 4 * SCALE; x++) inner.push(px.at(x, y));
  // Beside the tick, inside the edge.
  const fill = px.at(m + 3 * SCALE, m + 4 * SCALE);
  const strongest = (pixels: number[][], on: number[]) => Math.max(...pixels.map((p) => pixelContrast(p, on)));
  const row = Array.from({ length: 2 * SCALE + 1 }, (_, i) => px.at(m - 1 + i, mid));
  return {
    size: (px.width - 2 * m) / SCALE,
    edge: strongest(row, ground),
    fill: pixelContrast(fill, ground),
    tick: strongest(inner, fill),
  };
}

for (const theme of ["dark", "light"]) {
  for (const contrast of ["no-preference", "more"] as const) {
    test(`${theme}, contrast ${contrast}: a checkbox is an outlined box, filled with a tick when checked (#785)`, async ({ page }) => {
      await page.emulateMedia({ contrast });
      for (const tint of TINTS) {
        await boot(page, theme, tint);
        const { on, off } = await checkboxes(page);
        const unchecked = await box(page, off);
        expect(unchecked.size, `${tint}: size`).toBe(16);
        expect(unchecked.edge, `${tint}: unchecked edge`).toBeGreaterThanOrEqual(3);
        expect(unchecked.fill, `${tint}: unchecked, nothing inside`).toBeLessThan(1.05);
        expect(unchecked.tick, `${tint}: unchecked, no tick`).toBeLessThan(1.05);
        const checked = await box(page, on);
        expect(checked.size, `${tint}: size, checked`).toBe(16);
        expect(checked.fill, `${tint}: checked fill`).toBeGreaterThanOrEqual(3);
        expect(checked.tick, `${tint}: tick on its fill`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  test(`${theme}: a checkbox toggles from its label and the keyboard, shows its focus and dims when disabled (#785)`, async ({
    page,
  }) => {
    await boot(page, theme);
    const { prefs, on, off } = await checkboxes(page);
    // On the word, past the box.
    await prefs.locator("label").filter({ hasText: /^\s*Staging\s*$/ }).click({ position: { x: 40, y: 8 } });
    await expect(off).toBeChecked();
    expect((await box(page, off)).tick).toBeGreaterThanOrEqual(4.5);
    await focusVisible(page, off);
    await expect(off).toHaveCSS("outline-width", "2px");
    await expect(off).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Space");
    await expect(off).not.toBeChecked();

    const [before, faint] = [await box(page, on), await box(page, off)];
    for (const el of [on, off]) await el.evaluate((n) => ((n as HTMLInputElement).disabled = true));
    await page.mouse.move(0, 0);
    const [after, dimmed] = [await box(page, on), await box(page, off)];
    expect(after.fill, "disabled, checked: dimmer").toBeLessThan(before.fill * 0.8);
    expect(after.tick, "disabled, checked: the tick still shows").toBeGreaterThan(1.5);
    expect(dimmed.edge, "disabled, unchecked: dimmer").toBeLessThan(faint.edge * 0.8);
  });

  test(`forced colours, ${theme} palette: a checkbox is drawn in system colours (#785)`, async ({ page }) => {
    await needsForcedColours(page);
    await page.emulateMedia({ forcedColors: "active", colorScheme: theme as "dark" | "light" });
    await boot(page, theme === "dark" ? "light" : "dark");
    const { on, off } = await checkboxes(page);
    const unchecked = await box(page, off);
    expect(unchecked.edge, "unchecked edge").toBeGreaterThanOrEqual(3);
    expect(unchecked.tick, "unchecked, no tick").toBeLessThan(1.05);
    const checked = await box(page, on);
    expect(checked.fill, "checked fill").toBeGreaterThanOrEqual(3);
    expect(checked.tick, "tick on its fill").toBeGreaterThanOrEqual(3);
    // The colours are the palette's own.
    const sys = (keyword: string) =>
      page.evaluate((v) => {
        const probe = document.createElement("span");
        probe.style.color = v;
        document.body.append(probe);
        const out = getComputedStyle(probe).color;
        probe.remove();
        return out;
      }, keyword);
    await expect(off).toHaveCSS("border-top-color", await sys("CanvasText"));
    await expect(on).toHaveCSS("background-color", await sys("Highlight"));
    expect(await on.evaluate((n) => getComputedStyle(n, "::before").borderRightColor)).toBe(await sys("HighlightText"));
    await focusVisible(page, on);
    await expect(on).toHaveCSS("outline-color", await sys("CanvasText"));
    for (const el of [on, off]) {
      await el.evaluate((n) => ((n as HTMLInputElement).disabled = true));
      await expect(el).toHaveCSS("border-top-color", await sys("GrayText"));
    }
  });
}
