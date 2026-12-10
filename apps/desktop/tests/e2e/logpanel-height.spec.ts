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
        // Never fewer than four lines (4 × 18 px) in the lines box.
        expect((await page.getByTestId("log-lines").boundingBox())!.height).toBeGreaterThanOrEqual(72);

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
  const lines = page.getByTestId("log-lines");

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
  expect((await lines.boundingBox())!.height).toBeGreaterThanOrEqual(72);
  expect(down.y + down.height).toBeLessThanOrEqual(800);
});
