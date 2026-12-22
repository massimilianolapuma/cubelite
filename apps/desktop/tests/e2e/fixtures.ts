import { test as base, expect, type Locator, type Page } from "@playwright/test";

/**
 * Every spec imports `test` from here: `page.goto` and `page.reload` return
 * only once the app has finished starting up (<html data-app-ready>, set by
 * +page.svelte). Before that the top bar and the cluster rail still change
 * size, and a click can lose its target mid-way (#584).
 */
async function waitForApp(page: Page): Promise<void> {
  await page.locator("html[data-app-ready]").waitFor({ state: "attached" });
}

export const test = base.extend({
  page: async ({ page }, use) => {
    const goto = page.goto.bind(page);
    const reload = page.reload.bind(page);
    page.goto = async (...args: Parameters<Page["goto"]>) => {
      const response = await goto(...args);
      await waitForApp(page);
      return response;
    };
    page.reload = async (...args: Parameters<Page["reload"]>) => {
      const response = await reload(...args);
      await waitForApp(page);
      return response;
    };
    await use(page);
  },
});

/** The page runs in Playwright's WebKit (E2E_BROWSER=webkit), not Chromium. */
export const inWebKit = (page: Page) => page.context().browser()?.browserType().name() === "webkit";

/**
 * WebKit on Linux, as in CI: it stands for the Linux app (WebKitGTK), and
 * differs from WebKit on macOS in what the platform draws and scrolls.
 */
export const webkitOnLinux = (browserName: string) => browserName === "webkit" && process.platform === "linux";

/**
 * Presses one of the app's shortcuts: with ⌘ where the user agent is a Mac's,
 * as WebKit's is here, with Ctrl elsewhere. Not Playwright's ControlOrMeta,
 * which goes by the machine the suite runs on.
 */
export async function pressMod(page: Page, key: string): Promise<void> {
  const mac = await page.evaluate(() => navigator.userAgent.includes("Mac"));
  await page.keyboard.press(`${mac ? "Meta" : "Control"}+${key}`);
}

/**
 * Presses Tab (Shift+Tab with `back`) to go through every control. On macOS
 * WebKit's plain Tab passes over buttons, as in every Mac app, unless the
 * system's Keyboard navigation is on; Option+Tab stops at them in any case.
 */
export async function pressTab(page: Page, { back = false } = {}): Promise<void> {
  const option = inWebKit(page) && process.platform === "darwin";
  await page.keyboard.press(`${option ? "Alt+" : ""}${back ? "Shift+" : ""}Tab`);
}

/**
 * Focuses `el` as the keyboard would, so that it matches :focus-visible. In
 * Chromium a key pressed before a scripted focus is enough; WebKit does not
 * count a lone Shift, so there the focus itself asks for it.
 */
export async function focusVisible(page: Page, el: Locator): Promise<void> {
  if (inWebKit(page)) {
    // Blurred first: on Linux a click has given a button the focus already, and
    // focusing it again would change nothing.
    await el.evaluate((n) => {
      (n as HTMLElement).blur();
      (n as HTMLElement).focus({ focusVisible: true } as FocusOptions);
    });
  } else {
    await page.keyboard.press("Shift");
    await el.focus();
  }
  expect(await el.evaluate((n) => n.matches(":focus-visible"))).toBe(true);
}

/**
 * Waits until the scroll to a text field that has just taken the focus is made.
 * Chromium makes it at once; WebKit in the next frame, and not at all when
 * Playwright's `fill` sets the value before that (typing scrolls there again).
 */
export async function focusScrolled(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
}

/**
 * For a case that checks what the browser itself does in forced colours. WebKit
 * answers the emulated media query but forces no colour and has no
 * forced-color-adjust, so there is nothing to check there: skipped, for as long
 * as that is true.
 */
export async function needsForcedColours(page: Page): Promise<void> {
  const forces = await page.evaluate(() => CSS.supports("forced-color-adjust", "none"));
  expect(forces, "this engine forces colours").toBe(!inWebKit(page));
  test.skip(!forces, "WebKit has no forced colours mode");
}

export { expect };
