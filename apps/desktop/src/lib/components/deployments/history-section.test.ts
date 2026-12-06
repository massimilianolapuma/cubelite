import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";

// The History section of the deployment panel and the comparison it opens
// (#663 §3.1, §3.2): the data arrives through the store, with the two Tauri
// calls mocked.
vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  deploymentHistory: vi.fn(),
  compareRevisions: vi.fn(),
  getResourceYaml: vi.fn(() => new Promise(() => {})),
  prometheusMetrics: vi.fn(() => new Promise(() => {})),
  listPods: vi.fn(async () => []),
  listDeployments: vi.fn(async () => []),
  listPodMetrics: vi.fn(async () => []),
  clusterCapacity: vi.fn(async () => []),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import HistorySection from "./HistorySection.svelte";
import DeploymentDrawer from "./DeploymentDrawer.svelte";
import {
  compareRevisions,
  deploymentHistory,
  type DeploymentHistory,
  type DeploymentInfo,
  type FieldChange,
  type RevisionComparison,
  type RevisionInfo,
} from "#lib/tauri.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { HISTORY_REFRESH_MS, rolloutHistory } from "#lib/stores/rolloutHistory.svelte.ts";

const history = vi.mocked(deploymentHistory);
const compare = vi.mocked(compareRevisions);

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function dep(overrides: Partial<DeploymentInfo> = {}): DeploymentInfo {
  return {
    name: "api",
    namespace: "default",
    replicas: 3,
    ready_replicas: 3,
    images: ["ghcr.io/x/api:2.1.5"],
    selector: { app: "api" },
    strategy: "RollingUpdate",
    conditions: [{ condition_type: "Available", status: "True", reason: "MinimumReplicasAvailable" }],
    creation_timestamp: null,
    revision: 7,
    ...overrides,
  };
}

const image = (before: string, after: string): FieldChange => ({
  container: "api",
  init: false,
  kind: "image",
  label: "Image",
  before: `ghcr.io/x/api:${before}`,
  after: `ghcr.io/x/api:${after}`,
});

function revision(n: number, overrides: Partial<RevisionInfo> = {}): RevisionInfo {
  return {
    revision: n,
    replica_set: `api-${n}`,
    created: ago((8 - n) * 24 * HOUR),
    change_cause: null,
    earlier_numbers: [],
    images: [{ container: "api", init: false, image: `ghcr.io/x/api:2.1.${n}` }],
    replicas: 0,
    ready_replicas: 0,
    current: false,
    summary: { changes: [image(`2.1.${n - 1}`, `2.1.${n}`)], probes: [], other_fields: 0 },
    ...overrides,
  };
}

/** Seven revisions, as the spec's sketch: 7 current, 6 with a cause, 5 still running pods, 4 back from 2. */
const SEVEN: DeploymentHistory = {
  revisions: [
    revision(7, { current: true, created: ago(2 * HOUR), replicas: 3, ready_replicas: 3 }),
    revision(6, {
      change_cause: "raise worker pool",
      summary: {
        changes: [
          { container: "api", init: false, kind: "env", label: "Env WORKERS", before: null, after: "8" },
          { container: "api", init: false, kind: "resources", label: "Memory limit", before: "512Mi", after: "768Mi" },
        ],
        probes: [],
        other_fields: 0,
      },
    }),
    revision(5, { replicas: 2, ready_replicas: 2 }),
    revision(4, { earlier_numbers: [2] }),
    revision(3),
    revision(2),
    revision(1, { summary: null }),
  ],
  history_limit: 10,
  paused: false,
  resource_version: "812",
  without_number: 0,
  replicas: 2, rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
};

const COMPARISON: RevisionComparison = {
  from: 5,
  to: 7,
  override_change: null,
  containers: [
    { name: "api", init: false },
    { name: "envoy", init: false },
  ],
  changes: [
    image("2.1.5", "2.1.7"),
    {
      container: "api",
      init: false,
      kind: "env",
      label: "Env API_KEY",
      before: null,
      after: "secret api-credentials · API_KEY",
    },
  ],
  other: [
    {
      path: "spec.template.metadata.annotations",
      lines: [
        { op: "context", text: "metadata:" },
        { op: "removed", text: '  prometheus.io/scrape: "false"' },
        { op: "added", text: '  prometheus.io/scrape: "true"' },
      ],
    },
  ],
};

