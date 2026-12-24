import { describe, it, expect, beforeEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { tick } from "svelte";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", () => ({
  listContexts: vi.fn(),
  setContext: vi.fn(),
  listPods: vi.fn(),
  listNamespaces: vi.fn(),
  listDeployments: vi.fn(),
  deletePod: vi.fn(async () => undefined),
  restartDeployment: vi.fn(async () => undefined),
  scaleDeployment: vi.fn(async () => undefined),
  listEvents: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  clusterCapacity: vi.fn(async () => []),
  listServices: vi.fn(async () => ({ items: [], failed: [] })),
  listIngresses: vi.fn(async () => ({ items: [], failed: [] })),
  listConfigMaps: vi.fn(async () => ({ items: [], failed: [] })),
  listSecrets: vi.fn(async () => ({ items: [], failed: [] })),
  listHelmReleases: vi.fn(async () => ({ items: [], failed: [] })),
  listStatefulSets: vi.fn(async () => ({ items: [], failed: [] })),
  listJobs: vi.fn(async () => ({ items: [], failed: [] })),
  streamLogs: vi.fn(async () => "1"),
  listDaemonSets: vi.fn(async () => ({ items: [], failed: [] })),
  stopLogs: vi.fn(async () => undefined),
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
}));
// One message breaks its row, whatever the reason: the others must not notice.
vi.mock("#lib/log-json.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("#lib/log-json.ts")>();
  return {
    ...original,
    parseJsonLine: (message: string) => {
      if (message === "breaks the row") throw new RangeError("Maximum call stack size exceeded");
      return original.parseJsonLine(message);
    },
  };
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import LogsView from "./LogsView.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { logs } from "#lib/stores/logs.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { scoped } from "#lib/stores/scoped-mock.ts";
import {
  listDaemonSets,
  listDeployments,
  listJobs,
  listNamespaces,
  listPods,
  listStatefulSets,
  type JobInfo,
  type LogLine,
  type ScopedList,
  type StatefulSetInfo,
  type WorkloadRef,
} from "#lib/tauri.ts";

function line(overrides: Partial<LogLine> = {}): LogLine {
  return {
    pod: "api-0",
    namespace: "default",
    time: "2026-07-11T10:00:00Z",
    level: "info",
    message: "listening on :8080",
    ...overrides,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await logs.stop();
  logs.clear();
  logs.level = "all";
  logs.textFilter = "";
  logs.viewMode = "raw";
  logs.following = true;
  app.view = "logs";
  app.activeCluster = "prod";
  app.kubeconfigPath = "/home/u/.kube/config";
  app.namespaces = null;
  resources.pods = [];
});

describe("LogsView", () => {
  it("renders severity chips, follow toggle and clear", () => {
    render(LogsView);
    const levels = within(screen.getByRole("radiogroup", { name: "Level" }));
    for (const chip of ["All", "INFO", "WARN", "ERROR"]) {
      expect(levels.getByRole("radio", { name: chip })).toBeInTheDocument();
    }
    expect(levels.getByRole("radio", { name: "All" })).toHaveAttribute("aria-checked", "true");
    // Following is a chip with the circle, not a coloured word (Tonal §8.5).
    const follow = screen.getByRole("button", { name: "Following" });
    expect(follow).toHaveAttribute("data-state", "following");
    expect(follow.querySelector('[data-glyph="ok"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
  });

  it("renders lines with time, level, pod and message", async () => {
    render(LogsView);
    // Mounting restarts the stream, which clears the buffer — let the
    // restart settle, then seed lines and wait for the flush to publish.
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line());
    logs.push(line({ pod: "worker-1", level: "error", message: "ERROR boom" }));
    expect(await screen.findByText("listening on :8080")).toBeInTheDocument();
    expect(screen.getByText("ERROR boom")).toBeInTheDocument();
    expect(screen.getByText("worker-1")).toBeInTheDocument();
    const errorRow = screen.getByText("ERROR boom").closest("[data-level]");
    expect(errorRow).toHaveAttribute("data-level", "error");
  });

  it("filters by severity chip", async () => {
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line({ message: "info line" }));
    logs.push(line({ level: "warn", message: "warn line" }));
    await screen.findByText("warn line");
    await fireEvent.click(screen.getByRole("radio", { name: "WARN" }));
    expect(screen.queryByText("info line")).toBeNull();
    expect(screen.getByText("warn line")).toBeInTheDocument();
  });

  it("shows the paused pill when paused with buffered lines", async () => {
    render(LogsView);
    await fireEvent.click(screen.getByRole("button", { name: "Following" }));
    logs.push(line());
    expect(await screen.findByText("paused, new lines buffered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Paused" })).toHaveAttribute("data-state", "paused");
  });

  it.each(["json", "ecs"] as const)("a row that fails shows its text and stops no other (%s)", async (mode) => {
    logs.viewMode = mode;
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line({ message: "before" }));
    logs.push(line({ message: "breaks the row", level: "error" }));
    logs.push(line({ message: "after" }));
    expect(await screen.findByText(/after/)).toBeInTheDocument();
    const row = screen.getByText(/breaks the row/).closest("[data-level]") as HTMLElement;
    expect(row).toHaveAttribute("data-level", "error");
    expect(within(row).getByText(`could not be read as ${mode.toUpperCase()}, shown as text`)).toBeInTheDocument();
    logs.push(line({ message: "later" }));
    expect(await screen.findByText(/later/)).toBeInTheDocument();
    // Raw has nothing to read: the row is a plain one again.
    logs.viewMode = "raw";
    await waitFor(() => expect(screen.queryByText(/shown as text/)).toBeNull());
    expect(screen.getByText("breaks the row")).toBeInTheDocument();
  });

  it.each(["json", "ecs"] as const)("a line nested over 100 levels shows its text and says why (%s)", async (mode) => {
    logs.viewMode = mode;
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    const deep = `{"msg":"deep","a":${"[".repeat(2000)}1${"]".repeat(2000)}}`;
    logs.push(line({ message: deep }));
    logs.push(line({ message: "after" }));
    expect(await screen.findByText(/after/)).toBeInTheDocument();
    const notes = screen.getAllByText("nested over 100 levels, shown as text");
    expect(notes).toHaveLength(1);
    expect(notes[0].closest("[data-level]")).toHaveTextContent(deep);
    logs.viewMode = "raw";
    await waitFor(() => expect(screen.queryByText(/shown as text/)).toBeNull());
  });

  it("clears the buffer", async () => {
    logs.push(line());
    render(LogsView);
    await fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(logs.lines).toHaveLength(0);
  });
});

