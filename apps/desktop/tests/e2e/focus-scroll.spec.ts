// #784: a text field that Tab brings into view in a detail panel or a dialog shows
// its whole focus ring. WebKit on Linux leaves the field flush with the scroller's
// edge, the ring under it; ui/Drawer and ui/Modal then scroll by what is missing.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, focusScrolled, focusVisible, pressTab } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

interface Place {
  /** The scrolling body of the panel or dialog. */
  scroller: Locator;
  field: Locator;
}

async function boot(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => window.localStorage.setItem("cubelite.onboardingSeen", "true"));
  await page.goto("/");
}

const PLACES: Record<string, (page: Page) => Promise<Place>> = {
  "a detail panel": async (page) => {
    await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
    await page.getByText("api-0", { exact: true }).click();
    const panel = page.getByRole("dialog", { name: "api-0" });
    return { scroller: panel.locator("[data-panel-body]"), field: panel.getByRole("textbox", { name: "Local port" }) };
  },
  "a dialog": async (page) => {
    await page.getByRole("button", { name: "Preferences" }).click();
    const dialog = page.getByRole("dialog", { name: "Preferences" });
    return {
      scroller: dialog.locator(":scope > .overflow-y-auto"),
      field: dialog.getByRole("textbox", { name: "Profile name" }),
    };
  },
};

/** Opens the place, still, with room to scroll at both ends wherever the field is in it. */
async function opened(page: Page, open: (page: Page) => Promise<Place>): Promise<Place> {
  await boot(page);
  const place = await open(page);
  await expect(place.field).toBeVisible();
  await place.scroller.evaluate(async (s) => {
    // In the panel's content, not beside it: the panel holds what is in view when
    // its content grows (#788), and nothing at the very top, where it is now.
    const content = s.matches("[data-panel-body]") ? s.firstElementChild! : s;
    for (const add of ["prepend", "append"] as const) {
      const spacer = document.createElement("div");
      spacer.style.height = "600px";
      content[add](spacer);
    }
    // The browser would take the first one back out of the scroll offset.
    s.style.overflowAnchor = "none";
    await Promise.all(s.closest('[role="dialog"]')!.getAnimations().map((a) => a.finished));
  });
  await focusScrolled(page);
  return place;
}

/** The field's box from the scroller's visible one: px inside each edge, and the scroll offset. */
async function measure({ scroller, field }: Place) {
  const el = await field.elementHandle();
  return scroller.evaluate((s, f) => {
    const box = f!.getBoundingClientRect();
    const top = s.getBoundingClientRect().top + s.clientTop;
    return { above: box.top - top, below: top + s.clientHeight - box.bottom, scrollTop: s.scrollTop };
  }, el);
}

/** Scrolls so that the field's `edge` is `px` inside (negative: outside) the scroller's same edge. */
async function put(page: Page, place: Place, edge: "above" | "below", px: number): Promise<void> {
  // The stop that has the focus now may be a text field too, whose scroll is still to come.
  await focusScrolled(page);
  const by = (await measure(place))[edge] - px;
  await place.scroller.evaluate((s, d) => (s.scrollTop += d), edge === "above" ? by : -by);
  await focusScrolled(page);
  expect(Math.abs((await measure(place))[edge] - px), "there is room to scroll there").toBeLessThanOrEqual(1);
}

/** The ring is 2 px wide and 2 px away from the field. */
const RING = 4;

for (const [name, open] of Object.entries(PLACES)) {
  for (const back of [false, true]) {
    const edge = back ? "above" : "below";
    test(`${back ? "Shift+Tab" : "Tab"} to a text field ${edge} the visible part of ${name} shows its whole ring`, async ({ page }) => {
      const place = await opened(page, open);
      // From the stop next to the field, with the field just out of view.
      await focusVisible(page, place.field);
      await pressTab(page, { back: !back });
      await expect(place.field).not.toBeFocused();
      await put(page, place, edge, -42);

      await pressTab(page, { back });
      await expect(place.field).toBeFocused();
      await focusScrolled(page);
      const at = await measure(place);
      expect(at.above, "ring inside the top edge").toBeGreaterThanOrEqual(RING - 0.5);
      expect(at.below, "ring inside the bottom edge").toBeGreaterThanOrEqual(RING - 0.5);
    });
  }

  test(`the focus scrolls ${name} no more than it must`, async ({ page }) => {
    const place = await opened(page, open);

    // In full view, ring included: Tab does not move it.
    await focusVisible(page, place.field);
    await pressTab(page, { back: true });
    await put(page, place, "below", 40);
    const { scrollTop } = await measure(place);
    await pressTab(page);
    await expect(place.field).toBeFocused();
    await focusScrolled(page);
    expect((await measure(place)).scrollTop).toBe(scrollTop);

    // The user scrolls it half out of view: it stays there.
    await put(page, place, "below", -10);
    const away = (await measure(place)).scrollTop;
    await page.waitForTimeout(100);
    expect((await measure(place)).scrollTop).toBe(away);
  });

  test(`a mouse press on a text field at the edge of ${name} moves nothing under the pointer`, async ({ page }) => {
    const place = await opened(page, open);
    // The field is whole, its ring would be cut.
    await put(page, place, "below", 1);
    const { scrollTop } = await measure(place);
    const box = (await place.field.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect(place.field).toBeFocused();
    await focusScrolled(page);
    expect((await measure(place)).scrollTop).toBe(scrollTop);
    await page.mouse.up();
    await expect(place.field).toBeFocused();
  });
}
