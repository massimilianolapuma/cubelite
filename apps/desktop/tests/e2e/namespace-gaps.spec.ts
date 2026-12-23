// What a list says of the namespaces that did not answer (#704 §8): the rows of
// the others and a line above them; a refusal of all of them; a dead cluster.
import { type Page } from "@playwright/test";
import { test, expect, focusVisible } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const [PROD, STAGING] = FIXTURES.contexts;
const names = (n: number) => Array.from({ length: n }, (_, i) => `team-${String(i).padStart(2, "0")}`);
const deployIn = (namespace: string, name: string) => ({ ...FIXTURES.deployments[0], name, namespace });
const podIn = (namespace: string, name: string) => ({ ...FIXTURES.pods[0], name, namespace });
const DEAD = "kubernetes client error: ServiceError: client error (Connect): tcp connect error: Connection refused (os error 61)";

type Fixtures = typeof FIXTURES;
type MockWindow = {
  __mockFixtures: Fixtures;
  __calls: { cmd: string; args: Record<string, unknown> }[];
  __emitTauriEvent?: (name: string, payload: unknown) => void;
};

/** `all` namespaces on the cluster, `allowed` of them to this user, whose pods list cluster-wide. */
function cluster(all: string[], allowed: string[]): Partial<Fixtures> {
  return {
    contexts: [{ ...PROD, namespace: allowed[0] }, STAGING],
    namespaces: all.map((name) => ({ name, phase: "Active" })),
    rbac: { [PROD.name]: { allowed, namespaces: true, allPods: true } },
    pods: allowed.map((ns) => podIn(ns, `pod-${ns}`)),
    deployments: allowed.map((ns) => deployIn(ns, `web-${ns}`)),
  };
}

async function boot(page: Page, overrides: Partial<Fixtures>) {
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    const w = window as unknown as { __TAURI_INTERNALS__: Internals } & MockWindow;
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    w.__calls = [];
    w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      w.__calls.push({ cmd, args: args ?? {} });
      return invoke(cmd, args);
    };
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
  });
  await page.goto("/");
}

const open = (page: Page, view: string) =>
  page.getByRole("complementary").locator("[data-nav]").filter({ hasText: new RegExp(`^\\s*${view}`) }).first().click();
const line = (page: Page) => page.getByTestId("not-shown");
const chip = (page: Page) => page.locator("header").first().getByRole("button", { name: /^Namespace/ });
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as unknown as MockWindow).__calls.filter((x) => x.cmd === c).map((x) => x.args.namespaces), cmd);
/** Changes what the mock answers from now on, then reloads the lists as a watch event does. */
async function become(page: Page, change: Partial<Fixtures>) {
  const before = (await calls(page, "list_pods")).length;
  await page.evaluate((c) => {
    const w = window as unknown as MockWindow;
    Object.assign(w.__mockFixtures, c);
    w.__emitTauriEvent?.("resource-updated", {});
  }, change);
  await expect.poll(async () => (await calls(page, "list_pods")).length).toBeGreaterThan(before);
}

test("Deployments of all namespaces refused, one namespace refused: the others' rows, and the line", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page, cluster(["billing", "payments", "shop"], ["billing", "shop"]));
  await open(page, "Deployments");
  await expect(page.getByText("web-billing", { exact: true })).toBeVisible();
  await expect(page.getByText("web-shop", { exact: true })).toBeVisible();
  await expect(line(page)).toHaveText("Not shown: deployments in payments. You are not allowed to list them.");
  await expect(line(page).getByRole("button")).toHaveCount(0);
  // One request for all, and one for the namespaces one by one: no command each.
  expect((await calls(page, "list_deployments")).slice(0, 2)).toEqual([null, ["billing", "payments", "shop"]]);

  // The Overview counts two of three, and says so once.
  await open(page, "Overview");
  await expect(line(page)).toHaveCount(1);
  await expect(line(page)).toContainText("in payments (not allowed).");
});

