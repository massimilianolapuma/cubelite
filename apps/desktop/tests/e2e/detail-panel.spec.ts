import { type Locator, type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { API_0_METRICS, FIXTURES, tauriMockScript } from "./tauri-mock";

// The detail panel: docked beside the list from 1000 px of content, over it below (Tonal §5, §8.3).
async function boot(page: Page, width: number, height: number, overrides: Parameters<typeof tauriMockScript>[0] = {}) {
  await page.setViewportSize({ width, height });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

const open = (page: Page, name: string) => page.getByRole("complementary").getByText(name, { exact: true }).click();
const header = (page: Page, name: string) => page.locator(".list-head").getByText(name, { exact: true });

test("at 1440 × 900 the panel docks beside the list, which keeps five columns", async ({ page }) => {
  await boot(page, 1440, 900);
  await open(page, "Pods");
  await expect(header(page, "CPU")).toBeVisible();

  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  // Side by side: the list card ends before the panel starts.
  const list = (await page.locator("main").boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(list.x + list.width).toBeLessThanOrEqual(box.x);
  expect(Math.round(box.width)).toBe(360);
  // Name, namespace, status and two more; the rest is in the panel.
  await expect(page.locator(".list-head > *")).toHaveCount(5);
  await expect(header(page, "CPU")).toHaveCount(0);
  // Nothing is cut: the narrowed list does not scroll sideways.
  expect(await page.getByTestId("list-scroller").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
  await expect(header(page, "CPU")).toBeVisible();
});

test("at 1280 × 800 the panel lies over the list, which keeps every column", async ({ page }) => {
  await boot(page, 1280, 800);
  await open(page, "Pods");
  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toHaveAttribute("data-mode", "overlay");
  const list = (await page.locator("main").boundingBox())!;
  const box = (await panel.boundingBox())!;
  expect(box.x).toBeLessThan(list.x + list.width);
  await expect(page.locator(".list-head > *")).toHaveCount(8);
});

test("opening moves focus to the panel's heading; Esc gives it back to the row", async ({ page }) => {
  await boot(page, 1440, 900);
  await open(page, "Pods");
  const row = page.getByRole("button", { name: /^api-0/ });
  await row.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel.getByRole("heading", { name: "api-0" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(row).toBeFocused();
});

test("Enter on a row and Enter again opens its logs", async ({ page }) => {
  await boot(page, 1440, 900);
  await open(page, "Pods");
  await page.getByRole("button", { name: /^api-0/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "api-0" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
});

test("a docked deployment panel takes over scale and restart from the row", async ({ page }) => {
  await boot(page, 1440, 900);
  await open(page, "Deployments");
  const row = page.getByRole("button", { name: /^api/ }).first();
  await expect(row.getByRole("button", { name: "Scale up" })).toBeVisible();
  await page.getByText("api", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  await expect(panel.getByRole("button", { name: "Scale up" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Rollout Restart" })).toBeVisible();
  await expect(page.locator("main").getByRole("button", { name: "Scale up" })).toHaveCount(0);
});

test("in a short panel the actions scroll with the content instead of squeezing it", async ({ page }) => {
  await boot(page, 800, 600);
  await open(page, "Pods");
  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel.locator("footer")).toHaveAttribute("data-pinned", "true");
  await panel.getByRole("button", { name: "Open logs" }).click();
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
  // The log panel took most of the height: the footer joins the scrolling body.
  await expect(panel.locator("footer")).toHaveAttribute("data-pinned", "false");
  const body = (await panel.locator("[data-panel-body]").boundingBox())!;
  const whole = (await panel.boundingBox())!;
  expect(body.height).toBeGreaterThan(whole.height * 0.6);
  await expect(panel.getByRole("button", { name: "Delete" })).toBeAttached();
});

// #637: at the smallest window the log panel shares the column with the list
// and the detail panel. Whatever height it was left at, however far up it is
// dragged and whatever banners stand above, the column stays inside the window,
// the panel keeps room for its heading and a body that scrolls, and its last
// action can be scrolled to, focused and clicked.
const restarts = (page: Page) => page.evaluate(() => (window as unknown as { __restarts?: number }).__restarts ?? 0);
const LAST_ACTIONS = [
  {
    view: "Pods",
    name: "api-0",
    last: "Delete",
    done: (page: Page) => expect(page.getByRole("dialog", { name: "Delete Pod" })).toBeVisible(),
  },
  {
    view: "Deployments",
    name: "api",
    last: "Rollout Restart",
    done: (page: Page) => expect.poll(() => restarts(page)).toBe(1),
  },
  {
    view: "Nodes",
    name: "aks-pool1-0",
    last: "Drain…",
    done: (page: Page) => expect(page.getByRole("heading", { level: 2, name: "Drain aks-pool1-0" })).toBeVisible(),
  },
] as const;

type Squeeze = {
  /** The log panel's saved height. */
  saved?: number;
  /** Its edge then dragged to the top of the window. */
  dragged?: boolean;
  /** The update banner and the integrations banner above the list. */
  banners?: boolean;
  compact?: boolean;
  /** The least height the panel's scrolling body keeps. */
  body: number;
};

async function reachLastAction(page: Page, { view, name, last, done }: (typeof LAST_ACTIONS)[number], squeeze: Squeeze) {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(({ saved, banners, compact }) => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
    if (saved) window.localStorage.setItem("cubelite.logPanel.height", String(saved));
    if (compact) window.localStorage.setItem("cubelite.density", '"compact"');
    type Internals = { invoke: (cmd: string, ...rest: unknown[]) => Promise<unknown> };
    const host = window as unknown as { __TAURI_INTERNALS__: Internals; __restarts: number };
    const inner = host.__TAURI_INTERNALS__.invoke;
    host.__restarts = 0;
    host.__TAURI_INTERNALS__.invoke = (cmd, ...rest) => {
      if (cmd === "restart_deployment") host.__restarts++;
      if (banners && cmd === "plugin:updater|check")
        return Promise.resolve({ rid: 7, currentVersion: "0.10.1", version: "0.11.0", date: null, body: "", rawJson: {} });
      return inner(cmd, ...rest);
    };
    if (banners) {
      const es = { kind: "elasticsearch", namespace: "logging", name: "quickstart-es-http", port: 9200, https: true };
      const prom = { kind: "prometheus", namespace: "monitoring", name: "prometheus-operated", port: 9090, https: false };
      window.__detectedIntegrations = {
        elasticsearch: es,
        kibana: null,
        prometheus: prom,
        grafana: null,
        elasticsearchOneClick: true,
        prometheusOneClick: true,
        elasticServices: [es],
        prometheusServices: [prom],
      };
    }
  }, squeeze);
  await page.goto("/");
  if (squeeze.banners) {
    await expect(page.getByText("Update 0.11.0 available")).toBeVisible();
    await expect(page.getByTestId("integrations-banner")).toBeVisible();
  }

  // The log panel opens from a pod; it stays open on the other views.
  await open(page, "Pods");
  await page.locator("main").getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Open logs" }).click();
  const logs = page.getByLabel("Pod logs panel");
  await expect(logs).toBeVisible();
  if (view !== "Pods") {
    await open(page, view);
    await page.locator("main").getByText(name, { exact: true }).click();
  }
  const panel = page.getByRole("dialog", { name, exact: true });
  await expect(panel).toHaveAttribute("data-mode", "overlay");
  // The deployment panel reads its history as it opens, and the section grows when
  // it arrives. WebKit does not hold the scroll in this panel (#788): a history that
  // came after the focus had scrolled the action into view pushed it out again (#786).
  if (view === "Deployments") await expect(panel.locator("[data-revision]").first()).toBeVisible();

  if (squeeze.dragged) {
    const handle = (await page.getByRole("separator", { name: "Resize log panel" }).boundingBox())!;
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, 0, { steps: 8 });
    await page.mouse.up();
  }
  // Measure the layout as it is drawn (#756). The panel learns its height from a
  // ResizeObserver, which reports in the next frame, before that frame is painted:
  // until then a panel already open when the log panel opened keeps its actions
  // pinned below its body, which is left a sliver of 16 px. Too short to pin them,
  // it then scrolls them with the content. A panel opened over the list also
  // slides in from 30 px to the right: its action's box is read once it has landed.
  await expect(panel.locator("footer")).toHaveAttribute("data-pinned", "false");
  await panel.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => null));

  // The log panel stays inside the window, and the detail panel keeps a body to scroll.
  const logsBox = (await logs.boundingBox())!;
  expect(logsBox.y + logsBox.height).toBeLessThanOrEqual(600);
  const bodyBox = (await panel.locator("[data-panel-body]").boundingBox())!;
  expect(bodyBox.height).toBeGreaterThanOrEqual(squeeze.body);

  // Focus scrolls the action into the body's view; it is then what the pointer finds.
  const button = panel.getByRole("button", { name: last, exact: true });
  await button.focus();
  await expect(button).toBeFocused();
  const box = (await button.boundingBox())!;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const panelBox = (await panel.boundingBox())!;
  expect(centre.y).toBeGreaterThan(panelBox.y);
  expect(centre.y).toBeLessThan(Math.min(600, panelBox.y + panelBox.height));
  const hit = await button.evaluate((el, { x, y }) => {
    const found = document.elementFromPoint(x, y);
    return found !== null && el.contains(found);
  }, centre);
  expect(hit).toBe(true);
  await page.mouse.click(centre.x, centre.y);
  await done(page);
}

for (const dragged of [false, true]) {
  for (const action of LAST_ACTIONS) {
    // 400: a height the window cannot hold beside the list; dragged: as high as it goes.
    test(`at 800 × 600 with the log panel ${dragged ? "dragged to the top" : "left at 400 px"}, the ${action.view} panel's ${action.last} can be reached and clicked`, async ({
      page,
    }) => {
      await reachLastAction(page, action, dragged ? { dragged, body: 120 } : { saved: 400, body: 120 });
    });
  }
}

// Both banners take two rows of the column: the list and the log panel give way together.
for (const compact of [false, true]) {
  for (const saved of [160, 280, 560]) {
    test(`at 800 × 600 under both banners${compact ? ", compact" : ""}, a log panel saved at ${saved} px stays in the window and the pod panel's Delete can be clicked`, async ({
      page,
    }) => {
      await reachLastAction(page, LAST_ACTIONS[0], { saved, banners: true, compact, body: 100 });
    });
  }
}

// #788: the history arrives after the panel is on screen, and its section grows.
// What is in view must not move with it, in any engine.
for (const { how, height } of [
  { how: "focused", height: 420 },
  { how: "scrolled to", height: 420 },
  // Tall enough for the last of the rows that stand in for the history to show.
  { how: "scrolled to", height: 560 },
  { how: "still being scrolled", height: 420 },
]) {
  test(`at ${height} px, an action ${how} stays in place when the rollout history arrives`, async ({ page }) => {
    await page.addInitScript(tauriMockScript());
    await page.addInitScript(() => {
      type Internals = { invoke: (cmd: string, ...rest: unknown[]) => Promise<unknown> };
      const host = window as unknown as { __TAURI_INTERNALS__: Internals; __answerHistory: () => void };
      const inner = host.__TAURI_INTERNALS__.invoke;
      const asked = new Promise<void>((resolve) => (host.__answerHistory = resolve));
      host.__TAURI_INTERNALS__.invoke = (cmd, ...rest) =>
        cmd === "deployment_history" ? asked.then(() => inner(cmd, ...rest)) : inner(cmd, ...rest);
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
    });
    await page.setViewportSize({ width: 1440, height });
    await page.goto("/");
    await open(page, "Deployments");
    await page.locator("main").getByText("api", { exact: true }).click();
    const panel = page.getByRole("dialog", { name: "api", exact: true });
    const body = panel.locator("[data-panel-body]");
    await expect(panel.locator("[data-skeleton]").first()).toBeAttached();
    await expect(panel.locator("[data-revision]")).toHaveCount(0);

    const button = body.getByRole("button").last();
    if (how === "focused") await button.focus();
    else await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
    // The scroll is reported in the next frame; the answer comes well after it.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const before = await body.evaluate((el) => ({ height: el.scrollHeight, top: el.scrollTop }));
    expect(before.top).toBeGreaterThan(0);
    const y = (await button.boundingBox())!.y;

    // A scroll of the user's lands in the frame that shows the history.
    const scrolled = how === "still being scrolled" ? 20 : 0;
    if (scrolled > 0)
      await body.evaluate((el, by) => {
        const shown = new MutationObserver(() => {
          if (el.querySelector("[data-revision]") === null) return;
          shown.disconnect();
          el.scrollTop -= by;
        });
        shown.observe(el, { childList: true, subtree: true });
      }, scrolled);
    await page.evaluate(() => (window as unknown as { __answerHistory: () => void }).__answerHistory());
    await expect(panel.locator("[data-revision]").first()).toBeAttached();
    // The section did grow: without that, nothing would be tested.
    await expect.poll(() => body.evaluate((el) => el.scrollHeight)).toBeGreaterThan(before.height + 20);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(Math.abs((await button.boundingBox())!.y - y - scrolled)).toBeLessThanOrEqual(1);
  });
}

test("clicking another row and closing gives focus back to that row", async ({ page }) => {
  await boot(page, 1440, 900);
  await open(page, "Pods");
  await page.getByText("api-0").click();
  await page.getByText("worker-0").click();
  const panel = page.getByRole("dialog", { name: "worker-0" });
  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^worker-0/ })).toBeFocused();
});

// #659: a watch event reloads the lists, which hand the panel a new object
// with the same name; the panel stays where the reader scrolled it.
test("a list reload leaves the open panel where it was scrolled", async ({ page }) => {
  await boot(page, 1440, 600);
  await open(page, "Deployments");
  await page.getByText("api", { exact: true }).click();
  const body = page.getByRole("dialog", { name: "api" }).locator("[data-panel-body]");
  const scrollable = await body.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(scrollable).toBeGreaterThan(100);
  await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const scrolled = await body.evaluate((el) => el.scrollTop);
  expect(scrolled).toBeGreaterThan(100);

  // Count the reloads: the event's reload is debounced, so wait for its call.
  await page.evaluate(() => {
    type Internals = { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
    const host = window as unknown as { __TAURI_INTERNALS__: Internals; __deploymentLists: number };
    const inner = host.__TAURI_INTERNALS__.invoke;
    host.__deploymentLists = 0;
    host.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === "list_deployments") host.__deploymentLists++;
      return inner(cmd, args);
    };
  });
  await page.evaluate(() => window.__emitTauriEvent?.("resource-updated", {}));
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __deploymentLists: number }).__deploymentLists))
    .toBeGreaterThan(0);
  // Let the answer render: two frames after the call.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await body.evaluate((el) => el.scrollTop)).toBe(scrolled);
});

