import { describe, expect, it } from "vitest";
import {
  comparedWithLine,
  comparisonRows,
  comparisonTarget,
  hunkGroups,
  historyNote,
  imageChangeText,
  isNotAllowed,
  podsRunning,
  relativeTime,
  revisionCount,
  sameTemplateSentence,
  summaryLine,
  wasText,
} from "./rollout-history";
import { EMPTY } from "./empty";
import type { DeploymentHistory, FieldChange, RevisionComparison, RevisionInfo } from "./tauri";

function change(overrides: Partial<FieldChange>): FieldChange {
  return { container: "api", init: false, kind: "image", label: "Image", before: null, after: null, ...overrides };
}

function revision(n: number, overrides: Partial<RevisionInfo> = {}): RevisionInfo {
  return {
    revision: n,
    replica_set: `api-${n}`,
    created: "2026-12-05T10:00:00Z",
    change_cause: null,
    earlier_numbers: [],
    images: [{ container: "api", init: false, image: "ghcr.io/x/api:2.1.3" }],
    replicas: 0,
    ready_replicas: 0,
    current: false,
    summary: { changes: [], probes: [], other_fields: 0 },
    ...overrides,
  };
}

function history(revisions: RevisionInfo[], overrides: Partial<DeploymentHistory> = {}): DeploymentHistory {
  return { revisions, history_limit: 10, paused: false, resource_version: "812", without_number: 0, replicas: 2, rollout: { recreate: false, max_surge: 1, max_unavailable: 0 }, ...overrides };
}

describe("imageChangeText", () => {
  it("shows the tags alone when the repository is the same", () => {
    expect(imageChangeText("ghcr.io/x/api:2.1.4", "ghcr.io/x/api:2.1.5")).toBe("2.1.4 → 2.1.5");
  });

  it("shows the full references when the repository changes", () => {
    expect(imageChangeText("ghcr.io/x/api:2.1.4", "docker.io/y/api:2.1.5")).toBe(
      "ghcr.io/x/api:2.1.4 → docker.io/y/api:2.1.5",
    );
  });

  it("shows short digests when the tags are the same and the digests differ", () => {
    const a = `sha256:${"a".repeat(64)}`;
    const b = `sha256:${"b".repeat(64)}`;
    expect(imageChangeText(`envoy:1.29@${a}`, `envoy:1.29@${b}`)).toBe(
      `1.29@sha256:${"a".repeat(12)} → 1.29@sha256:${"b".repeat(12)}`,
    );
    // Without a digest on both sides, the references as written.
    expect(imageChangeText("envoy:1.29", `envoy:1.29@${b}`)).toBe(`envoy:1.29 → envoy:1.29@${b}`);
  });

  it("reads a missing side as empty", () => {
    expect(imageChangeText(null, "ghcr.io/x/api:2.1.5")).toBe(`${EMPTY} → ghcr.io/x/api:2.1.5`);
  });
});

