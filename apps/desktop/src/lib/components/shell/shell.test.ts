import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, within } from "@testing-library/svelte";
import { tick } from "svelte";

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
  watchResources: vi.fn(),
  unwatchResources: vi.fn(),
  discoverResourceKinds: vi.fn(async () => []),
  listResourceTable: vi.fn(async () => ({ columns: [], failed: [], items: [{ name: "a", namespace: "x", creation_timestamp: null, cells: [] }, { name: "b", namespace: "y", creation_timestamp: null, cells: [] }] })),
  CLUSTER_SETTINGS_CHANGED: "cluster-settings-changed",
  clusterSettings: vi.fn(),
  setClusterEnvironment: vi.fn(),
  setEnvironmentVariants: vi.fn(),
  makeClusterWritable: vi.fn(),
  makeClusterReadOnly: vi.fn(),
  setClusterAccessPreferences: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
const windowApi = vi.hoisted(() => ({ startDragging: vi.fn(), toggleMaximize: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => windowApi }));

import TopBar from "./TopBar.svelte";
import ClusterRail from "./ClusterRail.svelte";
import Sidebar from "./Sidebar.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import { openedContexts } from "#lib/stores/opened-contexts.svelte.ts";
import { health } from "#lib/stores/health.svelte.ts";
import { lists } from "#lib/stores/lists.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { dynamic } from "#lib/stores/dynamic.svelte.ts";
import { sidebar } from "#lib/stores/sidebar.svelte.ts";
import { profiles } from "#lib/stores/profiles.svelte.ts";
import { clusterSettings } from "#lib/stores/cluster-settings.svelte.ts";
import { defaultVariants } from "#lib/environment.ts";
import { clock } from "#lib/stores/clock.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import { discoverResourceKinds, makeClusterReadOnly, setClusterEnvironment } from "#lib/tauri.ts";
import type { ClusterSettings, ContextEnvironment, PodInfo } from "#lib/tauri.ts";

function pod(overrides: Partial<PodInfo> = {}): PodInfo {
  return {
    name: "api-0",
    namespace: "default",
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
    labels: {},
    creation_timestamp: null,
    ...overrides,
  };
}

