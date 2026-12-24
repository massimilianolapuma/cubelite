// What a cluster can send that CubeLite does not take whole: the states a user
// sees when a limit is reached.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}) {
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/** Opens the Logs view in `mode`; `say` sends it a line of a pod. */
async function openLogs(page: Page, mode: "Raw" | "JSON" | "ECS") {
  await aside(page).getByText("Logs", { exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Logs" })).toBeVisible();
  await page.getByRole("radiogroup", { name: "Log view" }).getByRole("radio", { name: mode }).click();
  const say = (message: string, more: Record<string, unknown> = {}) =>
    page.evaluate(
      (line) => window.__emitTauriEvent?.("log-line", line),
      { pod: "api-0", namespace: "default", time: "2026-08-04T10:00:00Z", level: "info", message, ...more },
    );
  // The view restarts its stream while its lists load, which empties it: say hello until it stays.
  await expect(async () => {
    await say("hello");
    await expect(page.getByText("hello", { exact: true }).first()).toBeVisible({ timeout: 300 });
  }).toPass();
  return say;
}

/** How far the lines go past the edge, at the smallest window the app has and at the usual one. */
async function pastTheEdge(page: Page) {
  const scroller = page.getByTestId("logs-lines").locator(".overflow-y-auto");
  const usual = page.viewportSize()!;
  const past: number[] = [];
  for (const size of [{ width: 800, height: 600 }, usual]) {
    await page.setViewportSize(size);
    past.push(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth));
  }
  return past;
}

const aside = (page: Page) => page.locator("aside").first();

test("a Helm release over the size limit keeps its row and says why it has no chart", async ({ page }) => {
  const release = {
    name: "web",
    namespace: "default",
    revision: 3,
    status: "deployed",
    chart: "nginx-15.1.2",
    app_version: "1.27",
    updated: "2026-07-10T09:00:00Z",
    too_large: false,
  };
  await boot(page, { helmReleases: [release, { ...release, name: "huge", chart: null, app_version: null, too_large: true }] });
  await aside(page).getByRole("button", { name: /^Workloads/ }).click();
  await aside(page).getByText("Helm Releases", { exact: true }).click();
  await expect(page.getByText("nginx-15.1.2")).toBeVisible();
  await expect(page.getByText("huge", { exact: true })).toBeVisible();
  const why = page.getByText("too large to read");
  await expect(why).toHaveCount(1);
  // Read whole in its column, not cut.
  expect(await why.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a log line over the limit is shown in marked parts, other pods between them", async ({ page }) => {
  await boot(page);
  const say = await openLogs(page, "Raw");
  await say(`first ${"x".repeat(256 * 1024 - 100)}`, { part: 1, continues: true });
  await say("another pod", { pod: "web-0" });
  await say("last words", { part: 2 });

  const row = (text: string) => page.locator("[data-level]", { hasText: text });
  await expect(row("last words")).toContainText("part 2, end");
  await expect(row("last words")).toBeInViewport();
  await expect(row("another pod").locator("[data-note]")).toHaveCount(0);
  await expect(row("first x")).toContainText("part 1, continues");
  // The mark is where the part begins, in view with it.
  await page.getByTestId("logs-lines").locator(".overflow-y-auto").evaluate((el) => el.scrollTo(0, 0));
  await expect(page.getByText("part 1, continues")).toBeInViewport();
  expect(await pastTheEdge(page)).toEqual([0, 0]);
});

test("a search in one word of 256 KiB marks it, and the list still answers", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("cubelite.logPanel.wrap", "true"));
  await boot(page);
  await aside(page).getByText("Pods", { exact: true }).click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("button", { name: "Open logs" }).click();
  const panel = page.getByLabel("Pod logs panel");
  await expect(panel).toBeVisible();
  const send = (message: string) =>
    page.evaluate((message) => {
      // The stream's number depends on what was opened before it.
      for (let i = 1; i < 6; i++)
        window.__emitTauriEvent?.(`pod-log-line:${i}`, { pod: "api-0", namespace: "default", time: null, level: "info", message });
    }, message);
  await expect(async () => {
    await send("hello");
    await expect(panel.getByText("hello").first()).toBeVisible({ timeout: 300 });
  }).toPass();
  await send(`${"x".repeat(63)}e`.repeat(4096));
  await panel.getByPlaceholder(/^Search/).fill("e");
  await expect.poll(() => panel.locator("mark").count()).toBeGreaterThanOrEqual(1000);
  await send("still here");
  await expect(panel.getByText("till h")).toBeVisible();
});

