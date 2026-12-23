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
  kubeconfigSources: vi.fn(async () => ({ spec: "", sources: [], origin: "default" })),
  watchKubeconfig: vi.fn(async () => "kw1"),
  unwatchKubeconfig: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("mode-watcher", () => ({
  setMode: vi.fn(),
}));

import { setMode } from "mode-watcher";
import { open } from "@tauri-apps/plugin-dialog";
import Toaster from "./ui/Toaster.svelte";
import DeletePodDialog from "./DeletePodDialog.svelte";
import PreferencesModal from "./PreferencesModal.svelte";
import OnboardingModal from "./OnboardingModal.svelte";
import ConnectingOverlay from "./ui/ConnectingOverlay.svelte";
import { TOP_Z, overlayZ } from "#lib/overlay-z.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import { settings } from "#lib/stores/settings.svelte.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import { updater } from "#lib/stores/updater.svelte.ts";
import { installLocalStorageMock } from "#lib/stores/storage-mock.ts";
import type { PodInfo } from "#lib/tauri.ts";

const pod: PodInfo = {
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
};

beforeEach(() => {
  installLocalStorageMock();
  toasts.items = [];
  app.preferencesOpen = false;
  app.onboardingOpen = false;
  app.kubeconfigPath = "/home/u/.kube/config";
  app.kubeconfigSources = [];
  settings.kubeconfigPaths.value = [];
  app.kubeconfigOrigin = "env";
  settings.onboardingSeen.value = false;
  settings.skipTls.value = false;
  settings.refreshInterval.value = 30;
  settings.theme.value = "dark";
  clusters.contexts = [
    { name: "prod", cluster_server: "https://prod:6443", namespace: "default", is_active: true },
    { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
  ];
  clusters.identityColors = { prod: "blue", staging: "magenta" };
  clusters.error = null;
  clusters.errorKind = null;
});

describe("Toaster", () => {
  it("renders queued toasts and dismisses on click", async () => {
    toasts.items = [{ id: 1, message: "Pod restarted", tone: "ok" }];
    render(Toaster);
    expect(screen.getByText("Pod restarted")).toBeInTheDocument();
    await fireEvent.click(screen.getByLabelText("Dismiss"));
    expect(toasts.items).toHaveLength(0);
  });
});

describe("DeletePodDialog", () => {
  it("names the pod, its namespace and the cluster, and disables confirm by default", () => {
    app.activeCluster = "prod";
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    const dialog = screen.getByRole("dialog", { name: "Delete Pod" });
    const facts = within(dialog).getByRole("list", { name: "Pod to delete" });
    expect(within(facts).getByText("Pod").nextElementSibling).toHaveTextContent("api-0");
    expect(within(facts).getByText("Namespace").nextElementSibling).toHaveTextContent("default");
    expect(within(facts).getByText("Cluster").nextElementSibling).toHaveTextContent("prod");
    expect(screen.getByRole("button", { name: "Delete Pod" })).toBeDisabled();
  });

  it("says that a pod with no controller will not come back, with a shape", () => {
    const bare = { ...pod, has_controller: false };
    const { unmount } = render(DeletePodDialog, { props: { pod: bare, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    const words = screen.getByTestId("delete-consequence");
    expect(words).toHaveTextContent("This deletes the pod for good. It has no controller: it will not come back.");
    expect(words.querySelector("[data-glyph='warn']")).not.toBeNull();
    unmount();
    render(DeletePodDialog, { props: { pod: bare, cluster: "prod", restart: true, onCancel: vi.fn(), onConfirm: vi.fn() } });
    expect(screen.getByTestId("delete-consequence")).toHaveTextContent(
      "A restart deletes the pod and leaves it to its controller to create it again. This pod has no controller: it will not come back.",
    );
  });

  it("is described by what it says, so opening it reads why it asks", () => {
    render(DeletePodDialog, { props: { pod: { ...pod, has_controller: false }, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    expect(screen.getByRole("dialog", { name: "Delete Pod" })).toHaveAccessibleDescription(
      "This deletes the pod for good. It has no controller: it will not come back.",
    );
  });

  it("says that a controller may create the pod again", () => {
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    const words = screen.getByTestId("delete-consequence");
    expect(words).toHaveTextContent("This deletes the pod. Its workload controller may create it again.");
    expect(words.querySelector("[data-glyph]")).toBeNull();
  });

  it("names the cluster it was opened on, not the one active now (#685)", () => {
    app.activeCluster = "staging";
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    const facts = within(screen.getByRole("dialog", { name: "Delete Pod" })).getByRole("list", { name: "Pod to delete" });
    expect(within(facts).getByText("Cluster").nextElementSibling).toHaveTextContent(/^prod$/);
  });

  it("confirms with the destructive solid button, the only one of its kind", () => {
    // The colour pairing (`on-error-solid` on `error-solid`) is read on the rendered page (overlays-tonal.spec.ts).
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    const confirm = screen.getByRole("button", { name: "Delete Pod" });
    expect(confirm).toHaveAttribute("data-variant", "danger-solid");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("data-variant", "text");
  });

  it("registers with the overlay stack so Esc closes it before the drawer", () => {
    const onCancel = vi.fn();
    app.selectedPod = pod;
    const { unmount } = render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel, onConfirm: vi.fn() } });
    expect(app.closeTopOverlay()).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(app.selectedPod).not.toBeNull();
    unmount();
    // Once unmounted the dialog no longer intercepts Esc.
    expect(app.closeTopOverlay()).toBe(true);
    expect(app.selectedPod).toBeNull();
  });

  it("cancels via the Cancel button", async () => {
    const onCancel = vi.fn();
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel, onConfirm: vi.fn() } });
    await fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalled();
  });

  // Every dialog's title takes the focus on open (#628); a destructive confirm never does.
  it("opens with the focus on its title, not on Delete; the title is no Tab stop", async () => {
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    await tick();
    await Promise.resolve();
    const heading = screen.getByRole("heading", { name: "Delete Pod" });
    expect(heading).toHaveFocus();
    expect(heading).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("button", { name: /^Delete/ })).not.toHaveFocus();
  });
});

