// A deployment's rollout history end to end (#663 §3.1, §3.2), read only,
// against the Tauri mock: it answers deployment_history and compare_revisions
// for default/api from API_HISTORY and API_COMPARISONS (tauri-mock.ts).
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

type Overrides = Parameters<typeof tauriMockScript>[0];

async function boot(page: Page, overrides: Overrides = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/** api's panel, its History section once the revisions are in. */
async function history(page: Page) {
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByRole("button", { name: /^api/ }).first().click();
  const panel = page.getByRole("dialog", { name: "api" });
  await expect(panel).toBeVisible();
  const section = panel.getByRole("region", { name: "History" });
  await expect(section.locator("[data-revision]").first()).toBeVisible();
  return { panel, section };
}

/**
 * The dialog is drawn over everything, whole in the window: the topmost thing
 * at its title, and inside the window. A modal rendered inside the sliding
 * panel would be clipped by it.
 */
async function expectOnTop(dialog: ReturnType<Page["locator"]>) {
  const seen = await dialog.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const title = el.querySelector("h2")?.getBoundingClientRect() ?? box;
    const hit = document.elementFromPoint(title.left + 8, title.top + title.height / 2);
    return {
      hit: hit !== null && el.contains(hit),
      inside: box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
    };
  });
  expect(seen).toEqual({ hit: true, inside: true });
}

const row = (section: ReturnType<Page["locator"]>, n: number) => section.locator(`[data-revision="${n}"]`);

test("History lists the revisions newest first, and expands the older ones in place", async ({ page }) => {
  await boot(page);
  const { section } = await history(page);
  await section.scrollIntoViewIfNeeded();

  await expect(section.getByText("6 revisions")).toBeVisible();
  await expect(section.locator("[data-revision]")).toHaveCount(4);
  await expect(row(section, 7)).toContainText("current");
  await expect(row(section, 7)).toContainText("worker 2.0.9 → 2.1");
  await expect(row(section, 7)).toContainText("2 h ago");
  await expect(row(section, 6)).toContainText("worker env +2 · memory limit");
  await expect(row(section, 6)).toContainText('"raise worker pool"');
  await expect(row(section, 5)).toContainText("2 pods running");
  await expect(row(section, 5)).toContainText("worker 2.0.8 → 2.0.9");
  await expect(row(section, 4)).toContainText("was 2");
  await expect(row(section, 4)).toContainText("envoy 1.28 → 1.29");
  await expect(section).toContainText("Kubernetes keeps the last 10 old revisions of this deployment.");

  await section.getByRole("button", { name: "Show 2 older" }).click();
  await expect(section.locator("[data-revision]")).toHaveCount(6);
  // The oldest kept has nothing before it: its line lists its images.
  await expect(row(section, 1)).toContainText("worker 2.0.7 · envoy 1.28");
});

test("a revision opens its comparison with the current one, and Close gives the focus back to its row", async ({
  page,
}) => {
  await boot(page);
  const { section } = await history(page);
  await row(section, 5).click();

  const dialog = page.getByRole("dialog", { name: "Revision 5 · api" });
  await expect(dialog).toBeVisible();
  await expectOnTop(dialog);
  await expect(dialog.getByTestId("revision-context")).toContainText("default · prod-aks · 3 days ago");
  await expect(dialog).toContainText("Compared with revision 7, current");

  const changes = dialog.getByRole("list", { name: "Changes" });
  await expect(changes.locator('[data-change="worker/Image"]')).toContainText(
    "ghcr.io/x/worker:2.0.9 → ghcr.io/x/worker:2.1",
  );
  // A variable read from a Secret reads as its reference, never a value.
  await expect(changes.locator('[data-change="worker/Env API_KEY"]')).toContainText(
    "– → secret api-credentials · API_KEY",
  );
  await expect(changes.locator('[data-change="worker/Memory limit"]')).toContainText("384Mi → 512Mi");
  await expect(changes.locator('[data-change="init:envoy"]')).toContainText("envoy init (unchanged)");

  const yaml = dialog.getByRole("region", { name: "Other differences in the pod template" });
  await expect(yaml).toContainText("spec.template.metadata.annotations");
  await expect(yaml.locator('[data-op="removed"]')).toHaveText('− prometheus.io/scrape: "false"');
  await expect(yaml.locator('[data-op="added"]')).toHaveText('+ prometheus.io/scrape: "true"');

  // Read only for now: the rollback comes with the review step.
  await expect(dialog.getByRole("button", { name: /Roll back/ })).toHaveCount(0);
  expect(await page.evaluate(() => window.__revisionCompares)).toEqual([
    expect.objectContaining({ namespace: "default", name: "api", from: 5, to: 7, context: "prod-aks" }),
  ]);

  await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(dialog).toBeHidden();
  await expect(row(section, 5)).toBeFocused();
});

test("the current revision's row compares it with the one before it, without a rollback", async ({ page }) => {
  await boot(page);
  const { section } = await history(page);
  await row(section, 7).click();

  const dialog = page.getByRole("dialog", { name: "Revision 7 · api" });
  await expect(dialog).toContainText("Compared with revision 6, before it");
  const changes = dialog.getByRole("list", { name: "Changes" });
  await expect(changes.locator('[data-change="worker/Image"]')).toContainText(
    "ghcr.io/x/worker:2.0.9 → ghcr.io/x/worker:2.1",
  );
  await expect(changes.locator('[data-change="init:envoy"]')).toContainText("(unchanged)");
  await expect(dialog.getByRole("region", { name: "Other differences in the pod template" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /Roll back/ })).toHaveCount(0);

  // Esc closes the comparison before the panel under it.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: "api" })).toBeVisible();
});

test("a user who may not list ReplicaSets reads why in the section", async ({ page }) => {
  await boot(page, { apiHistory: null });
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByRole("button", { name: /^api/ }).first().click();
  const section = page.getByRole("dialog", { name: "api" }).getByRole("region", { name: "History" });
  await expect(section).toContainText("Not allowed to list ReplicaSets in this namespace");
  await expect(section.getByRole("button", { name: "Retry" })).toHaveCount(0);
});
