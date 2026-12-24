import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";

// The drain from the node panel (#664 §5): Drain… opens the review, the
// review gates Drain on the confirmation, the progress shows each pod, and
// the end offers what is left to do. Through NodeDrawer, which hosts it.
const handlers = new Map<string, (event: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  }),
}));

vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/tauri.ts")>();
  return {
    isNodeWriteNotAllowed: actual.isNodeWriteNotAllowed,
    drainPlan: vi.fn(),
    startDrain: vi.fn(async (_kc: string, id: string) => id),
    stopDrain: vi.fn(async () => undefined),
    listDrains: vi.fn(async () => []),
    setNodeSchedulable: vi.fn(async () => undefined),
    listNodes: vi.fn(async () => []),
    listPods: vi.fn(async () => ({ items: [], failed: [] })),
    listNamespaces: vi.fn(async () => []),
    listDeployments: vi.fn(async () => ({ items: [], failed: [] })),
    listEvents: vi.fn(async () => ({ items: [], failed: [] })),
    listPodMetrics: vi.fn(async () => ({ items: [], failed: [] })),
    clusterCapacity: vi.fn(async () => []),
    watchResources: vi.fn(),
    unwatchResources: vi.fn(),
  };
});

import { drainPlan, setNodeSchedulable, startDrain, stopDrain, type DrainPlan, type DrainPod, type DrainProgress, type NodeInfo } from "#lib/tauri.ts";
import DrainModal from "./DrainModal.svelte";
import NodeDrawer from "./NodeDrawer.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { setAccess } from "#lib/stores/access-mock.ts";
import { clusterSettings } from "#lib/stores/cluster-settings.svelte.ts";
import { drains } from "#lib/stores/drains.svelte.ts";
import { nodeMaintenance } from "#lib/stores/nodeMaintenance.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";

const KC = "/home/u/.kube/config";
const GiB = 1024 ** 3;

const node: NodeInfo = {
  name: "aks-pool1-1",
  status: "Ready",
  roles: ["agent"],
  version: "v1.30.4",
  creation_timestamp: null,
  unschedulable: false,
  taints: [],
};

const pod = (over: Partial<DrainPod>): DrainPod => ({
  namespace: "default",
  name: "p",
  uid: `uid-${over.name ?? "p"}`,
  group: "recreated",
  controller: { kind: "ReplicaSet", name: "rs" },
  empty_dir: [],
  requests: { cpu_millis: 100, memory_bytes: GiB },
  ...over,
});

const PLAN: DrainPlan = {
  node: "aks-pool1-1",
  cordoned: false,
  pods: [
    ...Array.from({ length: 7 }, (_, i) => pod({ name: `api-${i}` })),
    pod({ name: "web-0", controller: { kind: "StatefulSet", name: "web" }, empty_dir: ["cache"] }),
    pod({ namespace: "payments", name: "worker-5d8-qq1" }),
    pod({ name: "debug-shell", group: "deleted", controller: null }),
    pod({ name: "migrate-1", group: "finished", controller: { kind: "Job", name: "migrate" } }),
    pod({ namespace: "kube-system", name: "agent-x", group: "daemon_set", controller: { kind: "DaemonSet", name: "agent" } }),
    pod({ namespace: "kube-system", name: "kube-proxy-aks-pool1-1", group: "static", controller: { kind: "Node", name: "aks-pool1-1" } }),
  ],
  budgets: [
    {
      namespace: "payments",
      name: "worker-pdb",
      disruptions_allowed: 0,
      current_healthy: 2,
      desired_healthy: 2,
      expected_pods: 2,
      min_available: "2",
      max_unavailable: null,
      pods: ["worker-5d8-qq1"],
    },
  ],
  room: {
    requested: { cpu_millis: 3200, memory_bytes: 6.5 * GiB },
    free: { cpu_millis: 7900, memory_bytes: 21 * GiB },
    other_nodes: 4,
    short: { cpu_millis: 0, memory_bytes: 0 },
  },
  pool: { provider: "AKS", name: "pool1" },
  missing: [],
};

