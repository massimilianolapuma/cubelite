// "Remember namespaces" (#704 §10): a cluster reopens with its namespaces after
// a restart and a switch away and back, and what the user is told of one that is
// gone. When each selection is written is in namespace-memory.svelte.test.ts.
import { type Page } from "@playwright/test";
import { test, expect, focusVisible } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const [PROD, STAGING] = FIXTURES.contexts;
const NAMES = ["default", "payments", "shop-api", "shop-web"];
const named = (names: string[]) => names.map((name) => ({ name, phase: "Active" }));
const CLUSTER = {
  namespaces: named(NAMES),
  pods: NAMES.map((namespace) => ({ ...FIXTURES.pods[0], name: `pod-${namespace}`, namespace })),
  // staging answers here: the switch to it must work.
  probes: { [STAGING.name]: { reachable: true, version: "v1.30.2", node_count: 1, pod_count: 1, issue_pod_count: 0, capacity: null, error: null } },
} as Partial<typeof FIXTURES>;
const SWITCH = "cubelite.namespaces.remember";
const MAP = "cubelite.namespaces.byContext";

type Calls = { __calls: { cmd: string; args: Record<string, unknown> }[] };

/** `remembered`: what an earlier start left, with the switch on; written once, not at each reload. */
async function boot(page: Page, remembered: Record<string, unknown> | null = null, path = "/") {
  await page.addInitScript(tauriMockScript(CLUSTER));
  await page.addInitScript(
    ([on, map, saved]) => {
      type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      const w = window as unknown as { __TAURI_INTERNALS__: Internals } & Calls;
      const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
      w.__calls = [];
      w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
        w.__calls.push({ cmd, args: args ?? {} });
        return invoke(cmd, args);
      };
      if (window.localStorage.getItem("cubelite.onboardingSeen") !== null) return;
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      if (saved === null) return;
      window.localStorage.setItem(on, "true");
      window.localStorage.setItem(map, saved);
    },
    [SWITCH, MAP, remembered === null ? null : JSON.stringify(remembered)] as const,
  );
  await page.goto(path);
}

const connected = (page: Page) => expect(page.getByTestId("connection-state")).toHaveText("Connected");
const chip = (page: Page) => page.locator("[data-namespace-chip]");
const field = (page: Page) => page.getByRole("combobox", { name: "Filter namespaces" });
const menu = (page: Page) => page.getByRole("dialog", { name: "Namespace" });
const box = (page: Page, name: string) => page.getByRole("option", { name: new RegExp(`^${name}`) }).locator("[data-box]");
const highlighted = (page: Page) => page.locator('[role="option"][data-highlighted]');
const line = (page: Page) => page.locator("[data-left-out]");
const toast = (page: Page, text: string) => page.locator("[data-tone]").filter({ hasText: text });
const goToPods = (page: Page) => page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
const saved = (page: Page) => page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) ?? "null"), MAP);
/** The namespaces each pod list was asked for on `cluster`, since the page loaded. */
const podLists = (page: Page, cluster: string) =>
  page.evaluate(
    (c) => (window as unknown as Calls).__calls.filter((x) => x.cmd === "list_pods" && x.args.context === c).map((x) => x.args.namespaces),
    cluster,
  );

async function switchTo(page: Page, name: string) {
  await page.getByRole("button", { name: new RegExp(`^${name}`) }).first().click();
  await expect(page.getByRole("dialog", { name: /Connecting/ })).toHaveCount(0);
  await connected(page);
}

async function choose(page: Page, ...names: string[]) {
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  for (const name of names) await box(page, name).click();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveCount(0);
}

async function toggleRemember(page: Page) {
  await page.getByRole("button", { name: "Preferences" }).click();
  await page.getByRole("switch", { name: "Remember namespaces" }).click();
}

test("on: a reload and a switch away and back reopen the cluster with its set, and nothing is asked for all", async ({ page }) => {
  await boot(page);
  await connected(page);
  await toggleRemember(page);
  await expect(page.locator("[data-remembered]")).toHaveText(/^\s*Remembered for 1 cluster ·\s+Forget all\s*$/);
  await page.keyboard.press("Escape");
  await choose(page, "shop-api", "shop-web");
  expect(await saved(page)).toEqual({ [PROD.name]: { names: ["shop-api", "shop-web"] } });

  await page.reload();
  await connected(page);
  await expect(chip(page)).toHaveAccessibleName("Namespaces: shop-api and shop-web");
  const asked = await podLists(page, PROD.name);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((names) => JSON.stringify(names) === '["shop-api","shop-web"]')).toBe(true);
  await goToPods(page);
  await expect(page.getByText(/^pod-/)).toHaveText(["pod-shop-api", "pod-shop-web"]);

  await switchTo(page, STAGING.name);
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
  await choose(page, "payments");
  await switchTo(page, PROD.name);
  await expect(chip(page)).toHaveAccessibleName("Namespaces: shop-api and shop-web");
  await expect(page.getByText(/^pod-/)).toHaveText(["pod-shop-api", "pod-shop-web"]);
  await switchTo(page, STAGING.name);
  await expect(chip(page)).toHaveAccessibleName("Namespace: payments");
  // No toast, no line: nothing is gone.
  await expect(page.locator("[data-tone=warn]")).toHaveCount(0);
});

test("off: a reload and a switch back open on all namespaces, and nothing is saved", async ({ page }) => {
  await boot(page);
  await connected(page);
  await choose(page, "shop-api", "shop-web");
  await switchTo(page, STAGING.name);
  await switchTo(page, PROD.name);
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
  await choose(page, "shop-api");
  await page.reload();
  await connected(page);
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
  expect(await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.includes("namespaces.")))).toEqual([]);
});

