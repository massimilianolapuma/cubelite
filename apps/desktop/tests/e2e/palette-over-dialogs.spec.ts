// The command palette over a dialog (#629). Esc closes the palette before a
// modal, Preferences and the onboarding (Tonal §9.3): it is the topmost layer.
// Opened over one of them it is drawn above it, its input takes the keys, Tab
// stays in it, and Esc closes it alone, giving the focus back to where it was
// in the dialog underneath.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, pressMod, pressTab } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

async function boot(page: Page, { onboarding = false, stagingHangs = false } = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  if (stagingHangs) {
    // staging never answers its probe: a switch to it waits on the connecting overlay.
    await page.addInitScript(() => {
      type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      const w = window as unknown as { __TAURI_INTERNALS__: Internals };
      const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
      w.__TAURI_INTERNALS__.invoke = (cmd, args) =>
        cmd === "probe_cluster" && args?.context === "staging" ? new Promise(() => {}) : invoke(cmd, args);
    });
  }
  await page.addInitScript((onboarding) => {
    if (!onboarding) window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  }, onboarding);
  await page.goto("/");
}

const input = (page: Page) => page.getByPlaceholder("Search clusters, resources, actions…");

/** Mod+K from wherever the focus is now. */
async function openPalette(page: Page) {
  await pressMod(page, "KeyK");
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
  await pressTab(page);
  await pressTab(page);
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

  await expect(page.getByRole("heading", { name: "Logs", level: 1 })).toHaveCount(0);

  await openPalette(page);
  await page.keyboard.type("tail logs");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(prefs).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Logs", level: 1 })).toBeVisible();
  expect(await inert(page.locator("main"))).toBe(false);
});

// The palette's cluster rows show Mod+1–5: pressed with the palette open over
// Preferences, the switch closes the palette, and its connecting overlay is on
// top of everything, as Esc assumes when it cancels the switch first.
test("Mod+2 with the palette open over Preferences: the connecting overlay is on top and Esc cancels it", async ({
  page,
}) => {
  await boot(page, { stagingHangs: true });
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  await openPalette(page);

  await pressMod(page, "Digit2");
  const overlay = page.getByRole("status").filter({ hasText: "Connecting to staging" });
  await expect(overlay).toBeVisible();
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  const cancel = overlay.getByRole("button", { name: "Cancel" });
  expect(await topmostAtCentre(cancel)).toBe(true);
  expect(await inert(cancel)).toBe(false);
  expect(await inert(prefs)).toBe(true);

  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  await expect(page.locator("header").first().getByRole("button", { name: /^prod-aks/ })).toBeVisible();
  // Preferences is still open, and holds the keyboard again.
  await expect(prefs).toBeVisible();
  expect(await inert(prefs)).toBe(false);
  await expect.poll(() => prefs.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});

test("Mod+, with the palette open closes the palette and opens Preferences on top", async ({ page }) => {
  await boot(page);
  await openPalette(page);
  await pressMod(page, "Comma");
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();
  expect(await topmostAtCentre(prefs.getByRole("heading", { name: "Preferences" }))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
});

test("Mod+K with a menu open closes the menu; Esc then gives the focus back to the menu's button", async ({ page }) => {
  await boot(page);
  const trigger = page.getByRole("button", { name: /^Namespace/ });
  await trigger.click();
  await expect(page.getByRole("combobox", { name: "Filter namespaces" })).toBeVisible();

  await openPalette(page);
  await expect(page.getByRole("combobox", { name: "Filter namespaces" })).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

// While a switch connects, the control that had the focus under the overlay
// (inert, but Chromium leaves the focus on it) must not take Enter or Space.
test("Enter during a switch started from Preferences does not reach Preferences; Tab reaches Cancel, Esc cancels", async ({
  page,
}) => {
  await boot(page, { stagingHangs: true });
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  const close = prefs.getByRole("button", { name: "Close" });
  await close.focus();

  await pressMod(page, "Digit2");
  const overlay = page.getByRole("status").filter({ hasText: "Connecting to staging" });
  await expect(overlay).toBeVisible();
  await expect.poll(() => overlay.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(prefs).toBeVisible();
  await expect(overlay).toBeVisible();

  await pressTab(page);
  await expect(overlay.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(overlay).toHaveCount(0);
  await expect(prefs).toBeVisible();
  await expect(close).toBeFocused();
});

test("Mod+K with More log options open closes that menu too", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Open logs" }).click();
  const more = page.getByTestId("log-toolbar").getByRole("button", { name: "More log options" });
  await more.click();
  await expect(page.getByRole("menu", { name: "More log options" })).toBeVisible();

  await openPalette(page);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(more).toBeFocused();
});

// WebKit does not focus a button on click, and the menu takes the focus a frame
// after it is drawn. Mod+K in between once left Esc with nowhere to put it (#786).
test("Mod+K before More log options has taken the focus still gives it back to its button", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Open logs" }).click();
  const more = page.getByTestId("log-toolbar").getByRole("button", { name: "More log options" });
  await expect(more).toBeVisible();
  // Hold the frames back until the palette is open.
  await page.evaluate(() => {
    const w = window as unknown as { __releaseFrames: () => void };
    const real = window.requestAnimationFrame.bind(window);
    const held: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (frame) => held.push(frame);
    w.__releaseFrames = () => {
      window.requestAnimationFrame = real;
      for (const frame of held) real(frame);
    };
  });
  await more.click();
  const menu = page.getByRole("menu", { name: "More log options" });
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.contains(document.activeElement))).toBe(false);

  await pressMod(page, "KeyK");
  await expect(input(page)).toBeVisible();
  await page.evaluate(() => (window as unknown as { __releaseFrames: () => void }).__releaseFrames());
  await expect(input(page)).toBeFocused();
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(more).toBeFocused();
});

for (const { menu, selector } of [
  { menu: "the cluster menu", selector: "[data-cluster-chip]" },
  { menu: "the profile menu", selector: 'button[title^="Profile: "]' },
]) {
  test(`Mod+, with ${menu} open closes it; Esc then gives the focus back to its button`, async ({ page }) => {
    await boot(page);
    const trigger = page.locator(selector);
    await trigger.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await pressMod(page, "Comma");
    const prefs = page.getByRole("dialog", { name: "Preferences" });
    await expect(prefs).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(prefs).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}
