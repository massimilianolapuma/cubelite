// The namespace menu with several namespaces (#704): what a set chosen in it
// shows, the keyboard alone, the chip in a narrow window, and the menu's sizes,
// contrast and forced colours. The menu without the namespace list is in
// namespace-rbac.spec.ts; what each key does, in namespace-menu.test.ts.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, focusVisible, needsForcedColours, pressMod, pressTab } from "./fixtures";
import { painted, pixelContrast } from "./pixels";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const [PROD] = FIXTURES.contexts;
const SHOP = ["shop-api", "shop-web", "shop-workers"];
const NAMES = ["default", "kube-system", "payments", ...SHOP];
const named = (names: string[]) => names.map((name) => ({ name, phase: "Active" }));
const podIn = (namespace: string, i = 0) => ({ ...FIXTURES.pods[0], name: `pod-${namespace}-${i}`, namespace });
/** Two pods in shop-web, one in each other namespace. */
const CLUSTER = {
  namespaces: named(NAMES),
  pods: [...NAMES.map((ns) => podIn(ns)), podIn("shop-web", 1)],
  deployments: NAMES.map((namespace) => ({ ...FIXTURES.deployments[0], name: `web-${namespace}`, namespace })),
} as Partial<typeof FIXTURES>;

type MockWindow = {
  __mockFixtures: typeof FIXTURES;
  __calls: { cmd: string; args: Record<string, unknown> }[];
  __emitTauriEvent?: (name: string, payload: unknown) => void;
};

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}, theme = "dark", tint = "teal") {
  await page.addInitScript(tauriMockScript({ ...CLUSTER, ...overrides }));
  await page.addInitScript(
    ([theme, colours]) => {
      type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
      const w = window as unknown as { __TAURI_INTERNALS__: Internals } & MockWindow;
      const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
      w.__calls = [];
      w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
        w.__calls.push({ cmd, args: args ?? {} });
        return invoke(cmd, args);
      };
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      window.localStorage.setItem("cubelite.theme", theme);
      window.localStorage.setItem("cubelite.identityColors", colours);
    },
    [JSON.stringify(theme), JSON.stringify({ [PROD.name]: tint })] as const,
  );
  await page.goto("/");
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
}

const chip = (page: Page) => page.locator("[data-namespace-chip]");
const field = (page: Page) => page.getByRole("combobox", { name: "Filter namespaces" });
const menu = (page: Page) => page.getByRole("dialog", { name: "Namespace" });
const option = (page: Page, name: string | RegExp) =>
  page.getByRole("option", { name: typeof name === "string" ? new RegExp(`^${name}( \\d+ pods?)?$`) : name });
const box = (page: Page, name: string) => option(page, name).locator("[data-box]");
const highlighted = (page: Page) => page.locator('[role="option"][data-highlighted]');
const nav = (page: Page, view: string) =>
  page.getByRole("complementary").locator("[data-nav]").filter({ hasText: new RegExp(`^\\s*${view}`) }).first();
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as unknown as MockWindow).__calls.filter((x) => x.cmd === c).map((x) => x.args.namespaces), cmd);
const settled = (el: Locator) =>
  el.evaluate((n) => Promise.allSettled(n.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));

async function open(page: Page) {
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await settled(menu(page));
}

test("two namespaces checked: their pods and no others, everywhere; all namespaces clears them", async ({ page }) => {
  await boot(page);
  await nav(page, "Pods").click();
  await expect(page.getByText("pod-payments-0", { exact: true })).toBeVisible();
  const before = (await calls(page, "list_pods")).length;
  await open(page);
  await box(page, "shop-web").click();
  await box(page, "payments").click();
  await expect(field(page)).toBeFocused();
  await expect(chip(page)).toHaveAccessibleName("Namespaces: payments and shop-web");
  // Pending: nothing is asked for yet.
  expect(await calls(page, "list_pods")).toHaveLength(before);
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toBeFocused();

  const pods = page.getByText(/^pod-/);
  await expect(pods).toHaveText(["pod-payments-0", "pod-shop-web-0", "pod-shop-web-1"]);
  await expect(nav(page, "Pods")).toHaveText(/^\s*Pods\s*3\s*$/);
  await expect(page.getByRole("button", { name: "Sort by Namespace" })).toBeVisible();
  // One load and one pair of watches for the visit.
  expect((await calls(page, "list_pods")).slice(before)).toEqual([["payments", "shop-web"]]);
  await expect.poll(async () => (await calls(page, "watch_resources")).slice(-2)).toEqual([["payments", "shop-web"], ["payments", "shop-web"]]);

  await page.getByRole("button", { name: "Group by namespace" }).click();
  await expect(page.locator("[data-group]")).toHaveCount(2);
  expect(await page.locator("[data-group]").evaluateAll((els) => els.map((e) => e.getAttribute("data-group")))).toEqual(["payments", "shop-web"]);

  await nav(page, "Overview").click();
  await expect(page.getByRole("region", { name: "Namespaces" }).locator("dl > div")).toHaveText([/Total\s*6/, /Active\s*6/, /Selected\s*2/]);
  await nav(page, "Deployments").click();
  await expect(page.getByText(/^web-/)).toHaveText(["web-payments", "web-shop-web"]);

  // The counts: the selected ones live, the others from the first look at all.
  await open(page);
  await expect(page.getByRole("option")).toHaveText([/^\s*All namespaces\s*7 pods/, /payments\s*1 pod$/, /shop-web\s*2 pods/, /default\s*1 pod$/, /kube-system/, /shop-api/, /shop-workers/]);
  await option(page, "All namespaces").click();
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
  await nav(page, "Pods").click();
  await expect(pods).toHaveCount(7);
  await expect(page.locator("[data-group]")).toHaveCount(6);
});

