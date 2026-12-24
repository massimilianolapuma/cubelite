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
  rollbackDeployment: vi.fn(),
  getResourceYaml: vi.fn(() => new Promise(() => {})),
  prometheusMetrics: vi.fn(() => new Promise(() => {})),
  listPods: vi.fn(async () => ({ items: [], failed: [] })),
  listDeployments: vi.fn(async () => ({ items: [], failed: [] })),
  listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
  clusterCapacity: vi.fn(async () => []),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import HistorySection from "./HistorySection.svelte";
import DeploymentDrawer from "./DeploymentDrawer.svelte";
import {
  compareRevisions,
  deploymentHistory,
  rollbackDeployment,
  type DeploymentHistory,
  type DeploymentInfo,
  type FieldChange,
  type RevisionComparison,
  type RevisionInfo,
} from "#lib/tauri.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { HISTORY_REFRESH_MS, rolloutHistory } from "#lib/stores/rolloutHistory.svelte.ts";
import { clusterSettings } from "#lib/stores/cluster-settings.svelte.ts";
import { setAccess } from "#lib/stores/access-mock.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";

const history = vi.mocked(deploymentHistory);
const compare = vi.mocked(compareRevisions);
const rollback = vi.mocked(rollbackDeployment);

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
  generation: 3,
  without_number: 0,
  replicas: 2,
  rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
};

const COMPARISON: RevisionComparison = {
  from: 5,
  to: 7,
  override_change: null,
  other_fields: 0,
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
  rollback.mockReset();
  toasts.items = [];
  app.kubeconfigPath = "/k";
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.namespaces = null;
});

afterEach(() => {
  cleanup();
  rolloutHistory.close();
  clusterSettings.reset();
});

