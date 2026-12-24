// A context name can come to mean another server: another kubeconfig file wins
// it, or its file changed. Nothing of the old server stays on screen or can be
// acted on, in the app the user sees; the stores' side is in
// src/lib/stores/repointed-context.svelte.test.ts.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, SECRETS, tauriMockScript } from "./tauri-mock";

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

// #808: the file changed and the app has not been told yet, so the old rows are still on screen.
const REFUSED = "prod-aks now means another server in the kubeconfig. Nothing was done.";

test("a delete confirmed after the file changed, before the app was told: refused, said, and the lists reload", async ({ page }) => {
  await boot(page);
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
  await repoint(page);
  await page.getByRole("dialog", { name: "Delete Pod" }).getByRole("button", { name: "Delete Pod" }).click();
  await expect(page.getByText(`Delete failed: ${REFUSED}`)).toBeVisible();
  await expect(page.getByText(`Your last action was not done. ${MOVED}`)).toBeVisible();
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
  await expect(page.getByText("api-0", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.__podDeletes ?? [])).toEqual([]);

  // What is done on the new rows goes to the new server.
  await page.getByText("lab-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "lab-0" }).getByRole("button", { name: "Delete" }).click();
  await page.getByRole("dialog", { name: "Delete Pod" }).getByRole("button", { name: "Delete Pod" }).click();
  await expect(page.getByText("Pod lab-0 deleted")).toBeVisible();
  expect(await page.evaluate(() => window.__podDeletes?.map((d) => (d as { expected?: { cluster_server?: string } }).expected?.cluster_server))).toEqual([
    "https://lab:6443",
  ]);
});

test("a scale held in the debounce while the file changes is not sent on", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  const scale = page.getByRole("button", { name: /^Scale up/ }).first();
  await expect(scale).toBeVisible();
  await repoint(page);
  await scale.click();
  await expect(page.getByText(`Scale failed: ${REFUSED}`)).toBeVisible();
  await expect(page.getByText(`Your last action was not done. ${MOVED}`)).toBeVisible();
});

test("a Secret's value is not read from another server", async ({ page }) => {
  await boot(page, { secrets: SECRETS });
  const secrets = page.getByRole("complementary").getByText("Secrets", { exact: true });
  if (!(await secrets.isVisible())) await page.getByRole("complementary").getByRole("button", { name: /^Config \d+$/ }).click();
  await secrets.click();
  await repoint(page);
  await page.getByRole("button", { name: /^Reveal/ }).first().click();
  await expect(page.getByText(`Your last action was not done. ${MOVED}`)).toBeVisible();
  expect(await page.evaluate(() => window.__secretReveals ?? [])).toEqual([]);
});
