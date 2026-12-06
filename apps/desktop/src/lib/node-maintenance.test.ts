import { describe, expect, it } from "vitest";
import {
  cordonAction,
  nodeHeroLabel,
  nodeHeroReason,
  nodeStatusText,
  nodeStatusTone,
  schedulableFailure,
  schedulableToast,
  taintText,
} from "./node-maintenance.ts";

const node = (status: string, unschedulable: boolean) => ({ status, unschedulable });

describe("nodeStatusText", () => {
  it("reads as kubectl get nodes does", () => {
    expect(nodeStatusText(node("Ready", false))).toBe("Ready");
    expect(nodeStatusText(node("Ready", true))).toBe("Ready, SchedulingDisabled");
    expect(nodeStatusText(node("NotReady", false))).toBe("NotReady");
    expect(nodeStatusText(node("NotReady", true))).toBe("NotReady, SchedulingDisabled");
  });
});

describe("nodeStatusTone", () => {
  it("is warn for a cordoned Ready node: healthy, but it takes no new pods", () => {
    expect(nodeStatusTone(node("Ready", false))).toBe("ok");
    expect(nodeStatusTone(node("Ready", true))).toBe("warn");
  });

  it("stays err for a NotReady node, cordoned or not", () => {
    expect(nodeStatusTone(node("NotReady", false))).toBe("err");
    expect(nodeStatusTone(node("NotReady", true))).toBe("err");
  });
});

describe("nodeHeroLabel and nodeHeroReason", () => {
  it("name the cordon in the label and say what it means as the reason", () => {
    expect(nodeHeroLabel(node("Ready", false))).toBe("Ready");
    expect(nodeHeroLabel(node("Ready", true))).toBe("Ready · cordoned");
    expect(nodeHeroLabel(node("NotReady", false))).toBe("NotReady");
    expect(nodeHeroLabel(node("NotReady", true))).toBe("NotReady · cordoned");
    expect(nodeHeroReason(node("Ready", false))).toBeUndefined();
    expect(nodeHeroReason(node("NotReady", false))).toBeUndefined();
    expect(nodeHeroReason(node("Ready", true))).toBe("Takes no new pods.");
    expect(nodeHeroReason(node("NotReady", true))).toBe("Takes no new pods.");
  });
});

describe("taintText", () => {
  it("is key=value, or the key alone without a value", () => {
    expect(taintText({ key: "dedicated", value: "gpu", effect: "NoSchedule" })).toBe("dedicated=gpu");
    expect(taintText({ key: "node.kubernetes.io/unschedulable", value: null, effect: "NoSchedule" })).toBe(
      "node.kubernetes.io/unschedulable",
    );
    expect(taintText({ key: "CriticalAddonsOnly", value: "", effect: "PreferNoSchedule" })).toBe("CriticalAddonsOnly");
  });
});

describe("cordonAction", () => {
  it("offers Cordon on a schedulable node and Uncordon on a cordoned one, NotReady or not", () => {
    expect(cordonAction({ unschedulable: false })).toBe("Cordon");
    expect(cordonAction({ unschedulable: true })).toBe("Uncordon");
  });
});

describe("schedulableToast", () => {
  it("says what the node does now, naming the cluster only when it is not on screen", () => {
    expect(schedulableToast("aks-pool1-1", false, "")).toBe("aks-pool1-1 cordoned: it takes no new pods.");
    expect(schedulableToast("aks-pool1-1", true, "")).toBe("aks-pool1-1 uncordoned: it takes new pods again.");
    expect(schedulableToast("aks-pool1-1", false, " on prod-aks")).toBe(
      "aks-pool1-1 cordoned on prod-aks: it takes no new pods.",
    );
  });
});

describe("schedulableFailure", () => {
  it("is the RBAC sentence alone: it names the cluster already", () => {
    const message = "You are not allowed to change nodes on prod-aks.";
    expect(schedulableFailure("aks-pool1-1", false, " on prod-aks", { kind: "not_allowed", message })).toBe(message);
  });

  it("gives any other refusal in the cluster's words, after what failed and where", () => {
    const words = 'admission webhook "policy.example" denied the request';
    expect(schedulableFailure("aks-pool1-1", false, "", { kind: "failed", message: words })).toBe(
      `Could not cordon aks-pool1-1: ${words}`,
    );
    expect(schedulableFailure("aks-pool1-1", true, " on prod-aks", new Error(words))).toBe(
      `Could not uncordon aks-pool1-1 on prod-aks: ${words}`,
    );
  });
});
