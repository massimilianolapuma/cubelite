// What a cluster can send that CubeLite does not take whole: the states a user
// sees when a limit is reached.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}) {
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

const aside = (page: Page) => page.locator("aside").first();

test("a Helm release over the size limit keeps its row and says why it has no chart", async ({ page }) => {
  const release = {
    name: "web",
    namespace: "default",
    revision: 3,
    status: "deployed",
    chart: "nginx-15.1.2",
    app_version: "1.27",
    updated: "2026-07-10T09:00:00Z",
    too_large: false,
  };
  await boot(page, { helmReleases: [release, { ...release, name: "huge", chart: null, app_version: null, too_large: true }] });
  await aside(page).getByRole("button", { name: /^Workloads/ }).click();
  await aside(page).getByText("Helm Releases", { exact: true }).click();
  await expect(page.getByText("nginx-15.1.2")).toBeVisible();
  await expect(page.getByText("huge", { exact: true })).toBeVisible();
  const why = page.getByText("too large to read");
  await expect(why).toHaveCount(1);
  // Read whole in its column, not cut.
  expect(await why.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});
