# Social preview

The image GitHub shows when the repository is shared (Settings → General → Social preview), 1280×640.

- `preview.html` — the source: the app icon, name and tagline, and a screenshot of the app.
- `app.png` — the screenshot: the Pods list, dark theme, 1440×900, taken from the Playwright Tauri mock with ten pods.
- `social-preview.png` — the rendered image to upload.

To render again after `pnpm install` (the fonts come from `apps/desktop/node_modules/@fontsource`), open `preview.html` in Chromium at a 1280×640 viewport and capture the page, for example with Playwright:

```js
const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
await page.goto(`file://${process.cwd()}/design/social-preview/preview.html`);
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: "design/social-preview/social-preview.png" });
```
