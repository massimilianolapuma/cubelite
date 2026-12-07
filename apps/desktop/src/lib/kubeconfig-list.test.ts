import { describe, it, expect } from "vitest";
import {
  addPaths,
  isKubeconfigLoadError,
  originLabel,
  redefinedEntries,
  removePath,
  seedIfEmpty,
} from "#lib/kubeconfig-list.ts";

describe("kubeconfig-list", () => {
  // #740: a missing kubeconfig is told from an unreadable one by the error's kind, not its text.
  it("isKubeconfigLoadError recognises kubeconfig_sources' typed error only", () => {
    const missing = { kind: "missing", origin: "default", spec: "/home/u/.kube/config", message: "x" };
    expect(isKubeconfigLoadError(missing)).toBe(true);
    expect(isKubeconfigLoadError({ ...missing, kind: "unreadable", origin: "env" })).toBe(true);
    expect(isKubeconfigLoadError({ ...missing, kind: "read_only" })).toBe(false);
    expect(isKubeconfigLoadError({ ...missing, origin: "elsewhere" })).toBe(false);
    expect(isKubeconfigLoadError({ kind: "missing", message: "x" })).toBe(false);
    expect(isKubeconfigLoadError("kubeconfig file not found: /home/u/.kube/config")).toBe(false);
    expect(isKubeconfigLoadError(new Error("x"))).toBe(false);
    expect(isKubeconfigLoadError(null)).toBe(false);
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