const footer = () => document.querySelector<HTMLElement>("footer")!;
const drainDialog = () => screen.getAllByRole("dialog").find((d) => d.getAttribute("aria-modal") === "true")!;
const heading = () => within(drainDialog()).getByRole("heading", { level: 2 });
const drainButton = () => within(drainDialog()).getByRole("button", { name: "Drain" });
const status = () => within(drainDialog()).getByTestId("drain-status");
/** The modal's own footer: its header has a Close (×) too. */
const actionsOf = () => within(drainDialog().querySelector<HTMLElement>("footer")!);

function emit(p: DrainProgress) {
  const id = vi.mocked(startDrain).mock.calls.at(-1)?.[1];
  handlers.get(`drain-progress:${id}`)?.({ payload: p });
}

async function openReview(plan: DrainPlan = PLAN) {
  vi.mocked(drainPlan).mockResolvedValueOnce(plan);
  render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
  await fireEvent.click(within(footer()).getByRole("button", { name: "Drain…" }));
  await vi.waitFor(() => expect(within(drainDialog()).getByText("What happens")).toBeInTheDocument());
}

async function started() {
  await openReview();
  await fireEvent.click(within(drainDialog()).getByRole("checkbox"));
  await fireEvent.click(drainButton());
  await vi.waitFor(() => expect(startDrain).toHaveBeenCalled());
}

const running = (states: [string, DrainProgress["pods"][number]["state"], Partial<DrainProgress["pods"][number]>?][], end: DrainProgress["end"] = null): DrainProgress => ({
  node: "aks-pool1-1",
  cordon: { state: "done" },
  pods: states.map(([name, state, extra]) => ({ namespace: name === "worker-5d8-qq1" ? "payments" : "default", name, state, ...extra })),
  arrived: [],
  end,
});

beforeEach(() => {
  drains.reset();
  vi.clearAllMocks();
  handlers.clear();
  toasts.items = [];
  clusterSettings.reset();
  resources.clear();
  nodeMaintenance.reset();
  app.kubeconfigPath = KC;
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.namespaces = null;
  app.view = "nodes";
});

describe("Drain… in the node panel", () => {
  it("is the panel's primary action, after Cordon", () => {
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    const buttons = within(footer()).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(buttons.slice(-2)).toEqual(["Cordon", "Drain…"]);
    expect(within(footer()).getByRole("button", { name: "Drain…" })).toHaveAttribute("data-variant", "primary");
  });

  it("carries the lock reason on a read-only cluster and opens nothing", async () => {
    setAccess("prod-aks", "read_only");
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    const drain = within(footer()).getByRole("button", { name: "Drain…" });
    expect(drain).toHaveAttribute("aria-disabled", "true");
    expect(drain).toHaveAccessibleDescription("prod-aks is read-only");
    await fireEvent.click(drain);
    expect(drainPlan).not.toHaveBeenCalled();
  });

  it("a drain on another cluster of the name says so, and what this one allows is not said of it (#808)", async () => {
    const { listDrains } = await import("#lib/tauri.ts");
    vi.mocked(listDrains).mockResolvedValue([
      { id: "d9", kubeconfig_path: KC, context: "prod-aks", expected: { cluster_server: "https://old:443", source: KC, cluster_source: KC, user_source: KC }, node: "aks-pool1-1", progress: running([["api-0", "evicting"]]) },
    ]);
    setAccess("prod-aks", "read_only");
    await drains.reattach();
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    expect(screen.queryByTestId("drain-line")).toBeNull();
    // The page holds it: no node on screen is the one it drains.
    toasts.items[0].action?.run();
    expect(drains.apart).toBe(true);
    expect(drains.isShown("aks-pool1-1")).toBe(false);
    render(DrainModal);
    await vi.waitFor(() => expect(heading()).toHaveTextContent("Draining aks-pool1-1"));
    expect(within(drainDialog()).getByTestId("drain-context")).toHaveTextContent(/^The previous server of prod-aks · cordoned/);
    expect(within(drainDialog()).getByTestId("drain-status")).toHaveTextContent("Closing this keeps the drain running: a message tells its end.");
    handlers.get("drain-progress:d9")?.({ payload: { ...running([["api-0", "gone"]]), end: "stopped" } });
    // Uncordon and Retry would go to the cluster the context means now.
    const status = within(drainDialog()).getByTestId("drain-status");
    await vi.waitFor(() => expect(status).toHaveTextContent(/stays cordoned\.\s*Uncordon it from a context that means that server\./));
    expect(within(drainDialog()).queryByRole("button", { name: /^(Uncordon|Retry)/ })).toBeNull();
    expect(within(drainDialog()).getAllByRole("button", { name: "Close" }).length).toBeGreaterThan(0);
    expect(within(drainDialog()).queryByTestId("read-only-notice")).toBeNull();
  });
});

