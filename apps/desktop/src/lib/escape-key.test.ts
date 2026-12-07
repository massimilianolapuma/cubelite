import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { closeMenus, handleEscape } from "./escape-key";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import NamespaceDropdown from "#lib/components/ui/NamespaceDropdown.svelte";
import type { PodInfo } from "#lib/tauri.ts";

// The app's own Esc (#635, Tonal §9.3): it closes the topmost overlay, unless
// something above them all (an open menu) took the key first.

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
  containers: [],
  labels: {},
  creation_timestamp: null,
};

const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });

beforeEach(() => {
  app.selectedPod = pod;
  app.paletteOpen = false;
  app.preferencesOpen = false;
  app.onboardingOpen = false;
  app.connecting = null;
});

afterEach(() => {
  app.selectedPod = null;
  app.connecting = null;
  vi.restoreAllMocks();
});

describe("handleEscape", () => {
  it("closes the panel when nothing took the key", () => {
    const event = escape();
    expect(handleEscape(event)).toBe(true);
    expect(app.selectedPod).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves the panel open when a menu took the key first", () => {
    const event = escape();
    event.preventDefault();
    expect(handleEscape(event)).toBe(true);
    expect(app.selectedPod).not.toBeNull();
  });

  it("leaves the palette open too when a menu took the key first", () => {
    app.paletteOpen = true;
    const event = escape();
    event.preventDefault();
    handleEscape(event);
    expect(app.paletteOpen).toBe(true);
  });

  it("does not cancel a cluster switch when a menu took the key first", () => {
    const cancel = vi.spyOn(clusters, "cancelSwitch").mockResolvedValue();
    app.connecting = "minikube";
    const event = escape();
    event.preventDefault();
    handleEscape(event);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels a cluster switch before closing the panel", () => {
    const cancel = vi.spyOn(clusters, "cancelSwitch").mockResolvedValue();
    app.connecting = "minikube";
    handleEscape(escape());
    expect(cancel).toHaveBeenCalledOnce();
    expect(app.selectedPod).not.toBeNull();
  });

  it("returns false when there is nothing to close", () => {
    app.selectedPod = null;
    const event = escape();
    expect(handleEscape(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it("an open menu takes Esc before the panel: the menu closes, the panel stays", async () => {
    const onWindow = (event: KeyboardEvent) => {
      if (event.key === "Escape") handleEscape(event);
    };
    window.addEventListener("keydown", onWindow);
    try {
      render(NamespaceDropdown);
      await fireEvent.click(screen.getByRole("button", { name: /Namespace/ }));
      const menu = await screen.findByRole("menu");

      await fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(app.selectedPod).not.toBeNull();

      await fireEvent.keyDown(document.body, { key: "Escape" });
      expect(app.selectedPod).toBeNull();
    } finally {
      window.removeEventListener("keydown", onWindow);
    }
  });
});

// #629: the palette opens over an open menu, which would stay drawn above its
// backdrop, inert: the menu closes, and nothing else does.
describe("closeMenus", () => {
  it("closes an open menu without closing the overlay under it", async () => {
    const onWindow = (event: KeyboardEvent) => {
      if (event.key === "Escape") handleEscape(event);
    };
    window.addEventListener("keydown", onWindow);
    try {
      render(NamespaceDropdown);
      await fireEvent.click(screen.getByRole("button", { name: /Namespace/ }));
      await screen.findByRole("menu");

      closeMenus();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(app.selectedPod).not.toBeNull();
    } finally {
      window.removeEventListener("keydown", onWindow);
    }
  });

  it("does nothing when no menu is open", () => {
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);
    try {
      closeMenus();
      expect(onDocument).not.toHaveBeenCalled();
      expect(app.selectedPod).not.toBeNull();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
  });
});
