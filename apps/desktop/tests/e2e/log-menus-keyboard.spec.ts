import { type Locator, type Page } from "@playwright/test";
import { test, expect, pressMod } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

// The log toolbar's two menus from the keyboard alone (#748), as the app's other
// menus: the menu button pattern. Opened by a key, the focus is on an item; the
// arrows move it round the ends, Home and End jump, Enter and Space choose, Tab
// closes. Over the pod panel, which stays open, and in the pop-out window.

async function boot(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript({}));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

async function openLogsOverPod(page: Page): Promise<Locator> {
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Open logs" }).click();
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
  return panel;
}

async function openPopout(page: Page) {
  await page.goto("/?logWindow=default%2Fapi-0");
  const seed = {
    key: "default/api-0",
    namespace: "default",
    pod: "api-0",
    container: "worker",
    previous: false,
    tailLines: 500,
    following: true,
    lines: [{ id: 0, pod: "api-0", namespace: "default", time: null, level: "info", message: "seeded line" }],
    kubeconfigPath: "/home/test/.kube/config",
    activeCluster: FIXTURES.contexts[0].name,
  };
  // The window listens once it has mounted; send the seed until it has arrived.
  await expect
    .poll(async () => {
      await page.evaluate((s) => window.__emitTauriEvent?.("log-window-seed:default/api-0", s), seed);
      return page.getByTestId("logwindow-state").count();
    })
    .toBe(1);
}

/** The text of the menu item that has the focus, or null. */
function focusedItem(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el?.getAttribute("role")?.startsWith("menuitem")) return null;
    return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
  });
}

/**
 * The container picker, then More log options, from the keyboard only. The
 * fixture's containers: worker, the envoy sidecar and the init-migrate init
 * container, then "all containers".
 */
async function walk(page: Page) {
  const bar = page.getByTestId("log-toolbar");
  const picker = bar.getByRole("button", { name: /^worker/ });
  const more = bar.getByRole("button", { name: "More log options" });
  const item = () => focusedItem(page);

  // Container picker: Enter opens it on its first item.
  await picker.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "Container" })).toBeVisible();
  await expect.poll(item).toMatch(/^worker/);
  await page.keyboard.press("ArrowDown");
  await expect.poll(item).toMatch(/^envoy/);
  await page.keyboard.press("End");
  await expect.poll(item).toMatch(/^all containers/);
  await page.keyboard.press("ArrowDown");
  await expect.poll(item).toMatch(/^worker/);
  await page.keyboard.press("ArrowUp");
  await expect.poll(item).toMatch(/^all containers/);
  await page.keyboard.press("Home");
  await expect.poll(item).toMatch(/^worker/);
  // Enter on envoy picks it; the menu closes and the focus is back on the toggle.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  const envoy = bar.getByRole("button", { name: /^envoy/ });
  await expect(envoy).toBeFocused();
  await expect(envoy).toHaveAttribute("aria-expanded", "false");

  // ArrowDown opens it too; Tab closes it and leaves it.
  await page.keyboard.press("ArrowDown");
  await expect.poll(item).toMatch(/^worker/);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(envoy).toHaveAttribute("aria-expanded", "false");
  expect(await item()).toBeNull();

  // More log options: Space opens it on Timestamps, a checkbox item.
  await more.focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("menu", { name: "More log options" })).toBeVisible();
  const timestamps = page.getByRole("menuitemcheckbox", { name: "Timestamps" });
  await expect(timestamps).toBeFocused();
  await expect(timestamps).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowUp");
  await expect.poll(item).toBe("Clear buffer");
  await page.keyboard.press("Home");
  await expect.poll(item).toBe("Timestamps");
  await page.keyboard.press("End");
  await expect.poll(item).toBe("Clear buffer");
  await page.keyboard.press("ArrowDown");
  await expect.poll(item).toBe("Timestamps");
  // Space toggles it and closes the menu, as the app's other menus do on a choice.
  await page.keyboard.press("Space");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(timestamps).toBeFocused();
  await expect(timestamps).toHaveAttribute("aria-checked", "false");
  // A letter moves to the first item it starts: Export visible….
  await page.keyboard.press("e");
  await expect.poll(item).toBe("Export visible…");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByText("Exported to /home/test/Downloads/api-0_envoy.log")).toBeVisible();
  await expect(more).toBeFocused();

  // Tab closes it too and leaves it, though nothing may follow it to take the focus.
  await page.keyboard.press("ArrowDown");
  await expect(timestamps).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect(await item()).toBeNull();
}

test("the log toolbar's menus over the pod panel, from the keyboard alone", async ({ page }) => {
  await boot(page);
  const panel = await openLogsOverPod(page);
  await walk(page);
  await expect(panel).toBeVisible();
});

test("the log toolbar's menus in the pop-out window, from the keyboard alone", async ({ page }) => {
  await boot(page);
  await openPopout(page);
  await walk(page);
});

// Ctrl+F (⌘F) with a toolbar menu open: an open menu holds the focus, so the
// shortcut closes it first; the search field gets the focus and what is typed.
// Nothing is left holding the pointer away from the page.
async function searchOverOpenMenu(page: Page) {
  const bar = page.getByTestId("log-toolbar");
  const search = bar.getByPlaceholder("Search… (⌘F)");
  for (const toggle of [bar.getByRole("button", { name: "More log options" }), bar.getByRole("button", { name: /^worker/ })]) {
    await toggle.click();
    await expect(page.getByRole("menu")).toBeVisible();
    await pressMod(page, "F");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(search).toBeFocused();
    await page.keyboard.type("seeded");
    await expect(search).toHaveValue("seeded");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(await page.evaluate(() => getComputedStyle(document.body).pointerEvents)).not.toBe("none");
    await search.fill("");
  }
}

test("Ctrl+F with a log toolbar menu open over the pod panel closes the menu and focuses search", async ({ page }) => {
  await boot(page);
  const panel = await openLogsOverPod(page);
  await searchOverOpenMenu(page);
  await expect(panel).toBeVisible();
});

test("Ctrl+F with a log toolbar menu open in the pop-out closes the menu and focuses search", async ({ page }) => {
  await boot(page);
  await openPopout(page);
  await searchOverOpenMenu(page);
});

test("Ctrl+L with a log toolbar menu open collapses the log panel and leaves no menu behind", async ({ page }) => {
  await boot(page);
  await openLogsOverPod(page);
  const bar = page.getByTestId("log-toolbar");
  await bar.getByRole("button", { name: "More log options" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await pressMod(page, "L");
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await page.evaluate(() => getComputedStyle(document.body).pointerEvents)).not.toBe("none");
  await pressMod(page, "L");
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "More log options" }).click();
  await expect(page.getByRole("menuitem", { name: "Export visible…" })).toBeVisible();
});

test("the pop-out reads its pod's log, switches container and exports, with the commands it may call", async ({ page }) => {
  await boot(page);
  await openPopout(page);
  await expect(page.getByTestId("logwindow-state")).toContainText("Streaming");

  await page.getByRole("button", { name: "worker" }).click();
  await page.getByRole("menuitem", { name: /^all containers/ }).click();
  await expect(page.getByRole("button", { name: "all containers" })).toBeVisible();
  await expect(page.getByTestId("logwindow-state")).toContainText("Streaming");

  await page.getByRole("button", { name: "More log options" }).click();
  await page.getByRole("menuitem", { name: "Export full buffer…" }).click();
  await expect(page.getByText(/^Exported to /)).toBeVisible();

  // The mock refuses a pop-out what the backend refuses it: nothing was asked.
  expect(await page.evaluate(() => window.__wrongWindow ?? [])).toEqual([]);
});
