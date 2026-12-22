// The log panel's tab strip (#768). The tabs scroll sideways beside the panel's
// own controls (Collapse, Close), which stay at the strip's end; the open tab is
// brought whole into view when a log opens or another tab becomes active; and
// while tabs are out of sight on a side, the strip shows it with the edges of a
// list's sideways scroll (#679): a fade and a line at the end, a line at the
// start. jsdom has no layout, so all of it is measured here.
import { type Locator, type Page } from "@playwright/test";
import { test, expect, pressTab, needsForcedColours } from "./fixtures";
import { tauriMockScript, FIXTURES } from "./tauri-mock";

/** The issue's case: two fixture pods and two with long names, 800 x 600. */
const LONG = ["payments-api-7d9f8b6c5-x7k2p", "checkout-worker-5dd4ff54cf-9bq7n"];
const FOUR = ["api-0", "worker-0", ...LONG];

type Boot = { theme?: "dark" | "light"; compact?: boolean; pods?: string[] };

async function boot(page: Page, o: Boot = {}) {
  await page.setViewportSize({ width: 800, height: 600 });
  const pods = o.pods ?? LONG;
  await page.addInitScript(
    tauriMockScript({ pods: [...FIXTURES.pods, ...pods.map((name) => ({ ...FIXTURES.pods[0], name }))] }),
  );
  await page.addInitScript(
    ([theme, compact]) => {
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      window.localStorage.setItem("cubelite.theme", JSON.stringify(theme));
      if (compact) window.localStorage.setItem("cubelite.density", '"compact"');
    },
    [o.theme ?? "dark", !!o.compact] as const,
  );
  await page.goto("/");
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
}

/**
 * Opens a pod's logs from the Pods list, through its detail panel, then closes
 * the panel: at 800 x 600 it lies over the names of the list.
 */
async function openLogs(page: Page, pod: string) {
  await page.getByTestId("list-scroller").getByText(pod, { exact: true }).click();
  const detail = page.getByRole("dialog", { name: pod });
  await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "Open logs" }).click();
  await expect(activeTab(page)).toContainText(pod);
  await detail.getByRole("button", { name: "Close", exact: true }).click();
  await expect(detail).toBeHidden();
}

const panel = (page: Page) => page.getByLabel("Pod logs panel");
const strip = (page: Page) => panel(page).getByTestId("log-tabs");
const activeTab = (page: Page) => strip(page).locator('[data-log-tab][data-active="true"]');
const fadeStart = (page: Page) => panel(page).getByTestId("log-tabs-fade-start");
const fadeEnd = (page: Page) => panel(page).getByTestId("log-tabs-fade-end");

/** An edge is drawn: the opacity of its line (the part beside the tabs). */
const shown = (edge: Locator) => edge.evaluate((el) => Number(getComputedStyle(el, "::after").opacity));

/**
 * Where `target` lies in the strip's visible box, edges included: `whole` when
 * nothing of it is cut by the strip's ends nor lies under an edge that is drawn
 * (the end's fade, the start's line).
 */
function placement(page: Page, target: Locator) {
  return target.evaluate((el) => {
    const s = el.closest<HTMLElement>('[data-testid="log-tabs"]')!;
    const box = s.getBoundingClientRect();
    const drawn = (id: string) => {
      const edge = s.parentElement?.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!edge) return 0;
      return Number(getComputedStyle(edge, "::after").opacity) > 0 ? edge.getBoundingClientRect().width : 0;
    };
    const from = box.left + drawn("log-tabs-fade-start");
    const to = box.left + s.clientWidth - drawn("log-tabs-fade-end");
    const r = el.getBoundingClientRect();
    return {
      whole: r.left >= from - 0.5 && r.right <= to + 0.5,
      startShown: r.left >= from - 0.5 && r.left < to,
      wider: r.width > s.clientWidth,
    };
  });
}

/** The tab, or a control in it, is whole in view (once the strip has stopped scrolling). */
async function expectWhole(page: Page, target: Locator) {
  await expect.poll(async () => (await placement(page, target)).whole).toBe(true);
}

/** Scrolls the strip by hand and waits until it is there. */
async function scrollStrip(page: Page, left: number) {
  await strip(page).evaluate((el, x) => el.scrollTo({ left: x, behavior: "instant" }), left);
  await expect.poll(() => strip(page).evaluate((el) => el.scrollLeft)).toBe(left);
}

/**
 * Starts counting the strip's scroll events, two frames from now (the event of
 * a scroll already made is fired by then); `scrolls` reads the count two
 * frames later, by when a scroll started (smooth or not) has fired one.
 */
