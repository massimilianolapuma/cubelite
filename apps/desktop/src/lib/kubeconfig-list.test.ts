import { describe, it, expect } from "vitest";
import {
  addPaths,
  isKubeconfigMissing,
  originLabel,
  redefinedEntries,
  removePath,
  seedIfEmpty,
} from "#lib/kubeconfig-list.ts";

describe("kubeconfig-list", () => {
  // #630: no file at all is "no context found"; a file that cannot be read is an error.
  it("isKubeconfigMissing tells a missing kubeconfig from one that cannot be read", () => {
    // The core's words (crates/cubelite-core/src/error.rs pins them).
    expect(isKubeconfigMissing("kubeconfig file not found: /home/u/.kube/config")).toBe(true);
    expect(isKubeconfigMissing("failed to parse kubeconfig: did not find expected key at line 3")).toBe(false);
    expect(isKubeconfigMissing("I/O error: permission denied")).toBe(false);
    expect(isKubeconfigMissing(null)).toBe(false);
  });
  it("addPaths appends new absolute paths, trims, dedupes and keeps order", () => {
    expect(addPaths(["/a"], [" /b ", "/a", "", "/c"])).toEqual(["/a", "/b", "/c"]);
  });
  it("removePath drops only the matching entry", () => {
    expect(removePath(["/a", "/b"], "/a")).toEqual(["/b"]);
    expect(removePath(["/a"], "/zzz")).toEqual(["/a"]);
  });
  it("redefinedEntries labels clusters then users, tolerating absent fields", () => {
    expect(
      redefinedEntries({ redefined_clusters: ["aks-prod"], redefined_users: ["aks-user"] }),
    ).toEqual(["cluster aks-prod", "user aks-user"]);
    expect(redefinedEntries({})).toEqual([]);
  });
  it("seedIfEmpty copies the resolved list only when custom is empty", () => {
    expect(seedIfEmpty([], ["/x", "/y"])).toEqual(["/x", "/y"]);
    expect(seedIfEmpty(["/mine"], ["/x"])).toEqual(["/mine"]);
  });
  it("originLabel names every origin", () => {
    expect(originLabel("custom")).toBe("Custom list");
    expect(originLabel("env")).toBe("From KUBECONFIG");
    expect(originLabel("default")).toBe("From ~/.kube");
  });
});
