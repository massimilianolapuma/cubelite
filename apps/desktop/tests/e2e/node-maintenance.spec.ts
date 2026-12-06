// Node maintenance, delivery 1 (#664 §3): a cordoned node is recognisable in
// the Nodes list and in its panel, and its taints are listed. The Tauri mock
// answers list_nodes from NODES (tauri-mock.ts): node-1 NotReady, aks-pool1-0
// Ready, aks-pool1-1 cordoned with three taints.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

async function boot(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
  await page.getByRole("complementary").getByText("Nodes", { exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Nodes" })).toBeVisible();
}

/** The row of a node, a button named after it. */
const row = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}\\b`) });

test("a cordoned node reads Ready, SchedulingDisabled in the warn tone, between Ready and NotReady", async ({ page }) => {
  await boot(page);
  const badge = (name: string) => row(page, name).locator("[data-state]");
  await expect(badge("aks-pool1-1")).toHaveText("Ready, SchedulingDisabled");
  await expect(badge("aks-pool1-1")).toHaveAttribute("data-state", "warn");
  await expect(badge("aks-pool1-0")).toHaveText("Ready");
  await expect(badge("aks-pool1-0")).toHaveAttribute("data-state", "ok");
  await expect(badge("node-1")).toHaveAttribute("data-state", "err");

  const chips = page.getByRole("group", { name: "Filter by status" });
  await expect(chips.getByRole("button", { name: /Cordoned/ })).toContainText("1");

  await page.getByRole("button", { name: /^Sort by Status/ }).click();
  const names = await page.locator("[data-testid='list-scroller'] [role='button']").evaluateAll((rows) =>
    rows.map((r) => r.textContent?.trim().split(/\s/)[0] ?? ""),
  );
  const order = names.filter((n) => n === "node-1" || n.startsWith("aks-"));
  expect([order, [...order].reverse()]).toContainEqual(["aks-pool1-0", "aks-pool1-1", "node-1"]);
});

test("the panel of a cordoned node says it takes no new pods and lists its taints", async ({ page }) => {
  await boot(page);
  await row(page, "aks-pool1-1").click();
  const panel = page.getByRole("dialog", { name: "aks-pool1-1" });
  const hero = panel.locator("[data-hero]");
  await expect(hero).toHaveAttribute("data-hero", "warning");
  await expect(hero.getByText("Ready · cordoned", { exact: true })).toBeVisible();
  await expect(hero.getByText("Takes no new pods.", { exact: true })).toBeVisible();
  await expect(hero.locator("[data-glyph='warn']")).toHaveCount(1);

  const taints = panel.getByRole("list", { name: "Taints" }).getByRole("listitem");
  await expect(taints).toHaveText([
    /^node\.kubernetes\.io\/unschedulable\s*NoSchedule$/,
    /^dedicated=gpu\s*NoSchedule$/,
    /^CriticalAddonsOnly\s*PreferNoSchedule$/,
  ]);

  // A node without taints has no Taints section.
  await panel.getByRole("button", { name: "Close" }).click();
  await row(page, "aks-pool1-0").click();
  const plain = page.getByRole("dialog", { name: "aks-pool1-0" });
  await expect(plain.locator("[data-hero]")).toHaveAttribute("data-hero", "none");
  await expect(plain.getByText("Taints", { exact: true })).toHaveCount(0);
});