describe("PreferencesModal", () => {
  it("shows a toast when the file picker fails", async () => {
    vi.mocked(open).mockRejectedValue(new Error("denied"));
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("button", { name: "Add file…" }));
    await vi.waitFor(() =>
      expect(toasts.items.at(-1)?.message).toBe("Could not open the file picker: denied"),
    );
    expect(settings.kubeconfigPaths.value).toEqual([]);
  });

  it("shows a toast when the reload after a list change fails", async () => {
    app.kubeconfigOrigin = "custom";
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
    ];
    const reload = vi.spyOn(clusters, "reloadKubeconfig").mockRejectedValue(new Error("boom"));
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("button", { name: "Remove /home/u/.kube/config" }));
    await vi.waitFor(() =>
      expect(toasts.items.at(-1)?.message).toBe("Failed to update kubeconfig list: boom"),
    );
    expect(settings.kubeconfigPaths.value).toEqual([]);
    reload.mockRestore();
  });

  it("restores the previous list when the reload reports failure", async () => {
    app.kubeconfigOrigin = "default";
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
      { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: [] },
    ];
    const reload = vi.spyOn(clusters, "reloadKubeconfig").mockResolvedValue(false);
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("button", { name: "Remove /home/u/.kube/team.yaml" }));
    await vi.waitFor(() => expect(reload).toHaveBeenCalledWith("preferences"));
    await vi.waitFor(() => expect(settings.kubeconfigPaths.value).toEqual([]));
    reload.mockRestore();
  });

  it("hides Remove on a single non-custom file", () => {
    app.kubeconfigOrigin = "env";
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
    ];
    app.preferencesOpen = true;
    render(PreferencesModal);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("hides Remove when no sources are known", () => {
    app.kubeconfigSources = [];
    app.preferencesOpen = true;
    render(PreferencesModal);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("shows where the kubeconfig list comes from", () => {
    app.kubeconfigOrigin = "env";
    app.preferencesOpen = true;
    render(PreferencesModal);
    expect(screen.getByText("From KUBECONFIG")).toBeInTheDocument();
  });

  it("Add file… seeds the custom list with the resolved files, then appends the picked ones", async () => {
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
    ];
    vi.mocked(open).mockResolvedValue(["/home/u/team.yaml"]);
    const reload = vi.spyOn(clusters, "reloadKubeconfig").mockResolvedValue(true);
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("button", { name: "Add file…" }));
    await vi.waitFor(() =>
      expect(settings.kubeconfigPaths.value).toEqual(["/home/u/.kube/config", "/home/u/team.yaml"]),
    );
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, directory: false }));
    expect(reload).toHaveBeenCalledWith("preferences");
    reload.mockRestore();
  });

  it("Remove pins the list as custom and drops the file; Use defaults clears it", async () => {
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 1, shadowed: [] },
      { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: [] },
    ];
    const reload = vi.spyOn(clusters, "reloadKubeconfig").mockResolvedValue(true);
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("button", { name: "Remove /home/u/.kube/team.yaml" }));
    await vi.waitFor(() => expect(settings.kubeconfigPaths.value).toEqual(["/home/u/.kube/config"]));
    app.kubeconfigOrigin = "custom";
    await fireEvent.click(await screen.findByRole("button", { name: "Use defaults" }));
    expect(settings.kubeconfigPaths.value).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(2);
    reload.mockRestore();
  });

  it("offers all three appearance modes and applies the choice", async () => {
    app.preferencesOpen = true;
    render(PreferencesModal);
    expect(screen.getByText("Dark")).not.toBeDisabled();
    await fireEvent.click(screen.getByText("Light"));
    expect(settings.theme.value).toBe("light");
    expect(setMode).toHaveBeenCalledWith("light");
    await fireEvent.click(screen.getByText("System"));
    expect(settings.theme.value).toBe("system");
    expect(setMode).toHaveBeenCalledWith("system");
  });

  it("persists the auto-refresh choice", async () => {
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByText("1m"));
    expect(settings.refreshInterval.value).toBe(60);
  });

  it("sets how long a shown Secret value stays, and a copied one, in a Secrets group after Connection (#661)", async () => {
    settings.secretHideAfter.value = 30;
    app.preferencesOpen = true;
    render(PreferencesModal);
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    // Clusters (#662) sits right after Connection, Secrets right after it.
    expect(headings.indexOf("Secrets")).toBe(headings.indexOf("Connection") + 2);
    expect(headings.indexOf("Secrets")).toBe(headings.indexOf("Clusters") + 1);
    expect(screen.getByText("Hide a shown value, and clear a copied one, after")).toBeInTheDocument();
    expect(screen.getByText("Counted from the reveal or the copy.")).toBeInTheDocument();
    const group = screen.getByRole("radiogroup", { name: "Hide a shown value, and clear a copied one, after" });
    expect(within(group).getAllByRole("radio").map((r) => r.textContent?.trim())).toEqual([
      "15 s",
      "30 s",
      "1 min",
      "5 min",
      "Never",
    ]);
    expect(within(group).getByRole("radio", { name: "30 s" })).toHaveAttribute("aria-checked", "true");
    await fireEvent.click(within(group).getByRole("radio", { name: "Never" }));
    expect(settings.secretHideAfter.value).toBe(0);
    await fireEvent.click(within(group).getByRole("radio", { name: "5 min" }));
    expect(settings.secretHideAfter.value).toBe(300);
  });

  it("toggles skip TLS", async () => {
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("switch", { name: "Skip TLS verification" }));
    expect(settings.skipTls.value).toBe(true);
  });

  it("toggles integration hints and opens on a requested integration (#526)", async () => {
    settings.integrationHints.value = true;
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    // Content loading above the section resizes the page: the scroll follows.
    let resized: (() => void) | null = null;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    app.openPreferences("prometheus");
    const { unmount } = render(PreferencesModal);
    expect(app.preferencesOpen).toBe(true);
    expect(app.preferencesSection).toBeNull();
    await tick();
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]?.querySelector('[data-testid="prometheus-prefs"]')).not.toBeNull();
    resized!();
    expect(scrolled).toHaveLength(2);
    expect(scrolled[1]).toBe(scrolled[0]);
    unmount();
    expect(disconnect).toHaveBeenCalled();
    vi.unstubAllGlobals();
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("switch", { name: "Show integration hints in panels" }));
    expect(settings.integrationHints.value).toBe(false);
    await fireEvent.click(screen.getByRole("switch", { name: "Show integration hints in panels" }));
    expect(settings.integrationHints.value).toBe(true);
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("lands on the section asked for: Integrations as a whole, Prometheus on its own form", async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      app.openPreferences("integrations");
      let view = render(PreferencesModal);
      await tick();
      expect(scrolled).toEqual([screen.getByRole("region", { name: "Integrations" })]);
      view.unmount();

      scrolled.length = 0;
      app.openPreferences("prometheus");
      view = render(PreferencesModal);
      await tick();
      // The Prometheus form, not the Integrations section it sits in (which starts with Elasticsearch).
      expect(scrolled).toHaveLength(1);
      expect(scrolled[0].firstElementChild).toBe(screen.getByTestId("prometheus-prefs"));
      expect(scrolled[0].contains(screen.getByTestId("elastic-prefs"))).toBe(false);
      view.unmount();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  // #629: Integrations settings chosen in the palette over an open Preferences.
  it("goes to a section asked for while it is open", async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      app.openPreferences();
      const view = render(PreferencesModal);
      await tick();
      expect(scrolled).toEqual([]);

      app.openPreferences("integrations");
      await tick();
      await tick();
      expect(scrolled).toEqual([screen.getByRole("region", { name: "Integrations" })]);
      expect(app.preferencesSection).toBeNull();
      view.unmount();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("opens on the kubeconfig files when asked (All Clusters' Open Preferences)", async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    app.openPreferences("kubeconfig");
    const { unmount } = render(PreferencesModal);
    expect(app.preferencesOpen).toBe(true);
    expect(app.preferencesSection).toBeNull();
    await tick();
    expect(scrolled).toHaveLength(1);
    expect(within(scrolled[0] as HTMLElement).getByRole("list", { name: "Kubeconfig files" })).toBeInTheDocument();
    unmount();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("has a Clusters section after Connection, reachable as a scroll target (#662)", async () => {
    clusters.contexts = [
      { name: "aks-prod-01-emm", cluster_server: "https://p:6443", namespace: "default", is_active: true },
    ];
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      app.openPreferences("clusters");
      render(PreferencesModal);
      await tick();
      const section = screen.getByRole("region", { name: "Clusters" });
      expect(scrolled).toEqual([section]);
      const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent?.trim());
      expect(headings.indexOf("Clusters")).toBe(headings.indexOf("Connection") + 1);
      expect(within(section).getByRole("combobox", { name: "Environment of aks-prod-01-emm" })).toBeInTheDocument();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("persists density and applies it to the document", async () => {
    render(PreferencesModal);
    await fireEvent.click(screen.getByRole("radio", { name: "Compact" }));
    expect(settings.density.value).toBe("compact");
    expect(document.documentElement.dataset.density).toBe("compact");
    await fireEvent.click(screen.getByRole("radio", { name: "Default" }));
  });

  it("has no accent setting: the accent is the active cluster's tint", () => {
    render(PreferencesModal);
    expect(screen.queryByRole("radiogroup", { name: "Accent color" })).toBeNull();
    expect(screen.queryByText("Accent")).toBeNull();
  });

  it("groups Theme, Density and Cluster colours under Appearance", () => {
    render(PreferencesModal);
    const appearance = screen.getByRole("region", { name: "Appearance" });
    expect(within(appearance).getByRole("radiogroup", { name: "Theme" })).toBeInTheDocument();
    expect(within(appearance).getByRole("radiogroup", { name: "Density" })).toBeInTheDocument();
    expect(within(appearance).getByRole("radiogroup", { name: "Color for staging" })).toBeInTheDocument();
  });

  it("paints each swatch in its own tint and marks the chosen one by more than its colour", async () => {
    render(PreferencesModal);
    const group = screen.getByRole("radiogroup", { name: "Color for staging" });
    for (const radio of within(group).getAllByRole("radio")) {
      expect(radio).toHaveAttribute("data-tint");
      expect(radio.getAttribute("style")).toContain(`--cl-hue-${radio.getAttribute("aria-label")}`);
    }
    const marked = () =>
      within(group)
        .getAllByRole("radio")
        .filter((r) => r.querySelector("[data-swatch-mark]"))
        .map((r) => r.getAttribute("aria-label"));
    expect(marked()).toEqual(["magenta"]);
    await fireEvent.click(within(group).getByRole("radio", { name: "teal" }));
    expect(marked()).toEqual(["teal"]);
  });

  it("marks merged and redefined files with the attention shape, not only a colour", () => {
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 2, shadowed: [] },
      { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: ["prod"] },
      {
        path: "/home/u/.kube/dolomiti",
        exists: true,
        contexts: 1,
        shadowed: [],
        redefined_clusters: ["aks-prod-01"],
        redefined_users: [],
      },
    ];
    render(PreferencesModal);
    const rows = within(screen.getByRole("list", { name: "Kubeconfig files" })).getAllByRole("listitem");
    const triangle = (row: HTMLElement, note: RegExp) =>
      within(row).getByText(note).closest("[data-note]")?.querySelector("[data-glyph]");
    expect(rows[0].querySelector("[data-glyph]")).toBeNull();
    expect(triangle(rows[1], /1 merged/)).toHaveAttribute("data-glyph", "warn");
    expect(triangle(rows[2], /1 redefined/)).toHaveAttribute("data-glyph", "warn");
  });

  it("overrides a cluster's identity color", async () => {
    render(PreferencesModal);
    const group = screen.getByRole("radiogroup", { name: "Color for staging" });
    expect(within(group).getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual([
      "blue",
      "magenta",
      "teal",
      "violet",
      "indigo",
    ]);
    await fireEvent.click(within(group).getByRole("radio", { name: "magenta" }));
    expect(clusters.identityFor("staging")).toBe("magenta");
    expect(settings.identityColors.value.staging).toBe("magenta");
  });

  it("falls back to the single kubeconfig path before sources load", () => {
    render(PreferencesModal);
    const list = screen.getByRole("list", { name: "Kubeconfig files" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByText("/home/u/.kube/config")).toBeInTheDocument();
    expect(within(list).getByText(/2 contexts/)).toBeInTheDocument();
  });

  it("lists every kubeconfig file with counts, merged and missing notes", () => {
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 2, shadowed: [] },
      { path: "/home/u/.kube/gone.yaml", exists: false, contexts: 0, shadowed: [] },
      { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: ["prod"] },
    ];
    render(PreferencesModal);
    const rows = within(screen.getByRole("list", { name: "Kubeconfig files" })).getAllByRole(
      "listitem",
    );
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText(/2 contexts/)).toBeInTheDocument();
    expect(within(rows[1]).getByText(/not found/)).toBeInTheDocument();
    expect(within(rows[2]).getByText(/1 context\b/)).toBeInTheDocument();
    const merged = within(rows[2]).getByText(/1 merged/);
    expect(merged).toHaveAttribute("title", expect.stringContaining("prod"));
    expect(within(rows[2]).queryByText(/redefined/)).not.toBeInTheDocument();
    expect(screen.getByText(/first file wins/)).toBeInTheDocument();
  });

  it("notes clusters and users an earlier file defines differently", () => {
    app.kubeconfigSources = [
      { path: "/home/u/.kube/config", exists: true, contexts: 0, shadowed: [] },
      {
        path: "/home/u/.kube/dolomiti",
        exists: true,
        contexts: 1,
        shadowed: [],
        redefined_clusters: ["aks-prod-01-emm"],
        redefined_users: ["clusterUser_emm"],
      },
    ];
    render(PreferencesModal);
    const rows = within(screen.getByRole("list", { name: "Kubeconfig files" })).getAllByRole(
      "listitem",
    );
    expect(within(rows[0]).queryByText(/redefined/)).not.toBeInTheDocument();
    const note = within(rows[1]).getByText(/2 redefined/);
    expect(note).toHaveAttribute(
      "title",
      expect.stringContaining(
        "Also defined differently in an earlier file: cluster aks-prod-01-emm, user clusterUser_emm",
      ),
    );
    expect(note).toHaveAttribute("title", expect.stringContaining("this file's definition"));
  });

  it("re-triggers onboarding", async () => {
    app.preferencesOpen = true;
    render(PreferencesModal);
    await fireEvent.click(screen.getByText("Show first-launch onboarding again"));
    expect(app.onboardingOpen).toBe(true);
    expect(app.preferencesOpen).toBe(false);
  });
});

