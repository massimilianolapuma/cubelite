import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { tauriMockScript, emitPodLogLine } from "./tauri-mock";

async function boot(page: Page) {
  await page.addInitScript(tauriMockScript());
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
}

/** Opens the pod drawer for `pod` and then its log panel. */
async function openLogPanel(page: Page, pod: string) {
  await page.getByRole("complementary").getByText("Pods", { exact: true }).click();
  await page.getByText(pod, { exact: true }).click();
  await expect(page.getByRole("dialog", { name: pod })).toBeVisible();
  await page.getByRole("button", { name: "Open logs" }).click();
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
}

test("open logs from pod drawer, panel persists across navigation", async ({ page }) => {
  await boot(page);
  await openLogPanel(page, "api-0");

  // stream a line through the mock and see it render
  await page.evaluate(() =>
    window.__emitTauriEvent?.("pod-log-line:1", {
      pod: "api-0",
      namespace: "default",
      time: "2026-08-04T10:00:00Z",
      level: "info",
      message: "e2e-hello",
    }),
  );
  await expect(page.getByText("e2e-hello")).toBeVisible();

  // navigate elsewhere: panel stays
  // Services lives in the Network section of All resources (sidebar C).
  await page.getByRole("complementary").getByRole("button", { name: /^Network \d+$/ }).click();
  await page.getByRole("complementary").getByText("Services", { exact: true }).click();
  await expect(page.getByLabel("Pod logs panel")).toBeVisible();
  await expect(page.getByText("e2e-hello")).toBeVisible();
});

// #637: a window too short for the saved height shows less of the panel, so the
// list and the detail panel keep their room; a drag then starts from the height
// shown, and the edge follows the pointer at once.
test("at 800 × 600 a saved height the window cannot hold is cut, and a drag starts from the height shown", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.addInitScript(() => window.localStorage.setItem("cubelite.logPanel.height", "560"));
  await boot(page);
  await openLogPanel(page, "api-0");
  const logs = page.getByLabel("Pod logs panel");
  const shown = (await logs.boundingBox())!;
  expect(shown.height).toBeLessThan(400);
  expect(shown.y + shown.height).toBeLessThanOrEqual(600);

  const handle = (await page.getByRole("separator", { name: "Resize log panel" }).boundingBox())!;
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 40, { steps: 4 });
  await page.mouse.up();
  const after = (await logs.boundingBox())!;
  expect(Math.abs(after.height - (shown.height - 40))).toBeLessThanOrEqual(1);
});

test("merged all-containers view interleaves color-tagged lines", async ({ page }) => {
  await boot(page);
  await openLogPanel(page, "api-0");

  // default container on open is the first non-init one from the fixture;
  // it has restarts, so the previous-instance chip is showing
  await expect(page.getByRole("button", { name: "worker", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "prev" })).toBeVisible();

  // open the container picker and switch to the merged "all containers" mode
  await page.getByRole("button", { name: "worker", exact: true }).click();
  await page.getByRole("menuitem", { name: /all containers/ }).click();
  await expect(page.getByRole("button", { name: "all containers" })).toBeVisible();

  // stream a line per regular container through their own sub-stream
  await emitPodLogLine(page, "worker", "hello from worker");
  await emitPodLogLine(page, "envoy", "hello from envoy");

  // lines from both regular containers are visible
  await expect(page.getByText("hello from worker")).toBeVisible();
  await expect(page.getByText("hello from envoy")).toBeVisible();

  // source column shows the container names (scoped to the log panel: the
  // pod drawer's own Containers list now also lists "worker/envoy" since
  // its fixture was aligned with get_pod_containers, see #297 finding 3)
  const logPanel = page.getByLabel("Pod logs panel");
  await expect(logPanel.getByText("worker", { exact: true })).toBeVisible();
  await expect(logPanel.getByText("envoy", { exact: true })).toBeVisible();

  // previous-instance chip is gone in merged mode
  await expect(page.getByRole("button", { name: "prev" })).toHaveCount(0);
});

