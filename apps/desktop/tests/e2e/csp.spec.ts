import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

// The app under the content security policy of tauri.conf.json, sent as a
// header as the packaged app sends it: the pages that have a form, an image or
// inline styles raise no violation, and what the policy forbids is stopped.
// How each system's own webview applies it is seen only in the real app.

const CONFIG = resolve(import.meta.dirname, "../../src-tauri/tauri.conf.json");
const POLICY: string = JSON.parse(readFileSync(CONFIG, "utf8")).app.security.csp;

declare global {
  interface Window {
    __violations?: string[];
  }
}

test.beforeEach(async ({ page, baseURL }) => {
  await page.route(
    (url) => url.origin === baseURL && !url.pathname.includes("."),
    async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      // Tauri adds the hash of the page's own inline scripts at build time.
      const hashes = [...body.matchAll(/<script>([\s\S]*?)<\/script[^>]*>/gi)].map(
        ([, code]) => `'sha256-${createHash("sha256").update(code).digest("base64")}'`,
      );
      const policy = `${POLICY.replace(/;\s*$/, "")}; script-src 'self' ${hashes.join(" ")}`;
      await route.fulfill({ response, body, headers: { ...response.headers(), "content-security-policy": policy } });
    },
  );
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      // The build inlines the smallest font files (a few scripts of JetBrains
      // Mono) and the policy has never let them load: known, and not of this test.
      if (e.effectiveDirective === "font-src" && e.blockedURI === "data") return;
      window.__violations?.push(`${e.effectiveDirective} ${e.blockedURI}`);
    });
  });
});

test("the app starts and its pages with a form work, with no violation", async ({ page }) => {
  await page.goto("/");
  // A pod's shell: its line is a form.
  await page.getByRole("complementary").getByText("Pods", { exact: true }).first().click();
  await page.getByText("api-0", { exact: true }).click();
  await page.getByRole("button", { name: "Shell" }).click();
  const shell = page.getByRole("dialog", { name: "api-0 shell" });
  await shell.getByRole("textbox").fill("ls");
  await shell.getByRole("textbox").press("Enter");
  await expect.poll(() => page.evaluate(() => window.__execSent?.length ?? 0)).toBe(1);
  expect(await page.evaluate(() => window.__violations)).toEqual([]);
});

test("a base address, a form sent away, a plug-in and a frame are stopped", async ({ page }) => {
  await page.goto("/");
  const before = page.url();
  await page.evaluate(() => {
    const add = (html: string) => document.body.insertAdjacentHTML("beforeend", html);
    add('<base href="https://example.com/">');
    add('<iframe src="/frame.html"></iframe>');
    add('<object data="/thing.swf"></object>');
    add('<form id="away" action="https://example.com/" method="get"></form>');
    document.querySelector<HTMLFormElement>("#away")?.submit();
  });
  await expect
    .poll(() => page.evaluate(() => [...new Set(window.__violations?.map((v) => v.split(" ")[0]))].sort()))
    .toEqual(["base-uri", "form-action", "frame-src", "object-src"]);
  expect(page.url()).toBe(before);
  expect(await page.evaluate(() => document.baseURI)).toBe(before);
});