for (const mode of ["JSON", "ECS"] as const) {
  test(`a line nested past the limit stops no other line (${mode})`, async ({ page }) => {
    await boot(page);
    const say = await openLogs(page, mode);
    // Each depth on its own: which one an engine's stack gives up on differs.
    const depths = [2000, 2100, 2200, 101, 1000, 5000, 50_000];
    for (const depth of depths) {
      await say(`{"msg":"depth ${depth}","a":${"[".repeat(depth)}1${"]".repeat(depth)}}`);
      await say(`{"msg":"after ${depth}"}`, { pod: "web-0" });
      await expect(page.getByText(`after ${depth}`)).toBeVisible();
    }
    await expect(page.getByText("nested over 100 levels, shown as text")).toHaveCount(depths.length);
    await expect(page.locator("[data-level]", { hasText: '{"msg":"depth 2000"' })).toHaveCount(1);
    // At the smallest window the note takes two lines, between its words.
    const usual = page.viewportSize()!;
    await page.setViewportSize({ width: 800, height: 600 });
    const note = page.getByText("nested over 100 levels, shown as text").last();
    const { lines, split } = await note.evaluate((el) => {
      const text = el.firstChild!;
      const pieces = (from: number, to: number) => {
        const range = document.createRange();
        range.setStart(text, from);
        range.setEnd(text, to);
        return range.getClientRects().length;
      };
      const words = [...text.textContent!.matchAll(/\S+/g)];
      return {
        lines: pieces(0, text.textContent!.length),
        split: words.filter((w) => pieces(w.index, w.index + w[0].length) > 1).map((w) => w[0]),
      };
    });
    expect(split).toEqual([]);
    expect(lines).toBeGreaterThan(1);
    await page.setViewportSize(usual);
    // The text wraps, brackets and all: none of it is past the edge.
    expect(await pastTheEdge(page)).toEqual([0, 0]);
  });

  test(`a line of five hundred objects of a hundred fields opens at once (${mode})`, async ({ page }) => {
    await boot(page);
    const say = await openLogs(page, mode);
    const objects = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`o${i}`, Array.from({ length: 100 }, (_, n) => ({ n }))]),
    );
    await say(JSON.stringify({ msg: "objects", ...objects }));
    const row = page.locator("[data-level]", { hasText: "objects" });
    await row.getByRole("button", { expanded: false }).first().click();
    await expect(row.getByTestId(mode === "ECS" ? "ecs-table" : "json-tree")).toBeVisible();
    expect(await row.locator("*").count()).toBeLessThan(6000);
  });

  test(`a line of forty thousand fields is a row like the others (${mode})`, async ({ page }) => {
    await boot(page);
    const say = await openLogs(page, mode);
    const fields: Record<string, unknown> = { msg: "many fields" };
    for (let i = 0; i < 40_000; i++) fields[`f${i}`] = 1;
    await say(JSON.stringify(fields));
    await say('{"msg":"after"}', { pod: "web-0" });
    await expect(page.getByText("after", { exact: true })).toBeVisible();
    const row = page.locator("[data-level]", { hasText: "many fields" });
    await expect(row).toContainText("… and 39,950 more fields");
    expect(await row.locator("*").count()).toBeLessThan(400);
    // Expanded, the tree shows the first 500 and more on demand.
    await row.getByRole("button", { expanded: false }).first().click();
    const more = row.getByRole("button", { name: /^Show more \([\d,]+ left\)$/ });
    const before = await row.locator("*").count();
    await more.click();
    expect(await row.locator("*").count()).toBeGreaterThan(before + 500);
    expect(await pastTheEdge(page)).toEqual([0, 0]);
  });
}
