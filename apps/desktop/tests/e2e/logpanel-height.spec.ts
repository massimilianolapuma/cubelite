import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

// #770: the log panel's card is as tall as its saved height (or what the window
// leaves it), however many lines it holds: the lines scroll inside it, and follow
// keeps the newest one in view. Its minimum must not count the scroller's content.

const COUNTS = [5, 60, 300, 5000];

async function boot(page: Page, width: number, height: number, compact: boolean, saved: number) {
  await page.setViewportSize({ width, height });
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(
    ({ saved, compact }) => {
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      window.localStorage.setItem("cubelite.theme", '"dark"');
      window.localStorage.setItem("cubelite.logPanel.height", String(saved));
      if (compact) window.localStorage.setItem("cubelite.density", '"compact"');
    },
    { saved, compact },
  );
  await page.goto("/");
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await page.locator("main").getByText("api-0", { exact: true }).click();
  await page.getByRole("dialog", { name: "api-0" }).getByRole("button", { name: "Open logs" }).click();
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
  await page.waitForFunction(() => Boolean(window.__streamIdFor?.("worker")));
}

/** Emits lines `from` to `to` (inclusive) on the panel's stream. */
async function emit(page: Page, from: number, to: number) {
  await page.evaluate(
    ({ from, to }) => {
      const id = window.__streamIdFor?.("worker");
      for (let i = from; i <= to; i++) {
        window.__emitTauriEvent?.(`pod-log-line:${id}`, {
          pod: "api-0",
          namespace: "default",
          time: "2026-08-04T10:00:00Z",
          level: "info",
          message: `e2e-770-line-${i}`,
        });
      }
    },
    { from, to },
  );
}

/**
 * The card holds its tab strip, its toolbar and a lines box of four lines
 * (4 × 18 px): nothing hangs out of its bottom edge.
 */
async function expectFloorHeld(page: Page) {
  const card = (await page.getByLabel("Pod logs panel").boundingBox())!;
  const bottom = card.y + card.height;
  const toolbar = (await page.getByTestId("log-toolbar").boundingBox())!;
  expect(toolbar.y, "toolbar top inside the card").toBeGreaterThanOrEqual(card.y - 1);
  expect(toolbar.y + toolbar.height, "toolbar bottom inside the card").toBeLessThanOrEqual(bottom + 1);
  const lines = (await page.getByTestId("log-lines").boundingBox())!;
  expect(lines.y + lines.height, "lines box bottom inside the card").toBeLessThanOrEqual(bottom + 1);
  const scroller = page.getByTestId("log-lines").locator(".overflow-y-auto");
  if (await scroller.count()) {
    expect(await scroller.evaluate((el) => el.clientHeight), "four lines in the scroller").toBeGreaterThanOrEqual(72);
  } else {
    expect(lines.height, "four lines in the lines box").toBeGreaterThanOrEqual(72);
  }
}

// 280 fits both windows; 560 does not fit 800 × 600, where the card gives way
// down to its minimum (#637), which must not grow with the lines either.
for (const [width, height, saved] of [
  [1280, 800, 280],
  [800, 600, 280],
  [800, 600, 560],
] as const) {
  for (const compact of [false, true]) {
    test(`at ${width} × ${height}${compact ? ", compact" : ""}, a log panel saved at ${saved} px keeps its height with 5 to 5000 lines and follows the newest (#770)`, async ({
      page,
    }) => {
      await boot(page, width, height, compact, saved);
      const card = page.getByLabel("Pod logs panel");
      // The height before any line: the saved one, or what the window leaves it.
      const empty = (await card.boundingBox())!.height;
      if (saved === 280) expect(Math.abs(empty - saved)).toBeLessThanOrEqual(1);
      expect(empty).toBeLessThanOrEqual(saved + 1);

      const scroller = page.getByTestId("log-lines").locator(".overflow-y-auto");
      let sent = 0;
      for (const count of COUNTS) {
        await emit(page, sent + 1, count);
        sent = count;
        const last = page.getByText(`e2e-770-line-${count}`, { exact: true });
        await expect(last).toBeVisible();

        const box = (await card.boundingBox())!;
        expect(Math.abs(box.height - empty), `card height with ${count} lines`).toBeLessThanOrEqual(1);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
        await expectFloorHeld(page);

        if (count >= 60) {
          const { scrollHeight, clientHeight } = await scroller.evaluate((el) => ({
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
          }));
          expect(scrollHeight, `scroller overflows with ${count} lines`).toBeGreaterThan(clientHeight);
        }

        // Follow is on: the newest line lies inside the scroller's view.
        await expect(async () => {
          const view = (await scroller.boundingBox())!;
          const row = (await last.boundingBox())!;
          expect(row.y).toBeGreaterThanOrEqual(view.y - 1);
          expect(row.y + row.height).toBeLessThanOrEqual(view.y + view.height + 1);
        }).toPass({ timeout: 2000 });
      }
    });
  }
}

