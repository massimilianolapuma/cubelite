// A user whose RBAC covers only some namespaces (#764): the cluster answers
// 403 to the cluster-wide lists, and maybe to the namespace list too.
import { type Page } from "@playwright/test";
import { test, expect, focusScrolled, needsForcedColours, pressMod, pressTab } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const [PROD, STAGING] = FIXTURES.contexts;
const podIn = (name: string, namespace: string) => ({ ...FIXTURES.pods[0], name, namespace });
const PODS = [podIn("web-a", "team-a"), podIn("web-b", "team-b")] as typeof FIXTURES.pods;
/** Two namespaces allowed, the context names the first; neither namespaces nor nodes may be listed. */
const SCOPED = {
  contexts: [{ ...PROD, namespace: "team-a" }, STAGING],
  rbac: { [PROD.name]: { allowed: ["team-a", "team-b"] } },
  pods: PODS,
  // staging answers here: the switch to it must work.
  probes: { [STAGING.name]: { reachable: true, version: "v1.30.2", node_count: 1, pod_count: 1, issue_pod_count: 0, capacity: null, error: null } },
};

type Calls = { __calls: { cmd: string; args: Record<string, unknown> }[] };

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}, theme = "dark") {
  await page.addInitScript(tauriMockScript({ ...SCOPED, ...overrides }));
  await page.addInitScript((t) => {
    type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    const w = window as unknown as { __TAURI_INTERNALS__: Internals } & Calls;
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    w.__calls = [];
    w.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      w.__calls.push({ cmd, args: args ?? {} });
      return invoke(cmd, args);
    };
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", JSON.stringify(t));
  }, theme);
  await page.goto("/");
}

const chip = (page: Page) => page.locator("header").first().getByRole("button", { name: /^Namespace/ });
const field = (page: Page) => page.getByRole("combobox", { name: "Type a namespace" });
/** The same menu where the namespaces can be listed. */
const filter = (page: Page) => page.getByRole("combobox", { name: "Filter namespaces" });
const option = (page: Page, name: RegExp) => page.getByRole("option", { name });
const highlighted = (page: Page) => page.locator('[role="option"][data-highlighted]');
const notice = (page: Page) => page.getByTestId("namespace-notice");
const goToPods = (page: Page) => page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
const FELL_BACK =
  "You are not allowed to list pods in every namespace of prod-aks. Showing team-a, the namespace of this context in the kubeconfig.";

test("All refused at connect: not unreachable, the context's namespace shown and the user told why", async ({ page }) => {
  await boot(page);
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(page.getByText("Cluster unreachable")).toHaveCount(0);
  await expect(chip(page)).toContainText("team-a");
  await expect(notice(page)).toHaveText(FELL_BACK);
  // The toast says it once; the notice stays.
  await expect(page.getByRole("status").filter({ hasText: FELL_BACK })).toHaveCount(1);
  // What nobody may count is not a zero.
  await expect(page.getByRole("region", { name: "Namespaces" }).getByTestId("forbidden-badge")).toBeVisible();

  await goToPods(page);
  await expect(page.getByText("web-a", { exact: true })).toBeVisible();
  await expect(page.getByText("web-b", { exact: true })).toHaveCount(0);
  await expect(notice(page)).toHaveText(FELL_BACK);
  const watched = await page.evaluate(() =>
    (window as unknown as Calls).__calls.filter((c) => c.cmd === "watch_resources").map((c) => c.args.namespaces),
  );
  expect(watched).toEqual([["team-a"], ["team-a"]]);
});

