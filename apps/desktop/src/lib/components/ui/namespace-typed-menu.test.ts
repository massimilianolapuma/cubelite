import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", async (original) => ({
  ...(await original<typeof import("#lib/tauri.ts")>()),
  listPods: vi.fn(async () => []),
  listEvents: vi.fn(async () => []),
  listDeployments: vi.fn(async () => []),
  listNamespaces: vi.fn(async () => {
    throw "namespaces is forbidden";
  }),
  listPodMetrics: vi.fn(async () => []),
  clusterCapacity: vi.fn(async () => []),
  watchResources: vi.fn(async () => "w"),
  unwatchResources: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { listPods, watchResources } from "#lib/tauri.ts";
import { closeMenus } from "#lib/escape-key.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import { namespaceAccess } from "#lib/stores/namespace-access.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import ListStateBlock from "./ListStateBlock.svelte";
import NamespaceDropdown from "./NamespaceDropdown.svelte";

// The namespace menu without the namespace list (#764). The keyboard, the focus
// and the sizes are checked in real browsers (tests/e2e/namespace-rbac.spec.ts).

beforeEach(() => {
  vi.clearAllMocks();
  resources.clear();
  namespaceAccess.reset();
  app.kubeconfigPath = "/kc";
  app.activeCluster = "prod";
  app.connecting = null;
  app.view = "pods";
  app.namespaceMenuOpen = false;
  app.selectNamespace("team-a");
  clusters.contexts = [{ name: "prod", cluster_server: "https://prod:6443", namespace: "team-a", is_active: true }];
  resources.namespacesForbidden = true;
});

const field = () => screen.findByRole("combobox", { name: "Type a namespace" });
const options = () => screen.queryAllByRole("option").map((o) => o.textContent?.replace(/\s+/g, " ").trim());

async function open() {
  render(NamespaceDropdown);
  await fireEvent.click(screen.getByRole("button", { name: /^Namespace/ }));
  return field();
}

describe("the namespace menu without the namespace list", () => {
  it("offers all, the context's namespace and the typed ones, under why there is no list", async () => {
    namespaceAccess.remember("prod", "team-b");
    namespaceAccess.remember("other", "not-here");
    await open();
    expect(options()).toEqual(["all namespaces", "team-a kubeconfig 0", "team-b"]);
    expect(screen.getByText(/You are not allowed to list namespaces on prod/)).toBeInTheDocument();
    expect(screen.getByRole("listbox", { name: "Namespaces on prod" })).toBeInTheDocument();
  });

  it("says All is not allowed once the cluster has refused it", async () => {
    namespaceAccess.setAllRefused("prod", true);
    await open();
    expect(options()[0]).toBe("all namespaces not allowed");
  });

  it("a typed name loads and watches that namespace only, and closes", async () => {
    const input = await open();
    await fireEvent.input(input, { target: { value: "team-c" } });
    expect(options()).toEqual(["Add team-c"]);
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(app.namespace).toBe("team-c");
    expect(namespaceAccess.typedOn("prod")).toEqual(["team-c"]);
    expect(listPods).toHaveBeenCalledWith("/kc", "team-c", "prod");
    await waitFor(() => expect(watchResources).toHaveBeenCalledWith("/kc", "pod", "team-c", "prod"));
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("an invalid name is never sent: the rule is shown instead of a row", async () => {
    const input = await open();
    await fireEvent.input(input, { target: { value: "../secrets" } });
    expect(options()).toEqual([]);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(/A namespace name has lowercase letters/);
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(app.namespace).toBe("team-a");
    expect(listPods).not.toHaveBeenCalled();
  });

  it("a list refused while the menu is open does not change it under the user", async () => {
    resources.namespacesForbidden = false;
    render(NamespaceDropdown);
    await fireEvent.click(screen.getByRole("button", { name: /^Namespace/ }));
    await screen.findByRole("menu");
    resources.namespacesForbidden = true;
    await Promise.resolve();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    app.namespaceMenuOpen = false;
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await fireEvent.click(screen.getByRole("button", { name: /^Namespace/ }));
    expect(await field()).toBeInTheDocument();
  });

  it("closeMenus closes it at once, whatever is typed, and its chip has the focus", async () => {
    const input = await open();
    await fireEvent.input(input, { target: { value: "te" } });
    closeMenus();
    expect(screen.getByRole("button", { name: /^Namespace/, hidden: true })).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });
});

describe("the forbidden state of a list", () => {
  it("with a hint, its button opens the namespace menu", async () => {
    render(ListStateBlock, {
      props: { state: { kind: "forbidden", title: "You are not allowed.", hint: "Choose one." }, plural: "pods" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Choose namespace" }));
    expect(app.namespaceMenuOpen).toBe(true);
  });

  it("without one, it offers nothing", () => {
    render(ListStateBlock, { props: { state: { kind: "forbidden", title: "You are not allowed." }, plural: "nodes" } });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