async function countScrolls(page: Page) {
  await strip(page).evaluate(
    (el) =>
      new Promise<void>((done) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const w = window as unknown as { __stripScrolls: number };
            w.__stripScrolls = 0;
            el.addEventListener("scroll", () => w.__stripScrolls++);
            done();
          }),
        ),
      ),
  );
}
const scrolls = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((done) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => done((window as unknown as { __stripScrolls: number }).__stripScrolls)),
        ),
      ),
  );

/** Collapse and Close lie whole inside the panel, after the strip's visible box. */
async function expectControlsAtEnd(page: Page) {
  const s = (await strip(page).boundingBox())!;
  const p = (await panel(page).boundingBox())!;
  for (const name of [/^(Collapse|Expand) log panel$/, /^Close active session$/]) {
    const control = panel(page).getByRole("button", { name });
    await expect(control).toBeInViewport({ ratio: 1 });
    const b = (await control.boundingBox())!;
    expect(b.x, String(name)).toBeGreaterThanOrEqual(s.x + s.width - 0.5);
    expect(b.x + b.width, String(name)).toBeLessThanOrEqual(p.x + p.width + 0.5);
  }
}

for (const compact of [false, true]) {
  const density = compact ? "compact" : "comfortable";

  test(`${density}, 800 x 600: each log opened is the tab in view; Collapse and Close stay at the strip's end`, async ({
    page,
  }) => {
    await boot(page, { compact });
    for (const pod of FOUR) {
      await openLogs(page, pod);
      await expectWhole(page, activeTab(page));
      await expectControlsAtEnd(page);
    }
    // Four tabs do not fit: the strip scrolls, and its controls did not scroll with it.
    expect(await strip(page).evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await strip(page).evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    const before = (await panel(page).getByRole("button", { name: "Collapse log panel" }).boundingBox())!;
    await strip(page).evaluate((el) => (el.scrollLeft = 0));
    await expect.poll(() => strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
    expect((await panel(page).getByRole("button", { name: "Collapse log panel" }).boundingBox())!.x).toBeCloseTo(
      before.x,
      0,
    );
    await expectControlsAtEnd(page);
  });
}

test("a tab out of sight that becomes active is brought into view: opened again from the list, or the next one after a close", async ({
  page,
}) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expectWhole(page, activeTab(page));
  const first = strip(page).locator("[data-log-tab]").first();
  expect((await placement(page, first)).whole).toBe(false);

  // A log already open, opened again from the list: its tab, at the start.
  await openLogs(page, "api-0");
  await expectWhole(page, first);
  const last = strip(page).locator("[data-log-tab]").last();
  await expect.poll(async () => (await placement(page, last)).whole).toBe(false);

  // A tab cut by the end edge, clicked where it shows: nothing moves under the
  // press, and once it is the open tab it comes whole into view.
  await expect.poll(() => strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
  const third = strip(page).locator("[data-log-tab]").nth(2);
  expect((await placement(page, third)).startShown).toBe(true);
  expect((await placement(page, third)).whole).toBe(false);
  const at = (await third.getByRole("button").first().boundingBox())!;
  await page.mouse.move(at.x + 12, at.y + at.height / 2);
  await countScrolls(page);
  await page.mouse.down();
  expect(await scrolls(page)).toBe(0);
  expect(await strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
  await page.mouse.up();
  await expect(activeTab(page)).toContainText(LONG[0]!);
  await expectWhole(page, third);

  // The open tab closed: the last tab takes over, out of sight at the far end.
  await panel(page).getByRole("button", { name: "Close active session" }).click();
  await expect(strip(page).locator("[data-log-tab]")).toHaveCount(3);
  await expect(activeTab(page)).toContainText(LONG[1]!);
  await expectWhole(page, activeTab(page));
  await expectControlsAtEnd(page);
});

test("a tab wider than the strip: its start is in view, from either side", async ({ page }) => {
  const huge = `ingest-${"very-long-pod-name-".repeat(4)}7d9f8b6c5-x7k2p`;
  await boot(page, { pods: [...LONG, huge] });
  for (const pod of ["api-0", LONG[0]!, huge]) await openLogs(page, pod);
  const tab = strip(page).locator("[data-log-tab]").nth(2);
  expect((await placement(page, tab)).wider).toBe(true);
  // Opened, out of sight at the end.
  await expect.poll(async () => (await placement(page, tab)).startShown).toBe(true);

  // From the right (the strip at its end, on the tab after it) …
  await openLogs(page, LONG[1]!);
  await expectWhole(page, activeTab(page));
  await openLogs(page, huge);
  await expect.poll(async () => (await placement(page, tab)).startShown).toBe(true);
  // … and from the left (the strip at its start, on api-0).
  await openLogs(page, "api-0");
  await expectWhole(page, activeTab(page));
  await openLogs(page, huge);
  await expect.poll(async () => (await placement(page, tab)).startShown).toBe(true);

  // Its close button, reached from the keyboard, lies past the strip's end: it
  // is the button that comes into view, not the tab's start.
  await openLogs(page, LONG[1]!);
  await expectWhole(page, activeTab(page));
  await panel(page).getByRole("button", { name: "Collapse log panel" }).focus();
  for (let i = 0; i < 3; i++) await pressTab(page, { back: true });
  const focused = page.locator(":focus");
  await expect(focused).toHaveAccessibleName(`Close ${huge} logs`);
  await expectWhole(page, focused);
});

// Closing a tab that is not the open one is no request to show the open one:
// the strip stays where it is, so the next click lands where the pointer is.
test("closing another tab leaves the strip where it is", async ({ page }) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expectWhole(page, activeTab(page));
  await scrollStrip(page, 0);
  const tabs = strip(page).locator("[data-log-tab]");
  for (const [pod, next] of [
    ["api-0", "worker-0"],
    ["worker-0", LONG[0]!],
  ] as const) {
    const close = tabs.first().getByRole("button", { name: `Close ${pod} logs` });
    await tabs.first().hover();
    const at = (await close.boundingBox())!;
    const point = { x: at.x + at.width / 2, y: at.y + at.height / 2 };
    await countScrolls(page);
    await page.mouse.click(point.x, point.y);
    await expect(tabs.first()).toContainText(next);
    expect(await scrolls(page)).toBe(0);
    expect(await strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
    // Under the pointer: the tab that took the first place, not one far along.
    const under = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-log-tab]")?.textContent ?? "",
      point,
    );
    expect(under).toContain(next);
  }
  await expect(activeTab(page)).toContainText(LONG[1]!);
});

// The open tab asked for again after the strip was scrolled away by hand.
test("the open tab asked for again comes back into view: opened from the list, or clicked where it shows", async ({
  page,
}) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expectWhole(page, activeTab(page));
  await scrollStrip(page, 0);
  expect((await placement(page, activeTab(page))).whole).toBe(false);
  await openLogs(page, LONG[1]!);
  await expectWhole(page, activeTab(page));

  // Scrolled until the open tab is cut by the end edge, then clicked.
  const max = await strip(page).evaluate((el) => el.scrollWidth - el.clientWidth);
  await scrollStrip(page, max - 120);
  expect((await placement(page, activeTab(page))).whole).toBe(false);
  const at = (await activeTab(page).getByRole("button").first().boundingBox())!;
  await page.mouse.click(at.x + 12, at.y + at.height / 2);
  await expectWhole(page, activeTab(page));
});

