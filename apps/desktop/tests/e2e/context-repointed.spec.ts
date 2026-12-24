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
const LOADED = "Its data was loaded again, its port forwards and logs were stopped";

test("a delete confirmed after the file changed, before the app was told: refused, said, and the lists reload", async ({ page }) => {
  await boot(page);
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
  await repoint(page);
  await page.getByRole("dialog", { name: "Delete Pod" }).getByRole("button", { name: "Delete Pod" }).click();
  await expect(page.getByText(`Delete failed: ${REFUSED} ${LOADED}`)).toBeVisible();
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
  // The watch then tells of the same edit: one press, one message.
  await page.evaluate(() => window.__emitTauriEvent?.("kubeconfig-changed", { paths: ["/home/test/.kube/config"] }));
  await expect(page.locator("[data-modal-keep] [data-tone]")).toHaveCount(1);
  await expect(page.getByText("api-0", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.__podDeletes ?? [])).toEqual([]);

  // The new server is one never seen: a Production name starts read-only there (#809).
  await page.getByText("lab-0", { exact: true }).click();
  await expect(page.getByRole("dialog", { name: "lab-0" }).getByRole("button", { name: "Delete" })).toHaveAccessibleDescription(
    "prod-aks is read-only",
  );
});

test("a scale held in the debounce while the file changes is not sent on", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  const scale = page.getByRole("button", { name: /^Scale up/ }).first();
  await expect(scale).toBeVisible();
  await repoint(page);
  await scale.click();
  await expect(page.getByText(`Scale failed: ${REFUSED} ${LOADED}`)).toBeVisible();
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

test("the same address with another CA is another cluster: a delete is refused there too", async ({ page }) => {
  await boot(page);
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
  await page.evaluate(() => {
    window.__repointed = { "prod-aks": { ca: "other", pods: [{ name: "lab-0", namespace: "default" }] } };
  });
  await page.getByRole("dialog", { name: "Delete Pod" }).getByRole("button", { name: "Delete Pod" }).click();
  await expect(page.getByText(`Delete failed: ${REFUSED} ${LOADED}`)).toBeVisible();
  await expect(page.getByText("lab-0", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__podDeletes ?? [])).toEqual([]);
});

test("after a reload of the window, a drain on the cluster the name had before is told, shown and stopped", async ({ page }) => {
  const [context] = FIXTURES.contexts;
  await boot(page, {
    listedDrains: [
      {
        id: "old",
        kubeconfig_path: FIXTURES.kubeconfig.spec,
        context: "prod-aks",
        expected: { ...context, cluster_server: "https://old:6443" },
        node: "aks-pool1-1",
        progress: {
          node: "aks-pool1-1",
          cordon: { state: "done" },
          arrived: [],
          pods: [{ namespace: "default", name: "api-0", state: "evicting" }],
          end: null,
        },
      },
    ],
  });
  const toast = page.locator("[data-modal-keep] [data-tone]").filter({ hasText: "aks-pool1-1 is still being drained on the previous server of prod-aks" });
  await toast.getByRole("button", { name: "Show" }).click();
  const dialog = page.getByRole("dialog", { name: /aks-pool1-1/ });
  await expect(dialog.getByTestId("drain-context")).toContainText("The previous server of prod-aks");
  await dialog.getByRole("button", { name: /^Stop/ }).click();
  await expect.poll(() => page.evaluate(() => window.__drainStops ?? [])).toEqual(["old"]);
});