describe("LogsView, namespaces that did not answer (#704)", () => {
  const refused = (namespace: string) => ({ namespace, message: "no", forbidden: true });
  const failed = (namespace: string) => ({ namespace, message: "connection reset", forbidden: false });
  const line = () => screen.queryByTestId("not-shown");
  const words = () => line()?.textContent?.replace(/\s+/g, " ").trim() ?? null;

  beforeEach(() => {
    resources.clear();
    app.namespaces = ["a", "b", "c"];
    vi.mocked(listNamespaces).mockResolvedValue([]);
    vi.mocked(listDeployments).mockResolvedValue(scoped([]));
    vi.mocked(listPods).mockResolvedValue(scoped([]));
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([]));
  });

  it("are said once for pods and DaemonSets, under the toolbar", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([], [refused("b")]));
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([], [refused("b")]));
    await resources.load();
    render(LogsView);
    await new Promise((r) => setTimeout(r));
    expect(words()).toBe("Not shown: pods in b. You are not allowed to list them.");
    expect(line()!.compareDocumentPosition(screen.getByTestId("log-toolbar"))).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(line()!.compareDocumentPosition(screen.getByTestId("logs-lines"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("DaemonSets missing where the pods are not get their own words, and Retry asks for them again", async () => {
    vi.mocked(listPods).mockResolvedValue(scoped([], [refused("b")]));
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([], [refused("b"), failed("c")]));
    await resources.load();
    render(LogsView);
    await vi.waitFor(() => expect(words()).toContain("Not shown: DaemonSets in c: connection reset."));
    expect(words()).toContain("Not shown: pods in b.");
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([{ name: "fluentd", namespace: "c" } as WorkloadRef]));
    await fireEvent.click(within(line()!).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("option", { name: "DaemonSet c/fluentd" })).toBeInTheDocument();
    expect(words()).toBe("Not shown: pods in b. You are not allowed to list them.");
  });

  it("all of a set, for mixed reasons: the failure, not a wait for lines, after a load that found no pods too", async () => {
    await resources.load();
    vi.mocked(listPods).mockResolvedValue(scoped([], [refused("a"), refused("b"), failed("c")]));
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([], [refused("a"), refused("b"), failed("c")]));
    await resources.load();
    render(LogsView);
    await new Promise((r) => setTimeout(r));
    expect(screen.getByText("Could not load pods: connection reset")).toBeInTheDocument();
    expect(line()).toBeNull();
  });

  it("DaemonSets of another kubeconfig are gone, with a context of the same name", async () => {
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([{ name: "fluentd", namespace: "c" } as WorkloadRef], [failed("b")]));
    render(LogsView);
    expect(await screen.findByRole("option", { name: "DaemonSet c/fluentd" })).toBeInTheDocument();
    vi.mocked(listDaemonSets).mockRejectedValue(new Error("no client"));
    app.kubeconfigPath = "/other";
    await vi.waitFor(() => expect(listDaemonSets).toHaveBeenLastCalledWith("/other", expect.anything(), "prod"));
    await new Promise((r) => setTimeout(r));
    expect(screen.queryByRole("option", { name: "DaemonSet c/fluentd" })).toBeNull();
    expect(line()).toBeNull();
  });

  it("DaemonSets of the server the context was before a kubeconfig reload are gone", async () => {
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([{ name: "fluentd", namespace: "c" } as WorkloadRef]));
    render(LogsView);
    expect(await screen.findByRole("option", { name: "DaemonSet c/fluentd" })).toBeInTheDocument();
    vi.mocked(listDaemonSets).mockRejectedValue(new Error("no client"));
    app.repointed(["prod"]);
    await vi.waitFor(() => expect(screen.queryByRole("option", { name: "DaemonSet c/fluentd" })).toBeNull());
  });

  it("one namespace without DaemonSets to list says nothing, as before", async () => {
    app.namespaces = ["a"];
    vi.mocked(listDaemonSets).mockResolvedValue(scoped([], [refused("a")]));
    await resources.load();
    render(LogsView);
    await new Promise((r) => setTimeout(r));
    expect(line()).toBeNull();
  });
});

