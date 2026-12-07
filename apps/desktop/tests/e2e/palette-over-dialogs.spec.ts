// The command palette over a dialog (#629). Esc closes the palette before a
// modal, Preferences and the onboarding (Tonal §9.3): it is the topmost layer.
// Opened over one of them it is drawn above it, its input takes the keys, Tab
// stays in it, and Esc closes it alone, giving the focus back to where it was
// in the dialog underneath.
import { type Locator, type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

async function boot(page: Page, { onboarding = false } = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript((onboarding) => {
    if (!onboarding) window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  }, onboarding);
  await page.goto("/");
}

const input = (page: Page) => page.getByPlaceholder("Search clusters, resources, actions…");

/** Mod+K from wherever the focus is now. The e2e user agent is Windows. */
async function openPalette(page: Page) {
  await page.keyboard.press("Control+KeyK");
  await expect(input(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
}

/** The element drawn at the centre of `locator`: the one the pointer would reach. */
async function topmostAtCentre(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit !== null && (hit === el || el.contains(hit));
  });
}

/** Marks the focused element, so that the focus can be checked to come back to it. */
async function markFocus(page: Page): Promise<Locator> {
  await page.evaluate(() => document.activeElement?.setAttribute("data-was-focused", ""));
  return page.locator("[data-was-focused]");
}

const inert = (locator: Locator) => locator.evaluate((el) => el.closest("[inert]") !== null);

/** The palette over `dialog`: on top, typing filters, Tab stays in it, Esc closes it alone. */
async function paletteOver(page: Page, dialog: Locator, focused: Locator) {
  await openPalette(page);
  expect(await topmostAtCentre(input(page))).toBe(true);
  // The dialog lies under the palette's backdrop, wherever the two do not overlap.
  expect(await topmostAtCentre(dialog)).toBe(false);
  expect(await inert(dialog)).toBe(true);

  const palette = page.getByTestId("command-palette");
  await expect(palette.getByText("All Clusters dashboard")).toBeVisible();
  await page.keyboard.type("tail");
  await expect(input(page)).toHaveValue("tail");
  await expect(palette.getByText("Tail logs")).toBeVisible();
  await expect(palette.getByText("All Clusters dashboard")).toHaveCount(0);

  // Tab goes round inside the palette, never into the dialog under it.
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    expect(await palette.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(focused).toBeFocused();
  expect(await inert(dialog)).toBe(false);
}

test("over Preferences: the palette is on top, filters, keeps Tab, and Esc leaves Preferences open with its focus", async ({
  page,
}) => {
  await boot(page);
  await page.getByRole("button", { name: "Preferences" }).focus();
  await page.keyboard.press("Enter");
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const focused = await markFocus(page);
  expect(await prefs.evaluate((el, f) => el.contains(f), await focused.elementHandle())).toBe(true);

  await paletteOver(page, prefs, focused);

  // The next Esc reaches Preferences.
  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
});

test("over the Delete Pod dialog: the same, and the dialog stays open on its Cancel", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Pod" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).focus();
  const focused = await markFocus(page);

  await paletteOver(page, dialog, focused);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
});

test("over the onboarding: the same, and the onboarding stays open on its heading", async ({ page }) => {
  await boot(page, { onboarding: true });
  const onboarding = page.getByRole("dialog", { name: "Welcome to CubeLite" });
  const heading = onboarding.getByRole("heading", { name: "Welcome to CubeLite" });
  await expect(heading).toBeFocused();
  const focused = await markFocus(page);

  await paletteOver(page, onboarding, focused);
});

test("a view chosen in the palette over Preferences closes Preferences and shows the view", async ({ page }) => {
  await boot(page);
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();

  await openPalette(page);
  await page.keyboard.type("tail logs");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(prefs).toHaveCount(0);
  expect(await inert(page.locator("main"))).toBe(false);
});