test("with 300 lines the resize handle still takes the log panel up to the window and down to its minimum (#770)", async ({
  page,
}) => {
  await boot(page, 1280, 800, false, 280);
  await emit(page, 1, 300);
  await expect(page.getByText("e2e-770-line-300", { exact: true })).toBeVisible();
  const card = page.getByLabel("Pod logs panel");

  const drag = async (to: number) => {
    const handle = (await page.getByRole("separator", { name: "Resize log panel" }).boundingBox())!;
    const x = handle.x + handle.width / 2;
    await page.mouse.move(x, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, to, { steps: 8 });
    await page.mouse.up();
    return (await card.boundingBox())!;
  };

  // Up: as high as the window lets it, never past the largest saved height.
  const up = await drag(0);
  expect(up.height).toBeGreaterThan(400);
  expect(up.height).toBeLessThanOrEqual(560);
  expect(up.y + up.height).toBeLessThanOrEqual(800);

  // Down: to its minimum, which still holds four lines, whatever the lines it holds.
  const down = await drag(799);
  expect(down.height).toBeLessThan(200);
  await expectFloorHeld(page);
  expect(down.y + down.height).toBeLessThanOrEqual(800);
});

// History mode puts a strip at the top of the lines box: at the smallest height
// the card still keeps four lines under it.
for (const compact of [false, true]) {
  test(`at 800 × 600${compact ? ", compact" : ""}, a log panel saved at 160 px keeps four lines in Live and in History (#770)`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "cubelite.elastic.endpoints",
        JSON.stringify({
          "prod-aks": {
            target: { kind: "in-cluster", namespace: "logging", service: "quickstart-es-http", port: 9200, https: true },
            indexPattern: "logs-*",
            preset: "ecs",
            kibanaUrl: "https://kibana.example",
            skipTlsVerify: false,
          },
        }),
      );
    });
    await boot(page, 800, 600, compact, 160);
    await emit(page, 1, 60);
    await expect(page.getByText("e2e-770-line-60", { exact: true })).toBeVisible();
    await expectFloorHeld(page);

    await page.getByTestId("logpanel-source").getByRole("radio", { name: "History" }).click();
    await expect(page.getByText("e2e-history-newest")).toBeVisible();
    await expect(page.getByTestId("history-strip")).toBeVisible();
    await expect(async () => expectFloorHeld(page)).toPass({ timeout: 2000 });
  });
}

/** The index of the first row the scroller shows, and whether the last one is in view. */
async function view(page: Page, last: string) {
  return page.getByTestId("log-lines").locator(".overflow-y-auto").evaluate((el, last) => {
    const box = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll<HTMLElement>("[data-index]")];
    // The row across the scroller's top edge (-1 until the virtualiser has drawn it).
    const top = rows.find((r) => {
      const b = r.getBoundingClientRect();
      return b.top <= box.top + 1 && b.bottom > box.top + 1;
    });
    const first = top ? Number(top.dataset.index) : -1;
    const row = rows.find((r) => r.textContent?.includes(last) && !r.textContent.includes(`${last}0`));
    const r = row?.getBoundingClientRect();
    const lastInView = !!r && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
    return { first, lastInView };
  }, last);
}

// Following keeps the newest line in view when the lines get less room and no
// new line arrives (a quiet pod); paused, the reader's place stays put.
for (const shrink of ["drag", "height", "width"] as const) {
  for (const following of [true, false]) {
    test(`with follow ${following ? "on" : "paused"}, a lines box made shorter by ${shrink === "drag" ? "a drag of its edge" : `the window's ${shrink}`} ${following ? "keeps the newest line in view" : "keeps the first line shown"} (#770)`, async ({
      page,
    }) => {
      await boot(page, 1280, 800, false, 400);
      await emit(page, 1, 60);
      const last = "e2e-770-line-60";
      await expect(page.getByText(last, { exact: true })).toBeVisible();
      await expect.poll(async () => (await view(page, last)).lastInView).toBe(true);
      const scroller = page.getByTestId("log-lines").locator(".overflow-y-auto");
      const before = (await scroller.boundingBox())!.height;

      if (!following) {
        await page.getByRole("button", { name: "Following" }).click();
        await expect(page.getByRole("button", { name: "Paused" })).toBeVisible();
        await scroller.evaluate((el) => (el.scrollTop = 300));
        await expect.poll(async () => (await view(page, last)).first).toBeGreaterThan(5);
      }
      const shown = (await view(page, last)).first;

      if (shrink === "drag") {
        const handle = (await page.getByRole("separator", { name: "Resize log panel" }).boundingBox())!;
        const x = handle.x + handle.width / 2;
        await page.mouse.move(x, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(x, 799, { steps: 8 });
        await page.mouse.up();
      } else if (shrink === "height") {
        await page.setViewportSize({ width: 1280, height: 600 });
      } else {
        await page.setViewportSize({ width: 820, height: 800 });
      }
      await expect.poll(async () => (await scroller.boundingBox())!.height).toBeLessThan(before - 20);

      if (following) {
        await expect.poll(async () => (await view(page, last)).lastInView, { timeout: 2000 }).toBe(true);
        await expect(page.getByRole("button", { name: "Following" })).toBeVisible();
      } else {
        // Give a re-scroll the time to happen, then check none did.
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        expect((await view(page, last)).first).toBe(shown);
      }
    });
  }
}
