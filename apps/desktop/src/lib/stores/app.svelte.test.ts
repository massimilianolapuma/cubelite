import { describe, it, expect, beforeEach } from "vitest";
import { flushSync } from "svelte";
import { app, isView, VIEWS, type UnsavedEdit } from "./app.svelte";
import { lists } from "./lists.svelte";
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
  app.view = "dashboard";
  app.namespaces = null;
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
    app.namespaces = ["kube-system"];
    app.selectedPod = pod;
    app.podFilter = "api";
    app.resetForClusterSwitch();
    expect(app.namespaces).toBeNull();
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
  const elastic = { name: "Elasticsearch", scope: "for prod", element: null, followsContext: true };
  const profile = { name: "New profile", scope: "named ops", element: null };
  let untrack: (() => void) | null = null;
  let untrackMore: (() => void) | null = null;
  function dirty(edit: UnsavedEdit | null = elastic) {
    untrack = app.trackUnsaved(() => edit);
  }
  beforeEach(() => {
    untrack?.();
    untrack = null;
    untrackMore?.();
    untrackMore = null;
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
    expect(app.pendingEdits()).toEqual([elastic]);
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
    expect(app.pendingEdits()).toEqual([elastic]);
  });

  it("closeDialogs (a view chosen in the palette) waits for the answer", () => {
    dirty();
    app.preferencesOpen = true;
    app.onboardingOpen = true;
    let ran = 0;
    app.closeDialogs(() => ran++);
    // Preferences asks; the view, and the onboarding under Preferences, wait.
    expect(app.onboardingOpen).toBe(true);
    expect(app.preferencesOpen).toBe(true);
    expect(ran).toBe(0);
    app.discardPreferences();
    expect(app.preferencesOpen).toBe(false);
    expect(app.onboardingOpen).toBe(false);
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

  it("closeDialogs: Keep editing leaves the onboarding under Preferences open", () => {
    dirty();
    app.preferencesOpen = true;
    app.onboardingOpen = true;
    app.closeDialogs(() => {});
    app.keepEditingPreferences();
    expect(app.preferencesOpen).toBe(true);
    expect(app.onboardingOpen).toBe(true);
  });

  it("closeDialogs: a dialog under Preferences closes only after Discard", () => {
    dirty();
    app.preferencesOpen = true;
    const closed: string[] = [];
    const offBelow = app.pushModal(() => closed.push("below"));
    const offPrefs = app.pushModal(() => {
      closed.push("preferences");
      app.closePreferences();
    });
    let ran = 0;
    app.closeDialogs(() => ran++);
    expect(closed).toEqual(["preferences"]);
    app.keepEditingPreferences();
    expect(closed).toEqual(["preferences"]);

    app.closeDialogs(() => ran++);
    app.discardPreferences();
    expect(closed).toEqual(["preferences", "preferences", "below"]);
    expect(ran).toBe(1);
    offPrefs();
    offBelow();
  });

  describe("a cluster switch (askBeforeSwitch)", () => {
    it("asks when the switch would drop an edit that follows the context; Discard switches, Preferences stays", () => {
      dirty();
      app.preferencesOpen = true;
      let switched = 0;
      expect(app.askBeforeSwitch("staging", () => switched++)).toBe(false);
      expect(app.preferencesLeave?.switchTo).toBe("staging");
      expect(app.pendingEdits()).toEqual([elastic]);
      expect(switched).toBe(0);
      app.discardPreferences();
      expect(switched).toBe(1);
      expect(app.preferencesOpen).toBe(true);
    });

    it("Keep editing does not switch", () => {
      dirty();
      app.preferencesOpen = true;
      let switched = 0;
      app.askBeforeSwitch("staging", () => switched++);
      app.keepEditingPreferences();
      expect(switched).toBe(0);
      expect(app.preferencesLeave).toBeNull();
    });

    it("an edit the switch keeps (a profile name) is not asked about", () => {
      dirty(profile);
      app.preferencesOpen = true;
      let switched = 0;
      expect(app.askBeforeSwitch("staging", () => switched++)).toBe(true);
      expect(switched).toBe(1);
      expect(app.preferencesLeave).toBeNull();
    });

    it("switches at once with Preferences closed", () => {
      dirty();
      let switched = 0;
      expect(app.askBeforeSwitch("staging", () => switched++)).toBe(true);
      expect(switched).toBe(1);
    });

    it("asked while the question is up, it replaces it: the switch is what Discard does", () => {
      dirty();
      untrackMore = app.trackUnsaved(() => profile);
      app.preferencesOpen = true;
      let closed = 0;
      let switched = 0;
      app.closePreferences(() => closed++);
      expect(app.pendingEdits()).toEqual([elastic, profile]);
      app.askBeforeSwitch("staging", () => switched++);
      // Only what the switch would drop is named now.
      expect(app.pendingEdits()).toEqual([elastic]);
      app.discardPreferences();
      expect(switched).toBe(1);
      expect(closed).toBe(0);
      expect(app.preferencesOpen).toBe(true);
    });
  });

  it("an edit no longer tracked is not asked about", () => {
    dirty();
    untrack?.();
    untrack = null;
    app.preferencesOpen = true;
    expect(app.closePreferences()).toBe(true);
  });
});

