// A port forward the backend starts after the cluster was left is stopped and
// told (src/lib/stores/portforward.svelte.test.ts has the store's side).
import { test, expect, pressMod } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

test("a forward still starting when the switch lands is stopped, and a toast says so", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    tauriMockScript({
      probes: {
        staging: { reachable: true, version: "v1.30.2", node_count: 1, pod_count: 4, issue_pod_count: 0, capacity: null, error: null },
      },
    }),
  );
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.__holdForwards = true;
  });
  await page.goto("/");
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await page.getByText("api-0", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await panel.getByLabel("Remote port").fill("8080");
  await panel.getByRole("button", { name: "Forward", exact: true }).click();
  await expect.poll(() => page.evaluate(() => typeof window.__answerForwards)).toBe("function");

  await pressMod(page, "Digit2");
  await expect(page.locator("header").first().getByRole("button", { name: /^staging/ })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => window.__answerForwards?.());

  await expect(page.getByText("Port forward to api-0 on prod-aks stopped: the cluster changed")).toBeVisible();
  expect(await page.evaluate(() => window.__forwardStops)).toEqual(["default/api-0"]);
  // staging has a pod of the same name: no forward is shown for it.
  await page.getByText("api-0", { exact: true }).click();
  await expect(panel.getByRole("button", { name: "Forward", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
});
