// A deployment's rollout history end to end (#663 §3.1, §3.2) and the
// rollback to an earlier revision (§3.3), against the Tauri mock: it answers
// deployment_history and compare_revisions for default/api from API_HISTORY and
// API_COMPARISONS, and rollback_deployment as the core would (tauri-mock.ts).
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { LONG_ENV, tauriMockScript } from "./tauri-mock";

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
  // The button went: the focus is on the first row it showed.
  await expect(row(section, 3)).toBeFocused();
  await expect(row(section, 3)).toHaveAccessibleName(/^Revision 3\b/);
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
  // The keyboard is in the dialog: its title has the focus.
  await expect(dialog.getByRole("heading", { name: "Revision 5 · api" })).toBeFocused();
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

  // A long variable name wraps in its column: every value keeps its room.
  const widths = await changes.locator("li").evaluateAll((items) =>
    items.map((li) => (li.lastElementChild as HTMLElement).getBoundingClientRect().width),
  );
  for (const width of widths) expect(width).toBeGreaterThan(160);
  await expect(changes.locator(`[data-change="worker/Env ${LONG_ENV}"]`)).toContainText("false → true");

  const yaml = dialog.getByRole("region", { name: "Other differences in the pod template" });
  await expect(yaml).toContainText("spec.template.metadata.annotations");
  await expect(yaml.locator('[data-op="removed"]')).toHaveText('− prometheus.io/scrape: "false"');
  await expect(yaml.locator('[data-op="added"]').first()).toHaveText(/^\+ checksum\/config: /);
  await expect(yaml.locator('[data-op="added"]').last()).toHaveText('+ prometheus.io/scrape: "true"');
  // A long line wraps inside its card, nothing cut at the edge; what wraps starts after the sign.
  const card = yaml.locator("[data-hunk-path]").first();
  const fit = await card.evaluate((el) => {
    const pre = el.querySelector("pre")!;
    const line = el.querySelector<HTMLElement>('[data-op="added"]')!;
    const box = el.getBoundingClientRect();
    const rects = [...line.getClientRects()];
    return {
      overflow: pre.scrollWidth - pre.clientWidth,
      inside: rects.every((r) => r.right <= box.right + 0.5),
      wrapped: line.getBoundingClientRect().height > parseFloat(getComputedStyle(line).lineHeight) * 1.5,
    };
  });
  expect(fit).toEqual({ overflow: 0, inside: true, wrapped: true });

  // The dialog's one primary action: the rollback, through its review.
  await expect(dialog.getByRole("button", { name: "Roll back to revision 5" })).toBeEnabled();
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

  // Esc closes the comparison before the panel under it, the focus back on the row.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog", { name: "api" })).toBeVisible();
  await expect(row(section, 7)).toBeFocused();
});

test("a switch whose context write fails while the history loads: the history reads again", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    const w = window as unknown as { __TAURI_INTERNALS__: Internals; __historyReads: number };
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    w.__historyReads = 0;
    w.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      // The history answers while the switch runs; the switch then fails its write.
      if (cmd === "deployment_history") {
        w.__historyReads += 1;
        await later(300);
      }
      if (cmd === "set_context" && args?.contextName === "staging") {
        await later(1200);
        throw new Error("kubeconfig is read-only");
      }
      return invoke(cmd, args);
    };
  });
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByRole("button", { name: /^api/ }).first().click();
  const section = page.getByRole("dialog", { name: "api" }).getByRole("region", { name: "History" });
  // The first read is in flight: switch now (the second cluster of the rail).
  await page.keyboard.press("Control+Digit2");
  await expect(page.getByText("Failed to switch context")).toBeVisible();
  // Back on prod-aks, the panel open: its history is read again and shown.
  await expect(row(section, 7)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __historyReads: number }).__historyReads)).toBe(2);
});