test("without the namespace list, by keyboard alone: a typed name is shown and kept in the menu", async ({ page }) => {
  await boot(page);
  await goToPods(page);
  await chip(page).focus();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await expect(page.getByText("You are not allowed to list namespaces on prod-aks. Type the ones you can use.")).toBeVisible();
  await expect(option(page, /^All namespaces/)).toContainText("not allowed");
  await expect(option(page, /^team-a/)).toContainText("kubeconfig");
  // The highlight starts on the current one; the arrows move it, the focus stays in the field.
  await expect(highlighted(page)).toContainText("team-a");
  await page.keyboard.press("ArrowUp");
  await expect(highlighted(page)).toContainText("All namespaces");
  await expect(field(page)).toBeFocused();

  // Every letter reaches the field; what is typed comes before what it finds.
  await page.keyboard.type("team-");
  await expect(field(page)).toHaveValue("team-");
  await expect(page.getByText(/^A namespace name has lowercase letters/)).toHaveCount(2);
  await page.keyboard.type("b");
  await expect(highlighted(page)).toHaveText(/Add team-b/);
  const active = await field(page).getAttribute("aria-activedescendant");
  await expect(highlighted(page)).toHaveAttribute("id", active!);
  // Enter adds it, checked beside team-a (#704); Enter again shows it alone.
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("");
  await expect(chip(page)).toHaveAccessibleName("Namespaces: team-a and team-b");
  await expect(highlighted(page)).toContainText("team-b");
  await page.keyboard.press("Enter");

  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toBeFocused();
  await expect(chip(page)).toContainText("team-b");
  await expect(page.getByText("web-b", { exact: true })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);

  // Back to the first: team-b, typed before, stays offered.
  await page.keyboard.press("ArrowDown");
  await expect(field(page)).toBeFocused();
  await expect(option(page, /^team-b/)).toHaveAttribute("aria-selected", "true");
  await expect(highlighted(page)).toContainText("team-b");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(chip(page)).toContainText("team-a");
  await expect(page.getByText("web-a", { exact: true })).toBeVisible();
  await chip(page).click();
  await expect(option(page, /^team-b/)).toBeVisible();
});

test("Esc clears the field, then closes and gives the focus back; Tab closes and goes on", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("Team_c");
  await expect(field(page)).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("Team_c");
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveValue("");
  await expect(option(page, /^team-a/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await pressTab(page);
  await expect(field(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Search & switch/ })).toBeFocused();
  await expect(chip(page)).toContainText("team-a");
});

test("an explicit All stays, says what is refused, and its button opens the menu", async ({ page }) => {
  await boot(page);
  await goToPods(page);
  await chip(page).click();
  await option(page, /^All namespaces/).click();
  await expect(chip(page)).toContainText("all");
  const state = page.locator('[data-list-state="forbidden"]');
  await expect(state).toContainText("You are not allowed to list pods in any namespace.");
  await expect(state).toContainText("Choose the namespaces you can use in the top bar.");
  // Neither the notice nor its toast outlives the choice.
  await expect(page.getByText("Showing team-a")).toHaveCount(0);
  await expect(page.getByText("Cluster unreachable")).toHaveCount(0);
  // The sidebar counts nothing: nobody may.
  await expect(page.locator('[data-nav][data-active="true"]')).toHaveText("Pods");
  await state.getByRole("button", { name: "Choose namespace" }).click();
  await expect(field(page)).toBeFocused();
  await option(page, /^team-a/).click();
  await expect(page.getByText("web-a", { exact: true })).toBeVisible();
});

test("under All, no view takes a refused list for an empty one", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await option(page, /^All namespaces/).click();
  await expect(notice(page)).toContainText("You are not allowed to list pods in any namespace. Choose the namespaces");
  for (const label of ["Pods running", "Deploys healthy", "Warnings"]) {
    await expect.soft(page.getByRole("main").getByRole("button", { name: new RegExp(`^${label}`) })).toContainText("\u2013");
  }
  await expect.soft(page.getByText("You are not allowed to list events in any namespace.")).toBeVisible();
  await expect.soft(page.getByText("No warning events.")).toHaveCount(0);
  for (const label of ["Pods", "Deployments", "Events"]) {
    const row = page.getByRole("complementary").locator("[data-nav]").filter({ hasText: new RegExp(`^\\s*${label}`) });
    await expect.soft(row.first()).toHaveText(new RegExp(`^\\s*${label}\\s*$`));
  }
  await page.getByRole("complementary").getByText("Logs", { exact: true }).first().click();
  await expect.soft(page.getByText("You are not allowed to list pods in any namespace.")).toBeVisible();
  await expect.soft(page.getByText("Waiting for log lines")).toHaveCount(0);
});

