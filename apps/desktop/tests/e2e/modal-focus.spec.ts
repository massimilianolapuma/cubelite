// Keyboard focus in the app's dialogs (#628, #676, #723): opening one moves the
// focus into it, Tab and Shift+Tab cycle inside it while the page behind is
// inert, and closing it gives the focus back to the control that opened it.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, inWebKit, pressMod } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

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

/** Focus `control` and press Enter on it: the dialog opens from the keyboard. */
async function openWith(page: Page, control: Locator) {
  await control.focus();
  await page.keyboard.press("Enter");
}

/**
 * Tab (Shift+Tab with `back`) until the focus comes back to where it started,
 * so the cycle has wrapped at least once; after each press the focus is in the
 * dialog. Returns how many stops the cycle has.
 */
async function cycle(page: Page, dialog: Locator, back = false): Promise<number> {
  const seen = new Set<number>();
  for (let i = 1; i <= 400; i++) {
    await page.keyboard.press(back ? "Shift+Tab" : "Tab");
    const at = await dialog.evaluate((el) => {
      // One number per element, kept across presses.
      const w = window as unknown as { __stops?: WeakMap<Element, number>; __next?: number };
      w.__stops ??= new WeakMap();
      const active = document.activeElement;
      if (active === null) return { inside: false, id: -1, html: "none" };
      let id = w.__stops.get(active);
      if (id === undefined) {
        id = w.__next = (w.__next ?? 0) + 1;
        w.__stops.set(active, id);
      }
      return { inside: el.contains(active), id, html: active.outerHTML.slice(0, 160) };
    });
    expect(at.inside, `press ${i} left the dialog for ${at.html}`).toBe(true);
    if (seen.has(at.id)) return seen.size;
    seen.add(at.id);
  }
  throw new Error("the focus never came back round");
}

/** This engine's plain Tab passes over buttons, as in every Mac app (see pressTab). */
const skipsButtons = (page: Page) => inWebKit(page) && process.platform === "darwin";

/**
 * Press `key` `times` times and return the name of what has the focus after each
 * press. Every time it is in `dialog`, and is drawn as focused from the keyboard.
 */
async function walk(page: Page, dialog: Locator, key: string, times: number): Promise<string[]> {
  const names: string[] = [];
  for (let i = 1; i <= times; i++) {
    await page.keyboard.press(key);
    const at = await dialog.evaluate((el) => {
      const active = document.activeElement;
      return {
        inside: active !== null && el.contains(active),
        ring: active?.matches(":focus-visible") ?? false,
        name: active?.getAttribute("aria-label") ?? active?.textContent?.trim() ?? "",
        html: active?.outerHTML.slice(0, 160),
      };
    });
    expect(at.inside, `${key} ${i} left the dialog for ${at.html}`).toBe(true);
    expect(at.ring, `${key} ${i}: no ring on ${at.html}`).toBe(true);
    names.push(at.name);
  }
  return names;
}

/** `round` over and over, `times` names long. */
const rounds = (round: string[], times: number) => Array.from({ length: times }, (_, i) => round[i % round.length]);

const inert = (locator: Locator) => locator.evaluate((el) => el.closest("[inert]") !== null);

test("Preferences takes the focus, keeps Tab inside both ways and gives the focus back on Esc and on Close", async ({ page }) => {
  await boot(page);
  const button = page.getByRole("button", { name: "Preferences" });
  await openWith(page, button);
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();
  // The page behind is out of reach: inert, the dialog itself is not.
  expect(await inert(page.locator("main"))).toBe(true);
  expect(await inert(button)).toBe(true);
  expect(await inert(prefs)).toBe(false);

  const forward = await cycle(page, prefs);
  // WebKit's plain Tab on macOS passes over buttons and checkboxes: it stops at
  // the four fields, and the wrap at Close.
  if (skipsButtons(page)) expect(forward).toBe(5);
  else expect(forward).toBeGreaterThan(5);
  await cycle(page, prefs, true);

  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(await inert(page.locator("main"))).toBe(false);

  // Closed with its own button, by pointer: the focus still goes back.
  await openWith(page, button);
  await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();
  await prefs.getByRole("button", { name: "Close" }).click();
  await expect(prefs).toHaveCount(0);
  await expect(button).toBeFocused();
});