describe("the review", () => {
  it("is titled with the node, names the cluster and the counts, and wraps a long title", async () => {
    await openReview();
    expect(heading()).toHaveTextContent("Drain aks-pool1-1");
    expect(heading()).not.toHaveClass("truncate");
    expect(within(drainDialog()).getByTestId("drain-context")).toHaveTextContent(
      "prod-aks · 13 pods on this node, in 3 namespaces",
    );
    expect(drainPlan).toHaveBeenCalledWith(KC, "aks-pool1-1", "prod-aks");
  });

  it("shows every group, five rows of an evicted one with Show all, and the ones left in place on request", async () => {
    await openReview();
    const group = (g: string) => drainDialog().querySelector<HTMLElement>(`[data-group='${g}']`)!;
    expect(within(group("recreated")).getByRole("heading")).toHaveTextContent(/^Evicted, and recreated by their controller\s*9\s*9 pods$/);
    expect(within(group("recreated")).getAllByRole("listitem")).toHaveLength(5);
    expect(group("recreated")).toHaveTextContent("… 4 more");
    await fireEvent.click(within(group("recreated")).getByRole("button", { name: /^Show all/ }));
    expect(within(group("recreated")).getAllByRole("listitem")).toHaveLength(9);
    expect(within(group("deleted")).getByText("debug-shell")).toBeInTheDocument();
    expect(within(group("finished")).getByText("Job migrate")).toBeInTheDocument();
    // Left in place: the count, the rows on request.
    expect(within(group("daemon_set")).queryAllByRole("listitem")).toHaveLength(0);
    expect(within(group("static")).getByRole("heading")).toHaveTextContent(/^Left in place: static pods managed by the kubelet\s*1\s*1 pod$/);
    await fireEvent.click(within(group("daemon_set")).getByRole("button", { name: /^Show Left in place/ }));
    expect(within(group("daemon_set")).getByText("agent-x")).toBeInTheDocument();
  });

  it("marks a pod that loses emptyDir data with a shape and its volumes", async () => {
    await openReview();
    const mark = within(drainDialog()).getByTestId("empty-dir");
    expect(mark).toHaveTextContent("emptyDir: cache");
    expect(mark.querySelector("[data-glyph='warn']")).not.toBeNull();
  });

  it("says what each budget allows, who waits, the room by requests, and what happens", async () => {
    await openReview();
    const d = drainDialog();
    expect(d.querySelector("[data-budget='worker-pdb']")).toHaveTextContent(
      "worker-pdb allows 0 disruptions now (2 of 2 healthy, min 2)",
    );
    expect(d.querySelector("[data-budget='worker-pdb']")).toHaveTextContent(
      "evictions of worker-5d8-qq1 will wait until another pod is ready, for up to 10 minutes",
    );
    expect(within(d).getByText(/the 4 other schedulable nodes have 7.9 CPU and 21 GiB free, by requests\.$/)).toBeInTheDocument();
    const happens = within(d).getByRole("list", { name: "What happens" });
    expect(within(happens).getAllByRole("listitem").map((li) => li.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "• aks-pool1-1 is cordoned first: it takes no new pods.",
      "• 11 pods are evicted, one request each, respecting their disruption budgets. A refused eviction is retried every 5 s, for up to 10 minutes.",
      "• 1 pod is deleted for good and 1 pod loses its emptyDir data.",
      "• This node belongs to the AKS node pool pool1: the cluster autoscaler may remove it once it is empty.",
    ]);
  });

  it("names a part it could not read as not checked; the drain stays possible", async () => {
    await openReview({ ...PLAN, budgets: [], room: null, missing: [
      { part: "budgets", reason: "not allowed to list PodDisruptionBudgets in payments" },
      { part: "room", reason: "not allowed to list nodes" },
    ] });
    expect(within(drainDialog()).getByText("Disruption budgets: not checked (not allowed to list PodDisruptionBudgets in payments)")).toBeInTheDocument();
    expect(within(drainDialog()).getByText("Room on the other nodes: not checked (not allowed to list nodes)")).toBeInTheDocument();
  });

  it("keeps Drain off, focusable and described, until the box naming the losses is ticked", async () => {
    await openReview();
    const box = within(drainDialog()).getByRole("checkbox", {
      name: "I understand that 1 pod is deleted for good and 1 pod loses emptyDir data.",
    });
    expect(drainButton()).toHaveAttribute("aria-disabled", "true");
    expect(drainButton()).not.toBeDisabled();
    // The status beside it: the warnings of the review, then why it is off.
    expect(drainButton()).toHaveAccessibleDescription(
      "1 budget holds pods back (details below) Tick the box above to drain: it names what is lost.",
    );
    await fireEvent.click(drainButton());
    expect(startDrain).not.toHaveBeenCalled();
    await fireEvent.click(box);
    expect(drainButton()).not.toHaveAttribute("aria-disabled");
  });

  it("needs no box when nothing is lost", async () => {
    await openReview({ ...PLAN, pods: [pod({ name: "api" })], budgets: [] });
    expect(within(drainDialog()).queryByRole("checkbox")).toBeNull();
    expect(drainButton()).not.toHaveAttribute("aria-disabled");
  });

  it("keeps Drain off while the plan is read and when it could not be read", async () => {
    let fail!: (e: unknown) => void;
    vi.mocked(drainPlan).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    await fireEvent.click(within(footer()).getByRole("button", { name: "Drain…" }));
    expect(drainButton()).toHaveAttribute("aria-disabled", "true");
    expect(drainButton()).toHaveAccessibleDescription("Reading the pods on aks-pool1-1…");
    const sentence = "You are not allowed to list pods in every namespace on prod-aks, so the drain cannot show what it would evict.";
    fail({ kind: "not_allowed", message: sentence });
    await vi.waitFor(() => expect(status()).toHaveTextContent(sentence));
    expect(drainButton()).toHaveAttribute("aria-disabled", "true");
    expect(drainButton()).toHaveAccessibleDescription(sentence);
    expect(within(drainDialog()).getByText("There is no review, so there is no drain.")).toBeInTheDocument();
  });

  it("puts the focus on the title when it opens and keeps it in the dialog when the plan loads", async () => {
    await openReview();
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("gives the focus back to the title when Try again goes away under it", async () => {
    vi.mocked(drainPlan).mockRejectedValueOnce("etcd is down");
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    await fireEvent.click(within(footer()).getByRole("button", { name: "Drain…" }));
    const again = await within(drainDialog()).findByRole("button", { name: "Try again" });
    again.focus();
    vi.mocked(drainPlan).mockResolvedValueOnce(PLAN);
    await fireEvent.click(again);
    await vi.waitFor(() => expect(within(drainDialog()).getByText("What happens")).toBeInTheDocument());
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("a cluster switch closes the review and forgets it, whichever cluster is active when the panel goes", async () => {
    const late = Promise.withResolvers<DrainPlan>();
    vi.mocked(drainPlan).mockReturnValueOnce(late.promise);
    const panel = render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    await fireEvent.click(within(footer()).getByRole("button", { name: "Drain…" }));
    // The switch sets the new context before the panel goes.
    app.activeCluster = "dev-aks";
    panel.unmount();
    expect(drains.current).toBeNull();
    late.resolve(PLAN);
    await late.promise;
    app.activeCluster = "prod-aks";
    expect(drains.entry("aks-pool1-1")).toBeNull();
  });

  it("a cluster switch hides a drain that runs, and it goes on", async () => {
    await started();
    app.activeCluster = "dev-aks";
    cleanup();
    expect(drains.current).toBeNull();
    expect(drains.entry("aks-pool1-1", { kubeconfig: KC, cluster: "prod-aks", expected: null })?.id).not.toBeNull();
  });

  it("closing gives the focus back to Drain…, and forgets the review", async () => {
    await openReview();
    await fireEvent.click(within(drainDialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.getAllByRole("dialog").filter((d) => d.getAttribute("aria-modal") === "true")).toHaveLength(0);
    await vi.waitFor(() => expect(document.activeElement).toBe(within(footer()).getByRole("button", { name: "Drain…" })));
    expect(drains.entry("aks-pool1-1")).toBeNull();
  });
});

describe("the progress", () => {
  it("shows each pod's state in words with a shape, the count and the cordon, and focuses the title", async () => {
    await started();
    emit(
      running([
        ["api-0", "gone"],
        ["worker-5d8-qq1", "waiting_for_budget", { refusals: 2, seconds_left: 590, message: "m" }],
        ["web-0", "terminating"],
        ["api-1", "refused", { message: 'admission webhook "deny-evict" denied the request' }],
        ["api-2", "waiting"],
      ]),
    );
    await vi.waitFor(() => expect(heading()).toHaveTextContent("Draining aks-pool1-1"));
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(within(drainDialog()).getByTestId("drain-context")).toHaveTextContent(
      /^prod-aks · cordoned · 1 of 5 evicted · 1 refused · 1 held by a budget · \d+ s$/,
    );
    const state = (name: string) => drainDialog().querySelector<HTMLElement>(`[data-pod='${name}'] [data-pod-state]`)!;
    expect(state("api-0")).toHaveTextContent("gone");
    expect(state("api-0").querySelector("[data-glyph='ok']")).not.toBeNull();
    expect(state("worker-5d8-qq1")).toHaveTextContent("waiting: worker-pdb allows 0 (retry 2, 9 min left)");
    expect(state("worker-5d8-qq1").querySelector("[data-glyph='warn']")).not.toBeNull();
    expect(state("web-0")).toHaveTextContent("terminating");
    expect(state("web-0").querySelector("[data-glyph='busy']")).not.toBeNull();
    expect(state("api-1")).toHaveTextContent('refused: admission webhook "deny-evict" denied the request');
    expect(state("api-1").querySelector("[data-glyph='err']")).not.toBeNull();
    expect(state("api-2").querySelector("[data-glyph='unknown']")).not.toBeNull();
  });

  it("Stop asks for no confirmation and keeps the focus while it stops", async () => {
    await started();
    emit(running([["api-0", "evicting"]]));
    const stop = await within(drainDialog()).findByRole("button", { name: "Stop" });
    stop.focus();
    await fireEvent.click(stop);
    expect(stopDrain).toHaveBeenCalledTimes(1);
    expect(stop).toHaveAttribute("aria-busy", "true");
    expect(status()).toHaveTextContent("Stopping: no new eviction is asked.");
    expect(document.activeElement).toBe(stop);
  });

  it("Close hides it; the drain goes on, and the panel's line shows it again", async () => {
    await started();
    emit(running([["api-0", "gone"], ["api-1", "evicting"]]));
    await vi.waitFor(() =>
      expect(status()).toHaveTextContent("Closing this keeps the drain running: the node's panel shows its progress."),
    );
    await fireEvent.click(await actionsOf().findByRole("button", { name: "Close" }));
    const line = await screen.findByTestId("drain-line");
    expect(line).toHaveTextContent("Draining: 1 of 2 evicted");
    expect(line.querySelector("[data-glyph='busy']")).not.toBeNull();
    emit(running([["api-0", "gone"], ["api-1", "gone"]]));
    await vi.waitFor(() => expect(line).toHaveTextContent("Draining: 2 of 2 evicted"));
    await fireEvent.click(within(line).getByRole("button", { name: "Show the drain of aks-pool1-1" }));
    expect(heading()).toHaveTextContent("Draining aks-pool1-1");
    expect(drainPlan).toHaveBeenCalledTimes(1);
  });
});

describe("the end", () => {
  it("drained: the sentence, Uncordon and Close, and the focus on the title", async () => {
    await started();
    emit(running([["api-0", "gone"]], "drained"));
    await vi.waitFor(() => expect(heading()).toHaveTextContent("aks-pool1-1 drained"));
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(status()).toHaveTextContent(
      "aks-pool1-1 is drained: 1 pod evicted, 2 left in place (DaemonSet and static pods). It stays cordoned.",
    );
    const actions = actionsOf()
      .getAllByRole("button")
      .map((b) => b.textContent?.trim());
    expect(actions).toEqual(["Uncordon", "Close"]);
  });

  it("the end takes the focus to the title, even from a part that stays (the scrolling body)", async () => {
    await started();
    emit(running([["api-0", "evicting"]]));
    const body = await within(drainDialog()).findByRole("region", { name: "The pods" });
    body.focus();
    expect(document.activeElement).toBe(body);
    emit(running([["api-0", "gone"]], "drained"));
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("not finished: what is still there and why, Retry, Uncordon and Close", async () => {
    await started();
    emit(
      running(
        [
          ["api-0", "gone"],
          ["worker-5d8-qq1", "waiting_for_budget", { refusals: 120, seconds_left: 0, message: "m" }],
          ["web-0", "terminating"],
        ],
        "timed_out",
      ),
    );
    await vi.waitFor(() => expect(heading()).toHaveTextContent("Drain of aks-pool1-1 not finished"));
    expect(status()).toHaveTextContent(
      "2 pods are still on aks-pool1-1: the drain timed out after 10 minutes. The node stays cordoned.",
    );
    const left = within(drainDialog()).getByRole("list", { name: "Still on aks-pool1-1" });
    expect(within(left).getAllByRole("listitem").map((li) => li.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "payments worker-5d8-qq1 held back: worker-pdb allows 0",
      "default web-0 still terminating",
    ]);
    const actions = actionsOf()
      .getAllByRole("button")
      .map((b) => b.textContent?.trim());
    expect(actions).toEqual(["Retry", "Uncordon", "Close"]);
  });

  it("Retry is a new review of what is still there", async () => {
    await started();
    emit(running([["web-0", "terminating"]], "stopped"));
    vi.mocked(drainPlan).mockResolvedValueOnce({ ...PLAN, cordoned: true, pods: [pod({ name: "web-0" })] });
    await fireEvent.click(await within(drainDialog()).findByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(heading()).toHaveTextContent("Drain aks-pool1-1"));
    await vi.waitFor(() => expect(within(drainDialog()).getByText("What happens")).toBeInTheDocument());
    expect(drainPlan).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("Uncordon writes on the drain's cluster and closes", async () => {
    await started();
    emit(running([["api-0", "gone"]], "drained"));
    await fireEvent.click(await within(drainDialog()).findByRole("button", { name: "Uncordon" }));
    await vi.waitFor(() => expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", true, "prod-aks", null));
    await vi.waitFor(() => expect(drains.current).toBeNull());
  });

  it("a refused cordon: nothing evicted, no Uncordon", async () => {
    await started();
    emit({ node: "aks-pool1-1", cordon: { state: "not_allowed" }, pods: [{ namespace: "default", name: "api-0", state: "waiting" }], arrived: [], end: "refused" });
    await vi.waitFor(() =>
      expect(status()).toHaveTextContent(
        "aks-pool1-1 was not cordoned: You are not allowed to change nodes on prod-aks. Nothing was evicted.",
      ),
    );
    expect(within(drainDialog()).queryByRole("button", { name: "Uncordon" })).toBeNull();
  });

  it("Uncordon carries the lock reason on a read-only cluster; Close does not", async () => {
    await started();
    setAccess("prod-aks", "read_only");
    emit(running([["api-0", "gone"]], "drained"));
    const uncordon = await within(drainDialog()).findByRole("button", { name: "Uncordon" });
    expect(uncordon).toHaveAttribute("aria-disabled", "true");
    expect(actionsOf().getByRole("button", { name: "Close" })).not.toHaveAttribute("aria-disabled");
  });
});

describe("a cluster that becomes read-only (#662)", () => {
  it("ends the drain with the reason, what was done, and the way to unlock it again", async () => {
    await started();
    setAccess("prod-aks", "read_only");
    emit(running([["api-0", "gone"], ["api-1", "terminating"], ["api-2", "waiting"]], "read_only"));
    await vi.waitFor(() =>
      expect(status()).toHaveTextContent(
        "The drain stopped because prod-aks became read-only: 1 of 3 pods is gone, 1 more is still terminating. aks-pool1-1 is still cordoned.",
      ),
    );
    expect(status().querySelector("[data-glyph='warn']")).not.toBeNull();
    expect(within(drainDialog()).getByTestId("read-only-notice")).toHaveTextContent("prod-aks is read-only");
    const left = within(drainDialog()).getByRole("list", { name: "Still on aks-pool1-1" });
    expect(left).toHaveTextContent("api-2");
    expect(actionsOf().getByRole("button", { name: "Uncordon" })).toHaveAttribute("aria-disabled", "true");
    expect(actionsOf().getByRole("button", { name: "Retry" })).not.toHaveAttribute("aria-disabled");
  });

  it("offers no Uncordon when it became read-only before the cordon", async () => {
    await started();
    emit({ ...running([["api-0", "waiting"]], "read_only"), cordon: { state: "pending" } });
    await vi.waitFor(() => expect(status()).toHaveTextContent("nothing was evicted, and aks-pool1-1 was not cordoned."));
    expect(actionsOf().queryByRole("button", { name: "Uncordon" })).toBeNull();
  });

  it("warns in the review when the unlock left is shorter than the drain may take, and lets it start", async () => {
    setAccess("prod-aks", "timed", 5);
    await openReview();
    const warning = within(drainDialog()).getByTestId("drain-unlock");
    expect(warning).toHaveTextContent(/^prod-aks is writable for 5 min more, and a drain can take up to 10 minutes\./);
    expect(warning.querySelector("[data-glyph='warn']")).not.toBeNull();
    expect(status()).toHaveTextContent("the unlock may end before the drain · 1 budget holds pods back (details below)");
    await fireEvent.click(within(drainDialog()).getByRole("checkbox"));
    expect(drainButton()).not.toHaveAttribute("aria-disabled");
    await fireEvent.click(drainButton());
    await vi.waitFor(() => expect(startDrain).toHaveBeenCalled());
  });

  it("does not warn with an unlock long enough, nor on a cluster writable for good", async () => {
    setAccess("prod-aks", "timed", 15);
    await openReview();
    expect(within(drainDialog()).queryByTestId("drain-unlock")).toBeNull();
    expect(status()).not.toHaveTextContent("unlock");
    setAccess("prod-aks", "writable");
    await vi.waitFor(() => expect(within(drainDialog()).queryByTestId("drain-unlock")).toBeNull());
  });
});

describe("the review's fixes", () => {
  it("marks a pod deleted for good as not recreated, with a shape", async () => {
    await openReview();
    const row = drainDialog().querySelector<HTMLElement>("[data-group='deleted'] li")!;
    const mark = within(row).getByTestId("not-recreated");
    expect(mark).toHaveTextContent("not recreated");
    expect(mark.querySelector("[data-glyph='warn']")).not.toBeNull();
  });

  it("names each group's count in words, singular or plural", async () => {
    await openReview();
    const d = drainDialog();
    expect(within(d).getByRole("heading", { level: 3, name: "Deleted for good: no controller recreates them 1 pod" })).toBeInTheDocument();
    expect(within(d).getByRole("heading", { level: 3, name: "Evicted, and recreated by their controller 9 pods" })).toBeInTheDocument();
    expect(d.querySelector("h3 [aria-label]")).toBeNull();
  });

  it("brings Show fewer back into view", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    await openReview();
    const group = drainDialog().querySelector<HTMLElement>("[data-group='recreated']")!;
    await fireEvent.click(within(group).getByRole("button", { name: /^Show all/ }));
    const fewer = within(group).getByRole("button", { name: /^Show fewer/ });
    await fireEvent.click(fewer);
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith({ block: "nearest" }));
    expect(scrolled.mock.contexts.at(-1)).toBe(within(group).getByRole("button", { name: /^Show all/ }));
  });

  it("sums up the warnings beside Drain, so nothing important is below the fold", async () => {
    await openReview({ ...PLAN, room: { ...PLAN.room!, free: { cpu_millis: 1800, memory_bytes: 21 * GiB }, short: { cpu_millis: 1400, memory_bytes: 0 } } });
    expect(status()).toHaveTextContent("1 budget holds pods back · short by 1.4 CPU (details below)");
    expect(status().querySelector("[data-glyph='warn']")).not.toBeNull();
  });

  it("shows the pod names of a budget's wait in the data face", async () => {
    await openReview();
    const budget = drainDialog().querySelector<HTMLElement>("[data-budget='worker-pdb']")!;
    const name = within(budget).getAllByText("worker-5d8-qq1").find((el) => el.classList.contains("type-data-sm"));
    expect(name).toBeDefined();
    expect(budget.textContent).not.toContain("`");
  });

  it("keeps Drain, in the panel and in the review, off while a cordon of the node is being written", async () => {
    await openReview({ ...PLAN, pods: [pod({ name: "api" })], budgets: [] });
    expect(drainButton()).not.toHaveAttribute("aria-disabled");
    nodeMaintenance.pending = { [JSON.stringify(["prod-aks", "", "aks-pool1-1"])]: { schedulable: true, written: false } };
    await vi.waitFor(() => expect(drainButton()).toHaveAttribute("aria-disabled", "true"));
    expect(drainButton()).toHaveAccessibleDescription("Waiting for the uncordon of aks-pool1-1 to be written.");
    await fireEvent.click(drainButton());
    expect(startDrain).not.toHaveBeenCalled();
    await fireEvent.click(within(drainDialog()).getByRole("button", { name: "Cancel" }));
    const panelDrain = within(footer()).getByRole("button", { name: "Drain…" });
    expect(panelDrain).toHaveAttribute("aria-disabled", "true");
  });

  it("names the pods that arrived after the review, while it runs and at its end", async () => {
    await started();
    emit({ ...running([["api-0", "evicting"]]), arrived: [{ namespace: "default", name: "late-1" }] });
    const arrived = await within(drainDialog()).findByRole("list", { name: "Arrived after the review" });
    expect(arrived).toHaveTextContent("late-1");
    expect(arrived).toHaveTextContent("still on the node (arrived after the review)");
    emit({ ...running([["api-0", "gone"]], "arrived"), arrived: [{ namespace: "default", name: "late-1" }] });
    const left = await within(drainDialog()).findByRole("list", { name: "Still on aks-pool1-1" });
    expect(left).toHaveTextContent("late-1");
    expect(status()).toHaveTextContent(
      "1 pod is still on aks-pool1-1: it arrived after the review and was not evicted. The node stays cordoned.",
    );
  });

  it("Cordon or Uncordon from the panel forgets an ended drain: its line goes", async () => {
    await started();
    await fireEvent.click(actionsOf().getByRole("button", { name: "Close" }));
    app.activeCluster = "dev-aks";
    emit(running([["api-0", "gone"]], "drained"));
    app.activeCluster = "prod-aks";
    // Toasted while not on screen: the line is gone, and Drain… reviews again.
    expect(screen.queryByTestId("drain-line")).toBeNull();
    expect(drains.entry("aks-pool1-1")).not.toBeNull();
    await fireEvent.click(within(footer()).getByRole("button", { name: "Cordon" }));
    await vi.waitFor(() => expect(setNodeSchedulable).toHaveBeenCalled());
    await vi.waitFor(() => expect(drains.entry("aks-pool1-1")).toBeNull());
  });

  it("a drain found again after a reload shows its progress without a review", async () => {
    const { listDrains } = await import("#lib/tauri.ts");
    vi.mocked(listDrains).mockResolvedValue([
      { id: "d9", kubeconfig_path: KC, context: "prod-aks", expected: { cluster_server: "https://prod:443", source: KC, cluster_source: KC, user_source: KC }, node: "aks-pool1-1", progress: running([["api-0", "evicting"]]) },
    ]);
    app.contextsRead([
      { name: "prod-aks", namespace: "default", is_active: true, cluster_server: "https://prod:443", source: KC, cluster_source: KC, user_source: KC },
    ]);
    await drains.reattach();
    app.contextsRead([]);
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node, onClose: vi.fn() } });
    const line = await screen.findByTestId("drain-line");
    await fireEvent.click(within(line).getByRole("button", { name: "Show the drain of aks-pool1-1" }));
    expect(heading()).toHaveTextContent("Draining aks-pool1-1");
    expect(within(drainDialog()).getByTestId("drain-context")).toHaveTextContent(/^prod-aks · cordoned · 0 of 1 evicted$/);
    expect(drainPlan).not.toHaveBeenCalled();
  });
});