// The window resized while the keyboard is on a tab that is not the open one:
// that tab stays in view.
test("keyboard: a focused tab stays in view when the window resizes", async ({ page }) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expectWhole(page, activeTab(page));
  await panel(page).getByRole("button", { name: "Collapse log panel" }).focus();
  for (let i = 0; i < FOUR.length * 2; i++) await pressTab(page, { back: true });
  const focused = page.locator(":focus");
  await expect(focused).toHaveAccessibleName(/api-0/);
  await expectWhole(page, focused);
  const width = await strip(page).evaluate((el) => el.clientWidth);
  await countScrolls(page);
  await page.setViewportSize({ width: 860, height: 600 });
  await expect.poll(() => strip(page).evaluate((el) => el.clientWidth)).toBeGreaterThan(width);
  // Nothing scrolls the strip: the focused tab was in view and stays there.
  expect(await scrolls(page)).toBe(0);
  expect((await placement(page, focused)).whole).toBe(true);
});

test("the strip shows that it scrolls: a fade at the end while tabs are hidden there, a line at the start", async ({
  page,
}) => {
  await boot(page);
  await openLogs(page, "api-0");
  await expect.poll(() => shown(fadeEnd(page))).toBe(0);
  await expect.poll(() => shown(fadeStart(page))).toBe(0);
  for (const pod of FOUR.slice(1)) await openLogs(page, pod);

  // At the end, on the last tab: tabs are hidden at the start only.
  await expect(strip(page)).toHaveAttribute("data-hidden-start", "");
  await expect(strip(page)).not.toHaveAttribute("data-hidden-end");
  await expect.poll(() => shown(fadeStart(page))).toBe(1);
  await expect.poll(() => shown(fadeEnd(page))).toBe(0);

  // At the start, on the first: hidden at the end only.
  await openLogs(page, "api-0");
  await expect(strip(page)).toHaveAttribute("data-hidden-end", "");
  await expect(strip(page)).not.toHaveAttribute("data-hidden-start");
  await expect.poll(() => shown(fadeEnd(page))).toBe(1);
  await expect.poll(() => shown(fadeStart(page))).toBe(0);

  // Both edges lie on the strip's own ends, as tall as the strip, before Collapse.
  const s = (await strip(page).boundingBox())!;
  const e = (await fadeEnd(page).boundingBox())!;
  const b = (await fadeStart(page).boundingBox())!;
  expect(e.x + e.width).toBeCloseTo(s.x + s.width, 0);
  expect(b.x).toBeCloseTo(s.x, 0);
  for (const edge of [e, b]) {
    expect(edge.y).toBeCloseTo(s.y, 0);
    expect(edge.height).toBeCloseTo(s.height, 0);
  }
  // The edges take no click: the tab under the fade is still reachable.
  expect(await fadeEnd(page).evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none");
});

// The browser scrolls to a focused control that is out of sight, but leaves one
// partly in view where it is: the strip brings the whole tab into view.
test("keyboard: a tab whose control takes focus is brought whole into view, clear of the edges", async ({ page }) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expectWhole(page, activeTab(page));
  // From Collapse back through every tab: its close button, then its name.
  await panel(page).getByRole("button", { name: "Collapse log panel" }).focus();
  for (let i = 0; i < FOUR.length * 2; i++) {
    await pressTab(page, { back: true });
    const focused = page.locator(":focus");
    expect(await focused.evaluate((el) => el.closest('[data-testid="log-tabs"]') !== null)).toBe(true);
    await expectWhole(page, focused);
  }
  await expect(page.locator(":focus")).toHaveAccessibleName(/api-0/);
  expect(await strip(page).evaluate((el) => el.scrollLeft)).toBe(0);
});

