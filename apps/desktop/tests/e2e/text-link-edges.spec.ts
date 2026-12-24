// The text buttons (ACCENT_LINK_CLASS, and UI_LINK_CLASS for Kibana, Grafana and
// the banner's second button): in forced colours each has an edge that clears its words; with no such theme it is no wider than
// they are (#805).
import { type Locator, type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

const ES = { kind: "elasticsearch", namespace: "logging", name: "quickstart-es-http", port: 9200, https: true };
const FOUND = {
  elasticsearch: ES,
  kibana: null,
  prometheus: null,
  grafana: null,
  elasticsearchOneClick: true,
  prometheusOneClick: false,
  elasticServices: [ES],
  prometheusServices: [],
};
const DEFAULT_PROMETHEUS = {
  target: { kind: "external", url: "https://prometheus.example.com" },
  cluster: null,
  grafanaDatasource: null,
  grafanaUrl: null,
  skipTlsVerify: false,
};
const KIBANA = {
  target: { kind: "in-cluster", namespace: "logging", service: "quickstart-es-http", port: 9200, https: true },
  indexPattern: "logs-*",
  preset: "ecs",
  kibanaUrl: "https://kibana.example",
  skipTlsVerify: false,
};
const GRAFANA = { ...DEFAULT_PROMETHEUS, grafanaUrl: "https://grafana.example" };
const names = ["default", "a", "b", "c", "d", "lost", "gone"];
const LACKING = {
  namespaces: names.map((name) => ({ name, phase: "Active" })),
  rbac: { "prod-aks": { allowed: ["default", "lost", "gone"], namespaces: true, allPods: true } },
  failing: { "prod-aks": { lost: "connection reset", gone: "timed out" } },
} as Partial<typeof FIXTURES>;

async function boot(page: Page, saved: Record<string, unknown>, found: Record<string, unknown> | null = null, overrides = {}) {
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(
    ([entries, detected]) => {
      window.localStorage.setItem("cubelite.onboardingSeen", "true");
      for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(`cubelite.${key}`, JSON.stringify(value));
      if (detected) window.__detectedIntegrations = detected;
      // Preferences' own Detect, which the shared mock does not answer, and an
      // Elasticsearch that refuses to be enabled when `found` says so.
      const tauri = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } })
        .__TAURI_INTERNALS__;
      const invoke = tauri.invoke.bind(tauri);
      tauri.invoke = async (cmd, args) => {
        if (cmd === "elastic_test" && detected?.refuses) throw "connection refused";
        return cmd === "elastic_detect" ? (detected?.elasticServices ?? []) : invoke(cmd, args);
      };
    },
    [saved, found] as const,
  );
  await page.goto("/");
}

type Check = (name: string, button: Locator) => Promise<void>;

