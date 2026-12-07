import { describe, it, expect, beforeEach } from "vitest";
import { app, isView, VIEWS } from "./app.svelte";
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
  containers: [],
  labels: {},
  creation_timestamp: null,
};

beforeEach(() => {
  app.view = "dashboard";
  app.namespace = null;
  app.selectedPod = null;
  app.selectedDeployment = null;
  app.podFilter = "";
  app.deploymentFilter = "";
  app.paletteOpen = false;
  app.preferencesOpen = false;
  app.onboardingOpen = false;
});

describe("navigate", () => {
  it("changes view and clears drawer selections", () => {
    app.selectedPod = pod;
    app.navigate("pods");
    expect(app.view).toBe("pods");
    expect(app.selectedPod).toBeNull();
  });
});

describe("resetForClusterSwitch", () => {
  it("resets namespace, selections and filters", () => {
    app.view = "pods";
    app.namespace = "kube-system";
    app.selectedPod = pod;
    app.podFilter = "api";
    app.resetForClusterSwitch();
    expect(app.namespace).toBeNull();
    expect(app.selectedPod).toBeNull();
    expect(app.podFilter).toBe("");
    expect(app.view).toBe("pods");
  });

  it("leaves the dashboard for the overview when switching from it", () => {
    app.view = "dashboard";
    app.resetForClusterSwitch();
    expect(app.view).toBe("overview");
  });
});

describe("closeTopOverlay", () => {
  it("closes the palette before drawers", () => {
    app.paletteOpen = true;
    app.selectedPod = pod;
    expect(app.closeTopOverlay()).toBe(true);
    expect(app.paletteOpen).toBe(false);
    expect(app.selectedPod).not.toBeNull();
  });

  it("closes drawers when no modal overlays are open", () => {
    app.selectedPod = pod;
    expect(app.closeTopOverlay()).toBe(true);
    expect(app.selectedPod).toBeNull();
  });

  it("closes a registered modal before the drawer underneath it", () => {
    app.selectedPod = pod;
    let dialogOpen = true;
    const unregister = app.pushModal(() => {
      dialogOpen = false;
      unregister();
    });
    expect(app.closeTopOverlay()).toBe(true);
    expect(dialogOpen).toBe(false);
    expect(app.selectedPod).not.toBeNull();
    // Next Esc reaches the drawer.
    expect(app.closeTopOverlay()).toBe(true);
    expect(app.selectedPod).toBeNull();
  });

  it("closes stacked modals innermost first", () => {
    const closed: string[] = [];
    const outer = app.pushModal(() => {
      closed.push("outer");
      outer();
    });
    const inner = app.pushModal(() => {
      closed.push("inner");
      inner();
    });
    app.closeTopOverlay();
    app.closeTopOverlay();
    expect(closed).toEqual(["inner", "outer"]);
    expect(app.closeTopOverlay()).toBe(false);
  });

  it("returns false when nothing is open", () => {
    expect(app.closeTopOverlay()).toBe(false);
  });
});

describe("isView", () => {
  it("accepts every declared view and rejects unknowns", () => {
    for (const v of VIEWS) expect(isView(v)).toBe(true);
    expect(isView("settings")).toBe(false);
  });
});

// #629: what a palette action that goes somewhere in the window closes first.
describe("closeDialogs", () => {
  it("closes every modal innermost first, then Preferences and the onboarding; not the palette or the panel", () => {
    const closed: string[] = [];
    const offOuter = app.pushModal(() => closed.push("outer"));
    const offInner = app.pushModal(() => closed.push("inner"));
    app.preferencesOpen = true;
    app.onboardingOpen = true;
    app.paletteOpen = true;
    app.selectedPod = pod;

    app.closeDialogs();
    expect(closed).toEqual(["inner", "outer"]);
    expect(app.preferencesOpen).toBe(false);
    expect(app.onboardingOpen).toBe(false);
    expect(app.paletteOpen).toBe(true);
    expect(app.selectedPod).toEqual(pod);
    offInner();
    offOuter();
  });
});

// Preferences with unsaved edits asks before it closes (#747): the close waits
// for the answer, Keep editing drops it, Discard carries it out.
describe("unsaved edits in Preferences", () => {
  const elastic = { name: "Elasticsearch", scope: "for prod", element: null };
  let untrack: (() => void) | null = null;
  function dirty(edit: typeof elastic | null = elastic) {
    untrack = app.trackUnsaved(() => edit);
  }
  beforeEach(() => {
    untrack?.();
    untrack = null;
    app.preferencesLeave = null;
  });

  it("closes at once when nothing is unsaved", () => {
    dirty(null);
    app.preferencesOpen = true;
    let ran = 0;
    expect(app.closePreferences(() => ran++)).toBe(true);
    expect(app.preferencesOpen).toBe(false);
    expect(app.preferencesLeave).toBeNull();
    expect(ran).toBe(1);
  });

  it("stays open and asks, naming what is unsaved", () => {
    dirty();
    app.preferencesOpen = true;
    let ran = 0;
    expect(app.closePreferences(() => ran++)).toBe(false);
    expect(app.preferencesOpen).toBe(true);
    expect(app.preferencesLeave?.edits).toEqual([elastic]);
    expect(ran).toBe(0);
  });

  it("Keep editing leaves Preferences open and drops the close", () => {
    dirty();
    app.preferencesOpen = true;
    let ran = 0;
    app.closePreferences(() => ran++);
    app.keepEditingPreferences();
    expect(app.preferencesLeave).toBeNull();
    expect(app.preferencesOpen).toBe(true);
    expect(ran).toBe(0);
  });

  it("Discard closes Preferences and carries out what the close was for", () => {
    dirty();
    app.preferencesOpen = true;
    let ran = 0;
    app.closePreferences(() => ran++);
    app.discardPreferences();
    expect(app.preferencesLeave).toBeNull();
    expect(app.preferencesOpen).toBe(false);
    expect(ran).toBe(1);
  });

  it("Esc asks rather than closing Preferences", () => {
    dirty();
    app.preferencesOpen = true;
    expect(app.closeTopOverlay()).toBe(true);
    expect(app.preferencesOpen).toBe(true);
    expect(app.preferencesLeave?.edits).toEqual([elastic]);
  });

  it("closeDialogs (a view chosen in the palette) waits for the answer", () => {
    dirty();
    app.preferencesOpen = true;
    app.onboardingOpen = true;
    let ran = 0;
    app.closeDialogs(() => ran++);
    // The other dialogs close; Preferences asks, and the view waits.
    expect(app.onboardingOpen).toBe(false);
    expect(app.preferencesOpen).toBe(true);
    expect(ran).toBe(0);
    app.discardPreferences();
    expect(app.preferencesOpen).toBe(false);
    expect(ran).toBe(1);
  });

  it("closeDialogs: Keep editing drops the view", () => {
    dirty();
    app.preferencesOpen = true;
    let ran = 0;
    app.closeDialogs(() => ran++);
    app.keepEditingPreferences();
    expect(app.preferencesOpen).toBe(true);
    expect(ran).toBe(0);
  });

  it("closeDialogs runs what it was for at once when nothing is unsaved", () => {
    dirty(null);
    app.preferencesOpen = true;
    let ran = 0;
    app.closeDialogs(() => ran++);
    expect(app.preferencesOpen).toBe(false);
    expect(ran).toBe(1);
  });

  it("an edit no longer tracked is not asked about", () => {
    dirty();
    untrack?.();
    untrack = null;
    app.preferencesOpen = true;
    expect(app.closePreferences()).toBe(true);
  });
});
