// #740: with no kubeconfig at start the app still watches where the contexts
// would come from, so a kubeconfig created later loads without a restart; a
// kubeconfig that cannot be read says so, from where it was read.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

async function boot(page: Page, error: Record<string, unknown>) {
  await page.addInitScript(tauriMockScript());
  await page.addInitScript((e) => {
    window.__kubeconfigError = e;
    window.localStorage.removeItem("cubelite.onboardingSeen");
  }, error);
  await page.goto("/");
}

test("a kubeconfig created after a start without one loads its contexts", async ({ page }) => {
  await boot(page, {
    kind: "missing",
    origin: "default",
    spec: "/home/test/.kube/config",
    message: "kubeconfig file not found: /home/test/.kube/config",
  });
  const dialog = page.getByRole("dialog", { name: "Welcome to CubeLite" });
  await expect(dialog.getByText("No kubeconfig context found")).toBeVisible();
  await expect(dialog.getByText("/home/test/.kube/config")).toBeVisible();
  // Behind it, no kubeconfig is "no clusters", not a read error.
  await expect(page.getByTestId("no-clusters")).toBeAttached();
  await expect(page.getByText("Could not read the kubeconfig")).toHaveCount(0);
  // The watch started anyway, on the default resolution (no custom list).
  expect(await page.evaluate(() => window.__kubeconfigWatches)).toEqual([{ customPaths: [] }]);

  // ~/.kube/config appears: the backend's watch reports it.
  await page.evaluate(() => {
    window.__kubeconfigError = null;
    window.__emitTauriEvent?.("kubeconfig-changed", { paths: ["/home/test/.kube/config"] });
  });
  await expect(dialog.getByText("2 contexts found")).toBeVisible();
  await expect(dialog.getByText("No kubeconfig context found")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("list", { name: "Clusters" }).getByText("prod-aks")).toBeVisible();
});

test("a malformed KUBECONFIG file reads as unreadable, from KUBECONFIG", async ({ page }) => {
  await boot(page, {
    kind: "unreadable",
    origin: "env",
    spec: "/home/test/bad.yaml",
    message: "failed to parse kubeconfig: did not find expected key at line 3",
  });
  const dialog = page.getByRole("dialog", { name: "Welcome to CubeLite" });
  await expect(dialog.getByText("Could not read the kubeconfig")).toBeVisible();
  await expect(dialog.getByText("failed to parse kubeconfig: did not find expected key at line 3")).toBeVisible();
  await expect(dialog.getByText("/home/test/bad.yaml")).toBeVisible();
  await expect(dialog.getByText("No kubeconfig context found")).toHaveCount(0);
  // Preferences names the same origin.
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Open Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs.getByText("From KUBECONFIG")).toBeVisible();
});