test("by keyboard alone: a product's namespaces in one go, then one of them, then Tab goes on", async ({ page }) => {
  await boot(page);
  await focusVisible(page, chip(page));
  await page.keyboard.press("ArrowDown");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("shop");
  await expect(highlighted(page)).toHaveText(/Check the 3 shown/);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toBeFocused();
  await expect(chip(page)).toHaveText(/^\s*Namespaces\s*shop-api\s*\+2\s*$/);
  expect((await calls(page, "list_pods")).at(-1)).toEqual(SHOP);

  // Space takes one away, a letter is a letter, and Tab applies and goes on.
  await page.keyboard.press("Space");
  await expect(highlighted(page)).toHaveText(/shop-api/);
  await page.keyboard.press("Space");
  await expect(field(page)).toHaveValue("");
  await pressTab(page);
  await expect(field(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Search & switch/ })).toBeFocused();
  await expect(chip(page)).toHaveAccessibleName("Namespaces: shop-web and shop-workers");
  await expect.poll(async () => (await calls(page, "list_pods")).at(-1)).toEqual(["shop-web", "shop-workers"]);

  // Only this one.
  await chip(page).focus();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("pay");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toHaveAccessibleName("Namespace: payments");
});

test("a click outside, a click on the chip and the palette apply what is checked, once", async ({ page }) => {
  await boot(page);
  const ways: [string, () => Promise<unknown>][] = [
    ["default", () => page.getByRole("heading", { level: 1 }).click()],
    ["kube-system", () => chip(page).click()],
    ["payments", () => pressMod(page, "k")],
  ];
  const expected: string[] = [];
  for (const [name, close] of ways) {
    await open(page);
    const before = (await calls(page, "list_pods")).length;
    await box(page, name).click();
    expected.push(name);
    await close();
    await expect(field(page)).toHaveCount(0);
    await expect.poll(async () => (await calls(page, "list_pods")).slice(before), name).toEqual([expected]);
  }
  await expect(page.getByTestId("command-palette")).toBeVisible();
});

test("one namespace of the set refused: the others' rows, and which one is not shown", async ({ page }) => {
  await boot(page, { rbac: { [PROD.name]: { allowed: ["payments", "shop-web"], namespaces: true, allPods: true } } });
  await nav(page, "Pods").click();
  await open(page);
  for (const name of ["payments", "shop-web", "default"]) await box(page, name).click();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/^pod-/)).toHaveText(["pod-payments-0", "pod-shop-web-0", "pod-shop-web-1"]);
  await expect(page.getByTestId("not-shown")).toContainText("Not shown: pods in default. You are not allowed to list them.");
  // Not counted is not zero: the menu has the number of the last look at all.
  await open(page);
  await expect(option(page, "default")).toHaveText(/default\s*1 pod$/);
});

test("a switch of cluster drops what was checked and not applied", async ({ page }) => {
  await boot(page, { probes: { staging: { reachable: true, version: "v1.30.2", node_count: 1, pod_count: 1, issue_pod_count: 0, capacity: null, error: null } } });
  await open(page);
  await box(page, "payments").click();
  await pressMod(page, "Digit2");
  await expect(page.locator("[data-cluster-chip]")).toContainText("staging");
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toHaveAccessibleName("Namespace: all namespaces");
  expect((await calls(page, "list_pods")).every((ns) => ns === null)).toBe(true);
});

