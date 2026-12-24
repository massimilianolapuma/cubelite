import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { flushSync } from "svelte";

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
    listStatefulSets: empty(),
    listJobs: empty(),
    listCronJobs: empty(),
    listPvcs: empty(),
    listNamespaces: vi.fn(),
    listNodes: vi.fn(async () => []),
    clusterCapacity: vi.fn(async () => []),
    listResourceTable: vi.fn(),
    discoverResourceKinds: vi.fn(async () => []),
  };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import ConfigMapsView from "#lib/components/views/ConfigMapsView.svelte";
import CronJobsView from "#lib/components/views/CronJobsView.svelte";
import HelmView from "#lib/components/views/HelmView.svelte";
import IngressesView from "#lib/components/views/IngressesView.svelte";
import JobsView from "#lib/components/views/JobsView.svelte";
import PvcsView from "#lib/components/views/PvcsView.svelte";
import SecretsView from "#lib/components/views/SecretsView.svelte";
import StatefulSetsView from "#lib/components/views/StatefulSetsView.svelte";
import DeploymentsView from "#lib/components/views/DeploymentsView.svelte";
import EventsView from "#lib/components/views/EventsView.svelte";
import GenericKindView from "#lib/components/views/GenericKindView.svelte";
import OverviewView from "#lib/components/views/OverviewView.svelte";
import PodsView from "#lib/components/views/PodsView.svelte";
import ServicesView from "#lib/components/views/ServicesView.svelte";
import NamespaceDropdown from "#lib/components/ui/NamespaceDropdown.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { scoped } from "#lib/stores/scoped-mock.ts";
import {
  listConfigMaps,
  listCronJobs,
  listDeployments,
  listEvents,
  listHelmReleases,
  listIngresses,
  listJobs,
  listNamespaces,
  listPods,
  listPvcs,
  listResourceTable,
  listSecrets,
  listStatefulSets,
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
  ({ name, namespace, phase: "Running", ready: true, restarts: 0, ready_containers: 1, total_containers: 1, node: null, pod_ip: null, qos_class: null, has_controller: true, containers: [], labels: {}, creation_timestamp: null }) as PodInfo;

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
  for (const list of [
    listPods, listDeployments, listEvents, listServices, listConfigMaps, listSecrets, listIngresses, listJobs, listCronJobs,
    listStatefulSets, listPvcs, listHelmReleases,
  ]) {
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

  it.each([
    ["Services", ServicesView, listServices, "services"],
    ["ConfigMaps", ConfigMapsView, listConfigMaps, "config maps"],
    ["Secrets", SecretsView, listSecrets, "secrets"],
    ["Ingresses", IngressesView, listIngresses, "ingresses"],
    ["Jobs", JobsView, listJobs, "jobs"],
    ["CronJobs", CronJobsView, listCronJobs, "cron jobs"],
    ["StatefulSets", StatefulSetsView, listStatefulSets, "stateful sets"],
    ["PVCs", PvcsView, listPvcs, "persistent volume claims"],
    ["Helm", HelmView, listHelmReleases, "Helm releases"],
  ] as const)("a kind loaded on demand: %s", async (_kind, View, list, plural) => {
    (vi.mocked(list) as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(scoped([], [refused("payments")]));
    render(View as typeof ServicesView);
    await waitFor(() => expect(words()).toBe(`Not shown: ${plural} in payments. You are not allowed to list them.`));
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

  const tile = (label: string) => screen.getByText(label, { selector: "[data-tone] *" }).closest<HTMLElement>("[data-tone]")!;
  const card = (name: string) => screen.getByRole("region", { name });

  it("has no figure for a list that failed everywhere for mixed reasons, and says so", async () => {
    app.view = "overview";
    perNamespace([], [refused("team-0"), refused("team-1"), ...NAMES.slice(2).map((n) => failed(n))]);
    vi.mocked(listEvents).mockRejectedValue(new Error("connection reset"));
    await resources.load();
    render(OverviewView);
    expect(tile("Deploys healthy")).toHaveTextContent("\u2013");
    expect(tile("Warnings")).toHaveTextContent("\u2013");
    expect(within(card("Deployments")).getAllByText("\u2013")).toHaveLength(3);
    expect(within(card("Deployments")).queryByText("0")).toBeNull();
    expect(screen.queryByText("No warning events.")).toBeNull();
    expect(screen.getByText("Could not load events.")).toBeInTheDocument();
    expect(words()).toBe("Not loaded: deployments and events.");
    expect(tile("Pods running")).toHaveTextContent("0/0");
  });

  it("figures of the last load that worked say so", async () => {
    app.view = "overview";
    vi.mocked(listPods).mockResolvedValueOnce(scoped([pod("a", "team-0")]));
    await resources.load();
    vi.mocked(listPods).mockRejectedValueOnce(new Error("connection reset"));
    await resources.load();
    render(OverviewView);
    expect(tile("Pods running")).toHaveTextContent("1/1");
    expect(words()).toBe("Not up to date: pods.");
  });

  it("figures kept from before a failed refresh say so, and what they left out still", async () => {
    app.view = "overview";
    perNamespace([deployment("web", "team-0")], [refused("team-1")]);
    await resources.load();
    render(OverviewView);
    await waitFor(() => expect(resources.kindLoaded("services")).toBe(true));
    vi.mocked(listDeployments).mockRejectedValue(new Error("timeout"));
    vi.mocked(listEvents).mockRejectedValue(new Error("timeout"));
    await resources.load();
    await waitFor(() =>
      expect(words()).toBe("Not up to date: deployments and events. Not counted: deployments in team-1 (not allowed)."),
    );
    expect(tile("Deploys healthy")).toHaveTextContent("1/1");
    // None, as far as was read: not unknown.
    expect(tile("Warnings")).toHaveTextContent("0");
  });

  it("names opened stay open, with the focus, while the namespaces that do not answer change", async () => {
    app.view = "overview";
    perNamespace([], NAMES.slice(3).map(refused));
    await resources.load();
    render(OverviewView);
    const more = screen.getByRole("button", { name: "74 more namespaces" });
    more.focus();
    await fireEvent.click(more);
    perNamespace([], NAMES.slice(4).map(refused));
    await resources.load();
    await waitFor(() => expect(screen.getByRole("button", { name: "73 more namespaces" })).toHaveFocus());
    expect(screen.getByRole("region", { name: "Namespaces left out" })).toBeInTheDocument();

    // Few left: the button is gone, and the focus is on the line, not on the page.
    perNamespace([], NAMES.slice(78).map(refused));
    await resources.load();
    await waitFor(() => expect(screen.queryByRole("button", { name: /more namespaces/ })).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toContainElement(line());

    // None left: still in its place.
    perNamespace([], []);
    await resources.load();
    await waitFor(() => expect(line()).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("the namespace menu", () => {
  it("counts the pods of all namespaces only when they were loaded", async () => {
    vi.mocked(listPods).mockRejectedValueOnce(new Error("connection reset"));
    await resources.load();
    render(NamespaceDropdown);
    app.namespaceMenuOpen = true;
    const all = await screen.findByRole("option", { name: /All namespaces/ });
    expect(all.textContent?.trim()).toBe("All namespaces");
    await resources.load();
    await waitFor(() => expect(all).toHaveTextContent(/All namespaces\s*0/));
    app.namespaceMenuOpen = false;
  });
});

describe("a screen reader", () => {
  const region = () => screen.getByTestId("not-shown-status");
  const spokenNow = () => region().textContent?.trim();

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  async function reload(missing: NamespaceFailure[]) {
    perNamespace([deployment("web", "team-0")], missing);
    await resources.load();
    flushSync();
  }

  it("hears what is not shown, politely, once per change and without the names opened", async () => {
    await reload([]);
    render(DeploymentsView);
    // There before it has anything to say.
    const status = region();
    expect(status).toHaveAttribute("role", "status");
    expect(spokenNow()).toBe("");
    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(spokenNow() ?? ""));
    observer.observe(status, { childList: true, characterData: true, subtree: true });

    await reload(NAMES.slice(3).map(refused));
    await vi.advanceTimersByTimeAsync(1000);
    expect(said).toEqual(["Not shown: deployments in team-3, team-4, team-5 and 74 more. You are not allowed to list them."]);
    expect(region()).toBe(status);

    // The same again, and the names opened: nothing new to say.
    await reload(NAMES.slice(3).map(refused));
    await fireEvent.click(screen.getByRole("button", { name: "74 more namespaces" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(said).toHaveLength(1);

    await reload([failed("team-3")]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(said.slice(1)).toEqual(["Not shown: deployments in team-3: connection reset."]);
    observer.disconnect();
  });

  it("hears it on a list opened with namespaces already missing: the region comes first", async () => {
    await reload([refused("team-1")]);
    render(DeploymentsView);
    expect(words()).toContain("team-1");
    expect(spokenNow()).toBe("");
    await vi.advanceTimersByTimeAsync(1000);
    expect(spokenNow()).toContain("team-1");
  });
});
