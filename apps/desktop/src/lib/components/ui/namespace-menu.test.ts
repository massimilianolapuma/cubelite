import { beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { flushSync } from "svelte";

const ok = vi.hoisted(() => async () => ({ items: [], failed: [] }));
vi.mock("#lib/tauri.ts", async (original) => ({
  ...(await original<typeof import("#lib/tauri.ts")>()),
  listPods: vi.fn(ok),
  listEvents: vi.fn(ok),
  listDeployments: vi.fn(ok),
  listNamespaces: vi.fn(async () => []),
  listPodMetrics: vi.fn(ok),
  clusterCapacity: vi.fn(async () => []),
  watchResources: vi.fn(async () => "w"),
  unwatchResources: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { listNamespaces, listPods, watchResources, type PodInfo } from "#lib/tauri.ts";
import { closeMenus } from "#lib/escape-key.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import { namespaceAccess } from "#lib/stores/namespace-access.svelte.ts";
import { namespaceMemory } from "#lib/stores/namespace-memory.svelte.ts";
import { resources } from "#lib/stores/resources.svelte.ts";
import { installLocalStorageMock } from "#lib/stores/storage-mock.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import NamespaceDropdown from "./NamespaceDropdown.svelte";

// The namespace menu (#704): what it lists, what the keys and the two click
// zones do, and that a change applies once, on closing. Sizes, scrolling and the
// real focus are checked in browsers (tests/e2e/namespace-menu.spec.ts).

const SHOP = ["shop-api", "shop-web", "shop-workers"];
const NAMES = ["default", "kube-system", "payments", ...SHOP];
const named = (names: string[]) => names.map((name) => ({ name, phase: "Active" }));
const pod = (namespace: string, name: string) => ({ namespace, name, phase: "Running", labels: {} }) as unknown as PodInfo;

beforeEach(() => {
  installLocalStorageMock();
  namespaceMemory.turnOff();
  resources.clear();
  namespaceAccess.reset();
  app.kubeconfigPath = "/kc";
  app.activeCluster = "prod";
  app.connecting = null;
  app.view = "pods";
  app.namespaceMenuOpen = false;
  app.selectNamespaces(null);
  clusters.contexts = [{ name: "prod", cluster_server: "https://prod:6443", namespace: "default", is_active: true }];
  resources.namespaces = named(NAMES);
  vi.clearAllMocks();
  vi.mocked(listNamespaces).mockImplementation(async () => named(NAMES));
});

const chip = () => screen.getByRole("button", { name: /^Namespace/, hidden: true });
const field = () => screen.getByRole<HTMLInputElement>("combobox");
const option = (name: RegExp | string) => screen.getByRole("option", { name });
const rows = () => screen.queryAllByRole("option").map((o) => o.textContent!.replace(/\s+/g, " ").trim());
const checked = () =>
  screen
    .queryAllByRole("option", { selected: true })
    .map((o) => o.textContent!.replace(/\s+/g, " ").trim());
const highlighted = () => document.querySelector('[role="option"][data-highlighted]')?.textContent?.replace(/\s+/g, " ").trim();
const box = (name: RegExp | string) => option(name).querySelector("[data-box]")!;
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(field(), { key, ...init });
const type = (value: string) => fireEvent.input(field(), { target: { value } });
const status = () => within(screen.getByRole("dialog", { name: "Namespace" })).getByRole("status").textContent;
/** The sets asked for: one entry for each load. */
const loads = () => vi.mocked(listPods).mock.calls.map((c) => c[1]);
/** Gone from the page: a role query also misses it while it is being placed. */
const closed = () => waitFor(() => expect(document.querySelector("[data-namespace-menu]")).toBeNull());

async function open(selected: string[] | null = null) {
  app.selectNamespaces(selected);
  render(NamespaceDropdown);
  await fireEvent.click(chip());
  await screen.findByRole("combobox");
}

describe("the chip", () => {
  it.each([
    [null, "Namespace: all namespaces", "Namespace all", "All namespaces"],
    [["shop-api"], "Namespace: shop-api", "Namespace shop-api", "shop-api"],
    [SHOP, "Namespaces: shop-api, shop-web and shop-workers", "Namespaces shop-api +2", "shop-api, shop-web and shop-workers"],
    [NAMES, "Namespaces: 6 selected, default, kube-system, payments and 3 more", "Namespaces default +5", "default, kube-system, payments, shop-api, shop-web and shop-workers"],
  ])("%j", (selected, name, text, title) => {
    app.selectNamespaces(selected);
    render(NamespaceDropdown);
    expect(chip()).toHaveAccessibleName(name);
    expect(chip()).toHaveTextContent(new RegExp(`^${text.replace("+", "\\+")}$`));
    expect(chip().querySelector("[title]")).toHaveAttribute("title", title);
    // Not read again after the name.
    expect(chip()).not.toHaveAccessibleDescription();
    expect(chip()).toHaveAttribute("aria-haspopup", "listbox");
    expect(chip()).toHaveAttribute("aria-expanded", "false");
  });

  it("the down arrow opens the menu", async () => {
    render(NamespaceDropdown);
    await fireEvent.keyDown(chip(), { key: "ArrowDown" });
    expect(await screen.findByRole("combobox", { name: "Filter namespaces" })).toHaveFocus();
  });
});

describe("what it lists", () => {
  it("all namespaces, the selected ones, then the others", async () => {
    await open(["shop-web", "payments"]);
    expect(rows()).toEqual(["All namespaces", "payments", "shop-web", "default", "kube-system", "shop-api", "shop-workers"]);
    expect(checked()).toEqual(["payments", "shop-web"]);
    expect(screen.getByRole("listbox", { name: "Namespaces on prod" })).toHaveAttribute("aria-multiselectable", "true");
    expect(option("All namespaces")).toHaveAccessibleDescription("Clears the others");
    expect(highlighted()).toBe("payments");
    expect(screen.getByText(/2 selected · Enter only this · Space remove/)).toBeInTheDocument();
  });

  it("the order stays while it is open: ticks, unticks and a new namespace list move no row", async () => {
    await open(["shop-web"]);
    await fireEvent.click(box("payments"));
    await fireEvent.click(box("shop-web"));
    expect(rows()).toEqual(["All namespaces", "shop-web", "default", "kube-system", "payments", "shop-api", "shop-workers"]);
    vi.mocked(listNamespaces).mockImplementation(async () => named(["another", ...NAMES]));
    await resources.load();
    flushSync();
    expect(rows()).toEqual(["All namespaces", "shop-web 0 pods", "another", "default", "kube-system", "payments", "shop-api", "shop-workers"]);
  });

  it("the highlight stays on its row by name when rows appear or go", async () => {
    await open();
    await press("End");
    await press("ArrowUp");
    expect(highlighted()).toBe("shop-web");
    resources.namespaces = named(["aaa", "bbb", ...NAMES]);
    flushSync();
    expect(highlighted()).toBe("shop-web");
    expect(field()).toHaveAttribute("aria-activedescendant", option("shop-web").id);
    resources.namespaces = named(["shop-web", "zzz"]);
    flushSync();
    expect(highlighted()).toBe("shop-web");
    // Its own row gone: the one in its place.
    resources.namespaces = named(["zzz"]);
    flushSync();
    expect(highlighted()).toBe("zzz");
  });

  it("counts: live for the selected, of the last look at all for the others, none when unknown", async () => {
    vi.mocked(listPods).mockResolvedValueOnce({ items: [pod("shop-api", "a"), pod("payments", "b")], failed: [] });
    await resources.load();
    vi.mocked(listPods).mockResolvedValueOnce({ items: [pod("shop-api", "a"), pod("shop-api", "c")], failed: [] });
    app.selectNamespaces(["shop-api"]);
    await resources.load();
    await open(["shop-api"]);
    // The sum of the rows under it, not the 2 of the last look at all.
    expect(rows()[0]).toBe("All namespaces 3 pods");
    // One that nobody counted has no number; nor has all, which it is part of.
    resources.namespaces = named([...NAMES, "young"]);
    flushSync();
    expect(rows()).toEqual([
      "All namespaces",
      "shop-api2 pods",
      "default0 pods",
      "kube-system0 pods",
      "payments1 pod",
      "shop-web0 pods",
      "shop-workers0 pods",
      "young",
    ].map((r) => r.replace(/(\d+ pods?)$/, " $1")));
  });

  it("a namespace called constructor is one like any other", async () => {
    resources.namespaces = named(["constructor", "default"]);
    await open();
    expect(rows()).toEqual(["All namespaces", "constructor", "default"]);
    await fireEvent.click(box("constructor"));
    expect(checked()).toEqual(["constructor"]);
  });

  it("a selected namespace that is gone stays checked and says so, until it is unchecked", async () => {
    await open(["shop-old", "shop-api"]);
    expect(rows().slice(0, 3)).toEqual(["All namespaces", "shop-api", "shop-old not on this cluster"]);
    expect(option(/shop-old/).querySelector('svg[data-glyph="warn"]')).not.toBeNull();
    expect(checked()).toContain("shop-old not on this cluster");
    await fireEvent.click(box(/shop-old/));
    app.namespaceMenuOpen = false;
    await closed();
    expect(app.namespaces).toEqual(["shop-api"]);
    await fireEvent.click(chip());
    expect(rows()).not.toContain("shop-old not on this cluster");
  });

  it("one ticked here and deleted while the menu is open keeps its row", async () => {
    await open();
    await fireEvent.click(box("payments"));
    resources.namespaces = named(NAMES.filter((n) => n !== "payments"));
    flushSync();
    expect(checked()).toEqual(["payments not on this cluster"]);
    // Also once unchecked: a row does not go from under the pointer.
    await fireEvent.click(box(/payments/));
    expect(rows()).toContain("payments not on this cluster");
  });

  it("a namespace list that was not read says nothing is gone", async () => {
    resources.namespaces = [];
    await open(["shop-api"]);
    expect(rows()).toEqual(["All namespaces", "shop-api"]);
  });
});

describe("the two click zones", () => {
  it("the name shows only that namespace and closes", async () => {
    await open(["shop-web"]);
    await fireEvent.click(within(option("payments")).getByText("payments"));
    await closed();
    expect(app.namespaces).toEqual(["payments"]);
    expect(loads()).toEqual([["payments"]]);
    await waitFor(() => expect(vi.mocked(watchResources).mock.calls.map((c) => [c[1], c[2]])).toEqual([["pod", ["payments"]], ["deployment", ["payments"]]]));
  });

  it("the box adds and removes, keeps the menu open, and the chip shows it before it applies", async () => {
    await open(["shop-api"]);
    await fireEvent.click(box("shop-web"));
    await fireEvent.click(box("shop-workers"));
    expect(checked()).toEqual(SHOP.toSorted());
    expect(chip()).toHaveAccessibleName("Namespaces: shop-api, shop-web and shop-workers");
    expect(chip()).toHaveTextContent("shop-api +2");
    expect(status()).toBe("3 namespaces selected");
    // Not yet applied.
    expect(app.namespaces).toEqual(["shop-api"]);
    expect(loads()).toEqual([]);
  });

  it("checking one under all namespaces starts a set of one; unchecking the last is all namespaces", async () => {
    await open();
    expect(checked()).toEqual(["All namespaces"]);
    await fireEvent.click(box("payments"));
    expect(checked()).toEqual(["payments"]);
    expect(status()).toBe("1 namespace selected");
    await fireEvent.click(box("payments"));
    expect(checked()).toEqual(["All namespaces"]);
    expect(status()).toBe("All namespaces");
  });

  it("all namespaces has one zone: it is chosen, clears the others and closes", async () => {
    await open(SHOP);
    await fireEvent.click(option("All namespaces").querySelector(".round-mark")!);
    await closed();
    expect(app.namespaces).toBeNull();
    expect(loads()).toEqual([null]);
  });

  it("a press leaves the focus in the field", async () => {
    await open();
    // false: the press was prevented, and with it the move of the focus.
    expect(await fireEvent.mouseDown(box("payments"))).toBe(false);
    expect(await fireEvent.mouseDown(document.querySelector("[data-namespace-keys]")!)).toBe(false);
    expect(await fireEvent.mouseDown(field())).toBe(true);
  });
});

describe("the keyboard", () => {
  it("Space adds or removes the highlighted row and stays; Enter is only this one", async () => {
    await open(["shop-api"]);
    await press("End");
    await press(" ");
    expect(checked()).toEqual(["shop-api", "shop-workers"]);
    await press("ArrowUp");
    await press("Enter");
    await closed();
    expect(app.namespaces).toEqual(["shop-web"]);
    expect(loads()).toEqual([["shop-web"]]);
  });

  it("Space on all namespaces clears the others and stays; it cannot be unchecked", async () => {
    await open(SHOP);
    await press("Home");
    await press(" ");
    expect(checked()).toEqual(["All namespaces"]);
    await press(" ");
    expect(checked()).toEqual(["All namespaces"]);
    expect(screen.getByRole("combobox")).toBeInTheDocument();
  });

  it("a key held down does not act again: the Enter that opened the menu does not choose in it", async () => {
    await open(["shop-api"]);
    expect(await press("Enter", { repeat: true })).toBe(false);
    expect(await press(" ", { repeat: true })).toBe(false);
    expect(checked()).toEqual(["shop-api"]);
    expect(app.namespaceMenuOpen).toBe(true);
  });

  it("the Enter that commits an input method's text is not the menu's, nor its Esc", async () => {
    await open();
    await type("pay");
    // WebKit sends it after the composition has ended, told only by its code.
    for (const ime of [{ keyCode: 229 }, { isComposing: true }]) {
      await press("Enter", ime);
      await press("Escape", ime);
      expect(app.namespaceMenuOpen).toBe(true);
      expect(field().value).toBe("pay");
    }
  });

  it.each([{ shiftKey: true }, { altKey: true }, { ctrlKey: true }])("a space with %j is not typed, and does nothing", async (keys) => {
    await open(["payments"]);
    expect(await press(" ", keys)).toBe(false);
    expect(checked()).toEqual(["payments"]);
  });

  it("a click takes the highlight, also when the pointer did not move to it", async () => {
    await open();
    await fireEvent.click(box("payments"));
    expect(highlighted()).toBe("payments");
  });

  it("the footer says what the keys do on the highlighted row", async () => {
    const keys = () => document.querySelector("[data-namespace-keys]")!.textContent!.replace(/\s+/g, " ").trim();
    await open(["shop-web"]);
    expect(keys()).toBe("1 selected · Enter only this · Space remove");
    await press("ArrowDown");
    expect(keys()).toBe("1 selected · Enter only this · Space add");
    await press("Home");
    expect(keys()).toBe("1 selected · Enter show all · Space check");
    await press(" ");
    expect(keys()).toBe("All namespaces · Enter show all");
    await type("shop");
    expect(keys()).toBe("All namespaces · Enter or Space check them");
    await press(" ");
    expect(keys()).toBe("3 selected · Enter or Space uncheck them");
    await type("nope");
    expect(keys()).toBe("3 selected");
  });

  it("what the footer says is not read out again on each row", async () => {
    await open(["shop-web"]);
    const words = "Enter shows only the highlighted namespace, Space adds or removes it.";
    expect(field()).toHaveAccessibleDescription(words);
    await press("Home");
    await press(" ");
    expect(field()).toHaveAccessibleDescription(words);
  });

  it("pages, first and last", async () => {
    await open();
    await press("PageDown");
    expect(highlighted()).toBe("shop-web");
    await press("PageDown");
    expect(highlighted()).toBe("shop-workers");
    await press("PageUp");
    expect(highlighted()).toBe("default");
    await press("PageUp");
    expect(highlighted()).toBe("All namespaces");
  });

  it("Tab closes and applies", async () => {
    await open();
    await press("End");
    await press(" ");
    await press("Tab");
    await closed();
    expect(loads()).toEqual([["shop-workers"]]);
  });
});

describe("filtering", () => {
  it("shows what matches, whatever the case, without all namespaces; the first row checks them all", async () => {
    await open(["shop-web"]);
    await type("SHOP");
    expect(rows()).toEqual(["Check the 3 shown", "shop-web", "shop-api", "shop-workers"]);
    expect(status()).toBe("3 namespaces match");
    expect(highlighted()).toBe("Check the 3 shown");
    expect(option("Check the 3 shown")).toHaveAttribute("aria-selected", "false");
    // Enter and Space do the same here, and stay.
    await press("Enter");
    expect(checked()).toEqual(["Uncheck the 3 shown", "shop-web", "shop-api", "shop-workers"]);
    expect(status()).toBe("3 namespaces selected");
    await press(" ");
    expect(checked()).toEqual([]);
    expect(screen.getByText(/^All namespaces ·/)).toBeInTheDocument();
    await press("Enter");
    // Esc clears the field, then closes, and what was checked applies.
    await press("Escape");
    expect(field().value).toBe("");
    expect(rows()[0]).toBe("All namespaces");
    await press("Escape");
    await closed();
    expect(app.namespaces).toEqual(SHOP);
    expect(loads()).toEqual([SHOP]);
  });

  it("keeps what the filter hides: it only touches what is shown", async () => {
    await open(["payments"]);
    await type("shop");
    await press("Enter");
    expect(chip()).toHaveTextContent("payments +3");
    await press("Enter");
    expect(chip()).toHaveAccessibleName("Namespace: payments");
  });

  it("one match is highlighted alone: Enter shows only it", async () => {
    await open();
    await type("pay");
    expect(rows()).toEqual(["payments"]);
    expect(status()).toBe("1 namespace matches");
    await press("Enter");
    await closed();
    expect(app.namespaces).toEqual(["payments"]);
  });

  it("a text that is a whole name highlights it, not the first row", async () => {
    resources.namespaces = named(["shop", ...NAMES]);
    await open();
    await type("shop");
    expect(highlighted()).toBe("shop");
  });

  it("no match: says so, and Enter and Space do nothing", async () => {
    await open(["payments"]);
    await type("shop-x");
    expect(rows()).toEqual([]);
    expect(screen.getAllByText('No namespace matches "shop-x"')).toHaveLength(2);
    expect(field()).not.toHaveAttribute("aria-activedescendant");
    expect(field()).not.toHaveAttribute("aria-invalid");
    await press("Enter");
    await press(" ");
    expect(app.namespaceMenuOpen).toBe(true);
    // The disc clears the field.
    await fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(rows()).toHaveLength(7);
    expect(highlighted()).toBe("payments");
    expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
  });
});

describe("a change applies once, when the menu closes", () => {
  it.each<[string, () => unknown]>([
    ["Esc", () => press("Escape")],
    ["Esc from the palette's way", () => closeMenus()],
    ["the state set from anywhere", () => (app.namespaceMenuOpen = false)],
    ["Tab", () => press("Tab")],
    ["a click on the chip", () => fireEvent.click(chip())],
    [
      "a click outside",
      async () => {
        await fireEvent.pointerDown(document.body, { button: 0, clientX: 900, clientY: 900 });
        await fireEvent.pointerUp(document.body);
      },
    ],
  ])("%s", async (_how, close) => {
    await open(["shop-api"]);
    await fireEvent.click(box("shop-web"));
    await fireEvent.click(box("payments"));
    await close();
    await closed();
    expect(app.namespaces).toEqual(["payments", "shop-api", "shop-web"]);
    await waitFor(() => expect(watchResources).toHaveBeenCalledTimes(2));
    expect(loads()).toEqual([["payments", "shop-api", "shop-web"]]);
    // And not again at the next visit.
    await fireEvent.click(chip());
    await press("Escape");
    await closed();
    expect(loads()).toHaveLength(1);
    expect(watchResources).toHaveBeenCalledTimes(2);
  });

  it("nothing reloads for a set that is the one shown", async () => {
    await open(["shop-api"]);
    await fireEvent.click(box("shop-web"));
    await fireEvent.click(box("shop-web"));
    await press("Escape");
    await closed();
    await fireEvent.click(chip());
    await press("Enter");
    await closed();
    expect(app.namespaces).toEqual(["shop-api"]);
    expect(loads()).toEqual([]);
    expect(watchResources).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    ["the active cluster changed", () => (app.activeCluster = "other")],
    ["a switch started", () => (app.connecting = "other")],
    [
      "a switch started as it closed",
      () => {
        app.namespaceMenuOpen = false;
        app.connecting = "other";
      },
    ],
    ["a kubeconfig reload made the context another server", () => app.repointed(["prod"])],
  ])("dropped: %s", async (_when, change) => {
    await open(["shop-api"]);
    await fireEvent.click(box("payments"));
    change();
    await closed();
    expect(app.namespaceMenuOpen).toBe(false);
    expect(app.namespaces).toEqual(["shop-api"]);
    expect(loads()).toEqual([]);
  });

  it("a change made while its load runs: the watches start for the last one only", async () => {
    let answer = () => {};
    vi.mocked(listPods).mockImplementationOnce(() => new Promise((done) => (answer = () => done({ items: [], failed: [] }))));
    await open();
    await fireEvent.click(screen.getByText("payments"));
    await closed();
    await fireEvent.click(chip());
    await fireEvent.click(screen.getByText("default"));
    await closed();
    await waitFor(() => expect(watchResources).toHaveBeenCalledTimes(2));
    answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(vi.mocked(watchResources).mock.calls.map((c) => c[2])).toEqual([["default"], ["default"]]);
  });

  it("back to the first one while its load still runs: the watches start once", async () => {
    const answers: (() => void)[] = [];
    vi.mocked(listPods).mockImplementation(() => new Promise((done) => answers.push(() => done({ items: [], failed: [] }))));
    try {
      await open();
      for (const name of ["payments", "default", "payments"]) {
        if (!app.namespaceMenuOpen) await fireEvent.click(chip());
        await fireEvent.click(option(name).querySelector("[title]")!);
        await closed();
      }
      expect(loads()).toEqual([["payments"], ["default"], ["payments"]]);
      // The last answer first: the others find their namespaces shown again.
      answers[2]();
      await waitFor(() => expect(watchResources).toHaveBeenCalledTimes(2));
      answers[0]();
      answers[1]();
      await new Promise((r) => setTimeout(r, 20));
      expect(vi.mocked(watchResources).mock.calls.map((c) => c[2])).toEqual([["payments"], ["payments"]]);
    } finally {
      vi.mocked(listPods).mockImplementation(ok);
    }
  });
});

describe("remembering (#704)", () => {
  it("a change is remembered once, on the cluster of the menu; looking is not one", async () => {
    app.rememberNamespaces(true);
    namespaceMemory.forgetAll();
    const store = vi.spyOn(namespaceMemory, "store");
    await open(["shop-api"]);
    store.mockClear();
    namespaceMemory.forgetAll();
    await press("Escape");
    await closed();
    expect(store).not.toHaveBeenCalled();
    await fireEvent.click(chip());
    await fireEvent.click(box("payments"));
    await fireEvent.click(box("default"));
    expect(store).not.toHaveBeenCalled();
    await press("Escape");
    await closed();
    expect(store.mock.calls).toEqual([["prod", ["default", "payments", "shop-api"]]]);
    store.mockRestore();
  });

  it.each<[string, () => unknown]>([
    ["is done", () => (app.activeCluster = "other")],
    ["has started", () => (app.connecting = "other")],
    ["was one of servers, by a kubeconfig reload,", () => app.repointed(["prod"])],
  ])("a change dropped because a switch %s is remembered nowhere", async (_when, change) => {
    await open(["shop-api"]);
    namespaceMemory.turnOn();
    await fireEvent.click(box("payments"));
    change();
    await closed();
    expect(namespaceMemory.count).toBe(0);
  });
});

describe("the remembered namespaces that are gone (#704)", () => {
  const line = () => document.querySelector("[data-left-out]");

  it("one line says which, above the list, and the field is described by it", async () => {
    namespaceAccess.addLeftOut("prod", ["shop-old"]);
    await open(["shop-api"]);
    expect(line()).toHaveTextContent("shop-old is no longer on this cluster, so it was left out.");
    expect(line()!.querySelector('svg[data-glyph="warn"]')).not.toBeNull();
    expect(line()!.compareDocumentPosition(screen.getByRole("listbox")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The focus goes to the field: what it says is read there, before the keys.
    expect(field()).toHaveAccessibleDescription(
      "shop-old is no longer on this cluster, so it was left out. Enter shows only the highlighted namespace, Space adds or removes it.",
    );
    // Not a row.
    expect(rows()).not.toContainEqual(expect.stringContaining("shop-old"));
    expect(highlighted()).toBe("shop-api");
  });

  it("a choice takes the toast of the restore away; the line stays", async () => {
    namespaceMemory.turnOn();
    namespaceMemory.store("prod", ["shop-api", "shop-old"]);
    app.openNamespaces("default");
    await resources.load();
    const told = () => toasts.items.filter((t) => t.message.startsWith("shop-old is no longer on prod"));
    expect(told()).toHaveLength(1);
    render(NamespaceDropdown);
    await fireEvent.click(chip());
    await screen.findByRole("combobox");
    await fireEvent.click(box("payments"));
    expect(told()).toHaveLength(1);
    await press("Escape");
    await closed();
    expect(told()).toHaveLength(0);
    expect(namespaceAccess.leftOutOn("prod")).toEqual(["shop-old"]);
  });

  it("stays after a choice and at the next visit", async () => {
    namespaceAccess.addLeftOut("prod", ["shop-old"]);
    await open(["shop-api"]);
    await fireEvent.click(box("payments"));
    expect(line()).toBeInTheDocument();
    await press("Escape");
    await closed();
    await fireEvent.click(chip());
    expect(line()).toHaveTextContent("shop-old");
  });

  it("of many it names three; the tooltip and a screen reader have them all", async () => {
    namespaceAccess.addLeftOut("prod", Array.from({ length: 30 }, (_, i) => `old-${i + 10}`));
    await open();
    const [seen, heard] = [line()!.querySelector("[data-seen]"), line()!.querySelector(".sr-only")];
    expect(seen).toHaveTextContent("old-10, old-11, old-12 and 27 more are no longer on this cluster, so they were left out.");
    // Said once: the short one is for the eye.
    expect(seen).toHaveAttribute("aria-hidden", "true");
    expect(heard).toHaveTextContent(/^old-10, old-11, old-12, old-13, .*, old-38 and old-39 are no longer on this cluster, so they were left out\.$/);
    expect(field()).toHaveAccessibleDescription(expect.stringContaining("old-38 and old-39 are no longer"));
    expect(line()).toHaveAttribute("title", expect.stringContaining("old-38 and old-39"));
  });

  it("does not say it of one that is back, or that the user has checked again", async () => {
    namespaceAccess.addLeftOut("prod", ["shop-new", "shop-old"]);
    await open(["shop-old"]);
    expect(line()).toHaveTextContent("shop-new is no longer on this cluster");
    resources.namespaces = named([...NAMES, "shop-new"]);
    flushSync();
    expect(line()).toBeNull();
    expect(field()).toHaveAccessibleDescription(/^Enter shows only/);
  });
});

describe("a remembered namespace found gone while the menu is open (#704)", () => {
  /** The menu open on `remembered`, before the cluster has said what it still has; the answer to give it. */
  async function openBeforeAnswer(remembered: string[]) {
    namespaceMemory.turnOn();
    namespaceMemory.store("prod", remembered);
    app.openNamespaces("default");
    let answer = () => {};
    vi.mocked(listPods).mockImplementationOnce(() => new Promise((done) => (answer = () => done({ items: [], failed: [] }))));
    const loading = resources.load();
    render(NamespaceDropdown);
    await fireEvent.click(chip());
    await screen.findByRole("combobox");
    return async () => {
      answer();
      await loading;
      flushSync();
    };
  }
  const shut = async () => {
    await press("Escape");
    await closed();
  };

  it("goes from what is checked: closing does not select it again, nor remember it", async () => {
    const answer = await openBeforeAnswer(["shop-api", "shop-old"]);
    await fireEvent.click(box("payments"));
    await answer();
    expect(chip()).toHaveAccessibleName("Namespaces: payments and shop-api");
    await shut();
    expect(app.namespaces).toEqual(["payments", "shop-api"]);
    expect(namespaceMemory.recall("prod")).toEqual(["payments", "shop-api"]);
  });

  it("stays if the user ticked it in this visit", async () => {
    const answer = await openBeforeAnswer(["shop-api", "shop-old"]);
    await fireEvent.click(box(/shop-old/));
    await fireEvent.click(box(/shop-old/));
    await fireEvent.click(box("payments"));
    await answer();
    await shut();
    expect(app.namespaces).toEqual(["payments", "shop-api", "shop-old"]);
  });

  it("was all that was left checked: what the app shows stays, not all namespaces", async () => {
    const answer = await openBeforeAnswer(["shop-api", "shop-old"]);
    await fireEvent.click(box("shop-api"));
    await answer();
    expect(chip()).toHaveAccessibleName("Namespace: shop-api");
    await shut();
    expect(app.namespaces).toEqual(["shop-api"]);
    expect(namespaceMemory.recall("prod")).toEqual(["shop-api"]);
  });

  it("was all that was remembered: only what the user checked", async () => {
    const answer = await openBeforeAnswer(["shop-old"]);
    await fireEvent.click(box("payments"));
    await answer();
    await shut();
    expect(app.namespaces).toEqual(["payments"]);
  });

  it("all namespaces chosen meanwhile stays the choice", async () => {
    const answer = await openBeforeAnswer(["shop-api", "shop-old"]);
    await press("Home");
    await press(" ");
    await answer();
    await shut();
    expect(app.namespaces).toBeNull();
  });

  it("one checked again on an earlier visit is not taken away", async () => {
    namespaceAccess.addLeftOut("prod", ["shop-old"]);
    await open(["shop-old"]);
    await fireEvent.click(box("payments"));
    await shut();
    expect(app.namespaces).toEqual(["payments", "shop-old"]);
  });
});

describe("a dialog that opens over the menu", () => {
  it.each(["preferencesOpen", "onboardingOpen"] as const)("%s closes it, and what is checked applies", async (dialog) => {
    await open();
    await fireEvent.click(box("payments"));
    try {
      app[dialog] = true;
      await closed();
      expect(app.namespaces).toEqual(["payments"]);
      expect(loads()).toEqual([["payments"]]);
    } finally {
      app[dialog] = false;
    }
  });
});

describe("a choice, for a cluster that refuses all namespaces (#764)", () => {
  const settled = () => [app.openingNamespace, app.fellBackTo];

  async function fellBack() {
    await open(["shop-api"]);
    app.openingNamespace = "shop-api";
    app.fellBackTo = "shop-api";
  }

  it("looking is not one, nor a tick taken back", async () => {
    await fellBack();
    await press("Escape");
    await closed();
    expect(settled()).toEqual(["shop-api", "shop-api"]);
    await fireEvent.click(chip());
    await fireEvent.click(box("payments"));
    await fireEvent.click(box("payments"));
    await press("Escape");
    await closed();
    expect(settled()).toEqual(["shop-api", "shop-api"]);
  });

  it("choosing the one shown is: it settles, and nothing reloads", async () => {
    await fellBack();
    await press("Enter");
    await closed();
    expect(settled()).toEqual([null, null]);
    expect(loads()).toEqual([]);
  });

  it("so is a changed set", async () => {
    await fellBack();
    await fireEvent.click(box("payments"));
    await press("Escape");
    await closed();
    expect(settled()).toEqual([null, null]);
  });

  it("a fallback while the menu is open and untouched shows in it", async () => {
    await open();
    app.namespaces = ["payments"];
    flushSync();
    expect(checked()).toEqual(["payments"]);
    expect(chip()).toHaveAccessibleName("Namespace: payments");
  });

  it("does not replace what the user has checked meanwhile", async () => {
    await open();
    await fireEvent.click(box("shop-web"));
    app.namespaces = ["payments"];
    flushSync();
    expect(checked()).toEqual(["shop-web"]);
    await press("Escape");
    await closed();
    expect(app.namespaces).toEqual(["shop-web"]);
  });
});

describe("many namespaces", () => {
  const many = Array.from({ length: 260 }, (_, i) => `team-${String(i).padStart(3, "0")}`);

  beforeEach(() => (resources.namespaces = named(many)));

  it("from 20 on it says what they cost, and does not block", async () => {
    await open(many.slice(0, 19));
    expect(screen.queryByText(/listed and watched/)).toBeNull();
    await fireEvent.click(box("team-019"));
    const line = screen.getByText("20 namespaces are listed and watched one by one. All namespaces may be lighter here.");
    expect(line.closest("p")!.querySelector('svg[data-glyph="warn"]')).not.toBeNull();
    await fireEvent.click(box("team-020"));
    expect(checked()).toHaveLength(21);
  });

  it("does not send to all namespaces a user the cluster refuses it to", async () => {
    namespaceAccess.setAllRefused("prod", true);
    await open(many.slice(0, 20));
    expect(screen.getByText("20 namespaces are listed and watched one by one.")).toBeInTheDocument();
    expect(option(/^All namespaces/)).toHaveTextContent("not allowed");
  });

  it("the 201st is not checked, nothing is lost, and the menu says why and what to do", async () => {
    await open(many.slice(0, 200));
    await fireEvent.click(box("team-200"));
    const text = /^Not checked: that would be 201 namespaces, and 200 is the most.*choose All namespaces\.$/;
    // Seen and heard.
    expect(screen.getAllByText(text)).toHaveLength(2);
    expect(status()).toMatch(text);
    expect(option("team-200")).toHaveAttribute("aria-selected", "false");
    expect(checked()).toHaveLength(200);
    // One less: there is room, and the line goes.
    await fireEvent.click(box("team-000"));
    expect(screen.queryByText(text)).toBeNull();
    await fireEvent.click(box("team-200"));
    await press("Escape");
    await closed();
    expect(app.namespaces).toEqual(many.slice(1, 201));
  });

  it("past the limit, a user refused all namespaces is told what they can do", async () => {
    namespaceAccess.setAllRefused("prod", true);
    await open(many.slice(0, 200));
    await fireEvent.click(box("team-200"));
    expect(status()).toMatch(/200 is the most that can be selected\. To see others, uncheck some first\.$/);
  });

  it("checking the shown past the limit checks none of them", async () => {
    await open(["team-000"]);
    await type("team");
    await press("Enter");
    expect(checked()).toEqual(["team-000"]);
    expect(status()).toMatch(/^Not checked: that would be 260 namespaces.*clear the filter and choose All namespaces\.$/);
    await type("team-1");
    expect(screen.queryByText(/^Not checked/)).toBeNull();
    await press("Enter");
    expect(checked()).toHaveLength(101);
  });
});