describe("the namespace selection (#704)", () => {
  it("is kept sorted, each name once, and its key follows it", () => {
    app.selectNamespaces(["shop-web", "shop-api", "shop-web"]);
    expect(app.namespaces).toEqual(["shop-api", "shop-web"]);
    expect(app.namespaceKey).toBe("shop-api,shop-web");
    app.selectNamespaces(null);
    expect(app.namespaceKey).toBe("*");
  });

  it("is never empty: without its last namespace it is all of them", () => {
    app.selectNamespaces(["shop-api"]);
    app.selectNamespaces([]);
    expect(app.namespaces).toBeNull();
  });

  it("is never more than one command takes: too many are refused, and what was shown stays", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `ns-${i}`);
    expect(app.selectNamespaces(["shop-api"])).toBe(true);
    app.openingNamespace = "team";
    app.fellBackTo = "team";
    expect(app.selectNamespaces(names(201))).toBe(false);
    expect(app.namespaces).toEqual(["shop-api"]);
    // No choice was made: what waits for one still does.
    expect([app.openingNamespace, app.fellBackTo]).toEqual(["team", "team"]);
    // Nor past the method.
    app.namespaces = names(201);
    expect(app.namespaces).toEqual(["shop-api"]);

    // Counted as they are kept: once each, and names only.
    expect(app.selectNamespaces([...names(200), ...names(200), "*"])).toBe(true);
    expect(app.namespaces).toHaveLength(200);
  });

  it("the same set again runs nothing that reads it; another set does", () => {
    app.namespaces = ["a", "b"];
    let runs = 0;
    const stop = $effect.root(() => {
      $effect(() => {
        void app.namespaces;
        runs++;
      });
    });
    flushSync();
    expect(runs).toBe(1);
    app.namespaces = ["b", "a"];
    flushSync();
    expect(runs).toBe(1);
    app.namespaces = ["a"];
    flushSync();
    expect(runs).toBe(2);
    stop();
  });

  it("lists are grouped while more than one namespace can show", () => {
    lists.groupByNamespace = true;
    expect(app.groupedLists).toBe(true);
    app.namespaces = ["a", "b"];
    expect(app.groupedLists).toBe(true);
    app.namespaces = ["a"];
    expect(app.groupedLists).toBe(false);
    lists.groupByNamespace = false;
    app.namespaces = null;
    expect(app.groupedLists).toBe(false);
  });

  it("a set survives a switch that is cancelled", () => {
    app.namespaces = ["a", "b"];
    const session = app.clusterSession();
    app.resetForClusterSwitch();
    expect(app.namespaces).toBeNull();
    app.restoreClusterSession(session);
    expect(app.namespaces).toEqual(["a", "b"]);
    expect(app.namespaceKey).toBe("a,b");
  });
});
