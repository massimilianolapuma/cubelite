import { type Page } from "@playwright/test";
import { test, expect, pressMod } from "./fixtures";
import { tauriMockScript } from "./tauri-mock";

const REFUSED = "Enter the Elasticsearch credentials for this cluster in Preferences → Integrations: the saved ones are for another cluster.";

type Answer = { method: string; problem: string | null; otherEndpoint: boolean } | { error: string };

/** Preferences with a saved in-cluster Elasticsearch, whose stored credentials answer after `delay` ms. */
async function openForm(page: Page, answer: Answer, delay = 0) {
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(
    ([answer, delay]) => {
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      window.localStorage.setItem(
        "cubelite.elastic.endpoints",
        JSON.stringify({
          "prod-aks": {
            target: { kind: "in-cluster", namespace: "logging", service: "es", port: 9200, https: true },
            indexPattern: "logs-*",
            preset: "ecs",
            kibanaUrl: null,
            skipTlsVerify: false,
          },
        }),
      );
      const tauri = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      const invoke = tauri.invoke.bind(tauri);
      tauri.invoke = async (cmd, args) => {
        if (cmd !== "elastic_auth_method") return invoke(cmd, args);
        await new Promise((done) => setTimeout(done, delay));
        if ("error" in answer) throw answer.error;
        return answer;
      };
    },
    [answer, delay] as const,
  );
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await pressMod(page, ",");
  await page.getByRole("dialog").getByText("Integrations", { exact: true }).first().click();
  const form = page.getByTestId("elastic-prefs");
  return { form, select: form.getByLabel("Authentication") };
}

const saves = (page: Page) =>
  page.evaluate(() =>
    (window.__integrationCalls ?? [])
      .filter((c) => c.cmd === "elastic_save_auth")
      .map((c) => (c.args as { auth: unknown }).auth),
  );

const savedPattern = (page: Page) =>
  page.evaluate(() => JSON.parse(window.localStorage.getItem("cubelite.elastic.endpoints") ?? "{}")["prod-aks"].indexPattern);

test("credentials refused for this cluster stay shown, and a save of another field keeps them", async ({ page }) => {
  const { form, select } = await openForm(page, { method: "api-key", problem: REFUSED, otherEndpoint: false });
  await expect(form.getByRole("alert")).toHaveText(REFUSED);
  await expect(select).toHaveValue("api-key");
  await form.getByLabel("Index pattern").fill("audit-*");
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => savedPattern(page)).toBe("audit-*");
  await expect(form.getByRole("alert")).toHaveText(REFUSED);
  expect(await saves(page)).toEqual([]);
});

test("a stored method that cannot be read is not shown as none, nor deleted by a save", async ({ page }) => {
  const { form, select } = await openForm(page, { error: "Keychain error: locked" });
  await expect(form.getByRole("alert")).toHaveText("Keychain error: locked");
  await expect(select.locator("option:checked")).toHaveText("Not known");
  await form.getByLabel("Index pattern").fill("audit-*");
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => savedPattern(page)).toBe("audit-*");
  expect(await saves(page)).toEqual([]);
});

test("a save before the stored method is known deletes nothing", async ({ page }) => {
  const { form, select } = await openForm(page, { method: "api-key", problem: null, otherEndpoint: false }, 2000);
  await expect(select.locator("option:checked")).toHaveText("Checking…");
  await form.getByLabel("Index pattern").fill("audit-*");
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => savedPattern(page)).toBe("audit-*");
  expect(await saves(page)).toEqual([]);
  await expect(select).toHaveValue("api-key");
});

test("the method the user picks is kept and saved, whatever the keychain answers later", async ({ page }) => {
  const { form, select } = await openForm(page, { method: "api-key", problem: null, otherEndpoint: false }, 1500);
  await expect(select.locator("option:checked")).toHaveText("Checking…");
  await select.selectOption("none");
  await expect(form.getByText("saved in the keychain: api-key")).toBeVisible();
  await expect(select).toHaveValue("none");
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => saves(page)).toEqual([{ method: "none" }]);
});

test("an edit typed while the stored method is read after a save is still unsaved", async ({ page }) => {
  const { form, select } = await openForm(page, { method: "api-key", problem: null, otherEndpoint: false }, 1500);
  await form.getByLabel("Index pattern").fill("audit-*");
  await form.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => savedPattern(page)).toBe("audit-*");
  await form.getByLabel("Index pattern").fill("other-*");
  await expect(form.getByRole("button", { name: "Save" })).toBeEnabled();
  await expect(select).toHaveValue("api-key");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Discard unsaved changes?" })).toBeVisible();
  await expect(form.getByLabel("Index pattern")).toHaveValue("other-*");
});