/** Where the class is used, each place with what makes its buttons show. */
const PLACES: Record<string, (page: Page, check: Check) => Promise<void>> = {
  "the banner of the integrations found": async (page, check) => {
    await boot(page, {}, FOUND);
    await check("Enable", page.getByTestId("integrations-banner").getByRole("button", { name: "Enable" }));
    await check("Review, beside Enable", page.getByTestId("integrations-banner").getByRole("button", { name: "Review" }));
  },
  "the banner of an integration that could not be enabled": async (page, check) => {
    await boot(page, {}, { ...FOUND, refuses: true });
    const banner = page.getByTestId("integrations-banner");
    await banner.getByRole("button", { name: "Enable" }).click();
    await expect(banner).toHaveAttribute("data-tone", "err");
    await check("Review, after a failure", banner.getByRole("button", { name: "Review" }));
  },
  "the links to Kibana and Grafana": async (page, check) => {
    await boot(page, { "elastic.endpoints": { "prod-aks": KIBANA }, "prometheus.endpoints": { "prod-aks": GRAFANA } });
    const aside = page.getByRole("complementary");
    await aside.getByText("Pods", { exact: true }).click();
    await page.getByText("api-0", { exact: true }).click();
    const pod = page.getByRole("dialog", { name: "api-0" });
    await check("Logs in Kibana, pod", pod.getByRole("button", { name: "Logs in Kibana" }));
    await check("Metrics in Grafana, pod", pod.getByRole("button", { name: "Metrics in Grafana" }));
    await aside.getByText("Deployments", { exact: true }).click();
    await page.getByText("api", { exact: true }).click();
    const deployment = page.getByRole("dialog", { name: "api" });
    await check("Logs in Kibana, deployment", deployment.getByRole("button", { name: "Logs in Kibana" }));
    await check("Metrics in Grafana, deployment", deployment.getByRole("button", { name: "Metrics in Grafana" }));
    await deployment.getByRole("button", { name: "Logs", exact: true }).click();
    await page.getByTestId("logs-source").getByRole("radio", { name: "History" }).click();
    await check("Open in Kibana, Logs", page.getByRole("main").getByRole("button", { name: "Open in Kibana" }));
  },
  "the banner that offers a review only": async (page, check) => {
    await boot(page, {}, { ...FOUND, elasticsearchOneClick: false });
    await check("Review", page.getByTestId("integrations-banner").getByRole("button", { name: "Review" }));
  },
  "the line of the namespaces a list lacks": async (page, check) => {
    await boot(page, {}, null, LACKING);
    await page.getByRole("complementary").getByText("Deployments", { exact: true }).first().click();
    const line = page.getByTestId("not-shown");
    await check("1 more", line.getByRole("button", { name: "1 more namespace" }));
    await check("Details", line.getByRole("button", { name: "Details" }));
  },
  "the log source": async (page, check) => {
    await boot(page, {});
    await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
    await page.getByText("api-0", { exact: true }).click();
    await page.getByRole("button", { name: "Open logs" }).click();
    await check("Set up, log panel", page.getByLabel("Pod logs panel").getByRole("button", { name: "Set up" }));
    await page.getByRole("complementary").getByText("Logs", { exact: true }).click();
    await check("Set up, Logs", page.getByRole("main").getByRole("button", { name: "Set up" }));
  },
  Preferences: async (page, check) => {
    await boot(
      page,
      {
        kubeconfigPaths: [FIXTURES.kubeconfig.sources[0].path],
        "namespaces.remember": true,
        "namespaces.byContext": { "prod-aks": { names: ["default"] } },
        integrationDismissals: { "prod-aks": ["prometheus"] },
        "prometheus.endpoints.default": DEFAULT_PROMETHEUS,
        "prometheus.endpoints.off": ["prod-aks"],
      },
      FOUND,
    );
    await page.getByLabel("Preferences").click();
    const prefs = page.getByRole("dialog", { name: "Preferences" });
    const button = (name: string) => prefs.getByRole("button", { name, exact: true });
    await check("Use defaults", button("Use defaults"));
    await check("Suggest detected integrations again", button("Suggest detected integrations again"));
    await check("Use the default endpoint", button("Use the default endpoint"));
    const elastic = page.getByTestId("elastic-prefs");
    await elastic.getByRole("radio", { name: "In cluster" }).click();
    await elastic.getByRole("button", { name: "Detect", exact: true }).click();
    await check("Use", button("Use elasticsearch logging/quickstart-es-http"));
    await check("Reset to default", button("Reset to default"));
    await check("Forget all", button("Forget all"));
    await check("Show first-launch onboarding again", button("Show first-launch onboarding again"));
    await prefs.getByLabel("Environment of staging").selectOption({ label: "Production" });
    const offer = prefs.getByRole("row", { name: /usually read-only/ });
    await check("Make read-only", offer.getByRole("button", { name: "Make read-only: staging" }));
    await prefs.getByRole("button", { name: "Environment names" }).click();
    await check("Reset to defaults", button("Reset to defaults"));
  },
};

/** The box of `button`, that of its words, and the edge drawn around it. */
const measure = (button: Locator) =>
  button.evaluate((el) => {
    const words = document.createRange();
    words.selectNodeContents(el);
    const box = el.getBoundingClientRect();
    const text = words.getBoundingClientRect();
    const style = getComputedStyle(el);
    // From the inner side of the outline to the words.
    const inner = style.outlineStyle === "none" ? null : -parseFloat(style.outlineOffset);
    return { start: text.left - box.left, end: box.right - text.right, edge: inner, lines: Math.round(box.height / parseFloat(style.lineHeight)) };
  });

for (const width of [1280, 800]) {
  test.describe(`${width} px wide`, () => {
    test.use({ viewport: { width, height: 800 } });

    for (const [place, visit] of Object.entries(PLACES)) {
      test(`${place}: in forced colours the edge clears the words`, async ({ page }) => {
        await page.emulateMedia({ forcedColors: "active", colorScheme: "dark" });
        await visit(page, async (name, button) => {
          await button.scrollIntoViewIfNeeded();
          const { start, end, edge, lines } = await measure(button);
          expect(edge, `${name} has an edge`).not.toBeNull();
          // The round ends come in towards the words: 4 px keeps clear of them.
          expect(start - edge!, `${name}, start`).toBeGreaterThanOrEqual(4);
          expect(end - edge!, `${name}, end`).toBeGreaterThanOrEqual(4);
          expect(lines, `${name} is on one line`).toBe(1);
        });
      });

      test(`${place}: with no such theme the buttons are as wide as their words`, async ({ page }) => {
        await visit(page, async (name, button) => {
          await button.scrollIntoViewIfNeeded();
          const { start, end } = await measure(button);
          // "Use", at the end of a row of the detected services, has always had more room.
          const room = name === "Use" ? 8 : 0;
          expect([Math.round(start), Math.round(end)], name).toEqual([room, room]);
        });
      });
    }
  });
}