beforeEach(() => {
  sidebar.close();
  profiles.reset();
  app.view = "overview";
  app.namespaces = null;
  app.activeCluster = "prod-aks";
  app.connecting = null;
  app.kubeconfigSources = [];
  clusters.contexts = [
    { name: "prod-aks", cluster_server: "https://prod.azmk8s.io:443", namespace: "default", is_active: true },
    { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
  ];
  // Opened before, so its health is checked and shown.
  for (const c of clusters.contexts.slice(0, 2)) openedContexts.record(c);
  clusters.identityColors = { "prod-aks": "blue", staging: "magenta" };
  clusters.connectionState = "connected";
  resources.pods = [];
  resources.namespaces = [];
  resources.deployments = [];
  resources.events = [];
  health.byContext = {};
  clusterSettings.reset();
});

/** The backend's label of a context, as the store holds it. */
function labelled(entries: ContextEnvironment[]): void {
  clusterSettings.byName = Object.fromEntries(entries.map((e) => [e.name, e]));
}

const prodDetected: ContextEnvironment = {
  name: "prod-aks",
  environment: "production",
  source: "detected",
  detected: "production",
  access: "writable",
  writable_until: null,
};

const prodReadOnly: ContextEnvironment = { ...prodDetected, access: "read_only" };
/**
 * Unlocked until `minutes` from the app clock's now: saved read-only, writable
 * in the view. From the clock, not Date.now(): a millisecond between the two
 * would read "13 min".
 */
const prodTimed = (minutes: number): ContextEnvironment => ({
  ...prodDetected,
  writable_until: clock.now + minutes * 60_000,
});

/** What every answer of the backend carries besides the contexts. */
const PREFS = { confirm_unlock: true, read_only_from_start: ["production"] } satisfies Partial<ClusterSettings>;

const warning = {
  event_type: "Warning",
  reason: "BackOff",
  object: "Pod/api-0",
  message: "Back-off restarting failed container",
  namespace: "default",
  count: 3,
  last_timestamp: null,
};

describe("TopBar", () => {
  it("shows the active cluster with provider tag and connection state", () => {
    render(TopBar);
    expect(screen.getByText("prod-aks")).toBeInTheDocument();
    expect(screen.getByText("AKS")).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("shows the connection state as a shape and a word", () => {
    render(TopBar);
    const state = () => screen.getByTestId("connection-state");
    expect(state().querySelector("svg")).toHaveAttribute("data-glyph", "ok");
    clusters.connectionState = "unreachable";
    render(TopBar);
    const last = screen.getAllByTestId("connection-state").at(-1)!;
    expect(last).toHaveTextContent("Unreachable");
    expect(last.querySelector("svg")).toHaveAttribute("data-glyph", "err");
  });

  it("says Connecting, not the previous cluster's state, while the active cluster is still connecting (#712)", () => {
    app.activeCluster = "staging";
    app.connecting = "staging";
    clusters.connectionState = "unknown";
    render(TopBar);
    const state = screen.getByTestId("connection-state");
    expect(state).toHaveTextContent("Connecting");
    expect(state).not.toHaveTextContent("Connected");
    expect(state.querySelector("svg")).toHaveAttribute("data-glyph", "unknown");
  });

  it("keeps the state of the cluster on screen while a switch away from it has not changed it yet (#712)", () => {
    app.connecting = "staging";
    render(TopBar);
    expect(screen.getByText("prod-aks")).toBeInTheDocument();
    expect(screen.getByTestId("connection-state")).toHaveTextContent("Connected");
  });

  it("carries the Kubernetes version the status bar used to show", () => {
    health.byContext = {
      "prod-aks": { ...health.for("prod-aks"), state: "connected", version: "v1.30.2" },
    };
    render(TopBar);
    expect(screen.getByText("v1.30.2")).toBeInTheDocument();
  });

  it("tints the cluster chip with the cluster's own colour, whatever the window shows", () => {
    clusters.identityColors = { "prod-aks": "teal", staging: "magenta" };
    app.view = "dashboard";
    render(TopBar);
    const chip = screen.getByRole("button", { name: /prod-aks/ });
    expect(chip).toHaveAttribute("data-tint");
    expect(chip.getAttribute("style")).toContain("--cl-tint-h: var(--cl-hue-teal)");
  });

  it("opens a menu with the server address, copy and reconnect", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const retry = vi.spyOn(clusters, "retry").mockResolvedValue();
    render(TopBar);
    await fireEvent.click(screen.getByRole("button", { name: /prod-aks/ }));
    expect(await screen.findByText("https://prod.azmk8s.io:443")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Copy server address" }));
    expect(writeText).toHaveBeenCalledWith("https://prod.azmk8s.io:443");
    await fireEvent.click(screen.getByRole("button", { name: /prod-aks/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
    expect(retry).toHaveBeenCalled();
    retry.mockRestore();
    vi.unstubAllGlobals();
  });

  it("shows the environment of the active cluster in a neutral tag (#662)", () => {
    labelled([prodDetected]);
    render(TopBar);
    const tag = screen.getByTestId("environment-tag");
    expect(tag).toHaveTextContent("Production");
    // A property of the cluster, not a state: no state colour.
    expect(tag.className).toContain("text-text-muted");
    expect(tag.className).not.toMatch(/error|warning|success/);
    expect(screen.getByRole("button", { name: /prod-aks/ })).toHaveAccessibleName(/Production/);
  });

  it("shows no tag when the environment is not set (#662)", () => {
    labelled([{ ...prodDetected, environment: null, detected: null }]);
    render(TopBar);
    expect(screen.queryByTestId("environment-tag")).not.toBeInTheDocument();
  });

  async function openEnvironmentMenu(): Promise<HTMLElement> {
    await fireEvent.click(screen.getByRole("button", { name: /prod-aks/ }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "Environment" }));
    return screen.findByRole("menuitemradio", { name: /Detect from name/ }).then(() =>
      screen.getAllByRole("menu").at(-1)!,
    );
  }

  it("lists the six environment choices after Reconnect, the current one checked (#662)", async () => {
    labelled([prodDetected]);
    render(TopBar);
    await fireEvent.click(screen.getByRole("button", { name: /prod-aks/ }));
    const items = (await screen.findAllByRole("menuitem")).map((i) => i.textContent?.trim());
    expect(items.indexOf("Environment")).toBeGreaterThan(items.indexOf("Reconnect"));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Environment" }));
    await screen.findByRole("menuitemradio", { name: /Detect from name/ });
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent?.trim())).toEqual([
      "Detect from name (Production)",
      "Development",
      "Test",
      "Staging",
      "Production",
      "Not set",
    ]);
    expect(screen.getByRole("menuitemradio", { name: "Detect from name (Production)" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("menuitemradio", { name: "Production" })).toHaveAttribute("aria-checked", "false");
  });

  it("checks the value set by hand, with detection still naming what it reads (#662)", async () => {
    labelled([{ ...prodDetected, environment: "test", source: "manual" }]);
    render(TopBar);
    await openEnvironmentMenu();
    expect(screen.getByRole("menuitemradio", { name: "Test" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: "Detect from name (Production)" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("sets the environment by hand from the menu (#662)", async () => {
    labelled([prodDetected]);
    vi.mocked(setClusterEnvironment).mockResolvedValue({
      contexts: [{ ...prodDetected, environment: "test", source: "manual" }],
      variants: defaultVariants(),
      recovered: false,
      ...PREFS,
    });
    render(TopBar);
    await openEnvironmentMenu();
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Test" }));
    expect(setClusterEnvironment).toHaveBeenCalledWith("prod-aks", { server: "https://prod.azmk8s.io:443", ca: null }, { source: "manual", value: "test" });
    expect(await screen.findByTestId("environment-tag")).toHaveTextContent("Test");
  });

  it("after a choice the backend did not save, the menu checks the stored one again (#662)", async () => {
    labelled([prodDetected]);
    vi.mocked(setClusterEnvironment).mockRejectedValue("disk full");
    render(TopBar);
    await openEnvironmentMenu();
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Test" }));
    expect(setClusterEnvironment).toHaveBeenCalled();
    await openEnvironmentMenu();
    expect(screen.getByRole("menuitemradio", { name: "Detect from name (Production)" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("menuitemradio", { name: "Test" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("environment-tag")).toHaveTextContent("Production");
  });

  it("goes back to detection and to Not set from the menu (#662)", async () => {
    labelled([{ ...prodDetected, environment: "test", source: "manual" }]);
    vi.mocked(setClusterEnvironment).mockResolvedValue({
      contexts: [prodDetected],
      variants: defaultVariants(),
      recovered: false,
      ...PREFS,
    });
    render(TopBar);
    await openEnvironmentMenu();
    await fireEvent.click(screen.getByRole("menuitemradio", { name: /Detect from name/ }));
    expect(setClusterEnvironment).toHaveBeenLastCalledWith("prod-aks", { server: "https://prod.azmk8s.io:443", ca: null }, { source: "detected" });
    await openEnvironmentMenu();
    await fireEvent.click(screen.getByRole("menuitemradio", { name: "Not set" }));
    expect(setClusterEnvironment).toHaveBeenLastCalledWith("prod-aks", { server: "https://prod.azmk8s.io:443", ca: null }, { source: "manual", value: null });
  });

  describe("access (#662)", () => {
    beforeEach(() => {
      toasts.items = [];
    });

    afterEach(() => {
      clock.run(false);
      vi.useRealTimers();
      toasts.items = [];
    });

    const accessState = () => screen.queryByTestId("access-state");

    it("a read-only cluster says so after its environment, in the muted text with a lock", () => {
      labelled([prodReadOnly]);
      render(TopBar);
      const access = accessState()!;
      expect(access).toHaveTextContent("Read-only");
      expect(access).toHaveAttribute("data-access", "read_only");
      expect(access.className).toContain("text-text-muted");
      expect(access.className).not.toMatch(/error|warning|success/);
      expect(access.querySelector("svg")?.getAttribute("class")).toContain("lucide-lock");
      // After the environment tag, inside the chip, and in its name.
      const tag = screen.getByTestId("environment-tag");
      expect(tag.compareDocumentPosition(access) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole("button", { name: /prod-aks/ })).toHaveAccessibleName(/Read-only/);
    });

    it("a writable cluster adds nothing", () => {
      labelled([prodDetected]);
      render(TopBar);
      expect(accessState()).toBeNull();
    });

    it("writable for a while counts down in minutes, then the last minute in seconds", async () => {
      vi.useFakeTimers();
      labelled([prodTimed(12)]);
      clock.run(true);
      render(TopBar);
      const access = accessState()!;
      expect(access).toHaveTextContent("Writable · 12 min");
      expect(access).toHaveAttribute("data-access", "timed");
      expect(access.className).toContain("bg-warning-container");
      expect(access.className).toContain("text-on-warning-container");
      expect(access.querySelector("svg")?.getAttribute("class")).toContain("lucide-timer");
      vi.advanceTimersByTime(60_000);
      await tick();
      expect(accessState()).toHaveTextContent("Writable · 11 min");
      vi.advanceTimersByTime(10 * 60_000 + 18_000);
      await tick();
      expect(accessState()).toHaveTextContent("Writable · 42 s");
      // Past the end it reads read-only before the backend's event.
      vi.advanceTimersByTime(42_000);
      await tick();
      expect(accessState()).toHaveTextContent("Read-only");
    });

    async function openMenu(): Promise<string[]> {
      await fireEvent.click(screen.getByRole("button", { name: /prod-aks/ }));
      return (await screen.findAllByRole("menuitem")).map((i) => i.textContent?.trim() ?? "");
    }

    it("a read-only cluster offers the four durations after Environment, and no Make read-only", async () => {
      labelled([prodReadOnly]);
      render(TopBar);
      const items = await openMenu();
      expect(items).not.toContain("Make read-only");
      expect(items.indexOf("Make writable for")).toBeGreaterThan(items.indexOf("Environment"));
      await fireEvent.click(screen.getByRole("menuitem", { name: "Make writable for" }));
      await screen.findByRole("menuitem", { name: "15 minutes" });
      const sub = screen.getAllByRole("menu").at(-1)!;
      expect(within(sub).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual([
        "5 minutes",
        "15 minutes",
        "1 hour",
        "Always",
      ]);
    });

    it("choosing 15 minutes asks the store for that unlock", async () => {
      labelled([prodReadOnly]);
      const request = vi.spyOn(clusterSettings, "requestUnlock").mockResolvedValue();
      render(TopBar);
      await openMenu();
      await fireEvent.click(screen.getByRole("menuitem", { name: "Make writable for" }));
      await fireEvent.click(await screen.findByRole("menuitem", { name: "15 minutes" }));
      expect(request).toHaveBeenCalledWith("prod-aks", 15);
      request.mockRestore();
    });

    it("a writable cluster offers Make read-only only", async () => {
      labelled([prodDetected]);
      const readOnly = vi.spyOn(clusterSettings, "makeReadOnly").mockResolvedValue(true);
      render(TopBar);
      const items = await openMenu();
      expect(items).toContain("Make read-only");
      expect(items).not.toContain("Make writable for");
      await fireEvent.click(screen.getByRole("menuitem", { name: "Make read-only" }));
      expect(readOnly).toHaveBeenCalledWith("prod-aks");
      readOnly.mockRestore();
    });

    it("writable for a while offers the durations again and Make read-only under them", async () => {
      labelled([prodTimed(12)]);
      render(TopBar);
      const items = await openMenu();
      expect(items.indexOf("Make read-only")).toBeGreaterThan(items.indexOf("Make writable for"));
    });

    it("Production by hand on a writable cluster offers to lock it in a toast", async () => {
      labelled([{ ...prodDetected, environment: null, detected: null }]);
      vi.mocked(setClusterEnvironment).mockResolvedValue({
        contexts: [{ ...prodDetected, environment: "production", source: "manual", detected: null }],
        variants: defaultVariants(),
        recovered: false,
        ...PREFS,
      });
      vi.mocked(makeClusterReadOnly).mockResolvedValue({
        contexts: [{ ...prodDetected, access: "read_only" }],
        variants: defaultVariants(),
        recovered: false,
        ...PREFS,
      });
      render(TopBar);
      await openEnvironmentMenu();
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "Production" }));
      await vi.waitFor(() =>
        expect(toasts.items).toEqual([
          expect.objectContaining({ message: "Production clusters are usually read-only", tone: "warn" }),
        ]),
      );
      const action = toasts.items[0].action!;
      expect(action.label).toBe("Make read-only");
      action.run();
      expect(makeClusterReadOnly).toHaveBeenCalledWith("prod-aks", { server: "https://prod.azmk8s.io:443", ca: null });
      await vi.waitFor(() => expect(clusterSettings.accessOf("prod-aks")).toBe("read_only"));
    });

    it("Production by hand on a read-only cluster, or another label, offers nothing", async () => {
      labelled([{ ...prodReadOnly, environment: null, detected: null }]);
      vi.mocked(setClusterEnvironment).mockResolvedValue({
        contexts: [{ ...prodReadOnly, environment: "production", source: "manual", detected: null }],
        variants: defaultVariants(),
        recovered: false,
        ...PREFS,
      });
      render(TopBar);
      await openEnvironmentMenu();
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "Production" }));
      expect(setClusterEnvironment).toHaveBeenCalled();
      await tick();
      expect(toasts.items).toEqual([]);

      labelled([prodDetected]);
      vi.mocked(setClusterEnvironment).mockResolvedValue({
        contexts: [{ ...prodDetected, environment: "test", source: "manual" }],
        variants: defaultVariants(),
        recovered: false,
        ...PREFS,
      });
      await openEnvironmentMenu();
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "Test" }));
      await tick();
      expect(toasts.items).toEqual([]);
    });

    it("a choice the backend did not save offers nothing", async () => {
      labelled([prodDetected]);
      vi.mocked(setClusterEnvironment).mockRejectedValue("disk full");
      render(TopBar);
      await openEnvironmentMenu();
      await fireEvent.click(screen.getByRole("menuitemradio", { name: "Production" }));
      await vi.waitFor(() => expect(toasts.items).toHaveLength(1));
      expect(toasts.items[0].message).toBe("Could not set the environment: disk full");
    });
  });

  it("opens the command palette from the search button", async () => {
    render(TopBar);
    await fireEvent.click(screen.getByText("Search & switch…"));
    expect(app.paletteOpen).toBe(true);
    app.paletteOpen = false;
  });

  it("counts warnings in a chip that opens Events, with the warning shape", async () => {
    resources.events = [warning];
    render(TopBar);
    const chip = screen.getByRole("button", { name: "1 warning" });
    expect(chip.querySelector("svg")).toHaveAttribute("data-glyph", "warn");
    // Whatever was pressed in Events before, the chip shows the warnings it counts.
    lists.setStatus("events", ["normal"]);
    await fireEvent.click(chip);
    expect(app.view).toBe("events");
    expect(lists.pressed("events")).toEqual(["warning"]);
  });

  it("drags the window from its empty space, not from a chip", async () => {
    windowApi.startDragging.mockClear();
    const { container } = render(TopBar);
    const header = container.querySelector("header")!;
    expect(header).toHaveAttribute("data-tauri-drag-region");
    await fireEvent.mouseDown(screen.getByRole("button", { name: /prod-aks/ }), { button: 0 });
    await new Promise((r) => setTimeout(r, 0));
    expect(windowApi.startDragging).not.toHaveBeenCalled();
    await fireEvent.mouseDown(header, { button: 0 });
    await vi.waitFor(() => expect(windowApi.startDragging).toHaveBeenCalledTimes(1));
  });

  it("has no warnings chip when there is nothing to warn about", () => {
    render(TopBar);
    expect(screen.queryByRole("button", { name: /warning/ })).toBeNull();
  });
});

describe("ClusterRail", () => {
  it("renders an avatar per context with initials", () => {
    render(ClusterRail);
    expect(screen.getByText("PA")).toBeInTheDocument();
    expect(screen.getByText("ST")).toBeInTheDocument();
  });

  it("marks the active cluster's health and leaves others unknown", () => {
    render(ClusterRail);
    const dots = screen.getAllByTestId("health-dot");
    expect(dots.map((d) => d.dataset.health)).toEqual(["connected", "unknown"]);
  });

  it("shows health as a shape, not as a colour alone", () => {
    clusters.connectionState = "unreachable";
    render(ClusterRail);
    const glyphs = screen.getAllByTestId("health-dot").map((d) => d.querySelector("svg")?.dataset.glyph);
    expect(glyphs).toEqual(["err", "unknown"]);
    clusters.connectionState = "connected";
  });

  it("names each cluster button with the context and its health, not just initials", () => {
    render(ClusterRail);
    expect(screen.getByRole("button", { name: "prod-aks, connected" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "staging, not connected" })).toBeInTheDocument();
  });

  it("says of a context never opened that it is not checked until it is, in the name and the tooltip", () => {
    openedContexts.reset();
    openedContexts.record(clusters.contexts[0]);
    render(ClusterRail);
    const staging = screen.getByRole("button", { name: "staging, not checked until you open it" });
    expect(staging.title).toMatch(/^staging · Not checked until you open it/);
    expect(staging.querySelector("[data-glyph]")).toHaveAttribute("data-glyph", "unknown");
    // The active one is checked, recorded or not.
    expect(screen.getByRole("button", { name: "prod-aks, connected" }).title).not.toContain("Not checked");
  });

  it("gives every avatar its own cluster's tint and marks the active one", () => {
    render(ClusterRail);
    const avatars = screen.getAllByTestId("identity-avatar");
    expect(avatars.map((a) => a.getAttribute("style"))).toEqual([
      expect.stringContaining("--cl-tint-h: var(--cl-hue-blue)"),
      expect.stringContaining("--cl-tint-h: var(--cl-hue-magenta)"),
    ]);
    expect(avatars.every((a) => a.hasAttribute("data-tint"))).toBe(true);
    expect(avatars.map((a) => a.dataset.active)).toEqual(["true", "false"]);
  });

  it("keeps All Clusters and Preferences outside the list that scrolls", () => {
    render(ClusterRail);
    const list = screen.getByRole("list", { name: "Contexts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).queryByLabelText("All Clusters")).toBeNull();
    expect(within(list).queryByLabelText("Preferences")).toBeNull();
  });

  it("names the defining kubeconfig file in the tooltip only with several files", () => {
    clusters.contexts = clusters.contexts.map((c) => ({
      ...c,
      source: c.name === "staging" ? "/home/u/.kube/team.yaml" : "/home/u/.kube/config",
    }));
    for (const c of clusters.contexts.slice(0, 2)) openedContexts.record(c);
    const { unmount } = render(ClusterRail);
    expect(screen.getByTitle("staging")).toBeInTheDocument();
    unmount();

    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
      { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: [] },
    ];
    render(ClusterRail);
    expect(screen.getByTitle("staging (/home/u/.kube/team.yaml)")).toBeInTheDocument();
  });

  it("adds the environment to the tooltip, before the defining file (#662)", () => {
    labelled([prodDetected, { name: "staging", environment: null, source: "detected", detected: null, access: "writable", writable_until: null }]);
    const { unmount } = render(ClusterRail);
    expect(screen.getByTitle("prod-aks · Production")).toBeInTheDocument();
    expect(screen.getByTitle("staging")).toBeInTheDocument();
    unmount();

    clusters.contexts = clusters.contexts.map((c) => ({ ...c, source: `/home/u/.kube/${c.name}.yaml` }));
    for (const c of clusters.contexts) openedContexts.record(c);
    app.kubeconfigSources = [
      { path: "/home/u/.kube/prod-aks.yaml", exists: true, contexts: 1, shadowed: [] },
      { path: "/home/u/.kube/staging.yaml", exists: true, contexts: 1, shadowed: [] },
    ];
    render(ClusterRail);
    expect(screen.getByTitle("prod-aks · Production (/home/u/.kube/prod-aks.yaml)")).toBeInTheDocument();
  });

  it("badges a read-only cluster with a lock and says it in the tooltip and the name (#662)", () => {
    labelled([prodReadOnly, { name: "staging", environment: null, source: "detected", detected: null, access: "read_only", writable_until: null }]);
    render(ClusterRail);
    const badges = screen.getAllByTestId("access-badge");
    expect(badges.map((b) => b.dataset.access)).toEqual(["read_only", "read_only"]);
    expect(badges[0].querySelector("svg")?.getAttribute("class")).toContain("lucide-lock");
    expect(badges[0].className).toContain("bg-surface-container-top");
    expect(badges[0].className).toContain("text-text-muted");
    expect(screen.getByTitle("prod-aks · Production · Read-only")).toBeInTheDocument();
    // No label: the label part is left out.
    expect(screen.getByTitle("staging · Read-only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "prod-aks, connected, read-only" })).toBeInTheDocument();
  });

  it("badges writable for a while with a timer in the warning colour (#662)", () => {
    labelled([prodTimed(12)]);
    render(ClusterRail);
    const badge = screen.getByTestId("access-badge");
    expect(badge.dataset.access).toBe("timed");
    expect(badge.querySelector("svg")?.getAttribute("class")).toContain("lucide-timer");
    expect(badge.className).toContain("text-warning");
    expect(screen.getByTitle("prod-aks · Production · Writable for 12 min")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "prod-aks, connected, writable for 12 min" })).toBeInTheDocument();
  });

  it("a writable cluster has no badge (#662)", () => {
    labelled([prodDetected]);
    render(ClusterRail);
    expect(screen.queryByTestId("access-badge")).toBeNull();
    expect(screen.getByTitle("prod-aks · Production")).toBeInTheDocument();
  });

  it("navigates to the dashboard from the home button", async () => {
    render(ClusterRail);
    await fireEvent.click(screen.getByLabelText("All Clusters"));
    expect(app.view).toBe("dashboard");
  });

  it("opens preferences from the gear button", async () => {
    render(ClusterRail);
    await fireEvent.click(screen.getByLabelText("Preferences"));
    expect(app.preferencesOpen).toBe(true);
    app.preferencesOpen = false;
  });
});

describe("Sidebar", () => {
  it("renders every section and the On-call pins (sidebar C)", () => {
    render(Sidebar);
    for (const section of ["Cluster", "Workloads", "Network", "Storage", "Config", "Access Control", "Observe"]) {
      expect(screen.getByText(section)).toBeInTheDocument();
    }
    for (const item of ["Overview", "Nodes", "Pods", "Deployments", "Jobs", "Events", "Logs"]) {
      expect(screen.getByText(item)).toBeInTheDocument();
    }
  });

  it("shows a loaded count for a new kind and greys kinds the cluster does not serve", async () => {
    app.kubeconfigPath = "/k";
    app.activeCluster = "sidebar-ctx";
    app.namespaces = null;
    vi.mocked(discoverResourceKinds).mockResolvedValueOnce([
      { group: "apps", version: "v1", kind: "DaemonSet", plural: "daemonsets", namespaced: true, short_names: ["ds"] },
    ]);
    await dynamic.discover("sidebar-ctx");
    await dynamic.load("daemonsets");
    sidebar.open("workloads");
    render(Sidebar);
    const daemonsets = screen.getByText("DaemonSets").closest("button")!;
    expect(daemonsets.querySelector("[data-testid=nav-count]")).toHaveTextContent("2");
    expect(daemonsets).not.toHaveAttribute("title");
    sidebar.open("storage");
    const storageClasses = (await screen.findByText("Storage Classes")).closest("button")!;
    expect(storageClasses).toHaveAttribute("title", "Not available on this cluster");
    // Stays in place, marked, with an en dash where the count would be.
    expect(storageClasses).toHaveAttribute("data-unavailable", "true");
    expect(storageClasses).toHaveTextContent("–");
    expect(storageClasses.querySelector("[data-testid=nav-count]")).toBeNull();
    dynamic.clear();
  });

  it("shows real counts for pods and deployments", () => {
    resources.pods = [pod(), pod({ name: "api-1" })];
    resources.deployments = [
      { name: "api", namespace: "default", replicas: 2, ready_replicas: 2, images: [], selector: {}, strategy: null, conditions: [], creation_timestamp: null },
    ];
    render(Sidebar);
    const count = (label: string) => screen.getByText(label).closest("button")!.querySelector("[data-testid=nav-count]");
    expect(count("Pods")).toHaveTextContent("2");
    expect(count("Deployments")).toHaveTextContent("1");
  });

  it("keeps the pods total neutral and badges only the pods needing attention (#574)", async () => {
    lists.resetSession();
    resources.pods = [pod(), pod({ name: "api-1", ready: false, phase: "Pending" }), pod({ name: "api-2" })];
    render(Sidebar);
    const row = screen.getByText("Pods").closest("button")!;
    expect(row).toHaveTextContent("3");
    // The total is its own neutral number, outside the toned badge.
    expect(row.querySelector("[data-testid=nav-count]")!.closest("[data-tone]")).toBeNull();
    expect(row.querySelector("[data-testid=nav-count]")).toHaveTextContent(/^3$/);
    const badge = screen.getByRole("button", { name: "1 pod needs attention: show them" });
    expect(badge).toHaveTextContent("1");
    // Failure is a square as well as a colour.
    expect(badge).toHaveAttribute("data-tone", "err");
    expect(badge.querySelector("svg")).toHaveAttribute("data-glyph", "err");

    await fireEvent.click(badge);
    expect(app.view).toBe("pods");
    // Failing and Pending together are the pods needing attention.
    expect(lists.pressed("pods")).toEqual(["err", "warn"]);
  });

  it("badges warning events in amber and opens Events filtered (#574)", async () => {
    lists.resetSession();
    const event = (event_type: string) => ({
      event_type,
      reason: "x",
      object: "Pod/api-0",
      message: null,
      namespace: "default",
      count: 1,
      last_timestamp: null,
    });
    resources.events = [event("Warning"), event("Warning"), event("Normal")];
    render(Sidebar);
    const badge = screen.getByRole("button", { name: "2 warnings: show them" });
    expect(badge).toHaveAttribute("data-tone", "warn");
    expect(badge.querySelector("svg")).toHaveAttribute("data-glyph", "warn");
    await fireEvent.click(badge);
    expect(app.view).toBe("events");
    expect(lists.pressed("events")).toEqual(["warning"]);
  });

  it("rows carry no section dot: colour is for the tint and for state", () => {
    render(Sidebar);
    const row = screen.getByText("Pods").closest("button")!;
    expect(row.firstElementChild).toHaveTextContent("Pods");
    expect(row.querySelector("[style*='background']")).toBeNull();
  });

  it("marks the current view on its row", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByText("Deployments"));
    expect(screen.getByText("Deployments").closest("[data-active]")).toHaveAttribute("data-active", "true");
    expect(screen.getByText("Pods").closest("[data-active]")).toHaveAttribute("data-active", "false");
  });

  it("has no badge when nothing needs attention (#574)", () => {
    resources.pods = [pod()];
    resources.events = [];
    render(Sidebar);
    expect(screen.queryByTestId("nav-attention")).not.toBeInTheDocument();
  });

  it("shows counts for on-demand kinds only once loaded for the current namespace", () => {
    resources.clear();
    resources.services = [
      {
        name: "api",
        namespace: "default",
        service_type: "ClusterIP",
        cluster_ip: null,
        external_ips: [],
        ports: [],
        creation_timestamp: null,
      },
    ];
    const row = () => screen.getByText("Services").closest("button");
    sidebar.open("network");
    const { unmount } = render(Sidebar);
    expect(row()).not.toHaveTextContent("1");
    unmount();

    resources.loadedKinds = { services: app.namespaceKey };
    render(Sidebar);
    expect(row()).toHaveTextContent("1");
  });

  it("navigates on item click", async () => {
    render(Sidebar);
    await fireEvent.click(screen.getByText("Pods"));
    expect(app.view).toBe("pods");
  });
});