describe("HistorySection", () => {
  it("shows skeleton rows while the history loads", () => {
    history.mockReturnValueOnce(new Promise(() => {}));
    render(HistorySection, { props: { deployment: dep() } });
    expect(within(section()).getByRole("status")).toHaveTextContent("Loading the history");
    expect(section().querySelectorAll("[data-skeleton]").length).toBeGreaterThan(0);
  });

  it("a context that a kubeconfig reload made another server: its history is read anew", async () => {
    history.mockResolvedValueOnce(SEVEN);
    render(HistorySection, { props: { deployment: dep() } });
    await settle();
    history.mockReturnValueOnce(new Promise(() => {}));
    app.repointed(["prod-aks"]);
    await settle();
    expect(history).toHaveBeenCalledTimes(2);
    expect(row(7)).toBeNull();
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
    // The rollback is the dialog's one primary action.
    expect(within(dialog).getByRole("button", { name: "Roll back to revision 5" })).not.toHaveAttribute("aria-disabled");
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
    // Never a rollback to the revision that runs.
    expect(within(dialog).queryByRole("button", { name: /Roll back/ })).toBeNull();
  });

  it("says when the two templates are the same", async () => {
    await open(5, { ...COMPARISON, changes: [], other: [], override_change: null, other_fields: 0 });
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    expect(dialog).toHaveTextContent("Revision 5 has the same pod template as the current one.");
    expect(within(dialog).queryByRole("list", { name: "Changes" })).toBeNull();
    // The sentence instead of the button.
    expect(within(dialog).queryByRole("button", { name: /Roll back/ })).toBeNull();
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

describe("RevisionModal: the rollback (#663 §3.2, §3.3)", () => {
  /** What the review compares: what runs now (7) to revision 5. */
  const BACK: RevisionComparison = {
    ...COMPARISON,
    from: 7,
    to: 5,
    changes: [image("2.1.7", "2.1.5")],
    other_fields: 2,
    override_change: {
      applies: false,
      fields: [{ container: "api", resource: "memory", field: "limit", value: "512Mi", edit: "raised" }],
    },
  };
  const CHANGED = { kind: "changed", message: "The deployment changed while you were reviewing. Check the changes again." };
  const TITLE = "Roll back to revision 5 · api";
  const dryRun = { revision: 5, new_revision: 8, dry_run: true };

  async function open(h: DeploymentHistory = SEVEN, deployment: DeploymentInfo = dep()) {
    history.mockResolvedValue(h);
    compare.mockResolvedValueOnce(COMPARISON);
    render(DeploymentDrawer, { props: { deployment, onClose: vi.fn() } });
    await settle();
    await fireEvent.click(row(5)!);
    await settle();
    return screen.getByRole("dialog", { name: "Revision 5 · api" });
  }

  async function review(deployment: DeploymentInfo = dep(), back: RevisionComparison = BACK) {
    const dialog = await open(SEVEN, deployment);
    compare.mockResolvedValue(back);
    rollback.mockResolvedValueOnce(dryRun);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Roll back to revision 5" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: TITLE })).toHaveTextContent("The cluster accepts this change."));
    return screen.getByRole("dialog", { name: TITLE });
  }

  const description = (button: HTMLElement) =>
    (button.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
  const rollBack = (dialog: HTMLElement) => within(dialog).getByRole("button", { name: "Roll back", exact: true } as never);

  it("says why the button is off on a paused deployment, on the button and in the body", async () => {
    const dialog = await open({ ...SEVEN, paused: true });
    const button = within(dialog).getByRole("button", { name: "Roll back to revision 5" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(description(button)).toBe("The deployment is paused. Resume it before rolling back.");
    expect(within(dialog).getByTestId("rollback-paused")).toHaveTextContent("The deployment is paused. Resume it before rolling back.");
    expect(within(dialog).getByTestId("rollback-paused")).toBeVisible();
    await fireEvent.click(button);
    await settle();
    expect(rollback).not.toHaveBeenCalled();
  });

  it("carries the lock reason on a read-only cluster", async () => {
    setAccess("prod-aks", "read_only");
    const dialog = await open();
    const button = within(dialog).getByRole("button", { name: "Roll back to revision 5" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(description(button)).toBe("prod-aks is read-only");
  });

  it("keeps the footer in place while the comparison loads: Close as text, the primary there and off", async () => {
    history.mockResolvedValue(SEVEN);
    compare.mockReturnValueOnce(new Promise(() => {}));
    render(DeploymentDrawer, { props: { deployment: dep(), onClose: vi.fn() } });
    await settle();
    await fireEvent.click(row(5)!);
    await settle();
    const dialog = screen.getByRole("dialog", { name: "Revision 5 · api" });
    const button = within(dialog).getByRole("button", { name: "Roll back to revision 5" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    const close = within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!;
    expect(close).toHaveAttribute("data-variant", "text");
  });

  it("reviews the change in the rollback's direction and says what happens", async () => {
    const dialog = await review(
      dep({
        replicas: 3,
        manager: { kind: "argo_cd", release: null },
        updated_replicas: 1,
        total_replicas: 4,
        available_replicas: 3,
      }),
    );
    expect(compare).toHaveBeenLastCalledWith("/k", "default", "api", 7, 5, "prod-aks");
    expect(rollback).toHaveBeenCalledWith("/k", "default", "api", 5, 3, true, "prod-aks", null);
    // The namespace and the cluster stay in view, as in the resources editor's review.
    expect(within(dialog).getByTestId("revision-context")).toHaveTextContent("default · prod-aks");
    const changes = within(dialog).getByRole("list", { name: "Changes" });
    expect(within(changes).getAllByRole("listitem")[0]).toHaveTextContent("api Image ghcr.io/x/api:2.1.7 → ghcr.io/x/api:2.1.5");
    // Counted as fields, as the history's summary counts them.
    expect(dialog).toHaveTextContent("(and 2 other differences in the pod template)");
    const show = within(dialog).getByRole("button", { name: "Show the other differences in the pod template" });
    expect(show).toHaveAttribute("aria-expanded", "false");
    const controlled = document.getElementById(show.getAttribute("aria-controls")!)!;
    expect(controlled).not.toBeVisible();
    await fireEvent.click(show);
    expect(show).toHaveAttribute("aria-expanded", "true");
    expect(show).toHaveAccessibleName("Hide the other differences in the pod template");
    expect(within(dialog).getByRole("region", { name: "Other differences in the pod template" })).toBe(controlled);
    expect(controlled).toBeVisible();

    const happens = within(within(dialog).getByRole("list", { name: "What happens" })).getAllByRole("listitem");
    expect(happens.map((l) => l.textContent?.replace("•", "").trim())).toEqual([
      // The live deployment's replicas, not the history's.
      "The deployment rolls out: 3 pods are replaced (RollingUpdate, 1 at a time).",
      "Revision 5 becomes revision 8, the current one.",
      "Argo CD manages this workload. If self-heal is on, it will put the current revision back at its next sync.",
      "A rollout is in progress (1 of 3 pods updated). Rolling back replaces it.",
      "Memory limit goes back to 512Mi, which CubeLite had raised: the override mark no longer applies.",
    ]);
    const pinned = within(dialog).getByRole("region", { name: "Dry run" });
    expect(within(pinned).getByRole("status")).toHaveTextContent("The cluster accepts this change.");
    expect(rollBack(dialog)).not.toHaveAttribute("aria-disabled");
  });

  it("says nothing of a rollout or of the mark when there is none", async () => {
    const dialog = await review(dep(), { ...BACK, override_change: null });
    const happens = within(within(dialog).getByRole("list", { name: "What happens" })).getAllByRole("listitem");
    expect(happens).toHaveLength(3);
    expect(happens.at(2)).toHaveTextContent(
      "Nothing that manages this workload was recognised. The rollback stays until something applies the deployment again.",
    );
  });

  it("keeps one status for the dry run, and Roll back focusable and described by it until it can be pressed", async () => {
    const dialog = await open();
    compare.mockResolvedValue(BACK);
    let answer!: (o: typeof dryRun) => void;
    rollback.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await fireEvent.click(within(dialog).getByRole("button", { name: "Roll back to revision 5" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: TITLE })).toHaveTextContent("Checking with the cluster…"));
    const step = screen.getByRole("dialog", { name: TITLE });
    const status = within(within(step).getByRole("region", { name: "Dry run" })).getByRole("status");
    const button = rollBack(step);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(button.getAttribute("aria-describedby")).toBe(status.id);
    answer(dryRun);
    await waitFor(() => expect(status).toHaveTextContent("The cluster accepts this change."));
    // The same element: only its contents change.
    expect(within(within(step).getByRole("region", { name: "Dry run" })).getByRole("status")).toBe(status);
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("keeps Roll back off when the review's changes could not be read", async () => {
    const dialog = await open();
    compare.mockRejectedValueOnce("Revision 5 is no longer kept: Kubernetes deleted its ReplicaSet.");
    rollback.mockResolvedValueOnce(dryRun);
    await fireEvent.click(within(dialog).getByRole("button", { name: "Roll back to revision 5" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: TITLE })).toHaveTextContent("Revision 5 is no longer kept"));
    const step = screen.getByRole("dialog", { name: TITLE });
    expect(rollBack(step)).toHaveAttribute("aria-disabled", "true");
    await fireEvent.click(rollBack(step));
    await settle();
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it("rolls back, closes, says so, and puts the focus on the revision it became", async () => {
    const dialog = await review();
    rollback.mockResolvedValueOnce({ revision: 5, new_revision: 8, dry_run: false });
    const eight: DeploymentHistory = {
      ...SEVEN,
      revisions: [revision(8, { current: true, earlier_numbers: [5] }), ...SEVEN.revisions.filter((r) => r.revision !== 5).map((r) => ({ ...r, current: false }))],
    };
    history.mockResolvedValue(eight);
    await fireEvent.click(rollBack(dialog));
    await settle();
    expect(rollback).toHaveBeenLastCalledWith("/k", "default", "api", 5, 3, false, "prod-aks", null);
    expect(screen.queryByRole("dialog", { name: TITLE })).toBeNull();
    expect(toasts.items.map((t) => t.message)).toEqual(["api rolled back to revision 5 (now revision 8)"]);
    await waitFor(() => expect(row(8)).toHaveFocus());
  });

  it("shows the cluster's refusal of the dry run in its words, Roll back off", async () => {
    const dialog = await open();
    compare.mockResolvedValue(BACK);
    rollback.mockRejectedValueOnce({ kind: "failed", message: 'admission webhook "policy" denied the request: images must be signed' });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Roll back to revision 5" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: TITLE })).toHaveTextContent("images must be signed"));
    const step = screen.getByRole("dialog", { name: TITLE });
    expect(within(within(step).getByRole("region", { name: "Dry run" })).getByRole("status")).toHaveTextContent(
      "images must be signed",
    );
    expect(rollBack(step)).toHaveAttribute("aria-disabled", "true");
  });

  it("builds the review again when the deployment changed, says so beside the button, and takes the focus to the title", async () => {
    const dialog = await review();
    rollback.mockRejectedValueOnce(CHANGED).mockResolvedValueOnce(dryRun);
    history.mockResolvedValue({ ...SEVEN, resource_version: "815", generation: 4 });
    const button = rollBack(dialog);
    button.focus();
    await fireEvent.click(button);
    await waitFor(() => expect(rollback).toHaveBeenLastCalledWith("/k", "default", "api", 5, 4, true, "prod-aks", null));
    const step = screen.getByRole("dialog", { name: TITLE });
    const pinned = within(step).getByRole("region", { name: "Dry run" });
    await waitFor(() =>
      expect(pinned).toHaveTextContent("The deployment changed while you were reviewing. Check the changes again."),
    );
    await waitFor(() => expect(within(step).getByRole("heading", { name: TITLE })).toHaveFocus());
    expect(toasts.items).toEqual([]);
  });

  it("changed again: Try again builds the review once more", async () => {
    const dialog = await review();
    rollback.mockRejectedValueOnce(CHANGED).mockRejectedValueOnce(CHANGED).mockRejectedValueOnce(CHANGED);
    await fireEvent.click(rollBack(dialog));
    const step = screen.getByRole("dialog", { name: TITLE });
    const retry = await within(step).findByRole("button", { name: "Try again" });
    rollback.mockResolvedValueOnce(dryRun);
    await fireEvent.click(retry);
    await waitFor(() => expect(rollBack(step)).not.toHaveAttribute("aria-disabled"));
  });

  it("Back returns to the comparison", async () => {
    const dialog = await review();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    await settle();
    expect(screen.getByRole("dialog", { name: "Revision 5 · api" })).toBeInTheDocument();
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
