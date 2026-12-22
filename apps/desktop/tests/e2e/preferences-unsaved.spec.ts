// Preferences with unsaved edits asks before it closes (#747): Esc, the close
// button, the backdrop and a view chosen in the command palette name what is
// not saved and let the user keep editing or discard it.
import { type Page } from "@playwright/test";
import { test, expect, inWebKit, pressMod } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

const URL = "https://es.example.com:9243";

async function boot(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/**
 * Preferences open, an Elasticsearch URL typed and not saved, the focus in the
 * field. `fromKeyboard`: opened with Enter instead of a click.
 */
async function editElasticUrl(page: Page, { fromKeyboard = false } = {}) {
  const button = page.getByRole("button", { name: "Preferences" });
  if (fromKeyboard) {
    await button.focus();
    await page.keyboard.press("Enter");
  } else {
    await button.click();
  }
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  const form = page.getByTestId("elastic-prefs");
  await form.getByRole("radio", { name: "External" }).click();
  const field = form.getByLabel("Elasticsearch URL");
  await field.fill(URL);
  await expect(field).toBeFocused();
  return { prefs, field };
}

const question = (page: Page) => page.getByRole("dialog", { name: "Discard unsaved changes?" });

test("Esc asks; Keep editing keeps the text and the focus in the field", async ({ page }) => {
  await boot(page);
  const { prefs, field } = await editElasticUrl(page);

  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  await expect(question(page).getByRole("list", { name: "Unsaved changes" })).toContainText(
    /Elasticsearch for \S+/,
  );
  await expect(question(page).getByRole("button", { name: "Keep editing" })).toBeFocused();
  await expect(prefs).toBeVisible();

  await question(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(question(page)).toHaveCount(0);
  await expect(prefs).toBeVisible();
  await expect(field).toHaveValue(URL);
  await expect(field).toBeFocused();

  // Esc on the question is Keep editing too.
  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  await expect(prefs).toBeVisible();
  await expect(field).toHaveValue(URL);
  await expect(field).toBeFocused();
});

test("Discard changes closes Preferences and the edit is gone", async ({ page }) => {
  await boot(page);
  // On macOS WebKit gives a clicked button no focus, as Mac apps do, so there
  // would be none to give back: there Preferences is opened from the keyboard.
  const { prefs } = await editElasticUrl(page, { fromKeyboard: inWebKit(page) });
  await prefs.getByRole("button", { name: "Close" }).first().click();
  await expect(question(page)).toBeVisible();
  await question(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(question(page)).toHaveCount(0);
  await expect(prefs).toHaveCount(0);
  // The focus goes back to what opened Preferences.
  await expect(page.getByRole("button", { name: "Preferences" })).toBeFocused();

  await page.getByRole("button", { name: "Preferences" }).click();
  await expect(page.getByTestId("elastic-prefs").getByLabel("Elasticsearch URL")).toHaveCount(0);
});

test("nothing unsaved: Esc closes Preferences with no question", async ({ page }) => {
  await boot(page);
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
  await expect(question(page)).toHaveCount(0);
});

test("a view chosen in the palette over unsaved Preferences waits for the answer", async ({ page }) => {
  await boot(page);
  const { prefs, field } = await editElasticUrl(page);
  const logs = page.getByRole("heading", { name: "Logs", level: 1 });

  // Keep editing: Preferences stays, the view does not change.
  await pressMod(page, "KeyK");
  await page.keyboard.type("tail logs");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(question(page)).toBeVisible();
  await expect(question(page).getByRole("button", { name: "Keep editing" })).toBeFocused();
  await question(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(prefs).toBeVisible();
  await expect(field).toHaveValue(URL);
  await expect(field).toBeFocused();
  await expect(logs).toHaveCount(0);

  // Discard: Preferences closes and the view chosen shows.
  await pressMod(page, "KeyK");
  await page.keyboard.type("tail logs");
  await page.keyboard.press("Enter");
  await expect(question(page)).toBeVisible();
  await question(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(prefs).toHaveCount(0);
  await expect(logs).toBeVisible();
  expect(await page.locator("main").evaluate((el) => el.closest("[inert]") !== null)).toBe(false);
});

test("Mod+2 over unsaved Preferences asks before the switch; Discard switches, Preferences stays", async ({ page }) => {
  await boot(page);
  const { prefs, field } = await editElasticUrl(page);
  const form = page.getByTestId("elastic-prefs");
  await expect(form).toContainText("for prod-aks");

  await pressMod(page, "Digit2");
  await expect(question(page)).toBeVisible();
  await expect(question(page)).toContainText("switch to staging");
  await expect(question(page).getByRole("button", { name: "Keep editing" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question(page)).toHaveCount(0);
  await expect(field).toHaveValue(URL);
  await expect(field).toBeFocused();
  await expect(form).toContainText("for prod-aks");

  await pressMod(page, "Digit2");
  await question(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(question(page)).toHaveCount(0);
  await expect(prefs).toBeVisible();
  await expect(form).toContainText("for staging");
  await expect(form.getByLabel("Elasticsearch URL")).toHaveCount(0);
});

test("environment names typed and refused: Esc in the field asks and keeps the text", async ({ page }) => {
  await boot(page);
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await prefs.getByRole("button", { name: "Environment names" }).click();
  const staging = prefs.getByRole("textbox", { name: "Staging" });
  await staging.fill("stg, prod");
  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  await expect(question(page).getByRole("list", { name: "Unsaved changes" })).toContainText(
    "Environment names for Staging",
  );
  await question(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(prefs).toBeVisible();
  await expect(staging).toHaveValue("stg, prod");
  await expect(staging).toBeFocused();
});

test("environment names: clean text saves on Esc with no question; words left out ask", async ({ page }) => {
  await boot(page);
  const prefsButton = page.getByRole("button", { name: "Preferences" });
  await prefsButton.click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await prefs.getByRole("button", { name: "Environment names" }).click();
  const staging = prefs.getByRole("textbox", { name: "Staging" });
  const before = await staging.inputValue();
  await staging.fill(`${before}, stage9`);
  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
  await expect(question(page)).toHaveCount(0);

  await prefsButton.click();
  await prefs.getByRole("button", { name: "Environment names" }).click();
  await expect(staging).toHaveValue(`${before}, stage9`);
  await staging.fill(`${before}, foo-bar`);
  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  await expect(question(page).getByRole("list", { name: "Unsaved changes" })).toContainText(
    'Left out "foo-bar": letters and digits only',
  );
  await question(page).getByRole("button", { name: "Keep editing" }).click();
  await expect(staging).toHaveValue(`${before}, foo-bar`);
  await expect(staging).toBeFocused();
});

test("Discard on a switch question: once the switch has ended the focus is back where it was", async ({ page }) => {
  await boot(page);
  await editElasticUrl(page);
  const profileName = page.getByLabel("Profile name");
  await profileName.fill("ops");
  await expect(profileName).toBeFocused();
  await pressMod(page, "Digit2");
  await question(page).getByRole("button", { name: "Discard changes" }).click();
  await expect(page.getByTestId("elastic-prefs")).toContainText("for staging");
  await expect(page.getByTestId("connection-state")).toHaveText(/Connected|Unreachable/);
  await expect(profileName).toBeFocused();
});