test("JSON view humanises structured lines and expands them on click (#454)", async ({ page }) => {
  await boot(page);
  await openLogPanel(page, "api-0");
  const json = '{"level":"error","msg":"e2e-json-boom","orderId":"A-1931"}';
  await page.evaluate(
    (message) =>
      window.__emitTauriEvent?.("pod-log-line:1", {
        pod: "api-0",
        namespace: "default",
        time: "2026-08-04T10:00:00Z",
        level: "info",
        message,
      }),
    json,
  );
  await expect(page.getByText(json)).toBeVisible();

  await page.getByTestId("logpanel-view-mode").getByRole("radio", { name: "JSON" }).click();
  const row = page.getByTestId("json-row");
  await expect(row).toContainText("e2e-json-boom");
  await expect(row).toContainText("orderId=A-1931");
  await expect(page.getByText(json, { exact: true })).toHaveCount(0);

  await row.click();
  await expect(page.getByTestId("json-tree")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy raw" })).toBeVisible();

  await page.getByTestId("logpanel-view-mode").getByRole("radio", { name: "Raw" }).click();
  await expect(page.getByText(json)).toBeVisible();
});

test("ECS view converts lines and expands a Kibana-like field table (#492)", async ({ page }) => {
  await boot(page);
  await openLogPanel(page, "api-0");
  const json = '{"level":"warn","msg":"e2e-ecs-line","service":"shop-api","trace_id":"t-42"}';
  await page.evaluate(
    (message) =>
      window.__emitTauriEvent?.("pod-log-line:1", {
        pod: "api-0",
        namespace: "default",
        time: "2026-08-04T10:00:00Z",
        level: "info",
        message,
      }),
    json,
  );
  await expect(page.getByText(json)).toBeVisible();

  await page.getByTestId("logpanel-view-mode").getByRole("radio", { name: "ECS" }).click();
  const row = page.getByTestId("ecs-row");
  await expect(row).toContainText("e2e-ecs-line");
  await expect(row).toContainText("trace.id=t-42");
  await expect(page.getByTestId("ecs-service")).toHaveText("shop-api");

  await row.click();
  const table = page.getByTestId("ecs-table");
  await expect(table.locator('[data-field="log.level"]')).toContainText("warn");
  await expect(table.locator('[data-field="kubernetes.namespace"]')).toContainText("default");
  await expect(page.getByRole("button", { name: "Copy ECS" })).toBeVisible();
});

test("History reads a pod's logs from Elasticsearch and opens Kibana (#501)", async ({ page }) => {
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
  await boot(page);
  await openLogPanel(page, "api-0");

  await page.getByTestId("logpanel-source").getByRole("radio", { name: "History" }).click();
  await expect(page.getByText("e2e-history-newest")).toBeVisible();
  await expect(page.getByTestId("history-strip")).toContainText("2 hits");
  const query = await page.evaluate(() => window.__lastElasticSearch);
  expect(query).toMatchObject({ context: "prod-aks", query: { namespace: "default", pod: "api-0", from: "now-1h" } });

  await page.getByTestId("logpanel-view-mode").getByRole("radio", { name: "ECS" }).click();
  await expect(page.getByTestId("ecs-service")).toHaveText("shop-api");

  await page.getByLabel("More log options").click();
  await page.getByRole("menuitem", { name: "Open in Kibana" }).click();
  const opened = await page.evaluate(() => window.__kibanaOpened);
  expect(opened).toMatchObject({ kibanaUrl: "https://kibana.example", pod: "api-0", from: "now-1h", to: "now" });

  await page.getByTestId("logpanel-source").getByRole("radio", { name: "Live" }).click();
  await expect(page.getByRole("button", { name: "Following" })).toBeVisible();
});

test("Logs view reads a deployment's history from Elasticsearch (#529)", async ({ page }) => {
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
  await boot(page);
  await page.getByRole("complementary").getByText("Deployments", { exact: true }).click();
  await page.getByText("api", { exact: true }).click();
  await page.getByRole("dialog", { name: "api" }).getByRole("button", { name: "Logs", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Workload" })).toHaveValue("deployment:default/api");
  await expect(page.getByRole("option", { name: "DaemonSet default/node-agent" })).toBeAttached();

  await page.getByTestId("logs-source").getByRole("radio", { name: "History" }).click();
  await expect(page.getByText("e2e-history-newest")).toBeVisible();
  const query = await page.evaluate(() => window.__lastElasticSearch);
  expect(query).toMatchObject({
    context: "prod-aks",
    query: { namespace: "default", pod: "", workload: { kind: "deployment", name: "api" }, from: "now-1h" },
  });

  await page.getByRole("button", { name: "Open in Kibana" }).click();
  const opened = await page.evaluate(() => window.__kibanaOpened);
  expect(opened).toMatchObject({ kibanaUrl: "https://kibana.example", workload: { kind: "deployment", name: "api" } });

  await page.getByTestId("logs-source").getByRole("radio", { name: "Live" }).click();
  await expect(page.getByRole("button", { name: "Following" })).toBeVisible();
});

test("Open in Kibana forwards to an in-cluster Kibana without a URL (#505)", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "cubelite.elastic.endpoints",
      JSON.stringify({
        "prod-aks": {
          target: { kind: "in-cluster", namespace: "logging", service: "quickstart-es-http", port: 9200, https: true },
          indexPattern: "logs-*",
          preset: "ecs",
          kibanaUrl: null,
          kibanaService: { namespace: "logging", service: "quickstart-kb-http", port: 5601, https: true },
          skipTlsVerify: false,
        },
      }),
    );
  });
  await boot(page);
  await openLogPanel(page, "api-0");
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "More log options" }).click();
    await page.getByRole("menuitem", { name: "Open in Kibana" }).click();
  }
  const opened = await page.evaluate(() => window.__kibanaOpened);
  expect(opened).toMatchObject({ kibanaUrl: "https://127.0.0.1:45601", pod: "api-0" });
  // The backend owns the forward and reuses it; each open asks for its port.
  expect(await page.evaluate(() => window.__kibanaForwards)).toBe(2);
});