describe("summaryLine", () => {
  it("puts an image change first, then counts by kind", () => {
    const r = revision(7, {
      summary: {
        changes: [
          change({ kind: "env", label: "Env NEW_FLAG", after: "true" }),
          change({ before: "ghcr.io/x/api:2.1.4", after: "ghcr.io/x/api:2.1.5" }),
          change({ kind: "env", label: "Env LOG_LEVEL", before: "debug", after: "info" }),
          change({ kind: "resources", label: "Memory limit", before: "512Mi", after: "768Mi" }),
        ],
        probes: [],
        other_fields: 0,
      },
    });
    expect(summaryLine(r)).toEqual([
      { container: "api", text: "2.1.4 → 2.1.5" },
      { container: "api", text: "env +1 ~1 · memory limit" },
    ]);
  });

  it("counts env added, removed and changed, and names one container only when all is on it", () => {
    const r = revision(6, {
      summary: {
        changes: [
          change({ kind: "env", label: "Env A", after: "1" }),
          change({ kind: "env", label: "Env B", before: "1" }),
          change({ container: "envoy", kind: "ports", label: "Ports", before: "80", after: "8080" }),
        ],
        probes: ["api"],
        other_fields: 3,
      },
    });
    expect(summaryLine(r)).toEqual([{ container: null, text: "env +1 −1 · ports · probes · 3 other fields" }]);
  });

  it("names command, arguments, CPU and more than two resources as a count", () => {
    const r = revision(5, {
      summary: {
        changes: [
          change({ kind: "command", label: "Command" }),
          change({ kind: "args", label: "Args" }),
          change({ kind: "resources", label: "CPU request" }),
        ],
        probes: [],
        other_fields: 1,
      },
    });
    expect(summaryLine(r)).toEqual([{ container: null, text: "CPU request · command · arguments · 1 other field" }]);
    const many = revision(5, {
      summary: {
        changes: [
          change({ kind: "resources", label: "CPU request" }),
          change({ kind: "resources", label: "CPU limit" }),
          change({ kind: "resources", label: "Memory limit" }),
        ],
        probes: [],
        other_fields: 0,
      },
    });
    expect(summaryLine(many)).toEqual([{ container: "api", text: "3 resources" }]);
  });

  it("shows a second image change as one when it is all there is besides the first", () => {
    const r = revision(4, {
      summary: {
        changes: [
          change({ before: "ghcr.io/x/api:2.1.3", after: "ghcr.io/x/api:2.1.4" }),
          change({ container: "envoy", before: "envoy:1.29.1", after: "envoy:1.29.2" }),
        ],
        probes: [],
        other_fields: 0,
      },
    });
    expect(summaryLine(r)).toEqual([
      { container: "api", text: "2.1.3 → 2.1.4" },
      { container: "envoy", text: "1.29.1 → 1.29.2" },
    ]);
  });

  it("counts containers added and removed", () => {
    const r = revision(4, {
      summary: {
        changes: [change({ container: "sidecar", kind: "container", label: "Container", after: "busybox" })],
        probes: [],
        other_fields: 0,
      },
    });
    expect(summaryLine(r)).toEqual([{ container: "sidecar", text: "container +1" }]);
  });

  it("says when nothing of the template changed", () => {
    expect(summaryLine(revision(3))).toEqual([{ container: null, text: "no change to the pod template" }]);
  });

  it("lists the images of the oldest revision kept, at most two parts", () => {
    const oldest = revision(1, {
      summary: null,
      images: [
        { container: "api", init: false, image: "ghcr.io/x/api:2.1.0" },
        { container: "envoy", init: false, image: "envoy:1.29.0" },
      ],
    });
    expect(summaryLine(oldest)).toEqual([
      { container: "api", text: "2.1.0" },
      { container: "envoy", text: "1.29.0" },
    ]);
    const three = revision(1, {
      summary: null,
      images: [...oldest.images, { container: "migrate", init: true, image: "migrate:3" }],
    });
    expect(summaryLine(three)).toEqual([
      { container: "api", text: "2.1.0" },
      { container: null, text: "2 more images" },
    ]);
  });
});

describe("wasText and podsRunning", () => {
  it("names the numbers a revision had before a rollback brought it back", () => {
    expect(wasText(revision(4, { earlier_numbers: [2] }))).toBe("was 2");
    expect(wasText(revision(9, { earlier_numbers: [2, 5] }))).toBe("was 2, 5");
    expect(wasText(revision(4))).toBeNull();
  });

  it("counts the pods an older revision still runs, never the current one's", () => {
    expect(podsRunning(revision(5, { replicas: 2 }))).toBe("2 pods running");
    expect(podsRunning(revision(5, { replicas: 1 }))).toBe("1 pod running");
    expect(podsRunning(revision(5, { replicas: 0 }))).toBeNull();
    expect(podsRunning(revision(7, { replicas: 3, current: true }))).toBeNull();
  });
});

describe("historyNote", () => {
  const seven = [revision(7, { current: true }), ...[6, 5, 4, 3, 2, 1].map((n) => revision(n))];

  it("says how many old revisions Kubernetes keeps", () => {
    expect(historyNote(history(seven))).toBe("Kubernetes keeps the last 10 old revisions of this deployment.");
  });

  it("says older ones were deleted when the old revisions fill the limit", () => {
    const four = seven.slice(0, 4);
    expect(historyNote(history(four, { history_limit: 3 }))).toBe(
      "Kubernetes keeps the last 3 old revisions of this deployment; older ones were deleted.",
    );
  });

  it("words a limit of one and of none", () => {
    expect(historyNote(history(seven.slice(0, 1), { history_limit: 1 }))).toBe(
      "Kubernetes keeps the last old revision of this deployment.",
    );
    expect(historyNote(history(seven.slice(0, 1), { history_limit: 0 }))).toBe(
      "Kubernetes keeps no old revisions of this deployment.",
    );
  });

  it("counts the newest as the current one when none is marked", () => {
    const unmarked = [4, 3, 2, 1].map((n) => revision(n));
    expect(historyNote(history(unmarked, { history_limit: 3 }))).toBe(
      "Kubernetes keeps the last 3 old revisions of this deployment; older ones were deleted.",
    );
    expect(historyNote(history(unmarked, { history_limit: 4 }))).toBe(
      "Kubernetes keeps the last 4 old revisions of this deployment.",
    );
  });

  it("counts the ReplicaSets left out for want of a number", () => {
    expect(historyNote(history(seven, { without_number: 1 }))).toBe(
      "Kubernetes keeps the last 10 old revisions of this deployment. 1 ReplicaSet without a revision number is not shown.",
    );
    expect(historyNote(history(seven, { without_number: 2 }))).toContain(
      "2 ReplicaSets without a revision number are not shown.",
    );
  });
});