test("the context's namespace refused too: said once, and the way out offered where the user is", async ({ page }) => {
  await boot(page, { contexts: [{ ...PROD, namespace: "default" }, STAGING] });
  const both =
    "You are not allowed to list pods in every namespace of prod-aks, nor in default, the namespace kubectl uses for this context.";
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(notice(page)).toContainText(both);
  await notice(page).getByRole("button", { name: "Choose namespace" }).click();
  await field(page).fill("team-b");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await goToPods(page);
  await expect(page.getByText("web-b", { exact: true })).toBeVisible();
});

test("the namespaces of one cluster do not show on the next, nor its notice", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await page.keyboard.type("team-b");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveCount(0);
  await expect(chip(page)).toContainText("team-b");
  await pressMod(page, "Digit2");
  await expect(page.locator("[data-cluster-chip]")).toContainText("staging");
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(chip(page)).toContainText("all");
  await chip(page).click();
  // staging lists its namespaces: the menu is the plain one.
  await expect(filter(page)).toBeFocused();
  await expect(page.getByRole("option")).toHaveText([/All namespaces/, /default/, /kube-system/]);
  await page.keyboard.press("Escape");
  await expect(filter(page)).toHaveCount(0);
  // Back: it opens as at any connect, and what was typed is offered again.
  await pressMod(page, "Digit1");
  await expect(chip(page)).toContainText("team-a");
  await expect(notice(page)).toHaveText(FELL_BACK);
  await chip(page).click();
  await expect(option(page, /^team-b/)).toBeVisible();
});