describe("PreferencesModal updates", () => {
  it("names the installed version above the update row, out of the live region (#721)", () => {
    updater.installed = "0.12.0";
    for (const status of ["idle", "downloading", "error"] as const) {
      updater.status = status;
      updater.version = status === "downloading" ? "0.13.0" : null;
      updater.error = status === "error" ? "offline" : null;
      try {
        const view = render(PreferencesModal);
        const region = screen.getByRole("region", { name: "Updates" });
        const line = within(region).getByText("CubeLite 0.12.0 installed");
        expect(line.closest("[aria-live]")).toBeNull();
        expect(line).toHaveClass("select-text");
        view.unmount();
      } finally {
        updater.status = "idle";
        updater.version = null;
        updater.error = null;
      }
    }
    updater.installed = null;
  });

  it("says nothing about the installed version while it is unknown", () => {
    updater.installed = null;
    render(PreferencesModal);
    const region = screen.getByRole("region", { name: "Updates" });
    expect(region).not.toHaveTextContent("installed");
  });

  it("keeps 'Install update' on its button while downloading and says so beside it", () => {
    updater.status = "downloading";
    updater.version = "0.11.0";
    try {
      render(PreferencesModal);
      const region = screen.getByRole("region", { name: "Updates" });
      // Pending swaps the icon for a spinner; the name and the label stay (§7, §9.3).
      const install = within(region).getByRole("button", { name: "Install update" });
      expect(install).toHaveAttribute("aria-busy", "true");
      // The overlay spinner of an icon-less button would hide the label (opacity 0).
      expect(within(install).getByText("Install update")).not.toHaveClass("opacity-0");
      expect(within(region).getByText("Downloading update 0.11.0…")).toBeInTheDocument();
    } finally {
      updater.status = "idle";
      updater.version = null;
    }
  });
});

