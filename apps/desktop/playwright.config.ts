import { defineConfig, devices } from "@playwright/test";

/**
 * E2E suite: the production bundle served by `vite preview` with the Tauri
 * IPC layer mocked in the browser (tests/e2e/tauri-mock.ts). No Rust backend
 * or cluster is required.
 *
 * The preview port is E2E_PORT (default 4173). Outside CI a server already on
 * that port is reused, so a second checkout running the suite at the same time
 * must pick another port, or it tests the first checkout's build (#728).
 *
 * E2E_BROWSER picks the engine: chromium (the default, for the Windows app's
 * WebView2) or webkit (for WKWebView on macOS and WebKitGTK on Linux). Only the
 * picked project exists in a run, so no plain run needs the WebKit download
 * (#772).
 */
const port = Number(process.env.E2E_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`E2E_PORT must be a port number, got "${process.env.E2E_PORT}"`);
}

const projects = [
  { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  { name: "webkit", use: { ...devices["Desktop Safari"] } },
];
const browser = process.env.E2E_BROWSER ?? "chromium";
const project = projects.find((p) => p.name === browser);
if (!project) {
  throw new Error(`E2E_BROWSER must be chromium or webkit, got "${browser}"`);
}

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "on-first-retry",
  },
  projects: [project],
  webServer: {
    command: `pnpm build && pnpm preview --port ${port} --strictPort`,
    port,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