test("the open menu closes on a cluster switch", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await pressMod(page, "Digit2");
  await expect(field(page)).toHaveCount(0);
  await expect(page.locator("[data-cluster-chip]")).toContainText("staging");
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(chip(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(filter(page)).toBeFocused();
});

test("namespaces readable, pods of all refused: the menu with the list, with All marked", async ({ page }) => {
  await boot(page, {
    rbac: { [PROD.name]: { allowed: ["team-a"], namespaces: true } },
    namespaces: ["default", "team-a"].map((name) => ({ name, phase: "Active" })),
  });
  await expect(chip(page)).toContainText("team-a");
  await chip(page).click();
  await expect(filter(page)).toBeVisible();
  await expect(option(page, /^All namespaces/)).toContainText("not allowed");
  await expect(option(page, /^team-a/)).toHaveAttribute("aria-selected", "true");
});

test("the menu with the list open across a switch to such a cluster closes: the next one has the field", async ({ page }) => {
  await boot(page, { rbac: { [STAGING.name]: { allowed: [] } } });
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await chip(page).focus();
  await page.keyboard.press("Enter");
  await expect(filter(page)).toBeVisible();
  await pressMod(page, "Digit2");
  await expect(page.locator("[data-cluster-chip]")).toContainText("staging");
  await expect(filter(page)).toHaveCount(0);
  await expect(page.getByTestId("connection-state")).toHaveText("Connected");
  await expect(chip(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
});

test("a click on the menu's text leaves the focus in the field", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await page.getByText("You are not allowed to list namespaces on prod-aks. Type the ones you can use.").click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("team-b");
  await expect(field(page)).toHaveValue("team-b");
});

test("Deployments under All, pods allowed and namespaces refused: says what is missing, the same everywhere", async ({ page }) => {
  await boot(page, { rbac: { [PROD.name]: { allowed: ["team-a"], allPods: true } } });
  const text = "Deployments of all namespaces need the namespace list, which you are not allowed to read.";
  await expect(chip(page)).toContainText("all");
  await expect(page.getByRole("main").getByRole("button", { name: /^Deploys healthy/ })).toContainText("\u2013");
  await expect(page.getByRole("region", { name: "Deployments" })).toContainText(text);
  const row = page.getByRole("complementary").locator("[data-nav]").filter({ hasText: /^\s*Deployments/ }).first();
  await expect(row).toHaveText(/^\s*Deployments\s*$/);
  await row.click();
  const list = page.locator('[data-list-state="forbidden"]');
  await expect(list).toContainText(text);
  await expect(page.getByText("You are not allowed to list deployments")).toHaveCount(0);
  await list.getByRole("button", { name: "Choose namespace" }).click();
  await expect(field(page)).toBeFocused();
});

test("Mod+K over the open menu closes it, and Esc gives the focus back to the chip", async ({ page }) => {
  await boot(page);
  await chip(page).click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("te");
  await pressMod(page, "k");
  await expect(page.getByTestId("command-palette")).toBeVisible();
  await expect(field(page)).toHaveCount(0);
  await expect(page.getByTestId("command-palette").locator("input")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-palette")).toHaveCount(0);
  await expect(chip(page)).toBeFocused();
});

test("800 x 600 with many names: the menu fits, the field's ring is whole, the highlighted row is in view", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await boot(page);
  for (let i = 10; i < 30; i++) {
    await chip(page).click();
    await expect(field(page)).toBeFocused();
    await field(page).fill(`team-${i}`);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(field(page)).toHaveCount(0);
    await expect(chip(page)).toContainText(`team-${i}`);
  }
  await chip(page).focus();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await focusScrolled(page);
  const menu = page.getByRole("dialog", { name: "Namespace" });
  // The menu grows as it opens: measured before it is done, every distance is short.
  await menu.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)));
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(800);
  expect(box.y + box.height).toBeLessThanOrEqual(600);
  // The ring (2 px, 2 px away) lies inside the menu, and nothing between clips it.
  const input = (await field(page).boundingBox())!;
  expect(input.x - box.x).toBeGreaterThanOrEqual(4);
  expect(input.y - box.y).toBeGreaterThanOrEqual(4);
  expect(await field(page).evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
  const inView = () =>
    highlighted(page).evaluate((row) => {
      const r = row.getBoundingClientRect();
      const l = row.parentElement!.getBoundingClientRect();
      return r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
    });
  // The current one is listed first, right under all namespaces.
  await expect(highlighted(page)).toContainText("team-29");
  await expect.poll(inView).toBe(true);
  // The last one: the list scrolls to it.
  await page.keyboard.press("End");
  await expect(highlighted(page)).toContainText("team-28");
  await expect.poll(inView).toBe(true);
  // The menu can be placed after the row was scrolled to (#799): the list is
  // at its full height until then, with nothing to scroll.
  await menu.evaluate(async (el) => {
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    el.style.maxHeight = "none";
    await frame();
    await frame();
    el.style.maxHeight = "";
  });
  await expect.poll(inView).toBe(true);
  await page.keyboard.press("Home");
  await expect(highlighted(page)).toContainText("All namespaces");
  await expect.poll(inView).toBe(true);
  await page.keyboard.press("End");
  await expect(highlighted(page)).toContainText("team-28");
  await expect.poll(inView).toBe(true);
});

test("forced colours: the highlighted row is Highlight, the field and the menu keep an edge", async ({ page }) => {
  await needsForcedColours(page);
  await page.emulateMedia({ forcedColors: "active" });
  await boot(page);
  await chip(page).click();
  const colour = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.cssText = "background:Highlight;forced-color-adjust:none";
    document.body.append(probe);
    const c = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return c;
  });
  expect(await highlighted(page).evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(colour);
  for (const el of [field(page), page.getByRole("dialog", { name: "Namespace" })]) {
    expect(await el.evaluate((n) => getComputedStyle(n).borderTopStyle)).toBe("solid");
  }
});