test("a namespace deleted while it is selected stays checked, and the menu says it is gone", async ({ page }) => {
  await boot(page);
  await open(page);
  await box(page, "payments").click();
  await box(page, "shop-api").click();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveCount(0);
  await open(page);
  await page.evaluate((left) => {
    const w = window as unknown as MockWindow;
    w.__mockFixtures.namespaces = left;
    w.__emitTauriEvent?.("resource-updated", {});
  }, named(NAMES.filter((n) => n !== "payments")));
  const row = option(page, /^payments/);
  await expect(row).toHaveText(/payments\s*not on this cluster/);
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(highlighted(page)).toHaveText(/payments/);
  await row.locator("[data-box]").click();
  await page.keyboard.press("Escape");
  await expect(chip(page)).toHaveAccessibleName("Namespace: shop-api");
});

const LONG = "payments-gateway-canary-eu-central-1-blue-green-reconciliations";

for (const [width, height] of [[1100, 700], [800, 600]] as const) {
  test(`${width} x ${height}: the count beside a long first name is whole, the name gives way`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await boot(page, { namespaces: named([...NAMES, LONG]) });
    await open(page);
    for (const name of [LONG, ...SHOP]) await box(page, name).click();
    // Already while it is open.
    const more = chip(page).locator("[data-namespace-more]");
    for (const when of ["open", "closed"]) {
      await expect(more, when).toHaveText("+3");
      const [count, whole] = [(await more.boundingBox())!, (await chip(page).boundingBox())!];
      expect(count.width, when).toBeGreaterThan(10);
      expect(count.x + count.width, when).toBeLessThan(whole.x + whole.width - 12);
      expect(await more.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).display === "inline"), when).toBe(true);
      const value = chip(page).locator("[data-namespace-value]");
      expect(await value.evaluate((el) => el.scrollWidth > el.clientWidth), when).toBe(true);
      expect((await value.boundingBox())!.width, when).toBeGreaterThan(40);
      // The label went first.
      expect(await chip(page).getByText("Namespaces", { exact: true }).evaluate((el) => el.getBoundingClientRect().width), when).toBeLessThanOrEqual(1);
      if (when === "open") await page.keyboard.press("Escape");
      await expect(field(page)).toHaveCount(0);
    }
    expect(await page.locator("header").first().evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

test("800 x 600, 300 namespaces, a 63-character name: the menu fits, only its list scrolls, and does not change width", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const many = Array.from({ length: 299 }, (_, i) => `team-${String(i).padStart(3, "0")}`);
  expect(LONG).toHaveLength(63);
  await boot(page, { namespaces: named([LONG, ...many]) });
  await open(page);
  const whole = (await menu(page).boundingBox())!;
  expect(whole.x).toBeGreaterThanOrEqual(0);
  expect(whole.x + whole.width).toBeLessThanOrEqual(800);
  expect(whole.y + whole.height).toBeLessThanOrEqual(600);
  const name = option(page, LONG).getByText(LONG);
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth), "the longest name is whole").toBe(true);
  // The field and the keys stay in view at both ends of the list.
  for (const key of ["End", "Home"]) {
    await page.keyboard.press(key);
    // Whole, but for the fraction of a pixel a scroll position is rounded by.
    await expect(highlighted(page)).toBeInViewport({ ratio: 0.98 });
    await expect(field(page)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(/Enter only this/)).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.type("team-29");
  await expect(page.getByRole("option")).toHaveCount(10);
  expect((await menu(page).boundingBox())!.width).toBe(whole.width);
  // The two targets of a row, and the disc that clears.
  const row = (await option(page, "team-290").boundingBox())!;
  const zone = (await box(page, "team-290").boundingBox())!;
  expect(row.height).toBeGreaterThanOrEqual(36);
  expect([zone.width, zone.height, zone.x]).toEqual([36, 36, row.x]);
  const clear = (await page.getByRole("button", { name: "Clear filter" }).boundingBox())!;
  expect(Math.min(clear.width, clear.height)).toBeGreaterThanOrEqual(24);
  await page.getByRole("button", { name: "Clear filter" }).click();
  await expect(field(page)).toHaveValue("");
  await expect(field(page)).toBeFocused();
});

/** The strongest contrast between a mark's edge and the row it is on, and its middle against the row, as painted. */
async function mark(page: Page, el: Locator) {
  const px = await painted(page, el, 3);
  const scale = px.width / (16 + 6);
  const mid = Math.floor(px.height / 2);
  const ground = px.at(1, 1);
  let edge = 1;
  for (let x = Math.floor(2 * scale); x < 5 * scale; x++) edge = Math.max(edge, pixelContrast(px.at(x, mid), ground));
  let inside = 1;
  for (let x = Math.floor(5 * scale); x < 17 * scale; x++) inside = Math.max(inside, pixelContrast(px.at(x, mid), ground));
  return { edge, inside };
}

