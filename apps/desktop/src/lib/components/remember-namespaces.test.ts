import { beforeEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { namespaceMemory } from "#lib/stores/namespace-memory.svelte.ts";
import { installLocalStorageMock } from "#lib/stores/storage-mock.ts";
import { toasts } from "#lib/stores/toasts.svelte.ts";
import NavigationPreferences from "./NavigationPreferences.svelte";

// Preferences → Navigation, "Remember namespaces" (#704 §10.1).

beforeEach(() => {
  installLocalStorageMock();
  namespaceMemory.turnOff();
  for (const t of toasts.items) toasts.dismiss(t.id);
  app.activeCluster = "prod";
  app.selectNamespaces(["shop-api"]);
});

const toggle = () => screen.getByRole("switch", { name: "Remember namespaces" });
const forget = () => screen.queryByRole("button", { name: "Forget all" });
const remembered = () => document.querySelector("[data-remembered]")?.textContent?.replace(/\s+/g, " ").trim() ?? null;

describe("Remember namespaces", () => {
  it("is off, and says what it does; off, there is nothing to forget", () => {
    render(NavigationPreferences);
    expect(toggle()).not.toBeChecked();
    expect(
      screen.getByText(
        "Each cluster reopens with the namespaces it had, after a restart and when you switch back to it. Off: every cluster opens on all namespaces.",
      ),
    ).toBeInTheDocument();
    expect(remembered()).toBeNull();
  });

  it("on, it starts from the active cluster and counts the clusters; off forgets them", async () => {
    render(NavigationPreferences);
    await fireEvent.click(toggle());
    expect(toggle()).toBeChecked();
    expect(namespaceMemory.recall("prod")).toEqual(["shop-api"]);
    expect(remembered()).toBe("Remembered for 1 cluster · Forget all");
    namespaceMemory.store("lab", null);
    await Promise.resolve();
    expect(remembered()).toBe("Remembered for 2 clusters · Forget all");
    await fireEvent.click(toggle());
    expect(remembered()).toBeNull();
    expect(namespaceMemory.count).toBe(0);
  });

  it.each([
    [1, "Forgot the namespaces of 1 cluster"],
    [4, "Forgot the namespaces of 4 clusters"],
  ])("Forget all, with %i: a toast, the switch stays on and takes the focus", async (count, said) => {
    namespaceMemory.turnOn();
    for (let i = 0; i < count; i++) namespaceMemory.store(`c${i}`, ["a"]);
    render(NavigationPreferences);
    forget()!.focus();
    await fireEvent.click(forget()!);
    expect(toasts.items.map((t) => [t.message, t.tone])).toEqual([[said, "ok"]]);
    expect(remembered()).toBeNull();
    expect(toggle()).toBeChecked();
    // Its button is gone: the focus must not fall out of Preferences.
    expect(toggle()).toHaveFocus();
    // What is shown is not written again by itself.
    expect(namespaceMemory.count).toBe(0);
  });
});