// #781: where WebKit's Tab finds no further stop in the dialog it drops the focus
// on the page body; Option+Tab did so at the end of a round in Chromium too.
for (const key of ["Tab", "Shift+Tab", "Alt+Tab", "Alt+Shift+Tab"]) {
  const back = key.includes("Shift");
  const plain = !key.includes("Alt");
  // Alt+Tab moves the focus in WebKit, and in Chromium on macOS only (Option+Tab):
  // elsewhere Chromium leaves it where it is, and the system takes the key anyway.
  const noSuchKey = (browserName: string) => !plain && browserName === "chromium" && process.platform !== "darwin";

  test(`${key} in the Delete Pod confirmation never loses the focus`, async ({ page, browserName }) => {
    test.skip(noSuchKey(browserName), "Chromium moves the focus with Alt+Tab on macOS only");
    await boot(page);
    await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
    await page.getByText("api-0", { exact: true }).click();
    await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Delete" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete Pod" });
    await expect(dialog.getByRole("heading", { name: "Delete Pod" })).toBeFocused();

    let round = ["Close", "Cancel", "Delete Pod"];
    // It has buttons only, none of which this Tab stops at: the wrap's own stop
    // keeps the focus.
    if (plain && skipsButtons(page)) round = [back ? "Delete Pod" : "Close"];
    else if (back) round.reverse();
    expect(await walk(page, dialog, key, 9)).toEqual(rounds(round, 9));
  });

  test(`${key} in Preferences never loses the focus`, async ({ page, browserName }) => {
    test.skip(noSuchKey(browserName), "Chromium moves the focus with Alt+Tab on macOS only");
    // Two rounds of every control are some 300 presses.
    test.slow();
    await boot(page);
    await openWith(page, page.getByRole("button", { name: "Preferences" }));
    const prefs = page.getByRole("dialog", { name: "Preferences" });
    await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();

    if (plain && skipsButtons(page)) {
      const fields = ["Environment of prod-aks", "Environment of staging", "Profile name", "Default sort field"];
      // The wrap's own stop, a button, then the fields; forward, the walk
      // starts from the title, past Close.
      const round = back
        ? ["Show first-launch onboarding again", ...fields.reverse()]
        : [...fields, "Close"];
      expect(await walk(page, prefs, key, 15)).toEqual(rounds(round, 15));
      return;
    }
    const names = await walk(page, prefs, key, 400);
    const edge = back ? "Show first-launch onboarding again" : "Close";
    expect(names[0]).toBe(edge);
    const starts = names.flatMap((name, i) => (name === edge ? [i] : []));
    expect(starts.length, "rounds begun").toBeGreaterThanOrEqual(3);
    // The second round is the first one again.
    expect(names.slice(starts[1], starts[2])).toEqual(names.slice(0, starts[1]));
  });
}

test("the YAML window of a Deployment panel takes the focus on its title and gives it back to YAML (#723)", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByRole("button", { name: /^api/ }).first().click();
  const panel = page.getByRole("dialog", { name: "api" });
  await expect(panel).toBeVisible();
  const yamlButton = panel.getByRole("button", { name: "YAML" });

  await openWith(page, yamlButton);
  const yaml = page.getByRole("dialog", { name: "api.yaml" });
  await expect(yaml.getByRole("heading", { name: "api.yaml" })).toBeFocused();
  // The panel it was opened from is behind it, out of reach.
  expect(await inert(yamlButton)).toBe(true);
  await cycle(page, yaml);
  await cycle(page, yaml, true);

  await page.keyboard.press("Escape");
  await expect(yaml).toHaveCount(0);
  // Esc closed the YAML window only: the panel stays, its YAML button has the focus.
  await expect(panel).toBeVisible();
  await expect(yamlButton).toBeFocused();
});

