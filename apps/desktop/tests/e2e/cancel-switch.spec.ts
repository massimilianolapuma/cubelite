import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

// Cancel on the connecting overlay goes back to the cluster you came from
// (#693): active again, its context written back, its lists loaded. Each point
// a switch can be cancelled at is covered by the clusters store unit tests.

type SwitchWindow = { __contextWrites: string[] };

async function boot(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    const w = window as unknown as { __TAURI_INTERNALS__: Internals } & SwitchWindow;
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    w.__contextWrites = [];
    w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      // staging never answers its probe: a switch to it waits on the overlay (#308).
      if (cmd === "probe_cluster" && args?.context === "staging") return new Promise(() => {});
      if (cmd === "set_context") w.__contextWrites.push(String(args?.contextName));
      return invoke(cmd, args);
    };
  });
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

const contextWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as SwitchWindow).__contextWrites);

test("Cancel while a cluster does not answer goes back to the cluster you were on, its lists loaded", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await expect(page.getByText("api-0", { exact: true })).toBeVisible();
  const chip = (name: RegExp) => page.locator("header").first().getByRole("button", { name });

  // The shortcut for the second cluster of the rail (the e2e user agent is Windows).
  await page.keyboard.press("Control+Digit2");
  const overlay = page.getByRole("status").filter({ hasText: "Connecting to staging" });
  await expect(overlay).toBeVisible();
  // The switch has made staging active and cleared prod-aks's lists.
  await expect(chip(/^staging/)).toBeVisible();
  await expect(page.getByText("api-0", { exact: true })).toHaveCount(0);
  // staging has not answered: the chip does not carry prod-aks's Connected (#712).
  const linkState = page.getByTestId("connection-state");
  await expect(linkState).toHaveText("Connecting");
  if (process.env.SHOT_712) await page.screenshot({ path: process.env.SHOT_712 });

  await overlay.getByRole("button", { name: "Cancel" }).click();

  await expect(overlay).toHaveCount(0);
  await expect(chip(/^prod-aks/)).toBeVisible();
  await expect(linkState).toHaveText("Connected");
  await expect(page.getByText("api-0", { exact: true })).toBeVisible();
  await expect(page.getByText("Cluster unreachable")).toHaveCount(0);
  // The kubeconfig names prod-aks again.
  await expect.poll(() => contextWrites(page)).toEqual(["staging", "prod-aks"]);
});
