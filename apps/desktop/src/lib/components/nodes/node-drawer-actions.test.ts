import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/svelte";

// The node panel's footer (#664 §4): Cordon, or Uncordon on a cordoned node,
// pending while the write runs; the list and the panel follow once it is written.
vi.mock("#lib/tauri.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/tauri.ts")>();
  return {
    isNodeWriteNotAllowed: actual.isNodeWriteNotAllowed,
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
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { listNodes, setNodeSchedulable, type NodeInfo } from "#lib/tauri.ts";
import NodeDrawer from "./NodeDrawer.svelte";
import NodesView from "../views/NodesView.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { clusterSettings } from "#lib/stores/cluster-settings.svelte.ts";
import { nodeMaintenance } from "#lib/stores/nodeMaintenance.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";

const KC = "/home/u/.kube/config";

const node = (unschedulable: boolean): NodeInfo => ({
  name: "aks-pool1-1",
  status: "Ready",
  roles: ["agent"],
  version: "v1.30.4",
  creation_timestamp: null,
  unschedulable,
  taints: unschedulable ? [{ key: "node.kubernetes.io/unschedulable", value: null, effect: "NoSchedule" }] : [],
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
}

const footer = () => document.querySelector<HTMLElement>("footer")!;
const panel = () => screen.getByRole("dialog", { name: "aks-pool1-1" });

beforeEach(() => {
  vi.clearAllMocks();
  toasts.items = [];
  clusterSettings.reset();
  resources.clear();
  nodeMaintenance.reset();
  app.kubeconfigPath = KC;
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.namespaces = null;
  app.view = "nodes";
  app.selectedNode = null;
});

describe("NodeDrawer footer", () => {
  it("offers Cordon, a tonal action, on a schedulable node", () => {
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node(false), onClose: vi.fn() } });
    const cordon = within(footer()).getByRole("button", { name: "Cordon" });
    expect(cordon).toHaveAttribute("data-variant", "tonal");
    expect(within(footer()).queryByRole("button", { name: "Uncordon" })).toBeNull();
  });

  it("offers Uncordon on a cordoned node, NotReady or not", () => {
    const ready = render(NodeDrawer, { props: { name: "aks-pool1-1", info: node(true), onClose: vi.fn() } });
    expect(within(footer()).getByRole("button", { name: "Uncordon" })).toHaveAttribute("data-variant", "tonal");
    expect(within(footer()).queryByRole("button", { name: "Cordon" })).toBeNull();
    ready.unmount();
    render(NodeDrawer, {
      props: { name: "aks-pool1-1", info: { ...node(true), status: "NotReady" }, onClose: vi.fn() },
    });
    expect(within(footer()).getByRole("button", { name: "Uncordon" })).toBeInTheDocument();
  });

  it("has no actions for a node the inventory does not have yet: its state is not known", () => {
    render(NodeDrawer, { props: { name: "node-9", info: null, onClose: vi.fn() } });
    expect(document.querySelector("footer")).toBeNull();
  });

  it("is pending while the write runs, and ignores a second press", async () => {
    const request = deferred();
    vi.mocked(setNodeSchedulable).mockReturnValueOnce(request.promise);
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node(false), onClose: vi.fn() } });
    const cordon = within(footer()).getByRole("button", { name: "Cordon" });
    await fireEvent.click(cordon);
    expect(cordon).toHaveAttribute("aria-busy", "true");
    expect(cordon).toHaveAttribute("aria-disabled", "true");
    await fireEvent.click(cordon);
    expect(setNodeSchedulable).toHaveBeenCalledTimes(1);
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", false, "prod-aks", null);
    request.resolve();
    await vi.waitFor(() => expect(cordon).not.toHaveAttribute("aria-busy"));
  });

  it("Uncordon writes schedulable", async () => {
    render(NodeDrawer, { props: { name: "aks-pool1-1", info: node(true), onClose: vi.fn() } });
    await fireEvent.click(within(footer()).getByRole("button", { name: "Uncordon" }));
    expect(setNodeSchedulable).toHaveBeenCalledWith(KC, "aks-pool1-1", true, "prod-aks", null);
  });
});