describe("OnboardingModal", () => {
  it("lists each cluster in its own tint", async () => {
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    const avatars = screen.getAllByTestId("identity-avatar");
    expect(avatars.map((a) => a.getAttribute("style"))).toEqual([
      expect.stringContaining("--cl-hue-blue"),
      expect.stringContaining("--cl-hue-magenta"),
    ]);
    // On the overlay the resting disc is the tonal container: a surface tone would vanish.
    expect(avatars.map((a) => a.dataset.surface)).toEqual(["container", "container"]);
  });

  it("keeps a cut cluster name whole in its title (§9.2)", async () => {
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    const list = screen.getByRole("list", { name: "Clusters" });
    expect(within(list).getByText("prod")).toHaveAttribute("title", "prod");
    expect(within(list).getByText("staging")).toHaveAttribute("title", "staging");
  });

  it("walks the three steps and finishes with the seen flag", async () => {
    app.onboardingOpen = true;
    render(OnboardingModal);
    expect(screen.getByText("Welcome to CubeLite")).toBeInTheDocument();
    expect(screen.getByText("2 contexts found")).toBeInTheDocument();
    // Progress is a sentence, not only the dots (Tonal §8.6, §9.3).
    expect(screen.getByText("Step 1 of 3")).toBeInTheDocument();
    await fireEvent.click(screen.getByText("Continue"));
    expect(screen.getByText("Your clusters")).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 3")).toBeInTheDocument();
    await fireEvent.click(screen.getByText("Continue"));
    expect(screen.getByText("Keyboard first")).toBeInTheDocument();
    expect(screen.getByText("Step 3 of 3")).toBeInTheDocument();
    await fireEvent.click(screen.getByText("Start using CubeLite"));
    expect(settings.onboardingSeen.value).toBe(true);
    expect(app.onboardingOpen).toBe(false);
  });

  // Keyboard focus (#628): in on open, kept inside, the page behind inert, back on close.
  it("takes the focus to its heading, keeps Tab inside and the page behind inert, and gives the focus back", async () => {
    const behind = document.createElement("button");
    behind.textContent = "Behind";
    document.body.append(behind);
    behind.focus();
    app.onboardingOpen = true;
    const { unmount } = render(OnboardingModal);
    await tick();
    await Promise.resolve();
    expect(screen.getByRole("heading", { name: "Welcome to CubeLite" })).toHaveFocus();
    expect(behind.closest("[inert]")).not.toBeNull();

    const tab = (back = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: back, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(event);
    };
    tab(true);
    expect(screen.getByRole("button", { name: "Continue" })).toHaveFocus();
    tab();
    expect(screen.getByRole("button", { name: "Skip" })).toHaveFocus();

    unmount();
    await Promise.resolve();
    expect(behind.closest("[inert]")).toBeNull();
    expect(behind).toHaveFocus();
    behind.remove();
  });

  it("puts the focus on the new step's heading when the control that had it goes with the step", async () => {
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    const cont = screen.getByRole("button", { name: "Continue" });
    cont.focus();
    await fireEvent.click(cont);
    // The last step has "Start using CubeLite" in place of Continue.
    await Promise.resolve();
    expect(screen.getByRole("heading", { name: "Keyboard first" })).toHaveFocus();
  });

  // #630: no context at all, or more than the five the list shows.
  const contexts = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `ctx-${i + 1}`,
      cluster_server: `https://ctx-${i + 1}:6443`,
      namespace: "default",
      is_active: i === 0,
    }));

  it("with no context, says none was found and where CubeLite reads, with no success mark", async () => {
    clusters.contexts = [];
    app.kubeconfigOrigin = "default";
    app.onboardingOpen = true;
    render(OnboardingModal);
    const dialog = screen.getByRole("dialog", { name: "Welcome to CubeLite" });
    expect(within(dialog).queryByText(/\d+ contexts? found/)).toBeNull();
    expect(within(dialog).getByText("No kubeconfig context found")).toBeInTheDocument();
    // A warning, by its shape and its word, never the success check.
    expect(dialog.querySelector('[data-glyph="warn"]')).not.toBeNull();
    expect(dialog.querySelector(".text-success")).toBeNull();
    expect(
      within(dialog).getByText(
        "CubeLite reads the files in KUBECONFIG when it is set, otherwise ~/.kube/config and the other kubeconfig files in ~/.kube.",
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["env", "CubeLite reads the files listed in KUBECONFIG."],
    ["custom", "CubeLite reads the files listed in Preferences, in place of KUBECONFIG and ~/.kube."],
  ] as const)("with no context and the files from %s, says where it reads", (origin, sentence) => {
    clusters.contexts = [];
    app.kubeconfigOrigin = origin;
    app.onboardingOpen = true;
    render(OnboardingModal);
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it("with no context, the clusters step says what to do and opens Preferences on the kubeconfig files", async () => {
    clusters.contexts = [];
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    expect(screen.getByRole("heading", { name: "Your clusters" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Clusters" })).toBeNull();
    expect(
      screen.getByText("No clusters yet. Add a context to your kubeconfig, or pick another kubeconfig file in Preferences."),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Open Preferences" }));
    expect(app.preferencesOpen).toBe(true);
    expect(app.preferencesSection).toBe("kubeconfig");
  });

  it("with 14 contexts, lists five and says how many more there are", async () => {
    clusters.contexts = contexts(14);
    app.onboardingOpen = true;
    render(OnboardingModal);
    expect(screen.getByText("14 contexts found")).toBeInTheDocument();
    await fireEvent.click(screen.getByText("Continue"));
    const list = screen.getByRole("list", { name: "Clusters" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByText("and 9 more")).toBeInTheDocument();
  });

  it("with five contexts or fewer, says nothing more", async () => {
    clusters.contexts = contexts(5);
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    expect(within(screen.getByRole("list", { name: "Clusters" })).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.queryByText(/more$/)).toBeNull();
  });

  // #630 review: a kubeconfig that cannot be read is not "no context found".
  it("with a kubeconfig that cannot be read, says so with the error and what to do", async () => {
    clusters.contexts = [];
    clusters.error = "failed to parse kubeconfig: did not find expected key at line 3";
    clusters.errorKind = "unreadable";
    app.kubeconfigOrigin = "default";
    app.onboardingOpen = true;
    render(OnboardingModal);
    const dialog = screen.getByRole("dialog", { name: "Welcome to CubeLite" });
    expect(within(dialog).getByText("Could not read the kubeconfig")).toBeInTheDocument();
    expect(dialog.querySelector('[data-glyph="err"]')).not.toBeNull();
    expect(within(dialog).getByText("failed to parse kubeconfig: did not find expected key at line 3")).toBeInTheDocument();
    expect(within(dialog).queryByText("No kubeconfig context found")).toBeNull();
    expect(dialog.querySelector(".text-success")).toBeNull();
    await fireEvent.click(screen.getByText("Continue"));
    expect(
      screen.getByText("The kubeconfig could not be read. Fix the file, or pick other kubeconfig files in Preferences."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^No clusters yet/)).toBeNull();
    expect(screen.getByRole("button", { name: "Open Preferences" })).toBeInTheDocument();
  });

  // #740: told by the error's kind, whatever its words.
  it("with no kubeconfig file at all, says no context was found", () => {
    clusters.contexts = [];
    clusters.error = "no kubeconfig here";
    clusters.errorKind = "missing";
    app.onboardingOpen = true;
    render(OnboardingModal);
    expect(screen.getByText("No kubeconfig context found")).toBeInTheDocument();
    expect(screen.queryByText("Could not read the kubeconfig")).toBeNull();
  });

  it("with a custom list that could not be loaded, shows the listed files, not ~/.kube/config", () => {
    clusters.contexts = [];
    app.kubeconfigOrigin = "custom";
    app.kubeconfigPath = "";
    settings.kubeconfigPaths.value = ["/home/u/a.yaml", "/home/u/b.yaml"];
    app.onboardingOpen = true;
    render(OnboardingModal);
    const dialog = screen.getByRole("dialog", { name: "Welcome to CubeLite" });
    expect(within(dialog).getByText("/home/u/a.yaml, /home/u/b.yaml")).toHaveAttribute("title", "/home/u/a.yaml, /home/u/b.yaml");
    expect(within(dialog).queryByText(/~\/\.kube\/config$/)).toBeNull();
  });

  it("with no context, the clusters step has no line about the clusters' colours", async () => {
    clusters.contexts = [];
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    expect(screen.queryByText(/stable identity color/)).toBeNull();
  });

  it("puts the focus on the step's heading when Open Preferences goes because contexts arrived", async () => {
    clusters.contexts = [];
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Continue"));
    screen.getByRole("button", { name: "Open Preferences" }).focus();
    clusters.contexts = contexts(2);
    await tick();
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: "Open Preferences" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Your clusters" })).toHaveFocus();
  });

  it("skip marks onboarding as seen", async () => {
    app.onboardingOpen = true;
    render(OnboardingModal);
    await fireEvent.click(screen.getByText("Skip"));
    expect(settings.onboardingSeen.value).toBe(true);
    expect(app.onboardingOpen).toBe(false);
  });
});

// #629: Esc cancels a switch before it closes any overlay, so the connecting
// overlay is the topmost layer, whatever is open under it.
describe("ConnectingOverlay", () => {
  afterEach(() => {
    app.connecting = null;
  });

  it("is drawn above every overlay, however deep they stack", async () => {
    app.connecting = "staging";
    render(ConnectingOverlay);
    await tick();
    const overlay = screen.getByRole("status");
    expect(overlay).toHaveClass(`z-${TOP_Z}`);
    expect(overlayZ(1000).card).toBeLessThan(TOP_Z);
    expect(overlayZ(1000).backdrop).toBeLessThan(TOP_Z);
  });

  it("holds the keyboard over an open dialog, its Cancel live, and gives it back when the switch ends", async () => {
    render(DeletePodDialog, { props: { pod, cluster: "prod", onCancel: vi.fn(), onConfirm: vi.fn() } });
    await tick();
    const dialog = screen.getByRole("dialog", { name: "Delete Pod" });
    const cancelDelete = within(dialog).getByRole("button", { name: "Cancel" });
    cancelDelete.focus();

    render(ConnectingOverlay);
    app.connecting = "staging";
    await tick();
    const overlay = screen.getByRole("status");
    expect(dialog.closest("[inert]")).not.toBeNull();
    expect(overlay.closest("[inert]")).toBeNull();
    // The focus leaves the dialog's control, which would still take Enter or Space.
    await Promise.resolve();
    expect(overlay.contains(document.activeElement)).toBe(true);
    // On the overlay itself, not on its Cancel: no ring shows for a moment.
    expect(within(overlay).getByRole("button", { name: "Cancel" })).not.toHaveFocus();

    app.connecting = null;
    await tick();
    await Promise.resolve();
    expect(dialog.closest("[inert]")).toBeNull();
    expect(cancelDelete).toHaveFocus();
  });
});
