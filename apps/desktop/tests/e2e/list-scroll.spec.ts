// A list whose columns need more room than its card scrolls sideways (Tonal
// §8.1), and shows it (#679): while columns are hidden on the right, the right
// edge of the list fades into the card behind a hairline; once it has
// scrolled, a hairline marks the edge the columns pass under (the sticky
// column's right edge, or the scroller's left edge when no column stays). The
// scroller's own bar sits below the window, so without them a cut column reads
// as clipped.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, needsForcedColours } from "./fixtures";
import { CONFIGMAPS, SECRETS, tauriMockScript } from "./tauri-mock";

const EVENTS = [
  {
    event_type: "Warning",
    reason: "FailedScheduling",
    object: "pod/worker-0",
    message: "0/3 nodes are available: 2 Insufficient memory.",
    namespace: "default",
    count: 4,
    last_timestamp: "2026-11-12T08:00:00Z",
  },
];

async function boot(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.addInitScript(tauriMockScript({ secrets: SECRETS, configmaps: CONFIGMAPS, events: EVENTS }));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/** A list in the sidebar's Config section, or Events. */
async function openList(page: Page, name: string) {
  const aside = page.getByRole("complementary");
  const nav = aside.getByText(name, { exact: true });
  if (!(await nav.isVisible())) await aside.getByRole("button", { name: /^Config \d+$/ }).click();
  await nav.click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

const LISTS = [
  { name: "Secrets", first: "api-credentials", last: "Export" },
  { name: "ConfigMaps", first: "app-config", last: "Age" },
] as const;

/** An edge is drawn: the opacity of its body (the part below the column header). */
const shown = (edge: Locator) => edge.evaluate((el) => Number(getComputedStyle(el, "::after").opacity));

/** The last column's header cell lies whole inside the scroller's visible box. */
async function inside(scroller: Locator, cell: Locator) {
  return scroller.evaluate((el, target) => {
    const box = el.getBoundingClientRect();
    const right = box.left + el.clientWidth;
    const r = (target as Element).getBoundingClientRect();
    return r.left >= box.left - 0.5 && r.right <= right + 0.5;
  }, await cell.elementHandle());
}

const left = (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().left);
const right = (l: Locator) => l.evaluate((el) => el.getBoundingClientRect().right);

const noPageScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth);

for (const { name, first, last } of LISTS) {
  test(`${name} at 800 × 600: the right edge fades while columns are hidden, the name column's edge once scrolled`, async ({
    page,
  }) => {
    await boot(page, 800, 600);
    await openList(page, name);
    await expect(page.getByText(first, { exact: true }).first()).toBeVisible();
    const scroller = page.getByTestId("list-scroller");
    const end = page.getByTestId("list-fade-end");
    const start = page.getByTestId("list-fade-start");
    const lastHead = scroller.locator(".list-head").getByText(last, { exact: true });
    const nameHead = scroller.locator(".list-head .list-sticky");

    // At the start: the last column is cut, the right edge fades, no name edge.
    expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect.poll(() => shown(end)).toBe(1);
    await expect.poll(() => shown(start)).toBe(0);
    expect(await inside(scroller, lastHead)).toBe(false);
    // The fade sits on the scroller's right edge, from the top of the column header down.
    const [f, s] = [(await end.boundingBox())!, (await scroller.boundingBox())!];
    expect(f.x + f.width).toBeLessThanOrEqual(s.x + s.width + 0.5);
    expect(f.x + f.width).toBeGreaterThan(s.x + s.width - 24);
    expect(f.y).toBeLessThanOrEqual(s.y + 0.5);
    expect(await noPageScroll(page)).toBe(true);
    // A row's keys stay whole in view while the columns scroll: they lie above the fade's body.
    const keys = page.getByRole("group", { name: `Keys of ${first}` });
    const keysZ = Number(await keys.evaluate((el) => getComputedStyle(el).zIndex));
    const bodyZ = Number(await end.evaluate((el) => getComputedStyle(el, "::after").zIndex));
    expect(keysZ).toBeGreaterThan(bodyZ);
    // The column header stays above them when it sticks, and the edges' upper part above the header.
    const headZ = Number(await scroller.locator(".list-head").evaluate((el) => getComputedStyle(el).zIndex));
    const topZ = Number(await end.evaluate((el) => getComputedStyle(el, "::before").zIndex));
    expect(headZ).toBeGreaterThan(keysZ);
    expect(topZ).toBeGreaterThan(headZ);

    // In the middle: both; the name edge on the name column's right edge, from the header down.
    // Halfway through what hides a column (the rows' 12 px trailing padding aside).
    const over = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
    await scroller.hover();
    await page.mouse.wheel(Math.floor((over - 12) / 2), 0);
    await expect(scroller).toHaveAttribute("data-hidden-start", "");
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect.poll(() => shown(end)).toBe(1);
    await expect.poll(() => shown(start)).toBe(1);
    await expect.poll(async () => Math.abs((await left(start)) - (await right(nameHead)))).toBeLessThanOrEqual(1);
    expect((await start.boundingBox())!.y).toBeLessThanOrEqual(s.y + 0.5);

    // At the end: the last column is whole, the fade is gone, the name edge stays.
    await page.mouse.wheel(2000, 0);
    await expect(scroller).not.toHaveAttribute("data-hidden-end");
    await expect(scroller).toHaveAttribute("data-hidden-start", "");
    await expect.poll(() => shown(end)).toBe(0);
    await expect.poll(() => shown(start)).toBe(1);
    await expect.poll(() => inside(scroller, lastHead)).toBe(true);
    expect(await noPageScroll(page)).toBe(true);

    // Back to the start: the fade again, no name edge.
    await page.mouse.wheel(-2000, 0);
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect.poll(() => shown(end)).toBe(1);
    await expect.poll(() => shown(start)).toBe(0);
  });

  test(`${name} at 1440 × 900: every column fits, no edge`, async ({ page }) => {
    await boot(page, 1440, 900);
    await openList(page, name);
    await expect(page.getByText(first, { exact: true }).first()).toBeVisible();
    const scroller = page.getByTestId("list-scroller");
    expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(scroller).not.toHaveAttribute("data-hidden-end");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect.poll(() => shown(page.getByTestId("list-fade-end"))).toBe(0);
    await expect.poll(() => shown(page.getByTestId("list-fade-start"))).toBe(0);
    expect(await noPageScroll(page)).toBe(true);
  });

  test(`${name}: no fade when only the rows' padding is out of view`, async ({ page }) => {
    await boot(page, 800, 600);
    await openList(page, name);
    const scroller = page.getByTestId("list-scroller");
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    // Widen the window until 6 px of the row's 12 px trailing padding are hidden.
    const over = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
    await page.setViewportSize({ width: 800 + over - 6, height: 600 });
    await expect.poll(() => scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(6);
    await expect(scroller).not.toHaveAttribute("data-hidden-end");
    await expect.poll(() => shown(page.getByTestId("list-fade-end"))).toBe(0);
    // 20 px hidden: a column is cut.
    await page.setViewportSize({ width: 800 + over - 20, height: 600 });
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
  });
}

/** A selected row's bar (#645), drawn by the row's first cell: its left and right edges in the viewport. */
const bar = (row: Locator) =>
  row.evaluate((el) => {
    const cell = el.querySelector(":scope > .list-sticky");
    if (!cell) return null;
    const s = getComputedStyle(cell, "::before");
    if (s.content === "none" || s.backgroundColor === "rgba(0, 0, 0, 0)") return null;
    const l = cell.getBoundingClientRect().left + parseFloat(s.left);
    return { left: l, right: l + parseFloat(s.width) };
  });

test("Pods at 800 × 600: a selected row's bar and its name stay in place while the columns scroll (#645)", async ({
  page,
}) => {
  await boot(page, 800, 600);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  const scroller = page.getByTestId("list-scroller");
  const row = page.locator('.list-row[data-selected="true"]');
  await page.getByRole("main").getByText("api-0", { exact: true }).click();
  await expect(row).toHaveCount(1);
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  const name = row.getByText("api-0", { exact: true });
  const from = async (l: Locator) => (await left(l)) - (await left(scroller));

  const atRest = { bar: (await bar(row))!, name: await from(name) };
  expect(atRest.bar, "a bar at rest").not.toBeNull();
  for (const to of [40, 4000]) {
    await scroller.evaluate((el, x) => (el.scrollLeft = x), to);
    await expect(scroller).toHaveAttribute("data-hidden-start", "");
    const b = await bar(row);
    expect(b, `a bar scrolled to ${to}`).not.toBeNull();
    // Whole, inside the scroller, where it was, and clear of the name.
    expect(b!.left).toBeGreaterThanOrEqual(await left(scroller));
    expect(b!.left).toBeCloseTo(atRest.bar.left, 0);
    expect(b!.right).toBeLessThanOrEqual(await left(name));
    expect(await from(name)).toBeCloseTo(atRest.name, 0);
  }
});

test("Events, which has no column that stays: once scrolled, the edge is the scroller's left edge", async ({ page }) => {
  await boot(page, 800, 600);
  await openList(page, "Events");
  const scroller = page.getByTestId("list-scroller");
  const start = page.getByTestId("list-fade-start");
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  await expect.poll(() => shown(start)).toBe(0);
  await scroller.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await expect(scroller).toHaveAttribute("data-hidden-start", "");
  await expect.poll(() => shown(start)).toBe(1);
  expect(Math.abs((await left(start)) - (await left(scroller)))).toBeLessThanOrEqual(1);
});

test("the fade follows the width: it goes when the window widens, and comes back when it narrows", async ({ page }) => {
  await boot(page, 800, 600);
  await openList(page, "Secrets");
  const scroller = page.getByTestId("list-scroller");
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(scroller).not.toHaveAttribute("data-hidden-end");
  await expect.poll(() => shown(page.getByTestId("list-fade-end"))).toBe(0);
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  await expect.poll(() => shown(page.getByTestId("list-fade-end"))).toBe(1);
});

/** Paint of one part of an edge: its gradient and its line. */
const paint = (edge: Locator, part: "::before" | "::after", side: "left" | "right") =>
  edge.evaluate(
    (el, [p, sd]) => {
      const cs = getComputedStyle(el, p);
      const line = sd === "left" ? cs.borderLeft : cs.borderRight;
      return { image: cs.backgroundImage, line, color: sd === "left" ? cs.borderLeftColor : cs.borderRightColor };
    },
    [part, side] as const,
  );

test("more contrast: each edge's line is the strong outline", async ({ page }) => {
  await page.emulateMedia({ contrast: "more" });
  await boot(page, 800, 600);
  await openList(page, "Secrets");
  const strong = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.color = "var(--color-outline-strong)";
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  for (const [id, side] of [
    ["list-fade-end", "right"],
    ["list-fade-start", "left"],
  ] as const) {
    for (const part of ["::before", "::after"] as const) {
      expect((await paint(page.getByTestId(id), part, side)).color).toBe(strong);
    }
  }
});

test("forced colours: no block over the rows; each edge is a line in the text colour", async ({ page }) => {
  await needsForcedColours(page);
  await page.emulateMedia({ forcedColors: "active" });
  await boot(page, 800, 600);
  await openList(page, "Secrets");
  const scroller = page.getByTestId("list-scroller");
  const end = page.getByTestId("list-fade-end");
  await expect.poll(() => shown(end)).toBe(1);
  for (const part of ["::before", "::after"] as const) {
    const p = await paint(end, part, "right");
    // The gradient is dropped: nothing is painted over the rows but the line.
    expect(p.image).toBe("none");
    expect(p.line).toMatch(/^1px solid/);
  }
  await scroller.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  const start = page.getByTestId("list-fade-start");
  await expect.poll(() => shown(start)).toBe(1);
  for (const part of ["::before", "::after"] as const) {
    const p = await paint(start, part, "left");
    expect(p.image).toBe("none");
    expect(p.line).toMatch(/^1px solid/);
  }
});