describe("Nodes view: cordon then uncordon from the panel", () => {
  it("the toast says it, and the list and the panel follow the nodes read again", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([node(false)]);
    render(NodesView);
    await screen.findByRole("button", { name: /^aks-pool1-1\b/ });
    app.selectedNode = "aks-pool1-1";
    const cordon = await within(await screen.findByRole("dialog", { name: "aks-pool1-1" })).findByRole("button", {
      name: "Cordon",
    });

    vi.mocked(listNodes).mockResolvedValueOnce([node(true)]);
    await fireEvent.click(cordon);
    await vi.waitFor(() => expect(within(footer()).getByRole("button", { name: "Uncordon" })).toBeInTheDocument());
    expect(toasts.items.at(-1)).toMatchObject({ tone: "ok", message: "aks-pool1-1 cordoned: it takes no new pods." });
    expect(within(panel()).getByText("Ready · cordoned")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^aks-pool1-1\b/ })).toHaveTextContent("Ready, SchedulingDisabled");

    vi.mocked(listNodes).mockResolvedValueOnce([node(false)]);
    await fireEvent.click(within(footer()).getByRole("button", { name: "Uncordon" }));
    await vi.waitFor(() => expect(within(footer()).getByRole("button", { name: "Cordon" })).toBeInTheDocument());
    expect(toasts.items.at(-1)?.message).toBe("aks-pool1-1 uncordoned: it takes new pods again.");
    expect(within(panel()).queryByText("Ready · cordoned")).toBeNull();
    expect(setNodeSchedulable).toHaveBeenNthCalledWith(1, KC, "aks-pool1-1", false, "prod-aks", null);
    expect(setNodeSchedulable).toHaveBeenNthCalledWith(2, KC, "aks-pool1-1", true, "prod-aks", null);
  });

  it("stays pending across a close and a reopen of the panel, until the list shows the node cordoned", async () => {
    vi.mocked(listNodes).mockResolvedValueOnce([node(false)]);
    render(NodesView);
    await screen.findByRole("button", { name: /^aks-pool1-1\b/ });
    app.selectedNode = "aks-pool1-1";
    const cordon = await within(await screen.findByRole("dialog", { name: "aks-pool1-1" })).findByRole("button", {
      name: "Cordon",
    });

    // The write's own read of the nodes is overtaken by another one, which still shows it schedulable.
    let ours!: (list: NodeInfo[]) => void;
    vi.mocked(listNodes).mockReturnValueOnce(new Promise((res) => (ours = res)));
    await fireEvent.click(cordon);
    await vi.waitFor(() => expect(listNodes).toHaveBeenCalledTimes(2));
    vi.mocked(listNodes).mockResolvedValueOnce([node(false)]);
    await resources.loadKind("nodes");
    ours([node(true)]);
    await vi.waitFor(() => expect(toasts.items.at(-1)?.message).toBe("aks-pool1-1 cordoned: it takes no new pods."));

    await fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "aks-pool1-1" })).toBeNull());
    app.selectedNode = "aks-pool1-1";
    const again = await within(await screen.findByRole("dialog", { name: "aks-pool1-1" })).findByRole("button", {
      name: "Cordon",
    });
    expect(again).toHaveAttribute("aria-busy", "true");
    await fireEvent.click(again);
    expect(setNodeSchedulable).toHaveBeenCalledTimes(1);

    vi.mocked(listNodes).mockResolvedValueOnce([node(true)]);
    await resources.loadKind("nodes");
    const uncordon = await within(footer()).findByRole("button", { name: "Uncordon" });
    expect(uncordon).not.toHaveAttribute("aria-busy");
  });
});
