// A context the user has never opened is not contacted: a probe runs its
// kubeconfig's exec plugin and sends its credentials, and a file dropped in
// ~/.kube is merged by itself. The rail, All Clusters and the palette say so.
import { type Page } from "@playwright/test";
import { test, expect, pressMod } from "./fixtures";
import { FIXTURES, stagingOpened, tauriMockScript } from "./tauri-mock";

const probed = (page: Page) => page.evaluate(() => [...new Set(window.__probed ?? [])].sort());

async function boot(page: Page, saved: Record<string, unknown> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(
    tauriMockScript({
      probes: {
        staging: { reachable: true, version: "v1.30.2", node_count: 1, pod_count: 4, issue_pod_count: 0, capacity: null, error: null },
      },
    }),
  );
  await page.addInitScript((entries) => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    for (const [key, value] of Object.entries(entries)) {
      // As it was at the first start: a reload keeps what the app has saved since.
      if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, JSON.stringify(value));
    }
  }, saved);
  await page.goto("/");
}

test("one never opened is not probed, says so, and is once it was opened, also after a restart", async ({ page }) => {
  await boot(page);
  const rail = page.getByRole("navigation", { name: "Clusters" });
  const staging = rail.getByRole("button", { name: "staging, not checked until you open it" });
  await expect(staging).toHaveAttribute("title", / · Not checked until you open it \(/);
  await expect(rail.getByRole("button", { name: "prod-aks, connected" })).toBeVisible();

  await page.getByLabel("All Clusters").click();
  const card = page.getByRole("button", { name: "staging, Unknown, not checked until you open it" });
  await expect(card.getByText("Not checked until you open it")).toBeVisible();
  await expect.poll(() => probed(page)).toEqual(["prod-aks"]);

  await card.click();
  await expect(rail.getByRole("button", { name: "staging, connected" })).toBeVisible();
  // Its version comes with its first health, not a minute later.
  await expect(page.locator("header").first().getByText("v1.30.2")).toBeVisible();
  await expect.poll(() => probed(page)).toEqual(["prod-aks", "staging"]);

  await page.reload();
  await expect(rail.getByRole("button", { name: "staging, connected" })).toBeVisible();
  await expect.poll(() => probed(page)).toEqual(["prod-aks", "staging"]);
});

test("the palette names it as not opened", async ({ page }) => {
  await boot(page);
  await page.getByRole("button", { name: "Search & switch…" }).click();
  await expect(page.locator('[data-cluster-row="staging"]')).toContainText("not checked until you open it");
});

test("opened by the same name on another server: not probed", async ({ page }) => {
  await boot(page, { "cubelite.openedContexts": [
      { name: "staging", server: "https://the-old-one:6443", ca: null, source: "/home/test/.kube/team.yaml", clusterSource: "/home/test/.kube/team.yaml", userSource: "/home/test/.kube/team.yaml" },
    ] });
  await expect(page.getByRole("button", { name: "staging, not checked until you open it" })).toBeVisible();
  await expect.poll(() => probed(page)).toEqual(["prod-aks"]);
});

test("after the upgrade, one that had answered before goes on being checked", async ({ page }) => {
  await boot(page, { "cubelite.lastSeen": { staging: "2026-12-01T00:00:00Z" } });
  await expect(page.getByRole("button", { name: "staging, connected" })).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem("cubelite.openedContexts"))).toContain("https://staging:6443");
});

test("a context opened before is checked from the start", async ({ page }) => {
  await page.addInitScript(stagingOpened);
  await boot(page);
  await expect(page.getByRole("button", { name: "staging, connected" })).toBeVisible();
});

/** No current context, and none opened before: the app starts with no cluster open. */
async function bootWithNone(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript({ contexts: FIXTURES.contexts.map((c) => ({ ...c, is_active: false })) }));
  await page.addInitScript(() => window.localStorage.setItem("cubelite.onboardingSeen", "true"));
  await page.goto("/");
}

test("with no current context and none opened, nothing is contacted: All Clusters is shown", async ({ page }) => {
  await bootWithNone(page);
  await expect(page.getByRole("heading", { level: 1, name: "All Clusters" })).toBeVisible();
  await expect(page.getByText("Not checked until you open it")).toHaveCount(2);
  expect(await probed(page)).toEqual([]);
});

test("no cluster open: every view says so and leads to All Clusters, and nothing is counted", async ({ page }) => {
  await bootWithNone(page);
  await expect(page.getByRole("heading", { level: 1, name: "All Clusters" })).toBeVisible();
  // No cluster: no namespace to choose either.
  await expect(page.locator("[data-namespace-chip]")).toHaveCount(0);

  const none = page.getByRole("heading", { level: 1, name: "No cluster open" });
  for (const view of ["Overview", "Pods", "Nodes", "Secrets", "Roles", "Logs"]) {
    await pressMod(page, "KeyK");
    await page.getByRole("combobox").fill(view);
    await page.getByRole("option", { name: new RegExp(`^${view}`) }).first().click();
    await expect(none, view).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading"), view).toHaveCount(1);
    await expect(page.getByRole("main").locator("[aria-busy], [data-placeholder]"), view).toHaveCount(0);
  }
  await expect(page.getByTestId("nav-count")).toHaveCount(0);

  await page.getByRole("main").getByRole("button", { name: "All Clusters" }).press("Enter");
  // The button went with its view: the keyboard goes on from the new one's title.
  await expect(page.getByRole("heading", { level: 1, name: "All Clusters" })).toBeFocused();
  expect(await probed(page)).toEqual([]);

  // The shortcut of a cluster opens it, as from any view.
  await pressMod(page, "Digit1");
  await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
  await expect(page.locator("[data-namespace-chip]")).toBeVisible();
});
