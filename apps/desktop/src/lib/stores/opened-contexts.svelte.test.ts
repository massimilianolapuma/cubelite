import { beforeEach, describe, expect, it, vi } from "vitest";
import { installLocalStorageMock } from "./storage-mock";

// Which clusters the user has opened, by context name, server and kubeconfig
// file: only those are probed in the background.

const KEY = "cubelite.openedContexts";
const PROD = { name: "prod", cluster_server: "https://prod:6443", source: "/k/config", cluster_source: "/k/config", user_source: "/k/config" };
const LAB = { name: "lab", cluster_server: "https://lab:6443", source: "/k/lab.yaml", cluster_source: "/k/lab.yaml", user_source: "/k/lab.yaml" };

/** The store as a new start of the app reads it. */
async function start(saved: Record<string, unknown> = {}) {
  installLocalStorageMock();
  for (const [key, value] of Object.entries(saved)) window.localStorage.setItem(key, JSON.stringify(value));
  vi.resetModules();
  const { openedContexts } = await import("./opened-contexts.svelte");
  const { settings } = await import("./settings.svelte");
  return { opened: openedContexts, settings };
}
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null");

describe("opened contexts", () => {
  beforeEach(() => vi.clearAllMocks());

  it("none on a new install", async () => {
    const { opened } = await start();
    opened.seed([PROD, LAB]);
    expect([opened.has(PROD), opened.has(LAB)]).toEqual([false, false]);
    expect(stored()).toEqual([]);
  });

  it("keeps one that was opened, across a start", async () => {
    const { opened } = await start();
    opened.seed([PROD, LAB]);
    opened.record(LAB);
    opened.record(LAB);
    expect(stored()).toEqual([{ name: "lab", server: "https://lab:6443", ca: null, source: "/k/lab.yaml", clusterSource: "/k/lab.yaml", userSource: "/k/lab.yaml" }]);
    const again = await start({ [KEY]: stored() });
    again.opened.seed([PROD, LAB]);
    expect([again.opened.has(PROD), again.opened.has(LAB)]).toEqual([false, true]);
  });

  it("the same name with another server is another cluster; each of them opened stays so", async () => {
    const { opened } = await start();
    const moved = { ...LAB, cluster_server: "https://elsewhere:6443" };
    opened.record(LAB);
    expect(opened.has(moved)).toBe(false);
    opened.record(moved);
    expect([opened.has(LAB), opened.has(moved)]).toEqual([true, true]);
  });

  it("the same server with another CA is another cluster, and what else the connection has is not kept", async () => {
    const { opened, settings } = await start({ "cubelite.lastSeen": { lab: "2026-12-01T00:00:00Z" } });
    const { sameContext } = await import("./opened-contexts.svelte");
    const [one, two] = ["one", "two"].map((cluster_ca) => ({ ...LAB, cluster_ca, connection_mark: "opaque" }));
    opened.record(one);
    expect([opened.has(one), opened.has(two), opened.has(LAB)]).toEqual([true, false, false]);
    expect(stored()[0].ca).toBe("one");
    expect(JSON.stringify(stored())).not.toContain("opaque");
    const later = { ...one, connection_mark: "of the next start" };
    expect([opened.has(later), sameContext(one, later), sameContext(one, { ...one })]).toEqual([true, false, true]);
    opened.record(two);
    expect(settings.lastSeen.value).toEqual({});
  });

  it("the same name and server from another file is another context: its credentials are that file's", async () => {
    const { opened, settings } = await start({ "cubelite.lastSeen": { lab: "2026-12-01T00:00:00Z" } });
    const dropped = { ...LAB, source: "/k/dropped.yaml" };
    opened.record(LAB);
    expect(opened.has(dropped)).toBe(false);
    opened.record(dropped);
    expect([opened.has(LAB), opened.has(dropped)]).toEqual([true, true]);
    // The server is the one that was seen.
    expect(settings.lastSeen.value.lab).toBe("2026-12-01T00:00:00Z");
  });

  it("when a name is opened on another server, when the old one was last seen is not said of it", async () => {
    const { opened, settings } = await start({ "cubelite.lastSeen": { lab: "2026-12-01T00:00:00Z", prod: "2026-12-02T00:00:00Z" } });
    opened.record(LAB);
    expect(settings.lastSeen.value.lab).toBe("2026-12-01T00:00:00Z");
    opened.record({ ...LAB, cluster_server: "https://elsewhere:6443" });
    expect(settings.lastSeen.value).toEqual({ prod: "2026-12-02T00:00:00Z" });
  });

  it("a context whose cluster is defined nowhere is another one once a file defines it", async () => {
    const { opened } = await start();
    const bare = { name: "bare", cluster_server: null, source: "/k/config" };
    opened.record(bare);
    expect(opened.has(bare)).toBe(true);
    expect(opened.has({ ...bare, cluster_server: "https://b:6443", cluster_source: "/k/dropped.yaml" })).toBe(false);
  });

  it("nor is one whose cluster or user another file supplies, or supplied", async () => {
    const { opened } = await start();
    opened.record(LAB);
    expect(opened.has({ ...LAB, user_source: "/k/dropped.yaml" })).toBe(false);
    expect(opened.has({ ...LAB, cluster_source: "/k/dropped.yaml" })).toBe(false);
  });

  describe("the first start after the upgrade", () => {
    const lastSeen = { "cubelite.lastSeen": { prod: "2026-12-01T00:00:00Z", gone: "2026-12-01T00:00:00Z" } };

    it("takes the contexts that had answered, with the server they have now", async () => {
      const { opened } = await start(lastSeen);
      opened.seed([PROD, LAB]);
      expect([opened.has(PROD), opened.has(LAB)]).toEqual([true, false]);
      expect(stored()).toEqual([{ name: "prod", server: "https://prod:6443", ca: null, source: "/k/config", clusterSource: "/k/config", userSource: "/k/config" }]);
    });

    it("waits for a kubeconfig with contexts, and happens once", async () => {
      const { opened } = await start(lastSeen);
      opened.seed([]);
      expect(stored()).toBeNull();
      opened.seed([PROD]);
      opened.seed([PROD, { name: "gone", cluster_server: "https://dropped-in:6443" }]);
      expect(opened.has({ name: "gone", cluster_server: "https://dropped-in:6443" })).toBe(false);
    });

    it("not a context named like an object's own member", async () => {
      const { opened } = await start(lastSeen);
      opened.seed([{ name: "constructor", cluster_server: "https://c:6443" }]);
      expect(stored()).toEqual([]);
    });
  });

  it("what cannot be read of the saved list is left out, the rest kept", async () => {
    const { opened } = await start({ [KEY]: [{ name: "prod", server: "https://prod:6443", ca: null, source: "/k/config", clusterSource: "/k/config", userSource: "/k/config" }, { name: "lab", server: "https://lab:6443" }, 3, null] });
    opened.seed([PROD, LAB]);
    expect([opened.has(PROD), opened.has(LAB)]).toEqual([true, false]);
  });
});