for (const size of [
  { width: 1280, height: 800 },
  { width: 800, height: 600 },
]) {
  test(`${size.width} x ${size.height}, 3 of 80 namespaces allowed: the line is short, all the names a key away, and a reload moves nothing`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const all = names(80);
    await boot(page, cluster(all, all.slice(0, 3)));
    await open(page, "Deployments");
    const row = page.getByText("web-team-00", { exact: true });
    await expect(row).toBeVisible();
    await expect(line(page)).toHaveText(
      "Not shown: deployments in team-03, team-04, team-05 and 74 more. You are not allowed to list them.",
    );
    const box = (await line(page).boundingBox())!;
    // Two lines of text at most, inside the window, above the column headers.
    expect(box.height).toBeLessThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    expect(box.y + box.height).toBeLessThanOrEqual((await page.locator(".list-head").boundingBox())!.y);

    // A reload: watched frame by frame, the row never moves.
    await row.evaluate((el) => {
      const seen = ((window as unknown as { __tops: number[] }).__tops = [] as number[]);
      const look = () => {
        seen.push(el.isConnected ? el.getBoundingClientRect().top : -1);
        requestAnimationFrame(look);
      };
      look();
    });
    await become(page, {});
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => new Set((window as unknown as { __tops: number[] }).__tops).size)).toBe(1);

    // By keyboard: the count opens the names, Tab reaches them, they scroll.
    const more = line(page).getByRole("button", { name: "74 more namespaces" });
    await focusVisible(page, more);
    await page.keyboard.press("Enter");
    const names80 = page.getByRole("region", { name: "Namespaces left out" });
    await expect(names80).toBeVisible();
    await expect(names80.getByRole("listitem")).toHaveCount(77);
    await expect(names80.getByText("team-79")).toBeAttached();
    await focusVisible(page, names80);
    if (await names80.evaluate((el) => el.scrollHeight > el.clientHeight)) {
      await page.keyboard.press("End");
      await expect.poll(() => names80.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    }
    await expect(names80.getByText("team-79")).toBeInViewport();
    // The page itself does not scroll sideways for them.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The pointer closes them.
    await more.click();
    await expect(names80).toHaveCount(0);
  });
}

test("a namespace that fails for another reason: the reason, a Retry, and the line goes once it answers", async ({ page }) => {
  await boot(page, {
    ...cluster(["billing", "shop"], ["billing", "shop"]),
    failing: { [PROD.name]: { billing: "connection reset" } },
  });
  await open(page, "Deployments");
  await expect(page.getByText("web-shop", { exact: true })).toBeVisible();
  await expect(line(page)).toContainText("Not shown: deployments in billing: connection reset.");
  await page.evaluate(() => ((window as unknown as MockWindow).__mockFixtures.failing = {}));
  await line(page).getByRole("button", { name: "Retry" }).click();
  await expect(line(page)).toHaveCount(0);
  await expect(page.getByText("web-billing", { exact: true })).toBeVisible();
});

test("one namespace selected and refused: today's words, no line, no count", async ({ page }) => {
  await boot(page, cluster(["billing", "payments"], ["billing"]));
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await chip(page).click();
  await page.getByRole("menuitemradio", { name: /payments/ }).click();
  await expect(chip(page)).toContainText("payments");
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  for (const [view, plural] of [
    ["Deployments", "deployments"],
    ["Jobs", "jobs"],
    ["Pods", "pods"],
  ]) {
    await open(page, view);
    await expect(page.locator('[data-list-state="forbidden"]')).toHaveText(`You are not allowed to list ${plural} in payments.`);
    await expect(line(page)).toHaveCount(0);
  }
  const row = page.getByRole("complementary").locator("[data-nav]").filter({ hasText: /^\s*Pods/ }).first();
  await expect(row).toHaveText(/^\s*Pods\s*$/);
  expect((await calls(page, "list_jobs")).at(-1)).toEqual(["payments"]);
});

test("a cluster that dies with one namespace selected is unreachable, though its lists resolve", async ({ page }) => {
  await boot(page, cluster(["billing", "shop"], ["billing", "shop"]));
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await chip(page).click();
  await page.getByRole("menuitemradio", { name: /shop/ }).click();
  await open(page, "Pods");
  await expect(page.getByText("pod-shop", { exact: true })).toBeVisible();
  // Its lists fail in the one namespace asked: an error with a Retry, not a refusal.
  await become(page, { dead: { [PROD.name]: DEAD } });
  await expect(page.getByRole("alert")).toContainText("Connection refused");
  await expect(line(page)).toHaveCount(0);
  await page.getByRole("button", { name: /^prod-aks AKS/ }).click();
  await page.getByRole("menuitem", { name: "Reconnect" }).click();
  await expect(page.getByText("Cluster unreachable")).toBeVisible();
  await expect(page.getByRole("main")).toContainText("Connection refused");
  expect((await calls(page, "list_pods")).at(-1)).toEqual(["shop"]);
});
