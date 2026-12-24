import { describe, it, expect, beforeEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  prometheusMetrics: vi.fn(),
  prometheusSparklines: vi.fn(),
  openGrafanaExplore: vi.fn(async () => {}),
  grafanaPortForward: vi.fn(async () => 43000),
}));

import MetricsSection from "./MetricsSection.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { prometheus, SPARKLINE_INTERVAL_MS } from "#lib/stores/prometheus.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import {
  grafanaPortForward,
  openGrafanaExplore,
  prometheusMetrics,
  prometheusSparklines,
  type Chart,
  type MetricsResult,
  type PromEndpoint,
} from "#lib/tauri.ts";

const endpoint: PromEndpoint = {
  target: { kind: "in-cluster", namespace: "monitoring", service: "prometheus-operated", port: 9090, https: false },
  cluster: null,
  grafanaUrl: "https://grafana.example",
  grafanaDatasource: "prom",
  skipTlsVerify: false,
};

function result(overrides: Partial<Record<Chart, { series?: MetricsResult["charts"][number]["series"]; error?: string }>> = {}): MetricsResult {
  const charts: Chart[] = ["cpu", "cpu-request", "cpu-limit", "memory", "memory-request", "memory-limit", "restarts", "restarts-total", "network-rx", "network-tx"];
  return {
    start: 0,
    end: 3600,
    step: 15,
    charts: charts.map((chart) => ({
      chart,
      query: `q-${chart}`,
      series: overrides[chart]?.series ?? [{ label: "web", points: [[0, 0.1], [3600, 0.2]] }],
      error: overrides[chart]?.error ?? null,
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  app.activeCluster = "prod";
  app.kubeconfigPath = "/k";
  prometheus.setEndpoint("prod", endpoint);
});

describe("MetricsSection (#510)", () => {
  it("is hidden without a Prometheus endpoint", () => {
    prometheus.setEndpoint("prod", null);
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    expect(screen.queryByTestId("metrics-section")).not.toBeInTheDocument();
    expect(prometheusMetrics).not.toHaveBeenCalled();
  });

  it("charts the pod and reloads for another range", async () => {
    vi.mocked(prometheusMetrics).mockResolvedValue(
      result({ "restarts-total": { series: [{ label: "", points: [[3600, 2]] }] } }),
    );
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await waitFor(() => expect(screen.getAllByTestId("metrics-chart")).toHaveLength(4));
    expect(prometheusMetrics).toHaveBeenCalledWith("/k", "prod", endpoint, {
      namespace: "shop",
      workload: { kind: "pod", name: "api-0" },
      range: "1h",
      perContainer: true,
    });
    expect(screen.getByText("2 in range")).toBeInTheDocument();
    expect(screen.getByText("200m / req 200m / lim 200m")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("radio", { name: "24h" }));
    await waitFor(() =>
      expect(prometheusMetrics).toHaveBeenLastCalledWith("/k", "prod", endpoint, expect.objectContaining({ range: "24h" })),
    );
  });

  it("shows per-chart errors and missing exporters", async () => {
    vi.mocked(prometheusMetrics).mockResolvedValue(
      result({ restarts: { series: [] }, "restarts-total": { series: [] }, cpu: { error: "Prometheus returned 422: boom" } }),
    );
    render(MetricsSection, { namespace: "shop", workload: { kind: "deployment", name: "api" } });
    await waitFor(() => expect(screen.getByText("Prometheus returned 422: boom")).toBeInTheDocument());
    expect(screen.getByText(/needs kube-state-metrics/)).toBeInTheDocument();
  });

  it("never shows the previous pod's charts in the same drawer", async () => {
    vi.mocked(prometheusMetrics).mockResolvedValueOnce(result());
    const view = render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await waitFor(() => expect(screen.getAllByTestId("metrics-chart")).toHaveLength(4));
    vi.mocked(prometheusMetrics).mockReturnValueOnce(new Promise(() => {}));
    await view.rerender({ namespace: "shop", workload: { kind: "pod", name: "api-1" } });
    await waitFor(() => expect(screen.queryAllByTestId("metrics-chart")).toHaveLength(0));
    expect(screen.getByText("loading metrics…")).toBeInTheDocument();
  });

  it("opens Grafana with the chart queries", async () => {
    vi.mocked(prometheusMetrics).mockResolvedValue(result());
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await fireEvent.click(await screen.findByRole("button", { name: "Open Memory in Grafana" }));
    expect(openGrafanaExplore).toHaveBeenCalledWith({
      grafanaUrl: "https://grafana.example",
      datasource: "prom",
      queries: ["q-memory", "q-memory-request", "q-memory-limit"],
      range: "1h",
    });
  });

  it("opens an in-cluster Grafana through a port-forward when there is no URL (#525)", async () => {
    const grafanaService = { namespace: "monitoring", service: "kps-grafana", port: 80, https: false };
    prometheus.setEndpoint("prod", { ...endpoint, grafanaUrl: null, grafanaService });
    vi.mocked(prometheusMetrics).mockResolvedValue(result());
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await fireEvent.click(await screen.findByRole("button", { name: "Open CPU in Grafana" }));
    await waitFor(() =>
      expect(openGrafanaExplore).toHaveBeenCalledWith({
        grafanaUrl: "http://127.0.0.1:43000",
        datasource: "prom",
        queries: ["q-cpu", "q-cpu-request", "q-cpu-limit"],
        range: "1h",
      }),
    );
    expect(grafanaPortForward).toHaveBeenCalledWith("/k", "prod", grafanaService);
  });

  it("hides Open in Grafana without a URL or an in-cluster Grafana", async () => {
    const grafanaService = { namespace: "monitoring", service: "kps-grafana", port: 80, https: false };
    // An external Prometheus never forwards to a stored in-cluster Grafana.
    prometheus.setEndpoint("prod", {
      ...endpoint,
      target: { kind: "external", url: "https://p.example" },
      grafanaUrl: null,
      grafanaService,
    });
    vi.mocked(prometheusMetrics).mockResolvedValue(result());
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await waitFor(() => expect(screen.getAllByTestId("metrics-chart")).toHaveLength(4));
    expect(screen.queryByRole("button", { name: "Open CPU in Grafana" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Grafana" })).not.toBeInTheDocument();
  });

  it("reports a failed forward", async () => {
    prometheus.setEndpoint("prod", {
      ...endpoint,
      grafanaUrl: null,
      grafanaService: { namespace: "monitoring", service: "kps-grafana", port: 80, https: false },
    });
    vi.mocked(prometheusMetrics).mockResolvedValue(result());
    vi.mocked(grafanaPortForward).mockRejectedValueOnce("no ready pod behind monitoring/kps-grafana");
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await fireEvent.click(await screen.findByRole("button", { name: "Grafana" }));
    await waitFor(() => expect(toasts.items.at(-1)?.message).toContain("no ready pod"));
    expect(openGrafanaExplore).not.toHaveBeenCalled();
  });

  it("shows the connection error once", async () => {
    vi.mocked(prometheusMetrics).mockRejectedValue("Cannot reach Prometheus: timed out after 15 s");
    render(MetricsSection, { namespace: "shop", workload: { kind: "pod", name: "api-0" } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("timed out"));
  });
});

describe("prometheus sparklines store (#510)", () => {
  it("drops another cluster's sparklines and late answers", async () => {
    let resolveA: (v: { cpu: Record<string, [number, number][]>; memory: object }) => void = () => {};
    vi.mocked(prometheusSparklines).mockReturnValueOnce(
      new Promise((r) => (resolveA = r as typeof resolveA)) as never,
    );
    const loadingA = prometheus.loadSparklines(["shop"], 5_000_000);
    app.activeCluster = "staging";
    prometheus.setEndpoint("staging", endpoint);
    vi.mocked(prometheusSparklines).mockResolvedValueOnce({ cpu: { "shop/b-0": [[0, 1]] }, memory: {} });
    await prometheus.loadSparklines(["shop"], 5_000_001);
    resolveA({ cpu: { "shop/a-0": [[0, 1]] }, memory: {} });
    await loadingA;
    expect(prometheus.cpuFor("shop", "b-0")).not.toBeNull();
    expect(prometheus.cpuFor("shop", "a-0")).toBeNull();
    prometheus.setEndpoint("staging", null);
    await prometheus.loadSparklines(["shop"], 5_000_002);
    expect(prometheus.sparklines).toBeNull();
    app.activeCluster = "prod";
  });

  it("drops those of the server the context was before a kubeconfig reload", async () => {
    vi.mocked(prometheusSparklines).mockReset().mockResolvedValueOnce({ cpu: { "shop/a-0": [[0, 1]] }, memory: {} });
    await prometheus.loadSparklines(["shop"], 900_000);
    expect(prometheus.cpuFor("shop", "a-0")).not.toBeNull();
    app.repointed(["prod"]);
    vi.mocked(prometheusSparklines).mockResolvedValueOnce({ cpu: { "shop/b-0": [[0, 1]] }, memory: {} });
    await prometheus.loadSparklines(["shop"], 900_001);
    expect([prometheus.cpuFor("shop", "a-0"), prometheus.cpuFor("shop", "b-0")]).toEqual([null, [[0, 1]]]);
  });

  it("loads once per scope within the interval and keys by namespace/pod", async () => {
    vi.mocked(prometheusSparklines).mockResolvedValue({ cpu: { "shop/api-0": [[0, 0.1]] }, memory: {} });
    await prometheus.loadSparklines(["shop"], 1_000_000);
    await prometheus.loadSparklines(["shop"], 1_000_000 + 1_000);
    expect(prometheusSparklines).toHaveBeenCalledTimes(1);
    expect(prometheus.cpuFor("shop", "api-0")).toEqual([[0, 0.1]]);
    expect(prometheus.memoryFor("shop", "api-0")).toBeNull();
    await prometheus.loadSparklines(["shop"], 1_000_000 + SPARKLINE_INTERVAL_MS);
    expect(prometheusSparklines).toHaveBeenCalledTimes(2);
    vi.mocked(prometheusSparklines).mockRejectedValueOnce("nope");
    await prometheus.loadSparklines(null, 1_000_000 + 2 * SPARKLINE_INTERVAL_MS);
    expect(prometheus.sparklineError).toBe("nope");
    expect(prometheus.sparklines).toBeNull();
  });

  it("asks for the selected namespaces, in one query (#704)", async () => {
    vi.mocked(prometheusSparklines).mockReset().mockResolvedValue({ cpu: {}, memory: {} });
    await prometheus.loadSparklines(["billing", "shop"], 9_000_000);
    expect(vi.mocked(prometheusSparklines).mock.calls.map((c) => c[3])).toEqual([["billing", "shop"]]);
    expect(prometheus.sparklineError).toBeNull();
  });
});