for (const theme of ["dark", "light"]) {
  for (const contrast of ["no-preference", "more"] as const) {
    test(`${theme}, contrast ${contrast}: every mark is 3:1 on the menu and on the highlighted row`, async ({ page }) => {
      await page.emulateMedia({ contrast, reducedMotion: "reduce" });
      for (const tint of ["blue", "magenta", "teal", "violet", "indigo"]) {
        await boot(page, {}, theme, tint);
        await open(page);
        // All namespaces checked, then a set.
        for (const names of [["All namespaces", "default"], ["shop-api", "All namespaces", "default"]]) {
          if (names.length === 3) await box(page, "shop-api").click();
          for (const name of names) {
            const el = option(page, name).locator(".checkbox, .round-mark");
            for (const lit of [true, false]) {
              await option(page, lit ? name : "payments").hover({ position: { x: 120, y: 18 } });
              await expect(highlighted(page)).toHaveText(new RegExp(lit ? name : "payments"));
              const { edge, inside } = await mark(page, el);
              const what = `${tint}, ${name}${lit ? ", highlighted" : ""}`;
              expect.soft(edge, `${what}: edge`).toBeGreaterThanOrEqual(3);
              const on = (await option(page, name).getAttribute("aria-selected")) === "true";
              if (on) expect.soft(inside, `${what}: checked`).toBeGreaterThanOrEqual(3);
              else expect.soft(inside, `${what}: nothing inside`).toBeLessThan(1.1);
            }
          }
        }
      }
    });
  }
}

test("forced colours: the boxes, the round mark and the highlighted row are told apart in system colours", async ({ page }) => {
  await needsForcedColours(page);
  await page.emulateMedia({ forcedColors: "active" });
  await boot(page);
  await open(page);
  const sys = (keyword: string) =>
    page.evaluate((v) => {
      const probe = document.createElement("span");
      probe.style.cssText = `color:${v};forced-color-adjust:none`;
      document.body.append(probe);
      const c = getComputedStyle(probe).color;
      probe.remove();
      return c;
    }, keyword);
  const [text, fill, onFill] = [await sys("CanvasText"), await sys("Highlight"), await sys("HighlightText")];
  const before = (el: Locator, prop: "borderRightColor" | "backgroundColor") =>
    el.evaluate((n, p) => getComputedStyle(n, "::before")[p as "color"], prop);
  const at = (name: string) => option(page, name).locator(".checkbox, .round-mark");
  await box(page, "shop-api").click();
  await box(page, "shop-web").click();
  await option(page, "payments").hover();
  await expect(option(page, "payments")).toHaveCSS("background-color", fill);
  await expect(at("payments")).toHaveCSS("border-top-color", onFill);
  await expect(at("default")).toHaveCSS("border-top-color", text);
  await expect(at("All namespaces")).toHaveCSS("border-top-color", text);
  await expect(at("shop-api")).toHaveCSS("background-color", fill);
  expect(await before(at("shop-api"), "borderRightColor")).toBe(onFill);
  // On the highlighted row, itself Highlight, a checked box is its tick and edge.
  await option(page, "shop-api").hover();
  await expect(at("shop-api")).toHaveCSS("border-top-color", onFill);
  expect(await before(at("shop-api"), "borderRightColor")).toBe(onFill);
  // The round mark, checked, off and on the highlighted row.
  await page.keyboard.press("Home");
  await page.keyboard.press("Space");
  expect(await before(at("All namespaces"), "backgroundColor")).toBe(onFill);
  await option(page, "payments").hover();
  expect(await before(at("All namespaces"), "backgroundColor")).toBe(fill);
  await expect(at("All namespaces")).toHaveCSS("border-top-color", fill);
});

test("more contrast: the menu has an edge; reduced motion: it does not move", async ({ page }) => {
  await page.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
  await boot(page);
  await open(page);
  await expect(menu(page)).toHaveCSS("outline-style", "solid");
  await expect(menu(page)).toHaveCSS("outline-width", "1px");
  await expect(menu(page)).toHaveCSS("animation-name", "none");
});

test("the list keeps the row under the pointer where it is when it is checked", async ({ page }) => {
  await boot(page);
  await open(page);
  const top = (await option(page, "shop-api").boundingBox())!.y;
  await box(page, "shop-api").click();
  await expect(option(page, "shop-api")).toHaveAttribute("aria-selected", "true");
  expect((await option(page, "shop-api").boundingBox())!.y).toBe(top);
  await expect(field(page)).toBeFocused();
});
