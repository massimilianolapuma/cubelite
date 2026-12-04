// A list whose columns need more room than its card scrolls sideways (Tonal
// §8.1), and shows it (#679): while columns are hidden on the right, the right
// edge of the list fades into the card; once it has scrolled, the sticky name
// column shows an edge over the columns passing under it. The scroller's own
// bar sits below the window, so without them a cut column reads as clipped.
import { type Locator, type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { CONFIGMAPS, SECRETS, tauriMockScript } from "./tauri-mock";

async function boot(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.addInitScript(tauriMockScript({ secrets: SECRETS, configmaps: CONFIGMAPS }));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/** A list in the sidebar's Config section. */
async function openConfig(page: Page, name: string) {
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

/** Opacity of the edge the sticky name column casts (its `::after`), in the column header. */
const nameEdge = (scroller: Locator) =>
  scroller
    .locator(".list-head .list-sticky")
    .evaluate((el) => Number(getComputedStyle(el, "::after").opacity));

/** The last column's header cell lies whole inside the scroller's visible box. */
async function inside(scroller: Locator, cell: Locator) {
  return scroller.evaluate((el, target) => {
    const box = el.getBoundingClientRect();
    const right = box.left + el.clientWidth;
    const r = (target as Element).getBoundingClientRect();
    return r.left >= box.left - 0.5 && r.right <= right + 0.5;
  }, await cell.elementHandle());
}

const noPageScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth);

for (const { name, first, last } of LISTS) {
  test(`${name} at 800 × 600: the right edge fades while columns are hidden, the name column's edge once scrolled`, async ({
    page,
  }) => {
    await boot(page, 800, 600);
    await openConfig(page, name);
    await expect(page.getByText(first, { exact: true }).first()).toBeVisible();
    const scroller = page.getByTestId("list-scroller");
    const fade = page.getByTestId("list-fade-end");
    const lastHead = scroller.locator(".list-head").getByText(last, { exact: true });

    // At the start: the last column is cut, the right edge fades, no name edge.
    expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect(fade).toHaveCSS("opacity", "1");
    await expect.poll(() => nameEdge(scroller)).toBe(0);
    expect(await inside(scroller, lastHead)).toBe(false);
    // The fade sits on the scroller's right edge, over the header and the rows.
    const [f, s] = [(await fade.boundingBox())!, (await scroller.boundingBox())!];
    expect(f.x + f.width).toBeLessThanOrEqual(s.x + s.width + 0.5);
    expect(f.x + f.width).toBeGreaterThan(s.x + s.width - 24);
    expect(f.y).toBeLessThanOrEqual(s.y + 0.5);
    expect(await noPageScroll(page)).toBe(true);
    // A row's keys stay whole in view while the columns scroll: they lie above the fade.
    const keys = page.getByRole("group", { name: `Keys of ${first}` });
    const z = async (l: Locator) => Number(await l.evaluate((el) => getComputedStyle(el).zIndex));
    expect(await z(keys)).toBeGreaterThan(await z(fade));

    // In the middle: both.
    await scroller.hover();
    await page.mouse.wheel(40, 0);
    await expect(scroller).toHaveAttribute("data-hidden-start", "");
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect(fade).toHaveCSS("opacity", "1");
    await expect.poll(() => nameEdge(scroller)).toBe(1);

    // At the end: the last column is whole, the fade is gone, the name edge stays.
    await page.mouse.wheel(2000, 0);
    await expect(scroller).not.toHaveAttribute("data-hidden-end");
    await expect(scroller).toHaveAttribute("data-hidden-start", "");
    await expect(fade).toHaveCSS("opacity", "0");
    await expect.poll(() => nameEdge(scroller)).toBe(1);
    await expect.poll(() => inside(scroller, lastHead)).toBe(true);
    expect(await noPageScroll(page)).toBe(true);

    // Back to the start: the fade again, no name edge.
    await page.mouse.wheel(-2000, 0);
    await expect(scroller).toHaveAttribute("data-hidden-end", "");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect(fade).toHaveCSS("opacity", "1");
    await expect.poll(() => nameEdge(scroller)).toBe(0);
  });

  test(`${name} at 1440 × 900: every column fits, no edge`, async ({ page }) => {
    await boot(page, 1440, 900);
    await openConfig(page, name);
    await expect(page.getByText(first, { exact: true }).first()).toBeVisible();
    const scroller = page.getByTestId("list-scroller");
    expect(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(scroller).not.toHaveAttribute("data-hidden-end");
    await expect(scroller).not.toHaveAttribute("data-hidden-start");
    await expect(page.getByTestId("list-fade-end")).toHaveCSS("opacity", "0");
    await expect.poll(() => nameEdge(scroller)).toBe(0);
    expect(await noPageScroll(page)).toBe(true);
  });
}

test("the fade follows the width: it goes when the window widens, and comes back when it narrows", async ({ page }) => {
  await boot(page, 800, 600);
  await openConfig(page, "Secrets");
  const scroller = page.getByTestId("list-scroller");
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(scroller).not.toHaveAttribute("data-hidden-end");
  await expect(page.getByTestId("list-fade-end")).toHaveCSS("opacity", "0");
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(scroller).toHaveAttribute("data-hidden-end", "");
  await expect(page.getByTestId("list-fade-end")).toHaveCSS("opacity", "1");
});

test("forced colours: no block over the rows; each edge is a line in the text colour", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await boot(page, 800, 600);
  await openConfig(page, "Secrets");
  const scroller = page.getByTestId("list-scroller");
  const fade = page.getByTestId("list-fade-end");
  await expect(fade).toHaveCSS("opacity", "1");
  // The gradients are dropped: nothing is painted over the rows but the line.
  await expect(fade).toHaveCSS("background-image", "none");
  // Transparent: the system canvas colour, at no opacity.
  await expect(fade).toHaveCSS("background-color", /, 0\)$/);
  await expect(fade).toHaveCSS("border-right-style", "solid");
  await expect(fade).toHaveCSS("border-right-width", "1px");

  await scroller.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await expect(fade).toHaveCSS("opacity", "0");
  const edge = await scroller
    .locator(".list-head .list-sticky")
    .evaluate((el) => {
      const after = getComputedStyle(el, "::after");
      return { opacity: after.opacity, image: after.backgroundImage, line: `${after.borderLeftStyle} ${after.borderLeftWidth}` };
    });
  await expect.poll(() => nameEdge(scroller)).toBe(1);
  expect(edge.image).toBe("none");
  expect(edge.line).toBe("solid 1px");
});