test("a confirmation opened from Preferences owns the focus, then hands it back to Preferences", async ({ page }) => {
  const contexts = [
    { ...FIXTURES.contexts[0], name: "aks-prod-01-emm", is_active: true },
    { ...FIXTURES.contexts[1], name: "minikube", is_active: false },
  ];
  await boot(page, { contexts, clusterAccess: {} });
  const button = page.getByRole("button", { name: "Preferences" });
  await openWith(page, button);
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  const unlock = prefs.getByRole("button", { name: "Make writable: aks-prod-01-emm" });
  await unlock.scrollIntoViewIfNeeded();
  await openWith(page, unlock);
  await page.getByRole("menuitem", { name: "5 minutes", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Make aks-prod-01-emm writable?" });
  // Its own choice: Cancel, the safe answer.
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  expect(await inert(prefs)).toBe(true);
  await cycle(page, dialog);
  await cycle(page, dialog, true);

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(prefs).toBeVisible();
  await expect(unlock).toBeFocused();
  expect(await inert(prefs)).toBe(false);
  // Preferences holds the focus again.
  await cycle(page, prefs);

  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
  await expect(button).toBeFocused();
});

test("the Shell window of a pod panel holds the focus and gives it back to Shell", async ({ page }) => {
  await boot(page);
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await page.getByText("api-0", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toBeVisible();
  const shellButton = panel.getByRole("button", { name: "Shell" });

  await openWith(page, shellButton);
  const shell = page.getByRole("dialog", { name: "api-0 shell" });
  // Its title first; the command line once the session is up (its own choice).
  await expect(shell.getByText("connected: line-based shell (/bin/sh, no TTY)")).toBeVisible();
  await expect(shell.getByRole("textbox", { name: "Shell command" })).toBeFocused();
  expect(await inert(shellButton)).toBe(true);
  await cycle(page, shell);
  await cycle(page, shell, true);

  await page.keyboard.press("Escape");
  await expect(shell).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(shellButton).toBeFocused();
});

test("Preferences opened over the onboarding is drawn above it, and the clicks land on what is seen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => window.localStorage.setItem("cubelite.theme", '"dark"'));
  await page.goto("/");
  const onboarding = page.getByRole("dialog", { name: "Welcome to CubeLite" });
  await expect(onboarding.getByRole("heading", { name: "Welcome to CubeLite" })).toBeFocused();

  // The shortcut (Mod+,) opens Preferences while the onboarding is up.
  await pressMod(page, "Comma");
  const prefs = page.getByRole("dialog", { name: "Preferences" });
  await expect(prefs.getByRole("heading", { name: "Preferences" })).toBeFocused();
  expect(await inert(prefs)).toBe(false);
  expect(await inert(onboarding)).toBe(true);
  // Drawn on top where the two cards overlap, at the onboarding's Continue: what
  // the eye sees there is Preferences, which is where a click goes. The paint
  // order is read with the inert lifted for a moment, since hit-testing skips inert.
  const cont = (await onboarding.getByRole("button", { name: "Continue" }).boundingBox())!;
  const drawn = await page.evaluate(
    ({ x, y }) => {
      const held = [...document.querySelectorAll("[inert]")];
      held.forEach((el) => el.removeAttribute("inert"));
      const top = document.elementFromPoint(x, y)?.closest('[role="dialog"]')?.getAttribute("aria-label") ?? null;
      held.forEach((el) => el.setAttribute("inert", ""));
      return top;
    },
    { x: cont.x + cont.width / 2, y: cont.y + cont.height / 2 },
  );
  expect(drawn).toBe("Preferences");
  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="dialog"]')?.getAttribute("aria-label") ?? null,
    { x: cont.x + cont.width / 2, y: cont.y + cont.height / 2 },
  );
  expect(hit).toBe("Preferences");

  // A click on a Preferences control reaches it, not something under it.
  const autoRefresh = prefs.getByRole("radiogroup", { name: "Auto-refresh" });
  await autoRefresh.scrollIntoViewIfNeeded();
  const before = await autoRefresh.locator('[aria-checked="true"]').textContent();
  const other = autoRefresh.locator('[role="radio"][aria-checked="false"]').first();
  const otherLabel = (await other.textContent())!;
  await other.click();
  await expect(autoRefresh.getByRole("radio", { name: otherLabel.trim() })).toHaveAttribute("aria-checked", "true");
  // Put it back as it was.
  await autoRefresh.getByRole("radio", { name: before!.trim() }).click();

  // Closed, Preferences gives the onboarding back, live: its Continue takes the click.
  await page.keyboard.press("Escape");
  await expect(prefs).toHaveCount(0);
  expect(await inert(onboarding)).toBe(false);
  await onboarding.getByRole("button", { name: "Continue" }).click();
  await expect(onboarding.getByRole("heading", { name: "Your clusters" })).toBeVisible();
});
