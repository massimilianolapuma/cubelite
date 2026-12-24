import { type Locator, type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

// Esc closes the topmost thing only (#635, Tonal §9.3): an open menu comes
// before the palette, a modal, Preferences, the onboarding and the panel. A
// menu closes on Esc by itself; the app's own Esc must then leave alone what
// lies under it.

async function boot(page: Page, overrides: Parameters<typeof tauriMockScript>[0] = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

async function openPod(page: Page): Promise<Locator> {
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toBeVisible();
  return panel;
}

const header = (page: Page) => page.locator("header").first();
const aside = (page: Page) => page.locator("aside").first();

/** The menu once open: the namespace one is a list with a field, the others are menus. */
const menuOf = (page: Page) => page.getByRole("menu");
const MENUS: { name: string; open: (page: Page) => Promise<void>; shown?: (page: Page) => Locator }[] = [
  {
    name: "the namespace menu",
    open: (page) => page.getByRole("button", { name: /^Namespace/ }).click(),
    shown: (page) => page.getByRole("combobox", { name: "Filter namespaces" }),
  },
  {
    name: "the cluster menu",
    open: (page) => header(page).getByRole("button", { name: new RegExp(`^${FIXTURES.contexts[0].name}`) }).click(),
  },
  {
    name: "the profile menu",
    open: (page) => aside(page).getByRole("button", { name: /^Profile:/ }).click(),
  },
  {
    name: "a pin's context menu",
    open: (page) =>
      aside(page)
        .getByRole("list", { name: /^Pinned/ })
        .getByRole("listitem")
        .first()
        .click({ button: "right" }),
  },
];

for (const menu of MENUS) {
  test(`Esc on ${menu.name} closes the menu, not the panel behind it`, async ({ page }) => {
    await boot(page);
    const panel = await openPod(page);
    const shown = (menu.shown ?? menuOf)(page);
    await menu.open(page);
    await expect(shown).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(shown).toHaveCount(0);
    await expect(panel).toBeVisible();

    // The next Esc reaches the panel.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });
}

// Read-only clusters (#662): the panel's own "Make writable" menu.
const PROD = [
  { ...FIXTURES.contexts[0], name: "aks-prod-01-web", is_active: true },
  { ...FIXTURES.contexts[1], name: "minikube", is_active: false },
];

test("Esc on the panel's own Make writable menu closes the menu, not the panel", async ({ page }) => {
  await boot(page, { contexts: PROD, clusterAccess: {} });
  const panel = await openPod(page);
  await panel.getByTestId("read-only-notice").getByRole("button", { name: "Make writable" }).click();
  await expect(page.getByRole("menu")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(panel).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("Esc on the cluster menu's Make writable for submenu leaves the panel open", async ({ page }) => {
  await boot(page, { contexts: PROD, clusterAccess: {} });
  const panel = await openPod(page);
  await header(page).getByRole("button", { name: /^aks-prod-01-web/ }).click();
  await page.getByRole("menuitem", { name: "Make writable for" }).click();
  await expect(page.getByRole("menuitem", { name: "5 minutes", exact: true })).toBeVisible();

  // One Esc closes the submenu and the menu it hangs from, as in a native menu.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(panel).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("Esc on a menu in Preferences closes the menu, not Preferences", async ({ page }) => {
  await boot(page, { contexts: PROD, clusterAccess: {} });
  await page.getByRole("button", { name: "Preferences" }).click();
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  const section = prefs.getByRole("region", { name: "Clusters" });
  await section.getByRole("button", { name: "Make writable: aks-prod-01-web" }).click();
  await expect(page.getByRole("menu")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(prefs).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
});

// The log toolbar's two menus, bits-ui menus like the others (#748), over the
// pod panel and in the pop-out window.
function logMenus(page: Page) {
  const bar = page.getByTestId("log-toolbar");
  return [
    {
      name: "the container picker",
      toggle: bar.locator("button[aria-expanded]").first(),
      item: page.getByText("merged stream, color-tagged"),
    },
    {
      name: "More log options",
      toggle: bar.getByRole("button", { name: "More log options" }),
      item: page.getByRole("menu", { name: "More log options" }).getByRole("menuitem", { name: "Export visible…" }),
    },
  ];
}

for (const which of [0, 1]) {
  test(`Esc on the log toolbar's menu ${which + 1} closes the menu, not the pod panel`, async ({ page }) => {
    await boot(page);
    const panel = await openPod(page);
    await panel.getByRole("button", { name: "Open logs" }).click();
    await expect(page.getByLabel("Pod logs panel")).toBeVisible();
    const menu = logMenus(page)[which];
    await menu.toggle.click();
    await expect(menu.item, menu.name).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(menu.item, menu.name).toHaveCount(0);
    await expect(menu.toggle).toHaveAttribute("aria-expanded", "false");
    await expect(menu.toggle).toBeFocused();
    await expect(panel).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  });
}

test("Esc closes the log toolbar's menus in the pop-out window", async ({ page }) => {
  await boot(page);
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

  for (const menu of logMenus(page)) {
    await menu.toggle.click();
    await expect(menu.item, menu.name).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu.item, menu.name).toHaveCount(0);
    await expect(menu.toggle).toBeFocused();
  }
});
