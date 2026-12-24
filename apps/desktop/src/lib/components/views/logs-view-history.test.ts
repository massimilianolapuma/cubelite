import { describe, it, expect, beforeEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  streamLogs: vi.fn(async () => "1"),
  stopLogs: vi.fn(async () => {}),
  listStatefulSets: vi.fn(async () => ({ items: [], failed: [] })),
  listJobs: vi.fn(async () => ({ items: [], failed: [] })),
  listDaemonSets: vi.fn(async () => ({ items: [{ name: "node-agent", namespace: "shop" }], failed: [] })),
  elasticSearch: vi.fn(),
  elasticCloseCursor: vi.fn(async () => {}),
  openKibanaWorkload: vi.fn(async () => {}),
}));

import LogsView from "./LogsView.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { logs } from "#lib/stores/logs.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { elastic } from "#lib/stores/elastic.svelte.ts";
import { NAMESPACE_HISTORY_HINT, SELECTOR_HISTORY_HINT } from "#lib/log-scope.ts";
import {
  elasticSearch,
  openKibanaWorkload,
  streamLogs,
  type DeploymentInfo,
  type EsEndpoint,
  type HistoryLine,
  type PodInfo,
} from "#lib/tauri.ts";

const endpoint: EsEndpoint = {
  target: { kind: "external", url: "https://es.example" },
  indexPattern: "logs-*",
  preset: "ecs",
  kibanaUrl: "https://kibana.example",
  kibanaService: null,
  skipTlsVerify: false,
};

function pod(name: string, namespace = "shop"): PodInfo {
  return {
    name,
    namespace,
    phase: "Running",
    ready: true,
    restarts: 0,
    ready_containers: 1,
    total_containers: 1,
    node: null,
    pod_ip: null,
    qos_class: null,
    has_controller: true,
    containers: [],
    labels: { app: name.split("-")[0] ?? name },
    creation_timestamp: null,
  };
}

function deployment(name: string): DeploymentInfo {
  return {
    name,
    namespace: "shop",
    replicas: 2,
    ready_replicas: 2,
    images: [],
    selector: { app: name },
    strategy: null,
    conditions: [],
    creation_timestamp: null,
  };
}

function hit(message: string, podName: string): HistoryLine {
  return { time: "2026-11-03T08:00:00Z", level: "info", message, container: "api", pod: podName, document: "{}" };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await logs.stop();
  logs.clear();
  logs.scope = null;
  logs.setSource("live");
  logs.textFilter = "";
  logs.level = "all";
  app.view = "logs";
  app.activeCluster = "prod";
  app.kubeconfigPath = "/k";
  app.namespaces = ["shop"];
  resources.pods = [pod("api-7d9f8b6c5-x7k2p"), pod("api-7d9f8b6c5-m4n5q"), pod("api-gateway-6c5d4f7b8-z9z9z")];
  resources.deployments = [deployment("api"), deployment("api-gateway")];
  elastic.setEndpoint("prod", endpoint);
});

const lastStreamed = () => vi.mocked(streamLogs).mock.calls.at(-1)?.[1].map((p) => p.name);