test("reduced motion: the strip jumps to the open tab; otherwise it scrolls there smoothly", async ({ page }) => {
  await boot(page);
  await openLogs(page, "api-0");
  expect(await strip(page).evaluate((el) => getComputedStyle(el).scrollBehavior)).toBe("smooth");

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await strip(page).evaluate((el) => getComputedStyle(el).scrollBehavior)).toBe("auto");
  for (const pod of FOUR.slice(1)) await openLogs(page, pod);
  // In view at once, and nothing moves over the next frames.
  const at = await strip(page).evaluate((el) => el.scrollLeft);
  expect(at).toBeGreaterThan(0);
  expect((await placement(page, activeTab(page))).whole).toBe(true);
  const later = await strip(page).evaluate(
    (el) => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(el.scrollLeft)))),
  );
  expect(later).toBe(at);
});

const paint = (edge: Locator, part: "::before" | "::after", side: "left" | "right") =>
  edge.evaluate(
    (el, [p, sd]) => {
      const cs = getComputedStyle(el, p);
      return {
        image: cs.backgroundImage,
        line: sd === "left" ? cs.borderLeft : cs.borderRight,
        color: sd === "left" ? cs.borderLeftColor : cs.borderRightColor,
      };
    },
    [part, side] as const,
  );

test("more contrast: each edge's line is the strong outline", async ({ page }) => {
  await page.emulateMedia({ contrast: "more" });
  await boot(page);
  await openLogs(page, "api-0");
  const strong = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.color = "var(--color-outline-strong)";
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  });
  expect((await paint(fadeEnd(page), "::after", "right")).color).toBe(strong);
  expect((await paint(fadeStart(page), "::after", "left")).color).toBe(strong);
});

test("forced colours: each edge is a line in the text colour; Collapse and Close keep their edge", async ({ page }) => {
  await needsForcedColours(page);
  await page.emulateMedia({ forcedColors: "active" });
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await expect.poll(() => shown(fadeStart(page))).toBe(1);
  let p = await paint(fadeStart(page), "::after", "left");
  expect(p.image).toBe("none");
  expect(p.line).toMatch(/^1px solid/);
  await openLogs(page, "api-0");
  await expect.poll(() => shown(fadeEnd(page))).toBe(1);
  p = await paint(fadeEnd(page), "::after", "right");
  // The gradient is dropped: nothing is painted over the tabs but the line.
  expect(p.image).toBe("none");
  expect(p.line).toMatch(/^1px solid/);
  for (const name of ["Collapse log panel", "Close active session"]) {
    const outline = await panel(page)
      .getByRole("button", { name, exact: true })
      .evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline, name).toBe("solid");
  }
  await expectControlsAtEnd(page);
});

test("collapsed: the strip keeps its tabs, its edges and its controls", async ({ page }) => {
  await boot(page);
  for (const pod of FOUR) await openLogs(page, pod);
  await panel(page).getByRole("button", { name: "Collapse log panel" }).click();
  await expect(panel(page).getByRole("button", { name: "Expand log panel" })).toBeVisible();
  await expectWhole(page, activeTab(page));
  await expect.poll(() => shown(fadeStart(page))).toBe(1);
  // Opening a log from the list while collapsed brings its tab into view.
  await openLogs(page, "api-0");
  await expectWhole(page, activeTab(page));
  await expectControlsAtEnd(page);
});