test("a user who may not list ReplicaSets reads why in the section", async ({ page }) => {
  await boot(page, { apiHistory: null });
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByRole("button", { name: /^api/ }).first().click();
  const section = page.getByRole("dialog", { name: "api" }).getByRole("region", { name: "History" });
  await expect(section).toContainText("Not allowed to list ReplicaSets in this namespace");
  await expect(section.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

/** Revision 5's comparison, open. */
async function revisionFive(page: Page) {
  const { panel, section } = await history(page);
  await row(section, 5).click();
  const dialog = page.getByRole("dialog", { name: "Revision 5 · api" });
  await expect(dialog.getByRole("list", { name: "Changes" })).toBeVisible();
  return { panel, section, dialog };
}

test("roll back to revision 5 through the review: the dry run, the toast and the history read again", async ({ page }) => {
  await boot(page);
  const { section, dialog } = await revisionFive(page);
  await dialog.getByRole("button", { name: "Roll back to revision 5" }).click();

  const review = page.getByRole("dialog", { name: "Roll back to revision 5 · api" });
  await expect(review).toBeVisible();
  await expect(review.getByRole("heading", { name: "Roll back to revision 5 · api" })).toBeFocused();
  // The rollback's direction: what runs now, then revision 5.
  const changes = review.getByRole("list", { name: "Changes" });
  await expect(changes.locator('[data-change="worker/Image"]')).toContainText(
    "ghcr.io/x/worker:2.1 → ghcr.io/x/worker:2.0.9",
  );
  await expect(changes.locator('[data-change="worker/Memory limit"]')).toContainText("512Mi → 384Mi");
  // The YAML differences are counted, and shown on demand.
  // Counted as fields, as the history's summary counts them.
  await expect(review).toContainText("(and 2 other differences in the pod template)");
  await expect(review.getByRole("region", { name: "Other differences in the pod template" })).toBeHidden();
  await review.getByRole("button", { name: "Show the other differences in the pod template" }).click();
  await expect(review.getByRole("region", { name: "Other differences in the pod template" })).toContainText(
    "prometheus.io/scrape",
  );

  const happens = review.getByRole("list", { name: "What happens" });
  await expect(happens).toContainText("The deployment rolls out: 2 pods are replaced (RollingUpdate, 1 at a time).");
  await expect(happens).toContainText("Revision 5 becomes revision 8, the current one.");
  await expect(happens).toContainText(
    "Memory limit goes back to 384Mi, which CubeLite had raised: the override mark no longer applies.",
  );
  await expect(review.getByRole("region", { name: "Dry run" })).toContainText("The cluster accepts this change.");

  await review.getByRole("button", { name: "Roll back", exact: true }).click();
  await expect(review).toBeHidden();
  // The cluster is on screen: the toast does not name it (#685).
  await expect(page.getByText("api rolled back to revision 5 (now revision 8)")).toBeVisible();
  // The history read again: revision 5 is back as 8, the current one, and its row has the focus.
  await expect(row(section, 8)).toBeFocused();
  await expect(row(section, 8)).toContainText("current");
  await expect(row(section, 8)).toContainText("was 5");
  await expect(row(section, 7)).not.toContainText("current");
  expect(await page.evaluate(() => window.__rollbacks)).toEqual([
    expect.objectContaining({ revision: 5, generation: 3, dryRun: true, context: "prod-aks" }),
    expect.objectContaining({ revision: 5, generation: 3, dryRun: false, context: "prod-aks" }),
  ]);
});

test("a deployment changed during the review: the review is built again and asks again", async ({ page }) => {
  await boot(page, { rollbackChangedOnce: true });
  const { dialog } = await revisionFive(page);
  await dialog.getByRole("button", { name: "Roll back to revision 5" }).click();
  const review = page.getByRole("dialog", { name: "Roll back to revision 5 · api" });
  await expect(review.getByRole("region", { name: "Dry run" })).toContainText("The cluster accepts this change.");
  await review.getByRole("button", { name: "Roll back", exact: true }).click();

  const pinned = review.getByRole("region", { name: "Dry run" });
  await expect(pinned).toContainText("The deployment changed while you were reviewing. Check the changes again.");
  await expect(pinned).toContainText("The cluster accepts this change.");
  await expect(review.getByRole("heading", { name: "Roll back to revision 5 · api" })).toBeFocused();
  await expect(page.getByText(/rolled back to revision 5/)).toHaveCount(0);
  await review.getByRole("button", { name: "Roll back", exact: true }).click();
  await expect(page.getByText("api rolled back to revision 5 (now revision 8)")).toBeVisible();
  const generations = await page.evaluate(() => window.__rollbacks?.map((a) => [a.generation, a.dryRun]));
  expect(generations).toEqual([
    [3, true],
    [3, false],
    [4, true],
    [4, false],
  ]);
});

test("a dry run the cluster refuses says why in its words, Roll back off", async ({ page }) => {
  const why = 'admission webhook "policy.example" denied the request: images must be signed';
  await boot(page, { rollbackDryRunError: why });
  const { dialog } = await revisionFive(page);
  await dialog.getByRole("button", { name: "Roll back to revision 5" }).click();
  const review = page.getByRole("dialog", { name: "Roll back to revision 5 · api" });
  await expect(review.getByRole("region", { name: "Dry run" }).getByRole("status")).toContainText(why);
  await expect(review.getByRole("button", { name: "Roll back", exact: true })).toHaveAttribute("aria-disabled", "true");
  // Back to the comparison.
  await review.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Revision 5 · api" })).toBeVisible();
});

test("on a read-only cluster the rollback carries the lock reason, and nothing is sent", async ({ page }) => {
  await boot(page, { clusterAccess: { "prod-aks": "read_only" } });
  const { panel, dialog } = await revisionFive(page);
  const button = dialog.getByRole("button", { name: "Roll back to revision 5" });
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(button).toHaveAccessibleDescription("prod-aks is read-only");
  // The panel under it says so in its footer, with the way out.
  await expect(panel.getByTestId("read-only-notice")).toContainText("prod-aks is read-only");
  await button.click({ force: true });
  await expect(page.getByRole("dialog", { name: /Roll back to revision 5 · api/ })).toHaveCount(0);
  expect(await page.evaluate(() => window.__rollbacks)).toBeUndefined();
});