test("a remembered namespace that is gone: a toast, a line in the menu, the set without it", async ({ page }) => {
  await boot(page, { [PROD.name]: { names: ["shop-api", "shop-old", "shop-web"] } });
  const told = toast(page, `shop-old is no longer on ${PROD.name}, so it was left out. Showing shop-api and shop-web.`);
  await expect(told).toHaveCount(1);
  await expect(chip(page)).toHaveAccessibleName("Namespaces: shop-api and shop-web");
  expect(await saved(page)).toEqual({ [PROD.name]: { names: ["shop-api", "shop-web"] } });
  await goToPods(page);
  await expect(page.getByText(/^pod-/)).toHaveText(["pod-shop-api", "pod-shop-web"]);

  await chip(page).click();
  await expect(line(page).locator("[data-seen]")).toHaveText("shop-old is no longer on this cluster, so it was left out.");
  await expect(field(page)).toHaveAccessibleDescription(/^shop-old is no longer on this cluster/);
  // The keys go through the rows as without it.
  await expect(field(page)).toBeFocused();
  await expect(highlighted(page)).toHaveText(/shop-api/);
  await page.keyboard.press("Home");
  await expect(highlighted(page)).toHaveText(/All namespaces/);
  await page.keyboard.press("ArrowDown");
  await expect(highlighted(page)).toHaveText(/shop-api/);
  // A press on the line leaves the menu open and the focus in the field.
  await line(page).click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.press("Escape");

  await switchTo(page, STAGING.name);
  await expect(told).toHaveCount(0);
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await expect(line(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Back there, the menu still says it; the toast was once.
  await switchTo(page, PROD.name);
  await chip(page).click();
  await expect(line(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(told).toHaveCount(0);
  // Said once: the memory has followed.
  await page.reload();
  await connected(page);
  await expect(chip(page)).toHaveAccessibleName("Namespaces: shop-api and shop-web");
  await expect(page.locator("[data-tone=warn]")).toHaveCount(0);
});

const LONG = (i: number) => `team-${i}-`.padEnd(63, "x");
for (const [what, gone] of [
  ["200 names", Array.from({ length: 199 }, (_, i) => `old-${i}`)],
  ["names of 63 characters", [LONG(1), LONG(2), LONG(3), LONG(4)]],
] as const) {
  test(`800 x 600, ${what} gone: the menu fits, its list keeps rows in view and scrolls with the keys`, async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await boot(page, { [PROD.name]: { names: [...gone, "shop-api"] } });
    await connected(page);
    await chip(page).click();
    await expect(line(page)).toBeVisible();
    await menu(page).evaluate((n) => Promise.allSettled(n.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));
    const whole = (await menu(page).boundingBox())!;
    expect(whole.x).toBeGreaterThanOrEqual(0);
    expect(whole.x + whole.width).toBeLessThanOrEqual(800);
    expect(whole.y + whole.height).toBeLessThanOrEqual(600);
    expect(await line(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // Read with the field, whole, though the line itself names three.
    await expect(field(page)).toHaveAccessibleDescription(new RegExp(`${gone.toSorted().at(-1)} are no longer on this cluster`));
    expect((await page.getByRole("listbox").boundingBox())!.height).toBeGreaterThanOrEqual(3 * 36);
    for (const key of ["End", "Home"]) {
      await page.keyboard.press(key);
      await expect(highlighted(page)).toBeInViewport({ ratio: 0.98 });
      await expect(page.locator("[data-namespace-keys]")).toBeInViewport({ ratio: 1 });
    }
  });
}

test("Preferences: Forget all by keyboard empties the memory and keeps the switch, which does not move", async ({ page }) => {
  await boot(page, { [PROD.name]: { names: ["shop-api"] }, [STAGING.name]: { names: null } });
  await connected(page);
  await page.getByRole("button", { name: "Preferences" }).click();
  const toggle = page.getByRole("switch", { name: "Remember namespaces" });
  await expect(toggle).toBeChecked();
  const forget = page.getByRole("button", { name: "Forget all" });
  await focusVisible(page, forget);
  // By layout, not as drawn: the dialog may still be scaling in.
  const offset = () => toggle.evaluate((el) => (el as HTMLElement).offsetTop - el.closest("section")!.offsetTop);
  const before = await offset();
  await page.keyboard.press("Enter");
  await expect(toast(page, "Forgot the namespaces of 2 clusters")).toBeVisible();
  await expect(forget).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeChecked();
  expect(await offset()).toBe(before);
  expect(await saved(page)).toBeNull();
  await page.keyboard.press("Escape");
  await expect(chip(page)).toHaveAccessibleName("Namespace: shop-api");
  await page.reload();
  await connected(page);
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
});

test("a pop-out log window writes neither key, whatever it finds there", async ({ page }) => {
  // An entry this version cannot read: a write from there would lose it.
  const map = { [PROD.name]: { names: ["shop-old"] }, other: { names: null, except: ["x"] } };
  await page.addInitScript(() => {
    const w = window as unknown as { __written: string[] };
    w.__written = [];
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      w.__written.push(key);
      set.call(this, key, value);
    };
  });
  await boot(page, map, "/?logWindow=default%2Fapi-0");
  // Loaded again, so that only the window itself has written.
  await page.reload();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { __written: string[] }).__written.filter((key) => key.includes("namespaces.")))).toEqual([]);
  expect(await saved(page)).toEqual(map);
});