describe("LogsView workload scope and history (#529)", () => {
  it("narrows the live stream to a workload's pods, not its siblings'", async () => {
    render(LogsView);
    await fireEvent.change(screen.getByRole("combobox", { name: "Workload" }), {
      target: { value: "deployment:shop/api" },
    });
    await waitFor(() => expect(lastStreamed()).toEqual(["api-7d9f8b6c5-x7k2p", "api-7d9f8b6c5-m4n5q"]));
    expect(logs.scope).toEqual({ namespace: "shop", workload: { kind: "deployment", name: "api" } });
  });

  it("a context that a kubeconfig reload made another server: the stream starts again and the history is its own", async () => {
    const page = (message: string) => ({ lines: [hit(message, "api-0")], total: 1, totalIsLowerBound: false, next: null });
    vi.mocked(elasticSearch).mockResolvedValueOnce(page("of the old one"));
    render(LogsView);
    await fireEvent.click(await screen.findByRole("radio", { name: "History" }));
    await screen.findByText("of the old one");
    const streams = vi.mocked(streamLogs).mock.calls.length;
    vi.mocked(elasticSearch).mockResolvedValueOnce(page("of the new one"));
    app.repointed(["prod"]);
    expect(await screen.findByText("of the new one")).toBeInTheDocument();
    expect(screen.queryByText("of the old one")).toBeNull();
    await waitFor(() => expect(vi.mocked(streamLogs).mock.calls.length).toBe(streams + 1));
  });

  it("History searches the workload's pods and shows each line's pod", async () => {
    vi.mocked(elasticSearch).mockResolvedValue({
      lines: [hit("newest", "api-7d9f8b6c5-m4n5q"), hit("older", "api-7d9f8b6c5-x7k2p")],
      total: 2,
      totalIsLowerBound: false,
      next: null,
    });
    logs.scope = { namespace: "shop", workload: { kind: "deployment", name: "api" } };
    render(LogsView);
    await fireEvent.click(await screen.findByRole("radio", { name: "History" }));
    expect(await screen.findByText("newest")).toBeInTheDocument();
    expect(elasticSearch).toHaveBeenCalledWith("/k", "prod", endpoint, expect.objectContaining({
      namespace: "shop",
      pod: "",
      workload: { kind: "deployment", name: "api" },
      container: null,
      from: "now-1h",
    }));
    expect(screen.getByText("api-7d9f8b6c5-m4n5q")).toBeInTheDocument();
    expect(screen.getByText("api-7d9f8b6c5-x7k2p")).toBeInTheDocument();
    expect(screen.getByTestId("history-strip")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Following" })).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Open in Kibana" }));
    await waitFor(() =>
      expect(openKibanaWorkload).toHaveBeenCalledWith({
        kibanaUrl: "https://kibana.example",
        preset: "ecs",
        namespace: "shop",
        workload: { kind: "deployment", name: "api" },
        from: "now-1h",
        to: "now",
        clusterFilter: null,
      }),
    );
  });

  it("without a workload, History searches the whole namespace", async () => {
    vi.mocked(elasticSearch).mockResolvedValue({ lines: [], total: 0, totalIsLowerBound: false, next: null });
    render(LogsView);
    await fireEvent.click(await screen.findByRole("radio", { name: "History" }));
    await waitFor(() => expect(elasticSearch).toHaveBeenCalled());
    const query = vi.mocked(elasticSearch).mock.calls[0]![3];
    expect(query.pod).toBe("");
    expect(query.workload).toBeUndefined();
    expect(await screen.findByText("No lines in Elasticsearch for this filter and range.")).toBeInTheDocument();
  });

  it("keeps History disabled with a reason for a label selector", async () => {
    render(LogsView);
    await fireEvent.input(screen.getByPlaceholderText("label=value,…"), { target: { value: "app=api" } });
    await waitFor(() => expect(screen.getByRole("radio", { name: "History" })).toBeDisabled(), { timeout: 2000 });
    expect(screen.getByRole("radio", { name: "History" })).toHaveAttribute("title", SELECTOR_HISTORY_HINT);
    expect(elasticSearch).not.toHaveBeenCalled();
  });

  it("drops the scope when the namespace or the cluster changes", async () => {
    logs.scope = { namespace: "shop", workload: { kind: "deployment", name: "api" } };
    render(LogsView);
    app.namespaces = ["billing"];
    await waitFor(() => expect(logs.scope).toBeNull());
    app.namespaces = null;
    logs.scope = { namespace: "shop", workload: { kind: "deployment", name: "api" } };
    app.activeCluster = "staging";
    expect(logs.scope).toBeNull();
  });

  it("drops the scope, the stream and the history when a reload makes the context another server", async () => {
    vi.mocked(elasticSearch).mockResolvedValue({ lines: [hit("of the old one", "api-7d9f8b6c5-m4n5q")], total: 1, totalIsLowerBound: false, next: null });
    logs.scope = { namespace: "shop", workload: { kind: "deployment", name: "api" } };
    render(LogsView);
    await fireEvent.click(await screen.findByRole("radio", { name: "History" }));
    expect(await screen.findByText("of the old one")).toBeInTheDocument();
    vi.mocked(elasticSearch).mockResolvedValue({ lines: [], total: 0, totalIsLowerBound: false, next: null });
    vi.mocked(streamLogs).mockClear();
    app.repointed(["prod"]);
    await waitFor(() => expect(screen.queryByText("of the old one")).toBeNull());
    expect(logs.scope).toBeNull();
    expect(streamLogs).toHaveBeenCalled();
  });

  it("with several namespaces: workloads carry theirs, history asks for one, a scope in the set holds (#704)", async () => {
    app.namespaces = ["billing", "shop"];
    render(LogsView);
    expect(await screen.findByRole("option", { name: "Deployment shop/api" })).toBeInTheDocument();
    const historySwitch = screen.getByRole("radio", { name: "History" });
    expect(historySwitch).toBeDisabled();
    expect(historySwitch).toHaveAttribute("title", NAMESPACE_HISTORY_HINT);
    logs.scope = { namespace: "shop", workload: { kind: "deployment", name: "api" } };
    expect(logs.scope).not.toBeNull();
    await waitFor(() => expect(historySwitch).toBeEnabled());
    app.namespaces = ["billing", "payments"];
    expect(logs.scope).toBeNull();
  });

  it("offers DaemonSets and narrows to their pods", async () => {
    resources.pods = [pod("node-agent-x7k2p"), pod("node-agent-metrics-z9z9z")];
    render(LogsView);
    const picker = screen.getByRole("combobox", { name: "Workload" });
    expect(await screen.findByRole("option", { name: "DaemonSet node-agent" })).toBeInTheDocument();
    await fireEvent.change(picker, { target: { value: "daemon-set:shop/node-agent" } });
    await waitFor(() => expect(lastStreamed()).toEqual(["node-agent-x7k2p"]));
  });

  it("closes the history (its point in time) when the view goes away", async () => {
    vi.mocked(elasticSearch).mockResolvedValue({ lines: [], total: 0, totalIsLowerBound: false, next: null });
    const view = render(LogsView);
    await fireEvent.click(await screen.findByRole("radio", { name: "History" }));
    await waitFor(() => expect(elasticSearch).toHaveBeenCalled());
    const history = logs.history!;
    const close = vi.spyOn(history, "close");
    view.unmount();
    expect(close).toHaveBeenCalled();
    expect(logs.history).toBeNull();
    expect(logs.source).toBe("live");
  });
});