// #648: the version of an image is what the reader looks for. In the narrowest
// panel (360 px) a long reference truncates its repository, never its tag.
const LONG_IMAGE = "registry.example.internal:5000/platform/team/backend-services/orders-api:2.14.3-rc.1";
const LONG_TAG = "2.14.3-rc.1-build.20261113.sha.4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d";

async function bootWithImages(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const [api, worker] = FIXTURES.pods;
  await page.addInitScript(
    tauriMockScript({
      pods: [
        {
          ...api,
          containers: [
            { name: "orders", image: LONG_IMAGE, ready: true },
            { name: "builder", image: `ghcr.io/x/builder:${LONG_TAG}`, ready: true },
          ],
        },
        worker,
      ],
      deployments: [{ ...FIXTURES.deployments[0], images: [LONG_IMAGE, "ghcr.io/x/envoy:1.29"] }],
    }),
  );
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/**
 * A part of the reference (`tag` or `name`) is drawn whole: every line of it
 * inside the reference and the panel, and nothing of it scrolled away.
 */
async function expectWhole(panel: Locator, ref: Locator, part: "tag" | "name", text: string) {
  const el = ref.locator(`[data-image-${part}]`);
  await expect(el).toHaveText(text);
  const box = (await panel.boundingBox())!;
  const own = (await ref.boundingBox())!;
  const rects = await el.evaluate((e) => [...e.getClientRects()].map((r) => ({ left: r.left, right: r.right })));
  expect(rects.length).toBeGreaterThan(0);
  for (const r of rects) {
    expect(r.left).toBeGreaterThanOrEqual(Math.floor(own.x));
    expect(r.right).toBeLessThanOrEqual(Math.ceil(own.x + own.width));
    expect(r.left).toBeGreaterThanOrEqual(box.x);
    expect(r.right).toBeLessThanOrEqual(box.x + box.width);
  }
  // Neither the reference nor the part's own box (the tag's is its wrapper, with the separator) scrolls.
  expect(await ref.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  expect(
    await el.evaluate((e, isTag) => {
      const own = isTag ? e.parentElement! : e;
      return own.scrollWidth <= own.clientWidth;
    }, part === "tag"),
  ).toBe(true);
}

const lines = (el: Locator) => el.evaluate((e) => e.getClientRects().length);
const truncated = (el: Locator) => el.evaluate((e) => e.scrollWidth > e.clientWidth);

test("in the narrowest panel a long image keeps its name and tag whole on one line; the prefix truncates", async ({ page }) => {
  await bootWithImages(page);
  await open(page, "Pods");
  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  expect(Math.round((await panel.boundingBox())!.width)).toBe(360);

  const ref = panel.locator('[data-container="orders"] [data-image]');
  await expect(ref).toHaveAttribute("title", LONG_IMAGE);
  await expectWhole(panel, ref, "tag", "2.14.3-rc.1");
  await expectWhole(panel, ref, "name", "orders-api");
  // The registry and path gave way (the case under test is real); name and tag share one line.
  expect(await truncated(ref.locator("[data-image-prefix]"))).toBe(true);
  expect(await lines(ref.locator("[data-image-tag]"))).toBe(1);
  expect(await lines(ref.locator("[data-image-name]"))).toBe(1);
  const [prefix, name, tag] = [
    (await ref.locator("[data-image-prefix]").boundingBox())!,
    (await ref.locator("[data-image-name]").boundingBox())!,
    (await ref.locator("[data-image-tag]").boundingBox())!,
  ];
  // One line: the prefix gave way in place rather than pushing the name down.
  expect(Math.abs(name.y - prefix.y)).toBeLessThan(2);
  expect(Math.abs(tag.y - name.y)).toBeLessThan(2);

  // A tag longer than the row goes under the name, which keeps its line, and wraps there.
  const long = panel.locator('[data-container="builder"] [data-image]');
  await expectWhole(panel, long, "tag", LONG_TAG);
  await expectWhole(panel, long, "name", "builder");
  const builder = (await long.locator("[data-image-name]").boundingBox())!;
  const longTag = (await long.locator("[data-image-tag]").boundingBox())!;
  expect(longTag.y).toBeGreaterThanOrEqual(builder.y + builder.height - 1);
});

test("a deployment panel shows each long image on its own line with its whole name and tag", async ({ page }) => {
  await bootWithImages(page);
  await open(page, "Deployments");
  await page.getByText("api", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  const refs = panel.locator("dd [data-image]");
  await expect(refs).toHaveCount(2);
  await expectWhole(panel, refs.nth(0), "tag", "2.14.3-rc.1");
  await expectWhole(panel, refs.nth(0), "name", "orders-api");
  expect(await truncated(refs.nth(0).locator("[data-image-prefix]"))).toBe(true);
  await expectWhole(panel, refs.nth(1), "tag", "1.29");
  await expectWhole(panel, refs.nth(1), "name", "envoy");
  const [a, b] = [(await refs.nth(0).boundingBox())!, (await refs.nth(1).boundingBox())!];
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height - 1);
});

// #652: requests, limits and usage per container, in the narrowest (docked, 360 px) panel.
const UNAVAILABLE = "Usage unavailable: metrics-server did not answer.";

/** Nothing in `el` scrolls sideways: no text is cut. */
const fits = (el: Locator) => el.evaluate((e) => e.scrollWidth <= e.clientWidth);

/** Every line of every row of `card` lies inside the card and the panel. */
async function expectRowsInside(panel: Locator, card: Locator) {
  const box = (await panel.boundingBox())!;
  const own = (await card.boundingBox())!;
  const rows = card.locator("[data-resource-row]");
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) {
    const rects = await row.evaluate((e) =>
      [...e.querySelectorAll("span")].flatMap((s) => [...s.getClientRects()].map((r) => ({ left: r.left, right: r.right }))),
    );
    for (const r of rects) {
      expect(r.left).toBeGreaterThanOrEqual(Math.floor(own.x));
      expect(r.right).toBeLessThanOrEqual(Math.ceil(own.x + own.width));
      expect(r.right).toBeLessThanOrEqual(box.x + box.width);
    }
  }
}

async function openDeployment(page: Page) {
  await open(page, "Deployments");
  await page.getByText("api", { exact: true }).click();
  const panel = page.getByRole("dialog", { name: "api" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  expect(Math.round((await panel.boundingBox())!.width)).toBe(360);
  return panel;
}

test("a deployment panel shows each container's requests, limits and usage inside its 360 px", async ({ page }) => {
  await boot(page, 1440, 900, { podMetrics: [API_0_METRICS] });
  const panel = await openDeployment(page);
  const section = panel.locator('[data-section="resources"]');
  await expect(section).toBeVisible();
  await expect(section.getByText("Resources", { exact: true })).toBeVisible();

  const worker = section.locator('[data-container="worker"]');
  await expect(worker.locator('[data-resource-row="memory"]')).toContainText("498Mi of 512Mi · request 256Mi");
  await expect(worker.locator('[data-resource-row="cpu"]')).toContainText("260m of 500m · request 250m");
  const envoy = section.locator('[data-container="envoy"]');
  await expect(envoy).toContainText("sidecar");
  await expect(envoy.locator('[data-resource-row="cpu"]')).toContainText("38m used · request 100m · no limit");
  await expect(panel.getByText(UNAVAILABLE)).toHaveCount(0);

  expect(await fits(section)).toBe(true);
  for (const card of await section.locator("[data-container]").all()) {
    expect(await fits(card)).toBe(true);
    await expectRowsInside(panel, card);
  }

  // A row without a limit keeps the meter rows' columns: its label where theirs is,
  // its sentence where their sentence starts.
  const label = (row: Locator) => row.locator(".type-label").first().boundingBox();
  const [meterLabel, lineLabel] = [
    (await label(worker.locator('[data-resource-row="cpu"]')))!,
    (await label(envoy.locator('[data-resource-row="cpu"]')))!,
  ];
  expect(Math.abs(meterLabel.x - lineLabel.x)).toBeLessThan(1);
  expect(Math.abs(meterLabel.width - lineLabel.width)).toBeLessThan(1);
  // Where the text itself starts (the meter's sentence is a padded box).
  const textLeft = (el: Locator) =>
    el.evaluate((e) => {
      const range = document.createRange();
      range.selectNodeContents(e);
      return range.getClientRects()[0].left;
    });
  const meterDetail = await textLeft(worker.locator('[data-resource-row="cpu"]').getByText("260m of 500m", { exact: false }));
  const lineDetail = await textLeft(envoy.locator('[data-resource-row="cpu"] .type-data-sm'));
  expect(Math.abs(meterDetail - lineDetail)).toBeLessThan(1);
  // And the sentence under a meter starts where the meter's track does.
  const track = (await worker.locator('[data-resource-row="cpu"] [data-meter-track]').boundingBox())!;
  expect(Math.abs(meterDetail - track.x)).toBeLessThan(1);
});

test("a deployment panel says once that usage is unavailable when metrics-server does not answer", async ({ page }) => {
  await boot(page, 1440, 900, { podMetrics: null });
  const panel = await openDeployment(page);
  const section = panel.locator('[data-section="resources"]');
  await expect(section.getByText(UNAVAILABLE)).toBeVisible();
  await expect(panel.getByText(UNAVAILABLE)).toHaveCount(1);
  await expect(section.locator('[data-container="worker"] [data-resource-row="cpu"]')).toContainText("limit 500m · request 250m");
  expect(await fits(section)).toBe(true);
});

test("a deployment panel keeps the usage when only node capacity is refused", async ({ page }) => {
  await boot(page, 1440, 900, { podMetrics: [API_0_METRICS], nodeCapacity: null });
  const panel = await openDeployment(page);
  const section = panel.locator('[data-section="resources"]');
  await expect(section.locator('[data-container="worker"] [data-resource-row="memory"]')).toContainText(
    "498Mi of 512Mi · request 256Mi",
  );
  await expect(panel.getByText(UNAVAILABLE)).toHaveCount(0);
});

test("a pod panel shows the resource rows in its container card, inside the panel's width", async ({ page }) => {
  await boot(page, 1440, 900, { podMetrics: [API_0_METRICS] });
  await open(page, "Pods");
  await page.getByText("api-0").click();
  const panel = page.getByRole("dialog", { name: "api-0" });
  await expect(panel).toHaveAttribute("data-mode", "docked");
  const worker = panel.locator('[data-container="worker"]');
  await expect(worker.locator('[data-resource-row="cpu"]')).toContainText("260m of 500m · request 250m");
  await expect(worker.locator('[data-resource-row="memory"]')).toContainText("498Mi of 512Mi · request 256Mi");
  expect(await fits(worker)).toBe(true);
  await expectRowsInside(panel, worker);
  // The native sidecar has its card, marked as in the Deployment's Resources
  // section, with its rows; the plain init container has none (#653).
  const envoy = panel.locator('[data-container="envoy"]');
  await expect(envoy.locator("[data-container-sidecar]")).toHaveText("sidecar");
  await expect(envoy.locator('[data-resource-row="cpu"]')).toContainText("38m used · request 100m · no limit");
  expect(await fits(envoy)).toBe(true);
  await expectRowsInside(panel, envoy);
  await expect(worker.locator("[data-container-sidecar]")).toHaveCount(0);
  await expect(panel.locator("[data-container]")).toHaveCount(2);
  await expect(panel.locator('[data-container="init-migrate"]')).toHaveCount(0);
  await expect(panel.getByText("2/2", { exact: true })).toBeVisible();
});

test("a long container name and long sentences wrap inside the panel instead of being cut", async ({ page }) => {
  const Gi = 1024 ** 3;
  const q = (text: string, amount: number) => ({ text, amount });
  const name = "opentelemetry-collector-contrib-agent";
  const otelResources = { cpu: { request: q("1500m", 1500), limit: null }, memory: { request: q("1536Mi", 1.5 * Gi), limit: null } };
  const workerResources = {
    cpu: { request: q("1500m", 1500), limit: q("2500m", 2500) },
    memory: { request: q("1536Mi", 1.5 * Gi), limit: q("3584Mi", 3.5 * Gi) },
  };
  const [api0, ...otherPods] = FIXTURES.pods;
  await boot(page, 1440, 900, {
    deployments: [
      {
        ...FIXTURES.deployments[0],
        containers: [
          { name, image: "ghcr.io/x/otel:0.98", sidecar: true, resources: otelResources },
          { name: "worker", image: "ghcr.io/x/worker:2.1", sidecar: false, resources: workerResources },
        ],
      },
    ],
    // The pod runs the template: its samples count.
    pods: [
      {
        ...api0,
        containers: [
          { name, image: "ghcr.io/x/otel:0.98", ready: true, resources: otelResources },
          { name: "worker", image: "ghcr.io/x/worker:2.1", ready: true, resources: workerResources },
        ],
      },
      ...otherPods,
    ],
    podMetrics: [
      {
        ...API_0_METRICS,
        containers: [
          { name, cpu_millis: 1234, memory_bytes: 1.25 * Gi },
          { name: "worker", cpu_millis: 2345, memory_bytes: 3.4 * Gi },
        ],
      },
    ],
  });
  const panel = await openDeployment(page);
  const section = panel.locator('[data-section="resources"]');
  const otel = section.locator(`[data-container="${name}"]`);
  await expect(otel.locator('[data-resource-row="memory"]')).toContainText("1.3Gi used · request 1.5Gi · no limit");
  await expect(otel).toContainText("sidecar");
  // The name is whole: not cut with an ellipsis, nothing of it scrolled away, inside its card.
  const head = otel.locator("[data-container-name]");
  await expect(head.locator(".text-text").first()).toHaveText(name);
  expect(await fits(head)).toBe(true);
  expect(await head.evaluate((e) => getComputedStyle(e).textOverflow)).not.toBe("ellipsis");
  const card = (await otel.boundingBox())!;
  const nameRects = await head.evaluate((e) => [...e.getClientRects()].map((r) => ({ left: r.left, right: r.right })));
  for (const r of nameRects) {
    expect(r.left).toBeGreaterThanOrEqual(Math.floor(card.x));
    expect(r.right).toBeLessThanOrEqual(Math.ceil(card.x + card.width));
  }
  expect(await fits(section)).toBe(true);
  for (const card of await section.locator("[data-container]").all()) {
    await expectRowsInside(panel, card);
  }
});

// #636: a toast and the panel's action row both live in the bottom right
// corner; the toast stands above the actions, which stay clickable.
for (const [width, height, mode] of [
  [1440, 900, "docked"],
  [1280, 800, "overlay"],
  [800, 600, "overlay"],
] as const) {
  test(`at ${width} × ${height} (${mode}) a toast leaves the panel's actions clickable`, async ({ page }) => {
    await boot(page, width, height);
    await open(page, "Pods");
    await page.getByText("api-0").click();
    const panel = page.getByRole("dialog", { name: "api-0" });
    await expect(panel).toHaveAttribute("data-mode", mode);
    const footer = panel.locator('footer[data-pinned="true"]');
    await expect(footer).toBeVisible();

    // Any toast will do: the cluster menu's copy reports in one.
    await page.getByRole("button", { name: /^prod-aks (AKS|Production)/ }).click();
    await page.getByRole("menuitem", { name: "Copy server address" }).click();
    const toast = page.getByRole("status").locator("[data-tone]").first();
    await expect(toast).toBeVisible();
    // Where it comes to rest: it rises 8 px as it appears.
    await toast.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));

    // Every action is what the pointer finds at its centre, not the toast.
    const covered = await footer.evaluate((row) =>
      [...row.querySelectorAll("button")]
        .filter((button) => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return !hit || !button.contains(hit);
        })
        .map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim()),
    );
    expect(covered).toEqual([]);
    const toastBox = (await toast.boundingBox())!;
    expect(toastBox.y + toastBox.height).toBeLessThanOrEqual((await footer.boundingBox())!.y);

    // A real click at the button's centre, while the toast is still up: no
    // waiting for it to go, as a locator click would.
    const button = (await panel.getByRole("button", { name: "Open logs" }).boundingBox())!;
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    await expect(toast).toBeVisible();
    await expect(page.getByLabel("Pod logs panel")).toBeVisible();
  });
}