const section = () => screen.getByRole("region", { name: "History" });
const row = (n: number) => section().querySelector<HTMLElement>(`[data-revision="${n}"]`);

async function settle() {
  await tick();
  await Promise.resolve();
  await tick();
}

beforeEach(() => {
  history.mockReset();
  compare.mockReset();
  app.kubeconfigPath = "/k";
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.namespace = null;
});

afterEach(() => {
  cleanup();
  rolloutHistory.close();
});

describe("HistorySection", () => {
  it("shows skeleton rows while the history loads", () => {
    history.mockReturnValueOnce(new Promise(() => {}));
    render(HistorySection, { props: { deployment: dep() } });
    expect(within(section()).getByRole("status")).toHaveTextContent("Loading the history");
    expect(section().querySelectorAll("[data-skeleton]").length).toBeGreaterThan(0);
  });

  it("lists the revisions newest first, four at once, and expands the older ones in place", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    expect(history).toHaveBeenCalledWith("/k", "default", "api", "prod-aks");
    expect(within(section()).getByText("7 revisions")).toBeInTheDocument();
    // Each row is named as a revision, not by a bare number.
    const rows = within(section()).getAllByRole("button", { name: /^Revision \d/ });
    expect(rows.map((r) => r.getAttribute("data-revision"))).toEqual(["7", "6", "5", "4"]);
    await fireEvent.click(within(section()).getByRole("button", { name: "Show 3 older" }));
    expect(within(section()).getAllByRole("button", { name: /^Revision \d/ })).toHaveLength(7);
    // The button went: the focus goes to the first row it showed.
    await waitFor(() => expect(row(3)).toHaveFocus());
    expect(within(section()).queryByRole("button", { name: /Show \d older/ })).toBeNull();
  });

  it("marks the current revision with the glyph and the word, and says what each changed", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    const current = row(7)!;
    expect(current).toHaveTextContent("current");
    expect(current.querySelector('[data-glyph="ok"]')).not.toBeNull();
    expect(current).toHaveTextContent("2 h ago");
    expect(current).toHaveTextContent("api 2.1.6 → 2.1.7");
    expect(row(6)).not.toHaveTextContent("current");
    expect(row(6)).toHaveTextContent("env +1 · memory limit");
    expect(row(6)).toHaveTextContent('"raise worker pool"');
    expect(row(5)).toHaveTextContent("2 pods running");
    expect(row(7)).not.toHaveTextContent("pods running");
    expect(row(4)).toHaveTextContent("was 2");
    // The exact time is the title of the relative one.
    expect(within(current).getByText("2 h ago")).toHaveAttribute("title");
  });

  it("keeps the time in its column: the pods still running follow the number", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    for (const n of [7, 6, 5, 4]) {
      const line = row(n)!.querySelector("[data-row-head]")!;
      expect(line.lastElementChild).toHaveAttribute("data-time");
    }
    const head = row(5)!.querySelector("[data-row-head]")!;
    const pods = within(row(5)!).getByText("2 pods running");
    const time = head.querySelector("[data-time]")!;
    expect(pods.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("clamps a long change cause to two lines, the whole of it as the title", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    const cause = row(6)!.querySelector("[data-cause]")!;
    expect(cause).toHaveClass("line-clamp-2");
    expect(cause).toHaveAttribute("title", "raise worker pool");
  });

  it("reads again once a switch that dropped its answer is cancelled", async () => {
    let answer!: (h: DeploymentHistory) => void;
    history.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    app.connecting = "staging";
    answer(SEVEN);
    await settle();
    expect(row(7)).toBeNull();
    history.mockResolvedValueOnce(SEVEN);
    app.connecting = null;
    await settle();
    await waitFor(() => expect(row(7)).not.toBeNull());
    expect(history).toHaveBeenCalledTimes(2);
  });

  it("reads again while an older revision runs pods, once the rollout's numbers settle", async () => {
    history.mockResolvedValue(SEVEN);
    const view = render(HistorySection, { props: { deployment: dep({ updated_replicas: 1, available_replicas: 3 }) } });
    await settle();
    expect(history).toHaveBeenCalledTimes(1);
    // The same numbers in a new object: nothing moved.
    await view.rerender({ deployment: dep({ updated_replicas: 1, available_replicas: 3 }) });
    await view.rerender({ deployment: dep({ updated_replicas: 2, available_replicas: 3 }) });
    await view.rerender({ deployment: dep({ updated_replicas: 3, available_replicas: 3 }) });
    await new Promise((r) => setTimeout(r, HISTORY_REFRESH_MS / 2));
    expect(history).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2), { timeout: HISTORY_REFRESH_MS * 2 });
  });

  it("says how many old revisions Kubernetes keeps", async () => {
    history.mockResolvedValueOnce({ ...SEVEN, revisions: SEVEN.revisions.slice(0, 4), history_limit: 3 });
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    expect(section()).toHaveTextContent(
      "Kubernetes keeps the last 3 old revisions of this deployment; older ones were deleted.",
    );
  });

  it("says when there is only the current revision, whose row opens nothing", async () => {
    history.mockResolvedValueOnce({ ...SEVEN, revisions: [revision(1, { current: true, summary: null })] });
    render(HistorySection, { props: { deployment: dep({ revision: 1 }) } });
    await settle();
    expect(section()).toHaveTextContent(
      "Only the current revision. Earlier ones were deleted, or this deployment has not changed since it was created.",
    );
    expect(row(1)!.tagName).not.toBe("BUTTON");
    expect(row(1)).toHaveTextContent("api 2.1.1");
  });

  it("shows the API's message with Retry, which reads again", async () => {
    history.mockRejectedValueOnce("the server is currently unable to handle the request");
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    expect(within(section()).getByRole("alert")).toHaveTextContent("the server is currently unable to handle the request");
    history.mockResolvedValueOnce(SEVEN);
    await fireEvent.click(within(section()).getByRole("button", { name: "Retry" }));
    await settle();
    expect(row(7)).not.toBeNull();
  });

  it("says when the user may not list ReplicaSets, without Retry", async () => {
    history.mockRejectedValueOnce("Not allowed to list ReplicaSets in this namespace.");
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    expect(section()).toHaveTextContent("Not allowed to list ReplicaSets in this namespace");
    expect(within(section()).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("waits while the deployment has no revision number, then loads", async () => {
    const view = render(HistorySection, { props: { deployment: dep({ revision: null }) } });
    await settle();
    expect(history).not.toHaveBeenCalled();
    expect(within(section()).getByRole("status")).toHaveTextContent("Loading the history");
    history.mockResolvedValueOnce(SEVEN);
    await view.rerender({ deployment: dep() });
    await settle();
    expect(history).toHaveBeenCalledTimes(1);
    expect(row(7)).not.toBeNull();
  });

  it("reads again when the deployment's revision changes, not on a reload with the same one", async () => {
    history.mockResolvedValue(SEVEN);
    const view = render(HistorySection, { props: { deployment: dep() } });
    await settle();
    await view.rerender({ deployment: dep() });
    await settle();
    expect(history).toHaveBeenCalledTimes(1);
    await view.rerender({ deployment: dep({ revision: 8 }) });
    await settle();
    expect(history).toHaveBeenCalledTimes(2);
  });
});

describe("RevisionModal: the comparison of a revision", () => {
  // The panel renders the modal, outside itself.
  async function open(n: number, comparison: RevisionComparison = COMPARISON) {
    history.mockResolvedValueOnce(SEVEN);
    compare.mockResolvedValueOnce(comparison);
    render(DeploymentDrawer, { props: { deployment: dep(), onClose: vi.fn() } });
    await settle();
    // A click focuses the row in a browser; jsdom does not.
    row(n)!.focus();
    await fireEvent.click(row(n)!);
    await settle();
  }

  it("compares an older revision with the current one, field by field, then the YAML", async () => {
    await open(5);
    expect(compare).toHaveBeenCalledWith("/k", "default", "api", 5, 7, "prod-aks");
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    expect(within(dialog).getByTestId("revision-context")).toHaveTextContent("default · prod-aks · 3 days ago");
    expect(dialog).toHaveTextContent("Compared with revision 7, current");
    const changes = within(dialog).getByRole("list", { name: "Changes" });
    const items = within(changes).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("api Image ghcr.io/x/api:2.1.5 → ghcr.io/x/api:2.1.7");
    expect(items[1]).toHaveTextContent("api Env API_KEY – → secret api-credentials · API_KEY");
    expect(items[2]).toHaveTextContent("envoy (unchanged)");
    const yaml = within(dialog).getByRole("region", { name: "Other differences in the pod template" });
    expect(yaml).toHaveTextContent("spec.template.metadata.annotations");
    const removed = yaml.querySelector('[data-op="removed"]')!;
    const added = yaml.querySelector('[data-op="added"]')!;
    expect(removed).toHaveTextContent('− prometheus.io/scrape: "false"');
    expect(removed).toHaveClass("text-error");
    expect(added).toHaveTextContent('+ prometheus.io/scrape: "true"');
    expect(added).toHaveClass("text-success");
    // Delivery 1 reads only: no rollback.
    expect(within(dialog).queryByRole("button", { name: /Roll back/ })).toBeNull();
  });

  it("puts the change cause in the header line", async () => {
    await open(6, { ...COMPARISON, from: 6 });
    expect(screen.getByTestId("revision-context")).toHaveTextContent('"raise worker pool"');
  });

  it("opens the current revision against the one before it", async () => {
    await open(7, { ...COMPARISON, from: 6 });
    expect(compare).toHaveBeenCalledWith("/k", "default", "api", 6, 7, "prod-aks");
    const dialog = screen.getByRole("dialog", { name: "Revision 7 · api" });
    expect(dialog).toHaveTextContent("Compared with revision 6, before it");
  });

  it("says when the two templates are the same", async () => {
    await open(5, { ...COMPARISON, changes: [], other: [], override_change: null });
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    expect(dialog).toHaveTextContent("Revision 5 has the same pod template as the current one.");
    expect(within(dialog).queryByRole("list", { name: "Changes" })).toBeNull();
  });

  it("shows the error with Try again", async () => {
    history.mockResolvedValueOnce(SEVEN);
    compare.mockRejectedValueOnce("Revision 5 is no longer kept: Kubernetes deleted its ReplicaSet.");
    render(DeploymentDrawer, { props: { deployment: dep(), onClose: vi.fn() } });
    await settle();
    await fireEvent.click(row(5)!);
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Revision 5 is no longer kept");
    compare.mockResolvedValueOnce(COMPARISON);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await settle();
    expect(within(dialog).getByRole("list", { name: "Changes" })).toBeInTheDocument();
  });

  it("takes the focus to its title when it opens", async () => {
    await open(5);
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    await waitFor(() => expect(within(dialog).getByRole("heading", { name: "Revision 5 · api" })).toHaveFocus());
  });

  it("wraps long YAML lines after their sign", async () => {
    await open(5);
    const line = screen.getByRole("region", { name: "Other differences in the pod template" }).querySelector('[data-op="added"]')!;
    expect(line.closest("pre")).toHaveClass("whitespace-pre-wrap");
    expect(line).toHaveClass("pl-[2ch]", "-indent-[2ch]");
  });

  it("gives the focus back to the row of the comparison shown, not the first one opened", async () => {
    await open(5);
    compare.mockResolvedValueOnce({ ...COMPARISON, from: 4 });
    // Another row opened while the comparison is open.
    await fireEvent.click(row(4)!);
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Revision 4 · api" });
    await fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    await settle();
    await waitFor(() => expect(row(4)).toHaveFocus());
  });

  it("closes with Close and gives the focus back to the row", async () => {
    await open(5);
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    const close = within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!;
    close.focus();
    expect(row(5)).not.toHaveFocus();
    await fireEvent.click(close);
    await settle();
    expect(screen.queryByRole("dialog", { name: "Revision 5 · api" })).toBeNull();
    await waitFor(() => expect(row(5)).toHaveFocus());
  });
});

describe("DeploymentDrawer", () => {
  it("puts History after Conditions and before Pods", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(DeploymentDrawer, { props: { deployment: dep(), onClose: vi.fn() } });
    await settle();
    const panel = screen.getByRole("dialog", { name: "api" });
    const conditions = within(panel).getByText("Conditions");
    const pods = within(panel).getByText("Pods", { selector: "div" });
    const historyRegion = within(panel).getByRole("region", { name: "History" });
    expect(conditions.compareDocumentPosition(historyRegion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(historyRegion.compareDocumentPosition(pods) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("drops the history with the panel", async () => {
    history.mockResolvedValueOnce(SEVEN);
    const view = render(DeploymentDrawer, { props: { deployment: dep(), onClose: vi.fn() } });
    await settle();
    expect(rolloutHistory.history).not.toBeNull();
    view.unmount();
    expect(rolloutHistory.history).toBeNull();
  });
});
