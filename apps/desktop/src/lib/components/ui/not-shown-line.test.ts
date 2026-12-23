import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";

// The namespaces a list lacks, as the user sees them (#704 §8): through the
// store and the views, as the app gets them.

vi.mock("#lib/tauri.ts", () => {
  const empty = () => vi.fn(async () => ({ items: [], failed: [] }));
  return {
    listPods: empty(),
    listDeployments: empty(),
    listEvents: empty(),
    listServices: empty(),
    listIngresses: empty(),
    listConfigMaps: empty(),
    listSecrets: empty(),
    listHelmReleases: empty(),
    listPodMetrics: empty(),
    listNamespaces: vi.fn(),
    listNodes: vi.fn(async () => []),
    clusterCapacity: vi.fn(async () => []),
    listResourceTable: vi.fn(),
    discoverResourceKinds: vi.fn(async () => []),
  };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import DeploymentsView from "#lib/components/views/DeploymentsView.svelte";
import EventsView from "#lib/components/views/EventsView.svelte";
import GenericKindView from "#lib/components/views/GenericKindView.svelte";
import OverviewView from "#lib/components/views/OverviewView.svelte";
import PodsView from "#lib/components/views/PodsView.svelte";
import ServicesView from "#lib/components/views/ServicesView.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { scoped } from "#lib/stores/scoped-mock.ts";
import {
  listDeployments,
  listEvents,
  listNamespaces,
  listPods,
  listResourceTable,
  listServices,
  type DeploymentInfo,
  type NamespaceFailure,
  type PodInfo,
} from "#lib/tauri.ts";

const NAMES = Array.from({ length: 80 }, (_, i) => `team-${i}`);
const refused = (namespace: string): NamespaceFailure => ({ namespace, message: "deployments.apps is forbidden", forbidden: true });
const failed = (namespace: string, message = "connection reset"): NamespaceFailure => ({ namespace, message, forbidden: false });
const deployment = (name: string, namespace: string) =>
  ({ name, namespace, replicas: 1, ready_replicas: 1, images: [], selector: {}, strategy: null, conditions: [], creation_timestamp: null }) as unknown as DeploymentInfo;
const pod = (name: string, namespace: string) =>
  ({ name, namespace, phase: "Running", ready: true, restarts: 0, ready_containers: 1, total_containers: 1, node: null, pod_ip: null, qos_class: null, containers: [], labels: {}, creation_timestamp: null }) as PodInfo;

/** Deployments of all namespaces refused cluster-wide, then answered namespace by namespace. */
function perNamespace(items: DeploymentInfo[], missing: NamespaceFailure[]) {
  vi.mocked(listDeployments).mockImplementation(async (_kc, ns) => {
    if (ns === null) throw new Error("deployments.apps is forbidden");
    return scoped(items, missing);
  });
}

const line = () => screen.queryByTestId("not-shown");
const words = () => line()?.textContent?.replace(/\s+/g, " ").trim();

beforeEach(() => {
  resources.clear();
  app.kubeconfigPath = "/k";
  app.activeCluster = "prod";
  app.namespaces = null;
  app.view = "deployments";
  app.selectedDeployment = null;
  app.selectedPod = null;
  app.deploymentFilter = "";
  for (const list of [listPods, listDeployments, listEvents, listServices]) {
    (vi.mocked(list) as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue(scoped([]));
  }
  vi.mocked(listNamespaces).mockResolvedValue(NAMES.map((name) => ({ name, phase: "Active" })));
});

describe("Deployments of all namespaces, some of them refused", () => {
  it("lists the others and says which are not shown, above the column headers, with no Retry", async () => {
    perNamespace([deployment("web", "team-0")], [refused("team-1"), refused("team-2")]);
    await resources.load();
    render(DeploymentsView);
    expect(await screen.findByText("web")).toBeInTheDocument();
    expect(words()).toBe("Not shown: deployments in team-1 and team-2. You are not allowed to list them.");
    expect(line()!.compareDocumentPosition(screen.getByTestId("list-scroller"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // Not by colour alone.
    expect(line()!.querySelector('[data-glyph="warn"]')).not.toBeNull();
    expect(within(line()!).queryByRole("button")).toBeNull();
    expect(screen.getByTestId("list-count")).toHaveTextContent("1");
  });

  it("names three of many; the count opens them all, and they stay open over a reload", async () => {
    perNamespace([deployment("web", "team-0")], NAMES.slice(3).map(refused));
    await resources.load();
    render(DeploymentsView);
    expect(words()).toMatch(/^Not shown: deployments in team-3, team-4, team-5 and 74 more/);
    const more = within(line()!).getByRole("button", { name: "74 more namespaces" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("team-79")).toBeNull();

    await fireEvent.click(more);
    const all = screen.getByRole("region", { name: "Namespaces left out" });
    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(more).toHaveAttribute("aria-controls", all.id);
    expect(within(all).getAllByRole("listitem")).toHaveLength(77);
    // It scrolls: the keyboard must get in.
    expect(all).toHaveAttribute("tabindex", "0");

    await resources.load();
    expect(screen.getByRole("region", { name: "Namespaces left out" })).toBe(all);
    await fireEvent.click(more);
    expect(screen.queryByRole("region", { name: "Namespaces left out" })).toBeNull();
  });

  it("another failure gives its reason and a Retry that asks again; once it clears the line goes", async () => {
    perNamespace([deployment("web", "team-0")], [refused("team-1"), failed("team-2")]);
    await resources.load();
    render(DeploymentsView);
    expect(words()).toContain("Not shown: deployments in team-2: connection reset.");
    perNamespace([deployment("web", "team-0")], []);
    await fireEvent.click(within(line()!).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(line()).toBeNull());
    expect(screen.getByText("web")).toBeInTheDocument();
  });

  it("nothing in the ones that answered: the line is there, and the empty words are only about them", async () => {
    perNamespace([], [refused("team-1")]);
    await resources.load();
    render(DeploymentsView);
    expect(screen.getByRole("heading", { level: 2, name: "No deployments in the other namespaces" })).toBeInTheDocument();
    expect(screen.queryByText(/in any namespace/)).toBeNull();
    expect(words()).toContain("team-1");
  });

  it("refused by all: today's refusal, and no line", async () => {
    perNamespace([], NAMES.map(refused));
    await resources.load();
    render(DeploymentsView);
    expect(screen.getByText("You are not allowed to list deployments in any namespace.")).toBeInTheDocument();
    expect(line()).toBeNull();
  });

  it("a namespace that did not answer this time does not close the panel of its deployment", async () => {
    const open = deployment("api", "team-2");
    perNamespace([open], []);
    await resources.load();
    app.selectedDeployment = open;
    render(DeploymentsView);
    perNamespace([], [failed("team-2")]);
    await resources.load();
    await new Promise((r) => setTimeout(r));
    expect(app.selectedDeployment?.name).toBe("api");
    // One that answered without it: gone.
    perNamespace([], []);
    await resources.load();
    await waitFor(() => expect(app.selectedDeployment).toBeNull());
  });
});

describe("the other lists, for a set", () => {
  beforeEach(() => (app.namespaces = ["billing", "payments"]));

  it("Pods, and the panel of a pod whose namespace did not answer stays", async () => {
    const open = pod("api-0", "payments");
    app.selectedPod = open;
    vi.mocked(listPods).mockResolvedValue(scoped([pod("web-0", "billing")], [failed("payments")]));
    await resources.load();
    render(PodsView);
    expect(words()).toContain("Not shown: pods in payments: connection reset.");
    await new Promise((r) => setTimeout(r));
    expect(app.selectedPod?.name).toBe("api-0");
  });

  it("Pods refused in all of them, by the backend's word", async () => {
    const missing = ["billing", "payments"].map((namespace) => ({ namespace, message: "no", forbidden: true }));
    vi.mocked(listPods).mockResolvedValue(scoped([], missing));
    await resources.load();
    render(PodsView);
    expect(screen.getByText("You are not allowed to list pods in billing or payments.")).toBeInTheDocument();
  });

  it("Events", async () => {
    vi.mocked(listEvents).mockResolvedValue(scoped([], [refused("payments")]));
    await resources.load();
    render(EventsView);
    expect(words()).toBe("Not shown: events in payments. You are not allowed to list them.");
    expect(screen.getByRole("heading", { name: "No events in billing" })).toBeInTheDocument();
  });

  it("a kind loaded on demand", async () => {
    vi.mocked(listServices).mockResolvedValue(scoped([], [refused("payments")]));
    render(ServicesView);
    await waitFor(() => expect(words()).toBe("Not shown: services in payments. You are not allowed to list them."));
  });

  it("a kind listed through the server's Table", async () => {
    vi.mocked(listResourceTable).mockResolvedValue({ columns: [], items: [], failed: [refused("payments")] });
    render(GenericKindView, { view: "roles" });
    await waitFor(() => expect(words()).toBe("Not shown: roles in payments. You are not allowed to list them."));
    expect(screen.getByRole("heading", { name: "No roles in billing" })).toBeInTheDocument();
  });
});

describe("the Overview", () => {
  it("says once what its figures leave out, and of what", async () => {
    app.view = "overview";
    perNamespace([deployment("web", "team-0")], NAMES.slice(3).map(refused));
    await resources.load();
    render(OverviewView);
    await waitFor(() => expect(resources.kindLoaded("services")).toBe(true));
    expect(words()).toBe("Not counted: deployments in team-3, team-4, team-5 and 74 more (not allowed).");
    expect(within(line()!).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("says nothing when everything is counted", async () => {
    app.view = "overview";
    await resources.load();
    render(OverviewView);
    expect(line()).toBeNull();
  });
});
