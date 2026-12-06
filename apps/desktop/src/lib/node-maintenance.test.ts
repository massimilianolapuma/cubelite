import { describe, expect, it } from "vitest";
import { nodeHeroLabel, nodeHeroReason, nodeStatusText, nodeStatusTone, taintText } from "./node-maintenance.ts";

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
