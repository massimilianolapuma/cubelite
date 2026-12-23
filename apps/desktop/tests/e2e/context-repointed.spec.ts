// A context name can come to mean another server: another kubeconfig file wins
// it, or its file changed. Nothing of the old server stays on screen or can be
// acted on, in the app the user sees; the stores' side is in
// src/lib/stores/repointed-context.svelte.test.ts.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const MOVED =
  "prod-aks changed in the kubeconfig: its data was loaded again, its port forwards and logs were stopped";

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
  });
  await page.goto("/");
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await expect(page.getByText("api-0", { exact: true })).toBeVisible();
}

/** The kubeconfig now gives prod-aks the server of another cluster, which runs one pod. */
const repoint = (page: Page) =>
  page.evaluate(() => {
    window.__repointed = { "prod-aks": { server: "https://lab:6443", pods: [{ name: "lab-0", namespace: "default" }] } };
  });

test("a changed file: the panel and the Delete pod dialog close, and the new server's pods show", async ({ page }) => {
  await boot(page);
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Pod" });
  await expect(dialog).toBeVisible();

  await repoint(page);
  await page.evaluate(() => window.__emitTauriEvent?.("kubeconfig-changed", { paths: ["/home/test/.kube/config"] }));
  await expect(page.getByText(MOVED)).toBeVisible();
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
  await expect(page.getByText("api-0", { exact: true })).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Pods" })).toBeVisible();
  expect(await page.evaluate(() => window.__podDeletes ?? [])).toEqual([]);
});

test("a changed file that leaves the context as it is: the open panel stays", async ({ page }) => {
  await boot(page);
  await page.getByText("api-0", { exact: true }).click();
  await page.evaluate(() => window.__emitTauriEvent?.("kubeconfig-changed", { paths: ["/home/test/.kube/config"] }));
  await expect(page.getByText("Kubeconfig updated")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "api-0" })).toBeVisible();
  await expect(page.getByText(MOVED)).toHaveCount(0);
});

test("a file added in Preferences that wins the context: the lists behind show the new server", async ({ page }) => {
  await boot(page);
  await page.getByLabel("Preferences").click();
  await repoint(page);
  await page.getByRole("button", { name: "Add file…" }).click();
  await expect(page.getByText(MOVED)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
  await expect(page.getByText("api-0", { exact: true })).toHaveCount(0);
});

test("a file found in ~/.kube takes the context: it is closed, and opens on a click", async ({ page }) => {
  // Default resolution: ~/.kube/config and what is beside it. The user listed none of it.
  await boot(page, { kubeconfig: { ...FIXTURES.kubeconfig, origin: "default", primary: "/home/test/.kube/config" } });
  await page.getByText("api-0", { exact: true }).click();
  await page.evaluate(() => {
    window.__repointed = {
      "prod-aks": { server: "https://lab:6443", source: "/home/test/.kube/dropped.yaml", pods: [{ name: "lab-0", namespace: "default" }] },
    };
    window.__probed = [];
  });
  await page.evaluate(() => window.__emitTauriEvent?.("kubeconfig-changed", { paths: ["/home/test/.kube/dropped.yaml"] }));
  await expect(
    page.getByText(
      "prod-aks now comes from another kubeconfig file, /home/test/.kube/dropped.yaml. It was closed, with its port forwards and logs: open it to use it.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "All Clusters" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "api-0" })).toHaveCount(0);
  const card = page.getByRole("button", { name: "prod-aks, Unknown, not checked until you open it" });
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => window.__probed)).toEqual([]);

  await card.click();
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
});
