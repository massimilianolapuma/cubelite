import { type Locator, type Page } from "@playwright/test";

/** What the browser painted, one `[r, g, b]` per device pixel: `at(x, y)` from the top left. */
export interface Painted {
  width: number;
  height: number;
  /** Device pixels to a CSS pixel: 1 in the suite's Chromium, 2 in its WebKit, unless a test sets it. */
  scale: number;
  at(x: number, y: number): number[];
}

/**
 * The pixels of `el` and of `margin` CSS px around it, in device
 * pixels. For a native control: WebKit may draw a theme of its own whatever the
 * computed style says (#782, #785). Not scaled to CSS pixels: with two
 * device pixels to one, a 1 px edge that starts between two CSS pixels would be
 * blended with what is beside it, and read fainter than it is painted.
 */
export async function painted(page: Page, el: Locator, margin = 0): Promise<Painted> {
  await el.scrollIntoViewIfNeeded();
  const r = (await el.boundingBox())!;
  // The browser snaps a box to whole pixels: so does the clip.
  const [x, y] = [Math.round(r.x), Math.round(r.y)];
  const [width, height] = [Math.round(r.x + r.width) - x, Math.round(r.y + r.height) - y];
  const png = await page.screenshot({
    clip: { x: x - margin, y: y - margin, width: width + 2 * margin, height: height + 2 * margin },
    animations: "disabled",
  });
  const img = await page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [img.width, img.height];
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0);
    return { width: img.width, height: img.height, data: [...ctx.getImageData(0, 0, img.width, img.height).data] };
  }, png.toString("base64"));
  return {
    width: img.width,
    height: img.height,
    scale: await page.evaluate(() => devicePixelRatio),
    at: (x, y) => img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 3),
  };
}

/** WCAG contrast of two painted colours. */
export function pixelContrast(a: number[], b: number[]): number {
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
