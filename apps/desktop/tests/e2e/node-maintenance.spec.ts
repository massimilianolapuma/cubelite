// Node maintenance (#664): delivery 1 (§3), a cordoned node is recognisable in
// the Nodes list and in its panel, and its taints are listed; delivery 2 (§4),
// cordon and uncordon from the panel. The Tauri mock answers list_nodes from
// NODES (tauri-mock.ts): node-1 NotReady, aks-pool1-0 Ready, aks-pool1-1
// cordoned with three taints; set_node_schedulable updates them, the cordon's
// taint a second later, as the node lifecycle controller does.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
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

/** The toast of a write: an alert or a status line at the bottom. */
const toast = (page: Page, text: string) => page.getByText(text, { exact: true });

test("cordon then uncordon from the panel: pending, the toast, and the list and the panel follow", async ({ page }) => {
  await boot(page, { nodeWriteMs: 600 });
  await row(page, "aks-pool1-0").click();
  const panel = page.getByRole("dialog", { name: "aks-pool1-0" });
  const footer = panel.locator("footer");
  await expect(footer.getByTestId("read-only-notice")).toHaveCount(0);

  const cordon = footer.getByRole("button", { name: "Cordon" });
  await cordon.click();
  await expect(cordon).toHaveAttribute("aria-busy", "true");
  await expect(toast(page, "aks-pool1-0 cordoned: it takes no new pods.")).toBeVisible();
  const uncordon = footer.getByRole("button", { name: "Uncordon" });
  await expect(uncordon).toBeVisible();
  await expect(uncordon).not.toHaveAttribute("aria-busy");
  await expect(panel.locator("[data-hero]").getByText("Ready · cordoned", { exact: true })).toBeVisible();
  const badge = row(page, "aks-pool1-0").locator("[data-state]");
  await expect(badge).toHaveText("Ready, SchedulingDisabled");
  await expect(badge).toHaveAttribute("data-state", "warn");
  // The controller's taint is not there yet on the first read after the
  // write (the mock adds it a second later); the second read brings it.
  const taints = panel.getByRole("list", { name: "Taints" });
  await expect(taints).toHaveCount(0);
  await expect(taints.getByRole("listitem")).toHaveText([/^node\.kubernetes\.io\/unschedulable\s*NoSchedule$/]);

  await uncordon.click();
  await expect(toast(page, "aks-pool1-0 uncordoned: it takes new pods again.")).toBeVisible();
  await expect(footer.getByRole("button", { name: "Cordon" })).toBeVisible();
  await expect(panel.locator("[data-hero]")).toHaveAttribute("data-hero", "none");
  await expect(badge).toHaveText("Ready");
  await expect(badge).toHaveAttribute("data-state", "ok");
  // The same lag the other way: the taint goes on the second read.
  await expect(taints.getByRole("listitem")).toHaveCount(1);
  await expect(panel.getByText("Taints", { exact: true })).toHaveCount(0);

  const writes = await page.evaluate(() => window.__nodeWrites);
  expect(writes).toEqual([
    expect.objectContaining({ name: "aks-pool1-0", schedulable: false, context: "prod-aks" }),
    expect.objectContaining({ name: "aks-pool1-0", schedulable: true, context: "prod-aks" }),
  ]);
});

test("a refusal of RBAC is the toast's sentence, and the node stays as it was", async ({ page }) => {
  const message = "You are not allowed to change nodes on prod-aks.";
  await boot(page, { nodeWriteError: { kind: "not_allowed", message } });
  await row(page, "aks-pool1-1").click();
  const footer = page.getByRole("dialog", { name: "aks-pool1-1" }).locator("footer");
  await footer.getByRole("button", { name: "Uncordon" }).click();
  await expect(toast(page, message)).toBeVisible();
  await expect(footer.getByRole("button", { name: "Uncordon" })).not.toHaveAttribute("aria-busy");
  await expect(row(page, "aks-pool1-1").locator("[data-state]")).toHaveText("Ready, SchedulingDisabled");
});

test("on a read-only cluster Cordon and Uncordon carry the lock reason, under the notice", async ({ page }) => {
  await boot(page, { clusterAccess: { "prod-aks": "read_only" } });
  const reason = "prod-aks is read-only";
  for (const [name, action] of [
    ["aks-pool1-0", "Cordon"],
    ["aks-pool1-1", "Uncordon"],
  ] as const) {
    await row(page, name).click();
    const panel = page.getByRole("dialog", { name });
    await expect(panel.getByTestId("read-only-notice")).toHaveText(/prod-aks is read-only\s*Make writable/);
    const control = panel.locator("footer").getByRole("button", { name: action });
    await expect(control).toHaveAttribute("aria-disabled", "true");
    await expect(control).toHaveAttribute("title", reason);
    await expect(control).toHaveAccessibleDescription(reason);
    // A press does nothing (forced: Playwright will not press an aria-disabled control).
    await control.click({ force: true });
    await panel.getByRole("button", { name: "Close" }).click();
  }
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__nodeWrites ?? [])).toEqual([]);
  await expect(row(page, "aks-pool1-0").locator("[data-state]")).toHaveText("Ready");
});