describe("LogsView, the StatefulSets and Jobs to pick (#798)", () => {
  type Asked = { namespace: string | undefined; cluster: string | undefined; answer: () => void };
  /** The StatefulSets requests, in order: each answers when told to, with the "db" of what it was for. */
  let asked: Asked[];
  const askedFor = () => asked.map(({ namespace, cluster }) => `${cluster}/${namespace}`);

  beforeEach(() => {
    resources.clear();
    app.connecting = null;
    app.namespaces = ["a"];
    asked = [];
    vi.mocked(listStatefulSets).mockImplementation((_kc, ns, cluster) => {
      const namespace = ns?.[0];
      return new Promise<ScopedList<StatefulSetInfo>>((resolve) => {
        const rows = [{ name: `db-${cluster}`, namespace } as StatefulSetInfo];
        asked.push({ namespace, cluster, answer: () => resolve(scoped(rows)) });
      });
    });
    vi.mocked(listJobs).mockImplementation(async (_kc, ns) => scoped([{ name: "backup", namespace: ns?.[0] } as JobInfo]));
  });

  it.each<[string, () => void, string, string]>([
    ["the namespace changes", () => (app.namespaces = ["b"]), "prod/b", "StatefulSet db-prod"],
    // As a switch does: the lists are cleared, then the other cluster is the active one.
    ["the cluster changes", () => (resources.clear(), (app.activeCluster = "staging")), "staging/a", "StatefulSet db-staging"],
  ])("%s while the StatefulSets load: the new ones are there, and the Jobs after them", async (_what, change, second, option) => {
    render(LogsView);
    await waitFor(() => expect(askedFor()).toEqual(["prod/a"]));
    change();
    await waitFor(() => expect(askedFor()).toEqual(["prod/a", second]));
    asked[0].answer();
    await new Promise((r) => setTimeout(r));
    expect(listJobs).not.toHaveBeenCalled();
    asked[1].answer();
    expect(await screen.findByRole("option", { name: option })).toBeInTheDocument();
    expect(await screen.findByRole("option", { name: "Job backup" })).toBeInTheDocument();
    expect(listJobs).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("a switch cancelled before it left the cluster: they are there again (loaded before it: %s)", async (loaded) => {
    render(LogsView);
    await waitFor(() => expect(asked).toHaveLength(1));
    if (loaded) {
      asked[0].answer();
      await screen.findByRole("option", { name: "Job backup" });
    }
    // As the clusters store does: the lists are cleared while the switch runs, and again by its Cancel.
    app.connecting = "staging";
    await tick();
    resources.clear();
    await tick();
    // Nothing is asked for a cluster being left.
    expect(asked).toHaveLength(1);
    app.connecting = null;
    resources.clear();
    await waitFor(() => expect(askedFor()).toEqual(["prod/a", "prod/a"]));
    asked[1].answer();
    expect(await screen.findByRole("option", { name: "StatefulSet db-prod" })).toBeInTheDocument();
    expect(await screen.findByRole("option", { name: "Job backup" })).toBeInTheDocument();
  });

  it("the view closes while they load: it asks for nothing more", async () => {
    const { unmount } = render(LogsView);
    await waitFor(() => expect(asked).toHaveLength(1));
    unmount();
    asked[0].answer();
    await new Promise((r) => setTimeout(r));
    expect(listJobs).not.toHaveBeenCalled();
  });
});

describe("LogsView JSON view (#461)", () => {
  const json =
    '{"level":"warn","msg":"disk almost full","disk":"/var","pct":91}';

  beforeEach(() => {
    window.localStorage.removeItem("cubelite.logs.viewMode");
    logs.viewMode = "raw";
  });

  it("header mode control selects a mode and persists it", async () => {
    render(LogsView);
    const json = screen.getByRole("radio", { name: "JSON" });
    expect(json).toHaveAttribute("aria-checked", "false");
    await fireEvent.click(json);
    expect(logs.viewMode).toBe("json");
    expect(json).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("cubelite.logs.viewMode")).toBe('"json"');
  });

  it("toggle off: a JSON line renders raw", async () => {
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line({ message: json }));
    expect(await screen.findByText(json)).toBeInTheDocument();
    expect(screen.queryByTestId("json-row")).toBeNull();
  });

  it("toggle on: humanised row with JSON level, click expands the tree, Clear collapses", async () => {
    logs.viewMode = "json";
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line({ message: json }));
    const row = await screen.findByTestId("json-row");
    expect(row).toHaveTextContent("disk almost full");
    expect(row).toHaveTextContent("disk=/var");
    expect(row).toHaveTextContent("pct=91");
    expect(screen.getByText("warn")).toBeInTheDocument();
    expect(screen.queryByText(json)).toBeNull();

    await fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("json-tree")).toBeInTheDocument();
    expect(logs.expanded.has(logs.lines[0]!.id)).toBe(true);

    await fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(logs.expanded.size).toBe(0);
  });

  // Its width is checked on the rendered page (logs-tonal.spec.ts).
  it("pod column carries the full name as title", async () => {
    render(LogsView);
    await new Promise((r) => setTimeout(r, 0));
    logs.push(line({ pod: "simulator-bff-5dd4ff54cf-9bq7n" }));
    const pod = await screen.findByText("simulator-bff-5dd4ff54cf-9bq7n");
    expect(pod).toHaveAttribute("title", "simulator-bff-5dd4ff54cf-9bq7n");
  });
});
