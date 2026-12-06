import { defineConfig, devices } from "@playwright/test";

/**
 * E2E suite: the production bundle served by `vite preview` with the Tauri
 * IPC layer mocked in the browser (tests/e2e/tauri-mock.ts). No Rust backend
 * or cluster is required.
 *
 * The preview port is E2E_PORT (default 4173). Outside CI a server already on
 * that port is reused, so a second checkout running the suite at the same time
 * must pick another port, or it tests the first checkout's build (#728).
 */
const port = Number(process.env.E2E_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(`E2E_PORT must be a port number, got "${process.env.E2E_PORT}"`);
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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `pnpm build && pnpm preview --port ${port} --strictPort`,
    port,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