describe("revisionCount", () => {
  it("counts revisions", () => {
    expect(revisionCount(1)).toBe("1 revision");
    expect(revisionCount(7)).toBe("7 revisions");
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  it("reads as minutes, hours, yesterday, days", () => {
    expect(relativeTime("2026-12-05T11:59:40Z", now)).toBe("just now");
    expect(relativeTime("2026-12-05T11:15:00Z", now)).toBe("45 min ago");
    expect(relativeTime("2026-12-05T10:00:00Z", now)).toBe("2 h ago");
    expect(relativeTime("2026-12-04T10:00:00Z", now)).toBe("yesterday");
    expect(relativeTime("2026-12-02T10:00:00Z", now)).toBe("3 days ago");
  });

  it("reads an unknown time as empty", () => {
    expect(relativeTime("", now)).toBe(EMPTY);
    expect(relativeTime("not a time", now)).toBe(EMPTY);
  });
});

describe("comparisonTarget and comparedWithLine", () => {
  const h = history([revision(7, { current: true }), revision(6), revision(5)]);

  it("compares an older revision with the current one, the opened one on the left", () => {
    const target = comparisonTarget(h, 5);
    expect(target).toEqual({ opened: 5, from: 5, to: 7, relation: "current" });
    expect(comparedWithLine(target!)).toBe("Compared with revision 7, current");
  });

  it("compares the current revision with the one before it", () => {
    const target = comparisonTarget(h, 7);
    expect(target).toEqual({ opened: 7, from: 6, to: 7, relation: "before" });
    expect(comparedWithLine(target!)).toBe("Compared with revision 6, before it");
  });

  it("has nothing to compare for a single revision or one not listed", () => {
    expect(comparisonTarget(history([revision(1, { current: true })]), 1)).toBeNull();
    expect(comparisonTarget(h, 3)).toBeNull();
  });

  it("takes the newest as the reference when none is marked current, and says so", () => {
    const target = comparisonTarget(history([revision(3), revision(2)]), 2);
    expect(target).toEqual({ opened: 2, from: 2, to: 3, relation: "newest" });
    expect(comparedWithLine(target!)).toBe("Compared with revision 3, the newest");
    expect(sameTemplateSentence(target!)).toBe("Revision 2 has the same pod template as revision 3, the newest.");
    // The newest itself opens against the one before it.
    expect(comparisonTarget(history([revision(3), revision(2)]), 3)).toEqual({
      opened: 3,
      from: 2,
      to: 3,
      relation: "before",
    });
  });

  it("words a template that is the same", () => {
    expect(sameTemplateSentence({ opened: 5, from: 5, to: 7, relation: "current" })).toBe(
      "Revision 5 has the same pod template as the current one.",
    );
    expect(sameTemplateSentence({ opened: 7, from: 6, to: 7, relation: "before" })).toBe(
      "Revision 7 has the same pod template as revision 6.",
    );
  });
});

describe("comparisonRows", () => {
  it("lists each container's changes in container order, the unchanged ones too, init marked", () => {
    const comparison: RevisionComparison = {
      from: 5,
      to: 7,
      override_change: null,
      containers: [
        { name: "api", init: false },
        { name: "envoy", init: false },
        { name: "migrate", init: true },
      ],
      changes: [
        change({ container: "migrate", init: true, label: "Image", before: "m:1", after: "m:2" }),
        change({ label: "Image", before: "a:1", after: "a:2" }),
        change({ kind: "env", label: "Env LOG_LEVEL", before: "debug", after: "info" }),
      ],
      other: [],
    };
    expect(comparisonRows(comparison)).toEqual([
      { key: "api/Image", container: "api", tag: null, label: "Image", before: "a:1", after: "a:2" },
      { key: "api/Env LOG_LEVEL", container: "api", tag: null, label: "Env LOG_LEVEL", before: "debug", after: "info" },
      { key: "envoy", container: "envoy", tag: null, unchanged: true },
      { key: "init:migrate/Image", container: "migrate", tag: "init", label: "Image", before: "m:1", after: "m:2" },
    ]);
  });
});

describe("hunkGroups", () => {
  it("groups the hunks of one path together, in order", () => {
    const lines = (text: string) => [{ op: "added" as const, text }];
    expect(
      hunkGroups([
        { path: "a", lines: lines("1") },
        { path: "a", lines: lines("2") },
        { path: "b", lines: lines("3") },
      ]),
    ).toEqual([
      { path: "a", hunks: [lines("1"), lines("2")] },
      { path: "b", hunks: [lines("3")] },
    ]);
  });
});

describe("isNotAllowed", () => {
  it("knows the core's refusal to list ReplicaSets", () => {
    expect(isNotAllowed("Not allowed to list ReplicaSets in this namespace.")).toBe(true);
    expect(isNotAllowed("connection refused")).toBe(false);
  });
});
