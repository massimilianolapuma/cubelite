/**
 * Browser-side mock of the Tauri v2 IPC layer (`window.__TAURI_INTERNALS__`)
 * with deterministic cluster fixtures. Injected via `page.addInitScript`
 * before the app boots, so `@tauri-apps/api` calls resolve without a Rust
 * backend.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import type {
  ConfigMapInfo,
  DeploymentHistory,
  DeploymentInfo,
  DrainInfo,
  DrainPlan,
  DrainPod,
  FieldChange,
  Finding,
  HelmReleaseInfo,
  NodeInfo,
  ResourceFacts,
  RevisionComparison,
  RevisionInfo,
  SecretInfo,
} from "../../src/lib/tauri.ts";

/** What the backend lets a log pop-out call, read from its guard. */
const POPOUT_COMMANDS = [
  ...(readFileSync(resolve(import.meta.dirname, "../../src-tauri/src/commands/write_guard.rs"), "utf8").match(
    /POPOUT_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/,
  )?.[1] ?? "").matchAll(/^\s*"([a-z_]+)"/gm),
].map((m) => m[1]);

declare global {
  interface Window {
    /** Test hook installed by the mock script: fires a Tauri event to every
     * listener registered for `name` via `@tauri-apps/api/event`'s `listen`. */
    __emitTauriEvent?: (name: string, payload: unknown) => void;
    /** Test hook: looks up the stream id the mock last handed out for a
     * `stream_pod_log` call with this container name (see `emitPodLogLine`). */
    __streamIdFor?: (container: string) => string | null;
    /** Test hook: arguments of the last `start_exec` call. */
    __lastExec?: Record<string, unknown>;
    /** Test hook: every `exec_send` payload, in order. */
    __execSent?: string[];
    __lastElasticSearch?: Record<string, unknown>;
    __kibanaOpened?: Record<string, unknown>;
    __kibanaForwards?: number;
    __lastPromMetrics?: Record<string, unknown>;
    __grafanaOpened?: Record<string, unknown>;
    __grafanaForwards?: Record<string, unknown>[];
    /** Test hook: the arguments of every `delete_pod` call, in order (#685). */
    __podDeletes?: Record<string, unknown>[];
    /** Test hook: arguments of the last `apply_resource_yaml` call. */
    __lastApply?: Record<string, unknown>;
    /** Test hook: arguments of the last `apply_resources` call, dry run or not. */
    __lastResourcesApply?: Record<string, unknown>;
    /** Test hook: the arguments of every `apply_resources` call, in order. */
    __resourcesApplies?: Record<string, unknown>[];
    /** Test hook: arguments of the last `clear_resources_override` call. */
    __lastClearOverride?: Record<string, unknown>;
    /** Test hook: what `integrations_detect` finds (#527); null = nothing. */
    __detectedIntegrations?: Record<string, unknown>;
    /** Test hook: every integration command the banner's Enable sent, in order. */
    __integrationCalls?: { cmd: string; args: Record<string, unknown> }[];
    /** Test hook: the arguments of every `reveal_secret_value` call, in order (#661). */
    __secretReveals?: Record<string, unknown>[];
    /** Test hook: the arguments of every `copy_secret_value` call, in order (#661). */
    __secretCopies?: Record<string, unknown>[];
    /** Test hook: the arguments of every `export_secret_env` call, in order (#661). */
    __secretExports?: Record<string, unknown>[];
    /** Test hook: the arguments of every `read_configmap_value` call, in order (#668). */
    __configMapReads?: Record<string, unknown>[];
    /** Test hook: the arguments of every `copy_configmap_value` call, in order (#668). */
    __configMapCopies?: Record<string, unknown>[];
    /** Test hook: the arguments of every `compare_revisions` call, in order (#663). */
    __revisionCompares?: Record<string, unknown>[];
    /** Test hook: the arguments of every `rollback_deployment` call, dry runs included, in order (#663). */
    __rollbacks?: Record<string, unknown>[];
    /** Test hook: the arguments of every `set_node_schedulable` call, in order (#664). */
    __nodeWrites?: Record<string, unknown>[];
    /** Test hook: the arguments of every `start_drain` call, in order (#664 §5). */
    __drains?: Record<string, unknown>[];
    /** Test hook: what a log pop-out called and the backend would refuse to it. */
    __wrongWindow?: string[];
    /** Test hook: the ids of every `stop_drain` call, in order. */
    __drainStops?: string[];
    /** Test hook: what `kubeconfig_sources` rejects with while set, a `KubeconfigLoadError` (#740). */
    __kubeconfigError?: Record<string, unknown> | null;
    /** Test hook: the arguments of every `watch_kubeconfig` call, in order (#740). */
    __kubeconfigWatches?: Record<string, unknown>[];
    /** Test hook: the context of every `probe_cluster` call, in order. */
    __probed?: string[];
    /** Test hook: while true, `start_port_forward` waits for `__answerForwards()`. */
    __holdForwards?: boolean;
    __answerForwards?: () => void;
    /** Test hook: the ids of every `stop_port_forward` call, in order. */
    __forwardStops?: string[];
    /**
     * Test hook: contexts the kubeconfig makes another server from now on: its
     * address, its pods, and the files it and its user are in when those are
     * others; `ca` and `mark` are another CA and another way to connect at the
     * same address. The app hears of it on the next `kubeconfig-changed` or change of
     * the list.
     */
    __repointed?: Record<string, { server?: string; ca?: string; mark?: string; source?: string; user_source?: string; pods: { name: string; namespace: string }[] }>;
  }
}

const Mi = 1024 * 1024;
const Gi = 1024 * Mi;
const quantity = (text: string, amount: number | null) => ({ text, amount });

/** Requests and limits of the worker container: cpu 250m / 500m, memory 256Mi / 512Mi. */
const WORKER_RESOURCES = {
  cpu: { request: quantity("250m", 250), limit: quantity("500m", 500) },
  memory: { request: quantity("256Mi", 256 * Mi), limit: quantity("512Mi", 512 * Mi) },
};

/** Requests only, no limit: envoy, the sidecar. */
const ENVOY_RESOURCES = {
  cpu: { request: quantity("100m", 100), limit: null },
  memory: { request: quantity("64Mi", 64 * Mi), limit: null },
};

type QuantityFixture = { text: string; amount: number | null };
type PairFixture = { request: QuantityFixture | null; limit: QuantityFixture | null };
/**
 * A pod's container as `list_pods` sends it: app containers, then native
 * sidecars (`sidecar: true`); plain init containers are not sent. `sidecar`
 * and `resources` are absent in an older payload.
 */
type ContainerFixture = {
  name: string;
  image: string;
  ready: boolean;
  sidecar?: boolean;
  resources?: { cpu: PairFixture; memory: PairFixture };
};

type PodMetricsFixture = {
  name: string;
  namespace: string;
  cpu_millis: number;
  memory_bytes: number;
  containers?: { name: string; cpu_millis: number; memory_bytes: number }[];
};

/** Usage of api-0 with its worker close to its memory limit (498Mi of 512Mi). */
export const API_0_METRICS: PodMetricsFixture = {
  name: "api-0",
  namespace: "default",
  cpu_millis: 298,
  memory_bytes: 539 * Mi,
  containers: [
    { name: "worker", cpu_millis: 260, memory_bytes: 498 * Mi },
    { name: "envoy", cpu_millis: 38, memory_bytes: 41 * Mi },
  ],
};

/** No requests, no limits: the plain init container of the pod. */
const NO_RESOURCES = {
  cpu: { request: null, limit: null },
  memory: { request: null, limit: null },
};

/** One pod of `default/api` as the scheduler counts it: worker plus the envoy sidecar. */
const API_POD_FIGURES = {
  request: { cpu_millis: 350, memory_bytes: 320 * Mi },
  // envoy has no limit: the pod has none.
  cpu_limit: null,
  memory_limit: null,
  set_limits: { cpu_millis: 500, memory_bytes: 512 * Mi },
};

/**
 * What `resource_facts` reads for `default/api`: the deployment fixture's
 * containers with the same texts (worker, then envoy as a native sidecar, and
 * the pod's plain init container), 2 replicas rolling 1 / 0, both pods on
 * node-1 (api-0 with the usage of API_0_METRICS, so the editor's "Now" agrees
 * with the panel), node-2 with none of them, and no LimitRange, quota, HPA or
 * VPA. Memory limits on node-1 are at 91%: 768Mi for the worker still fits
 * (97%), 1Gi does not (103%).
 */
const API_RESOURCE_FACTS: ResourceFacts = {
  workload: {
    namespace: "default",
    name: "api",
    resource_version: "812",
    generation: 4,
    replicas: 2,
    rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
    containers: [{ name: "worker", image: "ghcr.io/x/worker:2.1", sidecar: false, resources: WORKER_RESOURCES }],
    init_containers: [
      { name: "envoy", image: "ghcr.io/x/envoy:1.29", sidecar: true, resources: ENVOY_RESOURCES },
      { name: "init-migrate", image: "ghcr.io/x/init-migrate:1.0", sidecar: false, resources: NO_RESOURCES },
    ],
    overhead: { cpu_millis: 0, memory_bytes: 0 },
    manager: { kind: "none", release: null },
    override_annotation: null,
  },
  seen: {
    generation: 4,
    resources: { worker: WORKER_RESOURCES, envoy: ENVOY_RESOURCES, "init-migrate": NO_RESOURCES },
    override_annotation: null,
  },
  pods: [
    { name: "api-0", node: "node-1", figures: API_POD_FIGURES, usage: API_0_METRICS.containers ?? [] },
    {
      name: "api-1",
      node: "node-1",
      figures: API_POD_FIGURES,
      usage: [
        { name: "worker", cpu_millis: 180, memory_bytes: 300 * Mi },
        { name: "envoy", cpu_millis: 30, memory_bytes: 30 * Mi },
      ],
    },
  ],
  usage: { state: "known", value: null },
  nodes: {
    state: "known",
    value: [
      {
        name: "node-1",
        schedulable: true,
        allocatable: { cpu_millis: 4000, memory_bytes: 8 * Gi },
        others_requests: { cpu_millis: 1800, memory_bytes: 4 * Gi },
        others_cpu_limits: 2500,
        others_memory_limits: 6400 * Mi,
        memory_used: 5 * Gi,
      },
      {
        name: "node-2",
        schedulable: true,
        allocatable: { cpu_millis: 4000, memory_bytes: 8 * Gi },
        others_requests: { cpu_millis: 1000, memory_bytes: 2 * Gi },
        others_cpu_limits: 2000,
        others_memory_limits: 3 * Gi,
        memory_used: 3 * Gi,
      },
    ],
  },
  limit_ranges: { state: "known", value: [] },
  quotas: { state: "known", value: [] },
  hpas: { state: "known", value: [] },
  vpas: { state: "known", value: [] },
};

const ABOUT_NOTHING = { container: null, resource: null, field: null, node: null };

/**
 * The findings `evaluate_resources` answers for a typed value, keyed
 * "{container}/{resource}.{field}={text}": a blocked value, a warning (the
 * x2 quick step on the worker's memory limit) and a not-checked finding (the
 * +50% quick step on its CPU limit). Any other change only fits.
 */
const RESOURCE_FINDINGS: Record<string, Finding[]> = {
  "worker/memory.limit=128Mi": [
    {
      code: "b3",
      level: "blocked",
      message: "The limit (128Mi) is under the request (256Mi).",
      ...ABOUT_NOTHING,
      container: "worker",
      resource: "memory",
      field: "limit",
    },
  ],
  "worker/memory.limit=1Gi": [
    {
      code: "w2",
      level: "warning",
      message:
        "Memory limits on node-1 add up to 103% of what the node has (was 91%). Under memory pressure the node evicts pods.",
      ...ABOUT_NOTHING,
      resource: "memory",
      node: "node-1",
    },
  ],
  "worker/cpu.limit=750m": [
    {
      code: "w9",
      level: "not_checked",
      message: "Not checked: namespace quota (not allowed to read ResourceQuota).",
      ...ABOUT_NOTHING,
    },
  ],
};

// --- The rollout history of default/api (#663) ---

const HOUR_MS = 3_600_000;
/** An RFC 3339 time `hours` before the suite runs, so the rows read "2 h ago", "3 days ago". */
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();

const fieldChange = (o: Partial<FieldChange> & Pick<FieldChange, "kind" | "label">): FieldChange => ({
  container: "worker",
  init: false,
  before: null,
  after: null,
  ...o,
});
const workerImage = (before: string, after: string) =>
  fieldChange({ kind: "image", label: "Image", before: `ghcr.io/x/worker:${before}`, after: `ghcr.io/x/worker:${after}` });

function apiRevision(n: number, hours: number, worker: string, envoy: string, o: Partial<RevisionInfo>): RevisionInfo {
  return {
    revision: n,
    replica_set: `api-7d9f${n}`,
    created: hoursAgo(hours),
    change_cause: null,
    earlier_numbers: [],
    images: [
      { container: "worker", init: false, image: `ghcr.io/x/worker:${worker}` },
      { container: "envoy", init: true, image: `ghcr.io/x/envoy:${envoy}` },
    ],
    replicas: 0,
    ready_replicas: 0,
    current: false,
    summary: { changes: [], probes: [], other_fields: 0 },
    ...o,
  };
}

/**
 * What `deployment_history` answers for `default/api`: revision 7 current; 6
 * with a change cause, an environment variable read from a Secret and a memory
 * limit; 5 still running 2 pods (a rollout draining); 4 brought back from 2 by a
 * rollback; 1 the oldest kept. Six revisions: "Show 2 older".
 */
export const API_HISTORY: DeploymentHistory = {
  revisions: [
    apiRevision(7, 2, "2.1", "1.29", {
      current: true,
      replicas: 2,
      ready_replicas: 2,
      summary: { changes: [workerImage("2.0.9", "2.1")], probes: [], other_fields: 0 },
    }),
    apiRevision(6, 26, "2.0.9", "1.29", {
      change_cause: "raise worker pool",
      summary: {
        changes: [
          fieldChange({ kind: "env", label: "Env WORKERS", after: "8" }),
          fieldChange({ kind: "env", label: "Env API_KEY", after: "secret api-credentials · API_KEY" }),
          fieldChange({ kind: "resources", label: "Memory limit", before: "384Mi", after: "512Mi" }),
        ],
        probes: [],
        other_fields: 0,
      },
    }),
    apiRevision(5, 74, "2.0.9", "1.29", {
      replicas: 2,
      ready_replicas: 2,
      summary: { changes: [workerImage("2.0.8", "2.0.9")], probes: [], other_fields: 1 },
    }),
    apiRevision(4, 122, "2.0.8", "1.29", {
      earlier_numbers: [2],
      summary: {
        changes: [
          fieldChange({ container: "envoy", init: true, kind: "image", label: "Image", before: "ghcr.io/x/envoy:1.28", after: "ghcr.io/x/envoy:1.29" }),
        ],
        probes: [],
        other_fields: 0,
      },
    }),
    apiRevision(3, 170, "2.0.8", "1.28", { summary: { changes: [workerImage("2.0.7", "2.0.8")], probes: [], other_fields: 0 } }),
    apiRevision(1, 400, "2.0.7", "1.28", { summary: null }),
  ],
  history_limit: 10,
  paused: false,
  resource_version: "812",
  generation: 3,
  without_number: 0,
  replicas: 2,
  rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
};

/** An environment variable whose name is longer than the comparison's label column. */
export const LONG_ENV = "FEATURE_FLAG_ENABLE_THE_EXPERIMENTAL_CHECKOUT_PIPELINE_FOR_EVERY_REGION";

const API_CONTAINERS = [
  { name: "worker", init: false },
  { name: "envoy", init: true },
];

/**
 * What `compare_revisions` answers for `default/api`, by `from-to`: 5 against
 * the current 7, and 7 against the one before it. Any other pair is the same
 * template.
 */
export const API_COMPARISONS: Record<string, RevisionComparison> = {
  "5-7": {
    from: 5,
    to: 7,
    containers: API_CONTAINERS,
    override_change: null,
    // Two annotations: checksum/config added, prometheus.io/scrape changed.
    other_fields: 2,
    changes: [
      workerImage("2.0.9", "2.1"),
      fieldChange({ kind: "env", label: "Env WORKERS", after: "8" }),
      fieldChange({ kind: "env", label: "Env API_KEY", after: "secret api-credentials · API_KEY" }),
      fieldChange({ kind: "resources", label: "Memory limit", before: "384Mi", after: "512Mi" }),
      // A long name: the values keep their room beside it.
      fieldChange({ kind: "env", label: `Env ${LONG_ENV}`, before: "false", after: "true" }),
    ],
    other: [
      {
        path: "spec.template.metadata.annotations",
        lines: [
          { op: "context", text: "cluster-autoscaler.kubernetes.io/safe-to-evict: \"true\"" },
          // A long line wraps inside its card.
          { op: "added", text: `checksum/config: ${"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".repeat(2)}` },
          { op: "removed", text: "prometheus.io/scrape: \"false\"" },
          { op: "added", text: "prometheus.io/scrape: \"true\"" },
        ],
      },
    ],
  },
  "6-7": {
    from: 6,
    to: 7,
    containers: API_CONTAINERS,
    override_change: null,
    other_fields: 0,
    changes: [workerImage("2.0.9", "2.1")],
    other: [],
  },
};

/** A comparison read the other way: `to` on the left of each arrow, the YAML's signs swapped. */
function reversed(c: RevisionComparison): RevisionComparison {
  const swap = { context: "context", removed: "added", added: "removed" } as const;
  return {
    ...c,
    from: c.to,
    to: c.from,
    changes: c.changes.map((f) => ({ ...f, before: f.after, after: f.before })),
    other: c.other.map((h) => ({ ...h, lines: h.lines.map((l) => ({ ...l, op: swap[l.op] })) })),
  };
}

/**
 * The rollback's review of revision 5 (#663 §3.3): what runs now, 7, to 5;
 * rolling back puts the memory limit CubeLite had raised back to 384Mi.
 */
API_COMPARISONS["7-5"] = {
  ...reversed(API_COMPARISONS["5-7"]),
  override_change: {
    applies: false,
    fields: [{ container: "worker", resource: "memory", field: "limit", value: "384Mi", edit: "raised" }],
  },
};

/** What the backend would read for each `namespace/name/key` of SECRETS. */
export const SECRET_VALUES: Record<string, string> = {
  "default/api-credentials/API_KEY": "ak_test_4eC39HqLyjWDarjtT1zdp7dc",
  "default/api-credentials/DB_PASSWORD": "s3cr3t-p4ss!",
  "default/api-credentials/DB_USER": "shop_app",
  "default/registry-pull/.dockerconfigjson": '{"auths":{"registry.example.com":{"auth":"ZGVtbzpkZW1v"}}}',
  // A long token (432 B) and a PEM key: values that need the row's whole width.
  "default/service-tokens/SESSION_TOKEN": "eyJhbGciOiJSUzI1NiJ9." + "c2Vzc2lvbi10b2tlbi1maXh0dXJl".repeat(14) + ".sig",
  "default/service-tokens/tls.key": [
    "-----BEGIN PRIVATE KEY-----",
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7fixturefixture",
    "Zml4dHVyZS1rZXktbGluZS10d28tZm9yLXRoZS1lMmUtc3BlYy1vbmx5LW5vdC1yZWFs",
    "-----END PRIVATE KEY-----",
  ].join("\n"),
};

/** The decoded length of a value of SECRET_VALUES. */
const sizeOf = (id: string) => new TextEncoder().encode(SECRET_VALUES[id]).length;

/**
 * Secrets as `list_secrets` sends them (#661): key names, sizes and marks,
 * never a value. Not in the default fixtures (the Overview counts them): a
 * spec passes `{ secrets: SECRETS }`.
 */
export const SECRETS: SecretInfo[] = [
  {
    name: "api-credentials",
    namespace: "default",
    secret_type: "Opaque",
    keys: [
      { key: "API_KEY", size: sizeOf("default/api-credentials/API_KEY"), binary: false },
      { key: "DB_PASSWORD", size: sizeOf("default/api-credentials/DB_PASSWORD"), binary: false },
      { key: "DB_USER", size: sizeOf("default/api-credentials/DB_USER"), binary: false },
      { key: "ca.crt", size: 1843, binary: true },
    ],
    helm_release: false,
    resource_version: "41",
    creation_timestamp: "2026-10-04T09:00:00Z",
  },
  {
    name: "registry-pull",
    namespace: "default",
    secret_type: "kubernetes.io/dockerconfigjson",
    keys: [{ key: ".dockerconfigjson", size: sizeOf("default/registry-pull/.dockerconfigjson"), binary: false }],
    helm_release: false,
    resource_version: "7",
    creation_timestamp: "2026-08-16T09:00:00Z",
  },
  {
    name: "service-tokens",
    namespace: "default",
    secret_type: "Opaque",
    keys: [
      { key: "SESSION_TOKEN", size: sizeOf("default/service-tokens/SESSION_TOKEN"), binary: false },
      { key: "tls.key", size: sizeOf("default/service-tokens/tls.key"), binary: false },
    ],
    helm_release: false,
    resource_version: "3",
    creation_timestamp: "2026-11-01T09:00:00Z",
  },
  {
    name: "sh.helm.release.v1.api.v7",
    namespace: "default",
    secret_type: "helm.sh/release.v1",
    keys: [{ key: "release", size: 49_357, binary: false }],
    helm_release: true,
    resource_version: "9",
    creation_timestamp: "2026-11-12T09:00:00Z",
  },
];

/** What the backend would read for each `namespace/name/key` of CONFIGMAPS (text keys only). */
export const CONFIGMAP_VALUES: Record<string, string> = {
  "default/app-config/LOG_LEVEL": "info",
  "default/app-config/application.yaml": [
    "server:",
    "  port: 8080",
    "  shutdown: graceful",
    "spring:",
    "  datasource:",
    "    url: jdbc:postgresql://db.shop.svc:5432/shop",
    "    pool-size: 12",
    "logging:",
    "  level:",
    "    root: INFO",
    "    com.example.shop: DEBUG",
  ].join("\n"),
  "default/kube-root-ca.crt/ca.crt": [
    "-----BEGIN CERTIFICATE-----",
    "MIIC/jCCAeagAwIBAgIBADANBgkqhkiG9w0BAQsFADAVMRMwEQYDVQQDEwprdWJlcm5ldGVz",
    "-----END CERTIFICATE-----",
  ].join("\n"),
};

/** The length in bytes of a value of CONFIGMAP_VALUES. */
const configMapSize = (id: string) => new TextEncoder().encode(CONFIGMAP_VALUES[id]).length;

/**
 * ConfigMaps as `list_configmaps` sends them (#668): key names, sizes and the
 * binary mark, not the values. Not in the default fixtures (the Overview
 * counts them): a spec passes `{ configmaps: CONFIGMAPS }`.
 */
/**
 * What `list_nodes` answers (#664): node-1 is NotReady; aks-pool1-0 is Ready;
 * aks-pool1-1 is cordoned, with the cordon's own taint and two others (one
 * with a value, one without).
 */
export const NODES: NodeInfo[] = [
  { name: "node-1", status: "NotReady", roles: ["worker"], version: "v1.30.2", creation_timestamp: null, unschedulable: false, taints: [] },
  { name: "aks-pool1-0", status: "Ready", roles: ["agent"], version: "v1.30.4", creation_timestamp: null, unschedulable: false, taints: [] },
  {
    name: "aks-pool1-1",
    status: "Ready",
    roles: ["agent"],
    version: "v1.30.4",
    creation_timestamp: null,
    unschedulable: true,
    taints: [
      { key: "node.kubernetes.io/unschedulable", value: null, effect: "NoSchedule" },
      { key: "dedicated", value: "gpu", effect: "NoSchedule" },
      { key: "CriticalAddonsOnly", value: null, effect: "PreferNoSchedule" },
    ],
  },
];

const GiB = 1024 ** 3;
const drainPod = (
  namespace: string,
  name: string,
  group: DrainPod["group"],
  controller: [string, string] | null,
  more: Partial<DrainPod> = {},
): DrainPod => ({
  namespace,
  name,
  uid: `uid-${name}`,
  group,
  controller: controller ? { kind: controller[0], name: controller[1] } : null,
  empty_dir: [],
  requests: { cpu_millis: 250, memory_bytes: 0.5 * GiB },
  ...more,
});

/**
 * What `drain_plan` answers, by node (#664 §5.2). aks-pool1-0 has a pod of
 * every group: recreated by their controller (one with an emptyDir), one
 * with no controller, a finished Job's, DaemonSet pods and a static pod; a
 * budget that allows 0 (worker-pdb) and one that allows 1 (api-pdb); the AKS
 * pool label. aks-pool1-1, cordoned, holds only a DaemonSet pod.
 */
export const DRAIN_PLANS: Record<string, DrainPlan> = {
  "aks-pool1-0": {
    node: "aks-pool1-0",
    cordoned: false,
    pods: [
      drainPod("default", "api-7c9f-m4p", "recreated", ["ReplicaSet", "api-7c9f"]),
      drainPod("default", "api-7c9f-q8d", "recreated", ["ReplicaSet", "api-7c9f"]),
      drainPod("default", "api-7c9f-x2k", "recreated", ["ReplicaSet", "api-7c9f"]),
      drainPod("default", "web-0", "recreated", ["StatefulSet", "web"], { empty_dir: ["cache"] }),
      drainPod("monitoring", "kube-state-metrics-6d9c8f7b5-wq2lp", "recreated", [
        "ReplicaSet",
        "kube-state-metrics-6d9c8f7b5",
      ]),
      drainPod("payments", "worker-5d8-qq1", "recreated", ["ReplicaSet", "worker-5d8"], {
        requests: { cpu_millis: 1000, memory_bytes: 2 * GiB },
      }),
      drainPod("payments", "ledger-sync-7f6b9c4d8-z2n4k", "recreated", ["ReplicaSet", "ledger-sync-7f6b9c4d8"]),
      drainPod("default", "debug-shell", "deleted", null),
      drainPod("batch", "migrate-28903-kq2", "finished", ["Job", "migrate-28903"]),
      drainPod("kube-system", "azure-ip-masq-agent-x7k2p", "daemon_set", ["DaemonSet", "azure-ip-masq-agent"]),
      drainPod("kube-system", "kube-proxy-9fz4c", "daemon_set", ["DaemonSet", "kube-proxy"]),
      drainPod("kube-system", "static-web-aks-pool1-0", "static", ["Node", "aks-pool1-0"]),
    ],
    budgets: [
      {
        namespace: "default",
        name: "api-pdb",
        disruptions_allowed: 1,
        current_healthy: 3,
        desired_healthy: 2,
        expected_pods: 3,
        min_available: null,
        max_unavailable: "1",
        pods: ["api-7c9f-m4p", "api-7c9f-q8d", "api-7c9f-x2k"],
      },
      {
        namespace: "payments",
        name: "worker-pdb",
        disruptions_allowed: 0,
        current_healthy: 2,
        desired_healthy: 2,
        expected_pods: 2,
        min_available: "2",
        max_unavailable: null,
        pods: ["worker-5d8-qq1"],
      },
    ],
    room: {
      requested: { cpu_millis: 2500, memory_bytes: 5 * GiB },
      free: { cpu_millis: 7900, memory_bytes: 21 * GiB },
      other_nodes: 1,
      short: { cpu_millis: 0, memory_bytes: 0 },
    },
    pool: { provider: "AKS", name: "pool1" },
    missing: [],
  },
  "aks-pool1-1": {
    node: "aks-pool1-1",
    cordoned: true,
    pods: [drainPod("kube-system", "kube-proxy-p2m8d", "daemon_set", ["DaemonSet", "kube-proxy"])],
    budgets: [],
    room: {
      requested: { cpu_millis: 0, memory_bytes: 0 },
      free: { cpu_millis: 3500, memory_bytes: 12 * GiB },
      other_nodes: 1,
      short: { cpu_millis: 0, memory_bytes: 0 },
    },
    pool: { provider: "AKS", name: "pool1" },
    missing: [],
  },
};

export const CONFIGMAPS: ConfigMapInfo[] = [
  {
    name: "app-config",
    namespace: "default",
    keys: [
      { key: "LOG_LEVEL", size: configMapSize("default/app-config/LOG_LEVEL"), binary: false },
      { key: "application.yaml", size: configMapSize("default/app-config/application.yaml"), binary: false },
      { key: "logo.png", size: 14_336, binary: true },
      { key: "unused", size: 0, binary: false },
    ],
    resource_version: "77",
    creation_timestamp: "2026-10-10T09:00:00Z",
  },
  {
    name: "kube-root-ca.crt",
    namespace: "default",
    keys: [{ key: "ca.crt", size: configMapSize("default/kube-root-ca.crt/ca.crt"), binary: false }],
    resource_version: "3",
    creation_timestamp: "2026-08-22T09:00:00Z",
  },
];

/** A context whose own file defines its cluster and its user, with no CA. */
const suppliedBy = (file: string) => ({
  cluster_source: file,
  user_source: file,
  cluster_ca: null as string | null,
  connection_mark: "as before",
});

export const FIXTURES = {
  /** `list_configmaps` (#668); empty by default, see CONFIGMAPS. */
  configmaps: [] as ConfigMapInfo[],
  helmReleases: [] as HelmReleaseInfo[],
  /** `read_configmap_value` answers from here; a missing text key is a vanished key. */
  configMapValues: CONFIGMAP_VALUES,
  /** `list_secrets` (#661); empty by default, see SECRETS. */
  secrets: [] as SecretInfo[],
  /** `reveal_secret_value` answers from here; a missing entry is a vanished key. */
  secretValues: SECRET_VALUES,
  /** Where `export_secret_env` "saves"; null is a cancelled save dialog. */
  envExportDir: "/home/test/Downloads" as string | null,
  // Discovery (resource-kinds phase 2): every registry kind except Storage Classes.
  resourceKinds: [
    { group: "", version: "v1", kind: "Namespace", plural: "namespaces", namespaced: false, short_names: [] },
    { group: "apps", version: "v1", kind: "DaemonSet", plural: "daemonsets", namespaced: true, short_names: [] },
    { group: "apps", version: "v1", kind: "ReplicaSet", plural: "replicasets", namespaced: true, short_names: [] },
    { group: "autoscaling", version: "v2", kind: "HorizontalPodAutoscaler", plural: "horizontalpodautoscalers", namespaced: true, short_names: [] },
    { group: "networking.k8s.io", version: "v1", kind: "IngressClass", plural: "ingressclasses", namespaced: false, short_names: [] },
    { group: "discovery.k8s.io", version: "v1", kind: "EndpointSlice", plural: "endpointslices", namespaced: true, short_names: [] },
    { group: "networking.k8s.io", version: "v1", kind: "NetworkPolicy", plural: "networkpolicies", namespaced: true, short_names: [] },
    { group: "", version: "v1", kind: "PersistentVolume", plural: "persistentvolumes", namespaced: false, short_names: [] },
    { group: "", version: "v1", kind: "ResourceQuota", plural: "resourcequotas", namespaced: true, short_names: [] },
    { group: "", version: "v1", kind: "LimitRange", plural: "limitranges", namespaced: true, short_names: [] },
    { group: "policy", version: "v1", kind: "PodDisruptionBudget", plural: "poddisruptionbudgets", namespaced: true, short_names: [] },
    { group: "scheduling.k8s.io", version: "v1", kind: "PriorityClass", plural: "priorityclasses", namespaced: false, short_names: [] },
    { group: "", version: "v1", kind: "ServiceAccount", plural: "serviceaccounts", namespaced: true, short_names: [] },
    { group: "rbac.authorization.k8s.io", version: "v1", kind: "Role", plural: "roles", namespaced: true, short_names: [] },
    { group: "rbac.authorization.k8s.io", version: "v1", kind: "RoleBinding", plural: "rolebindings", namespaced: true, short_names: [] },
    { group: "rbac.authorization.k8s.io", version: "v1", kind: "ClusterRole", plural: "clusterroles", namespaced: false, short_names: [] },
    { group: "rbac.authorization.k8s.io", version: "v1", kind: "ClusterRoleBinding", plural: "clusterrolebindings", namespaced: false, short_names: [] },
    // Custom kinds (resource-kinds phase 5).
    { group: "monitoring.coreos.com", version: "v1", kind: "ServiceMonitor", plural: "servicemonitors", namespaced: true, short_names: ["smon"] },
    { group: "monitoring.coreos.com", version: "v1", kind: "PodMonitor", plural: "podmonitors", namespaced: true, short_names: ["pmon"] },
    { group: "monitoring.coreos.com", version: "v1", kind: "PrometheusRule", plural: "prometheusrules", namespaced: true, short_names: ["promrule"] },
    { group: "elasticsearch.k8s.elastic.co", version: "v1", kind: "Elasticsearch", plural: "elasticsearches", namespaced: true, short_names: ["es"] },
  ],
  daemonSetTable: {
    columns: [
      { name: "Name", column_type: "string", format: "name", description: "" },
      { name: "Desired", column_type: "integer", format: "", description: "" },
      { name: "Node Selector", column_type: "string", format: "", description: "" },
      { name: "Age", column_type: "date", format: "", description: "" },
    ],
    items: [
      {
        name: "fluent-bit",
        namespace: "logging",
        creation_timestamp: "2026-11-01T00:00:00Z",
        cells: ["fluent-bit", 3, "kubernetes.io/os=linux", "2026-11-01T00:00:00Z"],
      },
    ],
  },
  contexts: [
    { name: "prod-aks", cluster_server: "https://prod.azmk8s.io:443", namespace: "default", is_active: true, source: "/home/test/.kube/config", ...suppliedBy("/home/test/.kube/config") },
    { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false, source: "/home/test/.kube/team.yaml", ...suppliedBy("/home/test/.kube/team.yaml") },
  ],
  kubeconfig: {
    origin: "env",
    primary: null as string | null,
    spec: "/home/test/.kube/config:/home/test/.kube/team.yaml",
    sources: [
      { path: "/home/test/.kube/config", exists: true, contexts: 1, shadowed: [] },
      { path: "/home/test/.kube/team.yaml", exists: true, contexts: 1, shadowed: ["prod-aks"] },
    ],
  },
  extraKubeconfig: { path: "/home/test/.kube/extra.yaml", exists: true, contexts: 1, shadowed: [] },
  extraContext: { name: "extra", cluster_server: "https://extra:6443", namespace: "default", is_active: false, source: "/home/test/.kube/extra.yaml", ...suppliedBy("/home/test/.kube/extra.yaml") },
  pods: [
    {
      name: "api-0",
      namespace: "default",
      phase: "Running",
      ready: true,
      restarts: 0,
      // As kubectl's READY counts them: worker and the envoy sidecar; the
      // plain init container init-migrate is neither counted nor sent (#653).
      ready_containers: 2,
      total_containers: 2,
      node: "node-1",
      pod_ip: "10.0.0.5",
      qos_class: "Burstable",
      has_controller: true,
      containers: [
        { name: "worker", image: "ghcr.io/x/worker:2.1", ready: true, sidecar: false, resources: WORKER_RESOURCES },
        { name: "envoy", image: "ghcr.io/x/envoy:1.29", ready: true, sidecar: true, resources: ENVOY_RESOURCES },
      ] as ContainerFixture[],
      labels: { app: "api" },
      creation_timestamp: "2026-07-10T09:00:00Z",
      // Controlled by a ReplicaSet of the api deployment.
      deployment: "api",
    },
    {
      name: "worker-0",
      namespace: "default",
      phase: "Pending",
      ready: false,
      restarts: 5,
      ready_containers: 0,
      total_containers: 1,
      node: null,
      pod_ip: null,
      qos_class: null,
      has_controller: true,
      containers: [{ name: "worker", image: "ghcr.io/x/worker:2.1", ready: false }] as ContainerFixture[],
      labels: { app: "worker" },
      creation_timestamp: "2026-07-11T08:00:00Z",
    },
  ],
  namespaces: [
    { name: "default", phase: "Active" },
    { name: "kube-system", phase: "Active" },
  ],
  deployments: [
    {
      name: "api",
      namespace: "default",
      replicas: 2,
      ready_replicas: 2,
      // Settled: every replica runs the current template and is available (#660).
      total_replicas: 2,
      updated_replicas: 2,
      available_replicas: 2,
      unavailable_replicas: 0,
      generation: 3,
      observed_generation: 3,
      images: ["ghcr.io/x/api:2.1"],
      selector: { app: "api" },
      strategy: "RollingUpdate",
      conditions: [{ condition_type: "Available", status: "True", reason: "MinimumReplicasAvailable" }],
      creation_timestamp: "2026-07-01T09:00:00Z",
      // The current revision: its History reads API_HISTORY (#663).
      revision: 7,
      // The template's containers with their requests and limits (#652): the
      // worker the pods run, then envoy as a native sidecar.
      containers: [
        { name: "worker", image: "ghcr.io/x/worker:2.1", sidecar: false, resources: WORKER_RESOURCES },
        { name: "envoy", image: "ghcr.io/x/envoy:1.29", sidecar: true, resources: ENVOY_RESOURCES },
      ],
    },
  ] as DeploymentInfo[],
  /**
   * What `list_pod_metrics` answers: by default metrics-server answers with no
   * sample; null is metrics-server not answering (the command fails).
   */
  podMetrics: [] as PodMetricsFixture[] | null,
  /** What `cluster_capacity` answers; null is the call refused (a user who may not list nodes). */
  nodeCapacity: [] as unknown[] | null,
  /** What `list_nodes` answers. */
  nodes: NODES,
  /** What `list_events` answers (Overview's recent warnings, the Events list). */
  events: [] as {
    event_type: string | null;
    reason: string | null;
    object: string;
    message: string | null;
    namespace: string;
    count: number;
    last_timestamp: string | null;
  }[],
  /**
   * Per-context answers of `probe_cluster`, merged over `{ context }`: a context
   * listed here answers this instead of the default (staging unreachable,
   * everything else reachable).
   */
  probes: {} as Record<string, Record<string, unknown>>,
  /**
   * Contexts whose user may list only some namespaces (#764): every other list,
   * the cluster-wide ones included, answers 403 as the API server does; so does
   * the namespace list unless `namespaces` is true, and the pods of all unless
   * `allPods` is. A context not here allows all. A list of a set of namespaces
   * answers with the rows of those allowed and a failure for each other (#704).
   */
  rbac: {} as Record<string, { allowed: string[]; namespaces?: boolean; allPods?: boolean }>,
  /** By context, namespaces that fail for a reason that is not a refusal, with that reason (#704). */
  failing: {} as Record<string, Record<string, string>>,
  /** Contexts that answer no list at all, with the transport error every one of them gives. */
  dead: {} as Record<string, string>,
  podContainers: [
    {
      name: "worker",
      init: false,
      sidecar: false,
      restarts: 3,
      ready: true,
      state: "running",
      state_reason: null,
      last_terminated_reason: null,
      last_terminated_at: null,
    },
    // A native sidecar: an init container with restartPolicy Always, which the
    // core sends with init false (#653).
    {
      name: "envoy",
      init: false,
      sidecar: true,
      restarts: 0,
      ready: true,
      state: "running",
      state_reason: null,
      last_terminated_reason: null,
      last_terminated_at: null,
    },
    {
      name: "init-migrate",
      init: true,
      sidecar: false,
      restarts: 0,
      ready: true,
      state: "terminated",
      state_reason: null,
      last_terminated_reason: null,
      last_terminated_at: null,
    },
  ],
  /**
   * What `resource_facts` answers for `default/api`; null makes it fail as a
   * user who may not list pods. `apply_resources` writes into it, so the
   * editor reopened after an apply reads the new values.
   */
  resourceFacts: API_RESOURCE_FACTS as ResourceFacts | null,
  /** Findings of `evaluate_resources` per typed value; see RESOURCE_FINDINGS. */
  resourceFindings: RESOURCE_FINDINGS,
  /** When set, `apply_resources` with `dryRun` fails with this message. */
  dryRunError: null as string | null,
  /** When set, the real `apply_resources` fails with this message. */
  applyError: null as string | null,
  /** When set, `clear_resources_override` fails with this message. */
  clearOverrideError: null as string | null,
  /**
   * When true, `evaluate_resources` compares amounts as the core does (`0.5`
   * is `500m`, `1024Mi` is `1Gi`); otherwise texts, which is enough elsewhere.
   */
  compareAmounts: false,
  /**
   * The saved access of each context, as the settings file holds it (#662). A
   * context not named here goes through first sight: read-only when its label
   * is in "read-only from the start" (Production), writable otherwise. The
   * default active context, prod-aks, is a Production name: recorded writable
   * so the suites that write to it keep working.
   */
  clusterAccess: { "prod-aks": "writable" } as Record<string, "read_only" | "writable">,
  /** What `deployment_history` answers for `default/api` (#663); null fails as a user who may not list ReplicaSets. */
  apiHistory: API_HISTORY as DeploymentHistory | null,
  /** What `compare_revisions` answers for `default/api`, by `from-to`. */
  apiComparisons: API_COMPARISONS,
  /** When set, the dry run of `rollback_deployment` fails with this message, as the cluster would. */
  rollbackDryRunError: null as string | null,
  /** When true, the first real `rollback_deployment` finds the deployment changed underneath. */
  rollbackChangedOnce: false,
  /** When set, `set_node_schedulable` is refused with this `{ kind, message }`, as the backend would (#664). */
  nodeWriteError: null as { kind: "not_allowed" | "failed"; message: string } | null,
  /** How long `set_node_schedulable` takes, in ms: long enough to see it pending. */
  nodeWriteMs: 0,
  /** What `drain_plan` answers, by node; a node without one has an empty plan. */
  drainPlans: DRAIN_PLANS,
  /** When set, `drain_plan` is refused with this `{ kind, message }`, as the backend would. */
  drainPlanError: null as { kind: "not_allowed" | "failed"; message: string } | null,
  /** One step of a mock drain, in ms: each pod moves one state per step. */
  drainStepMs: 400,
  /** Pods a disruption budget holds back, and how many times, before it allows them. */
  drainBudgetRefusals: { "worker-5d8-qq1": 2 } as Record<string, number>,
  /** Steps a pod held back by a budget waits before it is asked again (5 s in the app). */
  drainRetrySteps: 4,
  /** Pods whose eviction is refused, with the cluster's words. */
  drainRefusals: {} as Record<string, string>,
  /** What `list_drains` answers: the drains a backend runs when the window (re)loads. */
  listedDrains: [] as DrainInfo[],
  /**
   * How long after a cordon or an uncordon the node lifecycle controller adds
   * or removes the cordon's taint, in ms: the first `list_nodes` that comes at
   * least this long after the write has it, an earlier one does not (#664 §4).
   */
  nodeTaintLagMs: 1000,
};

/** Serializable init script installing the IPC mock; `overrides` replace fixtures by key. */
/**
 * An init script: the user has opened staging before, so that its health is
 * checked. A context never opened is not (tests/e2e/opened-contexts.spec.ts).
 */
export const stagingOpened = (): void => {
  window.localStorage.setItem("cubelite.openedContexts", JSON.stringify([
    { name: "staging", server: "https://staging:6443", ca: null, source: "/home/test/.kube/team.yaml", clusterSource: "/home/test/.kube/team.yaml", userSource: "/home/test/.kube/team.yaml" },
  ]));
};

export function tauriMockScript(overrides: Partial<typeof FIXTURES> = {}): string {
  const fixtures = JSON.stringify({ ...FIXTURES, ...overrides });
  return `
(() => {
  const fixtures = ${fixtures};
  // Test hook: a test changes here what later calls answer.
  window.__mockFixtures = fixtures;
  let callbackId = 1;
  // stream_pod_log id counter + the container each id was last handed out
  // for, so tests can target the right sub-stream in merged ("all
  // containers") mode, where LogSession opens one ContainerStream per
  // container and each gets its own stream id.
  let streamIdCounter = 1;
  const streamIdsByContainer = {};
  // Last custom kubeconfig list handed to kubeconfig_sources (null = defaults).
  let customSpec = null;
  // The cordon taints the node lifecycle controller has yet to add or remove
  // (#664 §4): { at, apply }, applied by the first list_nodes from \`at\` on.
  let taintChanges = [];

  // --- The resources commands (resource_facts, evaluate_resources,
  // apply_resources, clear_resources_override): a stand-in for the core's
  // check, driven by fixtures.resourceFindings, and an apply that writes into
  // the deployment and facts fixtures so later reads show the outcome.
  const FIELDS = [["cpu", "request"], ["cpu", "limit"], ["memory", "request"], ["memory", "limit"]];
  const LEVELS = ["blocked", "warning", "not_checked", "note"];
  const UNITS = { "": 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };
  // The amount of the plain quantities the e2e types (millicores, bytes); null otherwise.
  const amountOf = (resource, text) => {
    if (text === null || text === undefined) return null;
    if (resource === "cpu") {
      const m = /^(\\d+(?:\\.\\d+)?)(m?)$/.exec(text.trim());
      return m ? Number(m[1]) * (m[2] ? 1 : 1000) : null;
    }
    const m = /^(\\d+(?:\\.\\d+)?)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(text.trim());
    return m ? Number(m[1]) * UNITS[m[2] ?? ""] : null;
  };
  const textsOf = (r) => ({
    cpu: { request: r.cpu.request?.text ?? null, limit: r.cpu.limit?.text ?? null },
    memory: { request: r.memory.request?.text ?? null, limit: r.memory.limit?.text ?? null },
  });
  const infoOf = (t) => {
    const one = (resource, text) => (text === null ? null : { text, amount: amountOf(resource, text) });
    return {
      cpu: { request: one("cpu", t.cpu.request), limit: one("cpu", t.cpu.limit) },
      memory: { request: one("memory", t.memory.request), limit: one("memory", t.memory.limit) },
    };
  };
  const editable = (facts) => [
    ...facts.workload.containers,
    ...facts.workload.init_containers.filter((c) => c.sidecar),
  ];
  const markOf = (facts) => (facts.workload.override_annotation ? JSON.parse(facts.workload.override_annotation) : null);
  // Container name -> the texts the proposal wants: the typed ones, or the mark's originals for a restore.
  const wanted = (facts, proposal) => {
    const want = {};
    if (proposal.kind === "restore") {
      const mark = markOf(facts);
      for (const [name, entry] of Object.entries(mark ? mark.containers : {})) want[name] = entry.original;
    } else {
      for (const c of proposal.containers) want[c.name] = c.resources;
    }
    return want;
  };
  const percent = (part, total) => (total > 0 ? Math.round((part * 100) / total) : 0);
  const project = (facts, want, changes) => {
    if (facts.nodes.state !== "known") return [];
    // A pod's memory limits as a node adds them up after the change (an unset limit counts 0).
    let readable = true;
    const podLimit = editable(facts).reduce((sum, c) => {
      const text = want[c.name] ? want[c.name].memory.limit : c.resources.memory.limit?.text ?? null;
      const amount = amountOf("memory", text);
      if (text !== null && amount === null) readable = false;
      return sum + (amount ?? 0);
    }, 0);
    const moved = readable && changes.some((ch) => ch.resource === "memory" && ch.field === "limit");
    const same = (value) => ({ before: value, after: value });
    const rows = facts.nodes.value.map((n) => {
      const own = facts.pods.filter((p) => p.node === n.name);
      const sum = (pick) => own.reduce((s, p) => s + pick(p), 0);
      const cpu = n.allocatable.cpu_millis;
      const memory = n.allocatable.memory_bytes;
      const limitsBefore = n.others_memory_limits + sum((p) => p.figures.set_limits.memory_bytes);
      const limitsAfter = moved ? n.others_memory_limits + own.length * podLimit : limitsBefore;
      let ifFull = null;
      if (facts.usage.state === "known" && n.memory_used !== null) {
        const inUse = sum((p) => p.usage.reduce((s, u) => s + u.memory_bytes, 0));
        const full = moved ? n.memory_used - inUse + own.length * podLimit : n.memory_used;
        ifFull = { before: percent(n.memory_used, memory), after: percent(full, memory) };
      }
      return {
        name: n.name,
        schedulable: n.schedulable,
        own_pods: own.length,
        cpu_requests: same(percent(n.others_requests.cpu_millis + sum((p) => p.figures.request.cpu_millis), cpu)),
        memory_requests: same(percent(n.others_requests.memory_bytes + sum((p) => p.figures.request.memory_bytes), memory)),
        cpu_limits: same(percent(n.others_cpu_limits + sum((p) => p.figures.set_limits.cpu_millis), cpu)),
        memory_limits: { before: percent(limitsBefore, memory), after: percent(limitsAfter, memory) },
        memory_if_full: ifFull,
      };
    });
    return [...rows.filter((r) => r.own_pods > 0), ...rows.filter((r) => r.own_pods === 0)];
  };
  const evaluate = (facts, proposal) => {
    const want = wanted(facts, proposal);
    const changes = [];
    const findings = [];
    for (const c of editable(facts)) {
      const after = want[c.name];
      if (!after) continue;
      const before = textsOf(c.resources);
      for (const [resource, field] of FIELDS) {
        if (before[resource][field] === after[resource][field]) continue;
        if (fixtures.compareAmounts) {
          const a = amountOf(resource, before[resource][field]);
          if (a !== null && a === amountOf(resource, after[resource][field])) continue;
        }
        changes.push({ container: c.name, sidecar: c.sidecar, resource, field, before: before[resource][field], after: after[resource][field] });
        const key = c.name + "/" + resource + "." + field + "=" + after[resource][field];
        findings.push(...(fixtures.resourceFindings[key] ?? []));
      }
    }
    if (!findings.length) {
      const r = facts.workload.replicas;
      findings.push({ code: "note_fits", level: "note", message: "Fits: " + r + " of " + r + " replicas have room by their requests.", container: null, resource: null, field: null, node: null });
    }
    findings.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
    return { findings, changes, nodes: project(facts, want, changes) };
  };
  const deploymentOf = (namespace, name) => fixtures.deployments.find((d) => d.namespace === namespace && d.name === name);
  const factsOf = (namespace, name) => {
    const facts = fixtures.resourceFacts;
    if (facts === null) throw new Error("pods is forbidden: User cannot list resource pods");
    if (facts.workload.namespace !== namespace || facts.workload.name !== name) {
      throw new Error('deployments.apps "' + name + '" not found');
    }
    return facts;
  };
  // The apply itself: new texts in the facts and the deployment, and the override mark
  // (the first original kept, applied replaced); a restore puts the originals back and drops it.
  const commit = (facts, proposal) => {
    const deployment = deploymentOf(facts.workload.namespace, facts.workload.name);
    const want = wanted(facts, proposal);
    const mark = markOf(facts);
    const marked = mark && proposal.kind === "adjust" ? mark.containers : {};
    for (const c of editable(facts)) {
      const texts = want[c.name];
      if (!texts) continue;
      const now = textsOf(c.resources);
      if (JSON.stringify(now) === JSON.stringify(texts)) continue;
      if (proposal.kind === "adjust") marked[c.name] = { original: marked[c.name]?.original ?? now, applied: texts };
      c.resources = infoOf(texts);
      facts.seen.resources[c.name] = c.resources;
      const shown = deployment?.containers?.find((d) => d.name === c.name);
      if (shown) shown.resources = c.resources;
    }
    const names = Object.keys(marked).sort();
    const at = new Date().toISOString();
    facts.workload.override_annotation = names.length ? JSON.stringify({ v: 1, at, containers: marked }) : null;
    facts.seen.override_annotation = facts.workload.override_annotation;
    facts.workload.generation += 1;
    facts.seen.generation = facts.workload.generation;
    if (deployment) {
      deployment.resources_override = names.length
        ? { at, containers: names.map((name) => ({ name, original: marked[name].original, applied: marked[name].applied })) }
        : null;
    }
  };

  // --- Cluster settings (#662): the backend's environment labels, in memory.
  // Detection is a port of cubelite_core::environment::detect.
  const ENVIRONMENTS = ["development", "test", "staging", "production"];
  let envVariants = {
    development: ["dev", "develop", "development", "svil", "sviluppo"],
    test: ["test", "tst", "qa"],
    staging: ["stg", "stage", "staging", "coll", "collaudo", "uat", "preprod"],
    production: ["prod", "prd", "production", "produzione"],
  };
  const envSettings = {};
  const detectEnvironment = (name) => {
    // Spec §3.2: words split on anything that is not a letter or a digit, in any script.
    for (const raw of name.split(/[^\\p{L}\\p{N}]+/u)) {
      if (!/\\p{L}/u.test(raw)) continue;
      const word = raw.toLowerCase();
      for (const env of ENVIRONMENTS) {
        for (const v of envVariants[env]) {
          if (v && word.startsWith(v) && /^[0-9]*$/.test(word.slice(v.length))) return env;
        }
      }
    }
    return null;
  };
  // The label and the access are of a context on a server (#809): the key is
  // the name alone on the server the fixture gives it, which is what
  // fixtures.clusterAccess speaks of.
  const keyOf = (name, server, ca) => {
    const known = [...fixtures.contexts, fixtures.extraContext].find((c) => c.name === name);
    return !server || (known?.cluster_server === server && !ca) ? name : name + " @@ " + server + " " + (ca ?? "");
  };
  const nameOf = (key) => key.split(" @@ ")[0];
  const environmentView = (key) => {
    const name = nameOf(key);
    const setting = envSettings[key] ?? { source: "detected" };
    const detected = detectEnvironment(name);
    return {
      name,
      environment: setting.source === "manual" ? (setting.value ?? null) : detected,
      source: setting.source,
      detected,
    };
  };
  const settingsChanged = () =>
    setTimeout(() => window.__emitTauriEvent?.("cluster-settings-changed", null), 0);

  // --- Read-only clusters (#662): the backend's access state and its write
  // guard. Saved access per context, timed unlocks in memory (end in Unix ms),
  // the access preferences, and each shell session's context.
  const access = { ...fixtures.clusterAccess };
  const unlocks = {};
  const unlockTimers = {};
  let confirmUnlock = true;
  let readOnlyFromStart = ["production"];
  const execContexts = {};
  // First sight: a context never recorded starts as its label says.
  // One whose name was read-only, or labelled by hand as one that starts so, on
  // the cluster it had before stays read-only, and says so (#809).
  const lastSeenKey = {};
  const kept = {};
  const startsReadOnly = (key) => {
    const environment = environmentView(key).environment;
    return environment !== null && readOnlyFromStart.includes(environment);
  };
  const firstSight = (key) => {
    const before = lastSeenKey[nameOf(key)] ?? nameOf(key);
    if (access[key]) return;
    lastSeenKey[nameOf(key)] = key;
    const byLabel = startsReadOnly(key);
    kept[key] = !byLabel && before !== key && (access[before] === "read_only" || startsReadOnly(before));
    access[key] = byLabel || kept[key] ? "read_only" : "writable";
  };
  const unlockRunning = (name) => typeof unlocks[name] === "number" && unlocks[name] > Date.now();
  const writeAllowed = (name) => {
    firstSight(name);
    if (access[name] === "writable") return true;
    if (unlockRunning(name)) return true;
    delete unlocks[name];
    return false;
  };
  const contextView = (name) => {
    firstSight(name);
    const timed = unlockRunning(name);
    return {
      ...environmentView(name),
      access: access[name] === "writable" || timed ? "writable" : "read_only",
      writable_until: timed ? unlocks[name] : null,
      ...(kept[name] && !timed ? { read_only_kept: true } : {}),
    };
  };
  // A timed unlock of the name on another server ends: it means this one now.
  const endElsewhere = (key) => {
    for (const other of Object.keys(unlocks)) if (other !== key && nameOf(other) === nameOf(key)) endUnlock(other);
  };
  const settingsAnswer = (contexts) => ({
    contexts: contexts.map(contextView),
    variants: envVariants,
    recovered: false,
    confirm_unlock: confirmUnlock,
    read_only_from_start: readOnlyFromStart,
  });
  const endUnlock = (name) => {
    clearTimeout(unlockTimers[name]);
    delete unlockTimers[name];
    delete unlocks[name];
  };
  // The commands blocked on a read-only context (spec §4.1); exec_send by its session's context.
  const WRITES = [
    "apply_resource_yaml",
    "delete_pod",
    "restart_deployment",
    "scale_deployment",
    "apply_resources",
    "clear_resources_override",
    "rollback_deployment",
    "set_node_schedulable",
    "start_drain",
    "start_exec",
    "exec_send",
  ];
  // Reads of a Secret's value: allowed on a read-only cluster, bound to the server as the writes are (#808).
  const SECRET_READS = ["reveal_secret_value", "copy_secret_value", "export_secret_env", "elastic_use_eck_credentials"];
  // What a context means now, which __repointed changes under the app as an edited file does.
  const meaning = (c) => {
    const other = window.__repointed?.[c.name];
    if (!other) return { ...c, cluster_ca: null, connection_mark: "as before" };
    const source = other.source ?? c.source;
    const connection = { cluster_ca: other.ca ?? null, connection_mark: other.mark ?? "as before" };
    return { ...c, ...connection, cluster_server: other.server ?? c.cluster_server, source, cluster_source: source, user_source: other.user_source ?? source };
  };
  const checkServer = (context, expected) => {
    if (typeof expected?.cluster_server !== "string") {
      throw { kind: "no_server", message: "The server this is meant for was not named. Nothing was done." };
    }
    const found = [...fixtures.contexts, fixtures.extraContext].find((c) => c.name === context);
    const now = found && meaning(found);
    const moved = !now
      ? "is no longer in the kubeconfig"
      : now.cluster_server !== expected.cluster_server || now.cluster_ca !== (expected.cluster_ca ?? null)
        ? "now means another server in the kubeconfig"
        : now.connection_mark !== expected.connection_mark
        ? "now connects in another way in the kubeconfig"
        : ["source", "cluster_source", "user_source"].some((k) => (now[k] ?? null) !== (expected[k] ?? null))
          ? "now comes from other kubeconfig files"
          : null;
    if (moved) throw { kind: "another_server", message: context + " " + moved + ". Nothing was done." };
  };
  // A log pop-out may call its own few commands, as in the backend's guard.
  const popout = new URLSearchParams(window.location.search).has("logWindow");
  const POPOUT_COMMANDS = ${JSON.stringify(POPOUT_COMMANDS)};
  const guard = (cmd, args) => {
    if (SECRET_READS.includes(cmd)) return checkServer(args.context, args.expected);
    if (!WRITES.includes(cmd)) return;
    let context = args.context;
    let key = keyOf(context, args.expected?.cluster_server, args.expected?.cluster_ca);
    if (cmd === "exec_send") {
      context = execContexts[args.sessionId];
      // An ended session: the command answers that itself.
      if (context === undefined) return;
      key = context;
    }
    if (typeof context !== "string") {
      throw { kind: "no_context", message: "No cluster was named for this change." };
    }
    if (!writeAllowed(key)) {
      context = nameOf(key);
      throw { kind: "read_only", context, message: context + " is read-only. Make it writable from the cluster menu." };
    }
    // The shell of exec_send was checked when it started.
    if (cmd !== "exec_send") checkServer(context, args.expected);
  };

  // The lists a context's user may not read (fixtures.rbac, #764).
  const CLUSTER_LISTS = ["list_nodes", "cluster_capacity"];
  const NAMESPACED_LISTS = [
    "list_pods", "list_deployments", "list_events", "list_pod_metrics", "list_configmaps", "list_services",
    "list_ingresses", "list_helm_releases", "list_jobs", "list_cronjobs", "list_statefulsets", "list_pvcs",
    "list_secrets", "list_daemonsets", "list_resource_table",
  ];
  // args.namespace is one namespace, or null for the whole cluster.
  const authorize = (cmd, args) => {
    const listed = NAMESPACED_LISTS.includes(cmd);
    if (fixtures.dead[args.context] && (listed || cmd === "list_namespaces" || CLUSTER_LISTS.includes(cmd))) {
      throw fixtures.dead[args.context];
    }
    const failing = fixtures.failing[args.context];
    if (listed && failing && failing[args.namespace]) throw failing[args.namespace];
    const rule = fixtures.rbac[args.context];
    if (!rule) return;
    const refuse = (what, where) => {
      throw 'kubernetes client error: ApiError: ' + what + ' is forbidden: User "dev" cannot list resource "' + what +
        '" in API group "" ' + where + ' (Status { status: Some(Failure), code: 403, reason: "Forbidden" })';
    };
    if (cmd === "list_namespaces" && !rule.namespaces) refuse("namespaces", "at the cluster scope");
    if (CLUSTER_LISTS.includes(cmd)) refuse("nodes", "at the cluster scope");
    if (!listed || rule.allowed.includes(args.namespace)) return;
    if (cmd === "list_pods" && rule.allPods && !args.namespace) return;
    refuse(cmd.slice(5).replace("_", ""), args.namespace ? 'in the namespace "' + args.namespace + '"' : "at the cluster scope");
  };

  // The commands that take the selected namespaces, as the backend answers
  // them (#704): all (null) rejects as a whole; a set, even of one, resolves
  // with the items and the namespaces that failed. The real backend ignores an
  // argument it does not know and would list everything: here the old
  // "namespace" fails.
  const scopedList = (cmd, args) => {
    if ("namespace" in args || !(args.namespaces === null || Array.isArray(args.namespaces))) {
      throw new Error(cmd + " takes namespaces, got " + JSON.stringify(args));
    }
    const ask = (namespace) => {
      authorize(cmd, { ...args, namespace });
      return responses(cmd, { ...args, namespace });
    };
    const table = cmd === "list_resource_table";
    const rowsOf = (answer) => (table ? answer.items : answer);
    if (args.namespaces === null) {
      const answer = ask(null);
      return table ? { ...answer, failed: [] } : { items: answer, failed: [] };
    }
    const several = args.namespaces.length > 1;
    let columns = [];
    let items = [];
    const failed = [];
    for (const namespace of args.namespaces) {
      try {
        const answer = ask(namespace);
        if (table) columns = answer.columns;
        // Some fixtures answer the same rows whatever is asked: of a set, each once.
        items = items.concat(rowsOf(answer).filter((row) => !several || row.namespace === namespace));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        failed.push({ namespace, message, forbidden: message.includes("code: 403") });
      }
    }
    return table ? { columns, items, failed } : { items, failed };
  };

  // The drains running, by id: whether Stop was pressed.
  const drainRuns = {};

  // A stand-in for the core's merge patch of a cordon or an uncordon (#664
  // §6.1), for set_node_schedulable and for the cordon a drain starts with:
  // the spec changes at once, the node lifecycle controller adds or removes
  // the cordon's taint a moment later (nodeTaintLagMs). nodeWriteError
  // refuses it, nodeWriteMs delays it, __nodeWrites records it.
  const writeSchedulable = (args) => {
    (window.__nodeWrites ??= []).push(args);
    const refuse = fixtures.nodeWriteError;
    const node = fixtures.nodes.find((n) => n.name === args.name);
    const write = () => {
      if (refuse) throw refuse;
      if (!node) throw { kind: "failed", message: 'nodes "' + args.name + '" not found' };
      node.unschedulable = !args.schedulable;
      const cordon = "node.kubernetes.io/unschedulable";
      taintChanges.push({
        at: Date.now() + fixtures.nodeTaintLagMs,
        apply: () => {
          const others = node.taints.filter((t) => t.key !== cordon);
          node.taints = args.schedulable ? others : [{ key: cordon, value: null, effect: "NoSchedule" }, ...others];
        },
      });
      return null;
    };
    if (!fixtures.nodeWriteMs) {
      try {
        return Promise.resolve(write());
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return new Promise((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(write());
        } catch (e) {
          reject(e);
        }
      }, fixtures.nodeWriteMs),
    );
  };

  const responses = (cmd, args) => {
    switch (cmd) {
      case "cluster_settings": {
        const keys = args.contexts.map((c) => keyOf(c.name, c.server, c.ca));
        for (const key of keys) {
          envSettings[key] ??= { source: "detected" };
          endElsewhere(key);
        }
        return settingsAnswer(keys);
      }
      case "set_cluster_environment":
        envSettings[keyOf(args.context, args.server, args.ca)] = args.setting;
        settingsChanged();
        return settingsAnswer([keyOf(args.context, args.server, args.ca)]);
      case "make_cluster_writable": {
        const name = keyOf(args.context, args.server, args.ca);
        if (![5, 15, 60, "always"].includes(args.duration)) throw "5, 15 or 60 minutes, or always";
        endUnlock(name);
        delete kept[name];
        if (args.duration === "always") {
          access[name] = "writable";
        } else {
          access[name] = "read_only";
          const ms = args.duration * 60_000;
          unlocks[name] = Date.now() + ms;
          // As the backend's ticker: the end of the unlock is told to every window.
          unlockTimers[name] = setTimeout(() => {
            endUnlock(name);
            settingsChanged();
          }, ms);
        }
        settingsChanged();
        return settingsAnswer([name]);
      }
      case "make_cluster_read_only":
        endUnlock(keyOf(args.context, args.server, args.ca));
        access[keyOf(args.context, args.server, args.ca)] = "read_only";
        delete kept[keyOf(args.context, args.server, args.ca)];
        settingsChanged();
        return settingsAnswer([keyOf(args.context, args.server, args.ca)]);
      case "set_cluster_access_preferences":
        if (typeof args.confirmUnlock === "boolean") confirmUnlock = args.confirmUnlock;
        if (Array.isArray(args.readOnlyFromStart)) readOnlyFromStart = args.readOnlyFromStart;
        settingsChanged();
        return settingsAnswer([]);
      case "set_environment_variants": {
        const seen = {};
        const next = {};
        for (const env of ENVIRONMENTS) {
          next[env] = [];
          for (const raw of args.variants[env] ?? []) {
            const word = raw.trim().toLowerCase();
            if (!word) continue;
            if (!/^[a-z0-9]+$/.test(word) || !/[a-z]/.test(word)) throw '"' + word + '" is not a single word';
            if (seen[word] && seen[word] !== env) {
              throw '"' + word + '" is already in ' + seen[word][0].toUpperCase() + seen[word].slice(1);
            }
            if (!seen[word]) next[env].push(word);
            seen[word] = env;
          }
        }
        envVariants = next;
        settingsChanged();
        return envVariants;
      }
      case "kubeconfig_sources": {
        if (window.__kubeconfigError) throw window.__kubeconfigError;
        const custom = Array.isArray(args.customPaths) ? args.customPaths : [];
        if (!custom.length) {
          customSpec = null;
          return fixtures.kubeconfig;
        }
        customSpec = custom;
        return {
          spec: custom.join(":"),
          origin: "custom",
          sources: custom.map((p) => fixtures.kubeconfig.sources.find((s) => s.path === p) ?? fixtures.extraKubeconfig),
        };
      }
      case "list_contexts":
        // The same files fail to load here, with list_contexts' plain-text error.
        if (window.__kubeconfigError) throw String(window.__kubeconfigError.message);
        return (
          customSpec && customSpec.includes(fixtures.extraKubeconfig.path)
            ? [...fixtures.contexts, fixtures.extraContext]
            : fixtures.contexts
        ).map(meaning);
      case "get_current_context": return "prod-aks";
      case "set_context": {
        fixtures.contexts = fixtures.contexts.map((c) => ({ ...c, is_active: c.name === args.contextName }));
        return null;
      }
      case "list_pods":
        return (window.__repointed?.[args.context]?.pods.map((p) => ({ ...fixtures.pods[0], ...p })) ?? fixtures.pods).filter(
          (p) => !args.namespace || p.namespace === args.namespace,
        );
      case "list_namespaces": return fixtures.namespaces;
      case "list_deployments":
        return fixtures.deployments.filter((d) => !args.namespace || d.namespace === args.namespace);
      case "list_events": return fixtures.events;
      case "list_pod_metrics":
        if (fixtures.podMetrics === null) throw new Error("the server could not find the requested resource");
        return fixtures.podMetrics;
      case "cluster_capacity":
        if (fixtures.nodeCapacity === null) throw new Error("nodes is forbidden: User cannot list resource nodes");
        return fixtures.nodeCapacity;
      case "list_configmaps":
        return fixtures.configmaps.filter((c) => !args.namespace || c.namespace === args.namespace);
      case "read_configmap_value": {
        (window.__configMapReads ??= []).push(args);
        const configmap = fixtures.configmaps.find((c) => c.namespace === args.namespace && c.name === args.name);
        const info = configmap && configmap.keys.find((k) => k.key === args.key);
        const where = args.key + " of ConfigMap " + args.namespace + "/" + args.name;
        if (info && info.binary) throw { kind: "binary", message: where + ": a binary value is not shown" };
        const value = fixtures.configMapValues[args.namespace + "/" + args.name + "/" + args.key];
        if (!configmap) throw { kind: "configmap_missing", message: "ConfigMap " + args.namespace + "/" + args.name + " no longer exists" };
        if (value === undefined) {
          throw { kind: "key_missing", message: "ConfigMap " + args.namespace + "/" + args.name + " has no key " + args.key };
        }
        return { value, resource_version: configmap.resource_version };
      }
      case "copy_configmap_value": {
        // The backend writes the clipboard, plain; the webview gets the format only.
        (window.__configMapCopies ??= []).push(args);
        const configmap = fixtures.configmaps.find((c) => c.namespace === args.namespace && c.name === args.name);
        const info = configmap && configmap.keys.find((k) => k.key === args.key);
        if (!info) throw { kind: "key_missing", message: "ConfigMap " + args.namespace + "/" + args.name + " has no key " + args.key };
        return info.binary ? "base64" : "text";
      }
      case "list_services":
      case "list_ingresses":
      case "list_jobs":
      case "list_cronjobs":
      case "list_statefulsets":
      case "list_pvcs":
        return [];
      case "list_helm_releases":
        return fixtures.helmReleases.filter((r) => !args.namespace || r.namespace === args.namespace);
      case "list_secrets":
        return fixtures.secrets.filter((s) => !args.namespace || s.namespace === args.namespace);
      case "reveal_secret_value": {
        (window.__secretReveals ??= []).push(args);
        const value = fixtures.secretValues[args.namespace + "/" + args.name + "/" + args.key];
        if (value === undefined) {
          throw { kind: "key_missing", message: "Secret " + args.namespace + "/" + args.name + " has no key " + args.key };
        }
        const secret = fixtures.secrets.find((s) => s.namespace === args.namespace && s.name === args.name);
        return { value, resource_version: secret ? secret.resource_version : null };
      }
      case "copy_secret_value": {
        // The backend writes the clipboard; the webview gets the format only.
        (window.__secretCopies ??= []).push(args);
        const secret = fixtures.secrets.find((s) => s.namespace === args.namespace && s.name === args.name);
        const info = secret && secret.keys.find((k) => k.key === args.key);
        if (!info) throw { kind: "key_missing", message: "Secret " + args.namespace + "/" + args.name + " has no key " + args.key };
        return info.binary ? "base64" : "text";
      }
      case "export_secret_env": {
        (window.__secretExports ??= []).push(args);
        if (fixtures.envExportDir === null) return { saved: false, path: null, written: [], left_out: [] };
        const secret = fixtures.secrets.find((s) => s.namespace === args.namespace && s.name === args.name);
        const keys = secret ? secret.keys : [];
        const name = (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k);
        return {
          saved: true,
          path: fixtures.envExportDir + "/" + args.name + ".env",
          written: keys.filter((k) => !k.binary && name(k.key)).map((k) => k.key),
          left_out: keys
            .filter((k) => k.binary || !name(k.key))
            .map((k) => ({ key: k.key, reason: k.binary ? "binary" : "not_a_name" })),
        };
      }
      case "list_nodes": {
        // The controller's taint changes that are due by now land first.
        const now = Date.now();
        taintChanges = taintChanges.filter((change) => (change.at <= now ? (change.apply(), false) : true));
        return JSON.parse(JSON.stringify(fixtures.nodes));
      }
      case "set_node_schedulable":
        return writeSchedulable(args);
      case "drain_plan": {
        if (fixtures.drainPlanError) throw fixtures.drainPlanError;
        const node = fixtures.nodes.find((n) => n.name === args.name);
        const plan = fixtures.drainPlans[args.name] ?? {
          node: args.name, cordoned: false, pods: [], budgets: [], room: null, pool: null, missing: [],
        };
        // The node's cordon as it is now: a drain or a cordon may have changed it.
        return { ...plan, cordoned: node ? node.unschedulable : plan.cordoned };
      }
      case "start_drain": {
        // A stand-in for the core's drain (#664 §6.1), driven by timers: the
        // cordon, then each pod one state per step, at most 5 being evicted at
        // once; a budget holds its pods back as drainBudgetRefusals says.
        (window.__drains ??= []).push(args);
        const id = args.drainId;
        const node = fixtures.nodes.find((n) => n.name === args.name);
        const progress = {
          node: args.name,
          // The node as it is now decides the cordon, as in the core.
          cordon: { state: node && node.unschedulable ? "already" : "pending" },
          pods: args.pods.map((p) => ({ namespace: p.namespace, name: p.name, state: "waiting" })),
          arrived: [],
          end: null,
        };
        const emit = () => window.__emitTauriEvent?.("drain-progress:" + id, JSON.parse(JSON.stringify(progress)));
        const refusals = {};
        const waits = {};
        let step = 0;
        const run = (drainRuns[id] = { stopped: false });
        const settled = (p) => p.state === "gone" || p.state === "refused";
        const advance = () => {
          step += 1;
          if (run.stopped) {
            progress.end = "stopped";
            return emit();
          }
          // The access is asked again before each eviction, as in the core.
          if (!writeAllowed(keyOf(args.context, args.expected?.cluster_server, args.expected?.cluster_ca))) {
            progress.end = "read_only";
            return emit();
          }
          let asking = progress.pods.filter((p) => p.state === "evicting").length;
          for (const p of progress.pods) {
            if (p.state === "waiting" && asking < 5) {
              p.state = "evicting";
              asking += 1;
            } else if (p.state === "evicting") {
              const held = fixtures.drainBudgetRefusals[p.name] ?? 0;
              refusals[p.name] ??= 0;
              if (fixtures.drainRefusals[p.name]) {
                p.state = "refused";
                p.message = fixtures.drainRefusals[p.name];
              } else if (refusals[p.name] < held) {
                refusals[p.name] += 1;
                waits[p.name] = fixtures.drainRetrySteps;
                p.state = "waiting_for_budget";
                p.refusals = refusals[p.name];
                p.seconds_left = 600 - step * 5;
                p.message = "Cannot evict pod as it would violate the pod's disruption budget.";
              } else {
                p.state = "terminating";
                delete p.refusals;
                delete p.seconds_left;
                delete p.message;
              }
            } else if (p.state === "waiting_for_budget") {
              waits[p.name] -= 1;
              if (waits[p.name] <= 0) p.state = "evicting";
            } else if (p.state === "terminating") {
              p.state = "gone";
            }
          }
          if (progress.pods.every(settled)) {
            progress.end = progress.pods.every((p) => p.state === "gone") ? "drained" : "refused";
          }
          emit();
        };
        const tick = () => {
          advance();
          if (progress.end === null) setTimeout(tick, fixtures.drainStepMs);
          else delete drainRuns[id];
        };
        // The first progress, then the cordon through the write path of
        // set_node_schedulable, then the steps; the webview listens before it starts.
        setTimeout(() => {
          emit();
          if (progress.cordon.state !== "pending") {
            setTimeout(tick, fixtures.drainStepMs);
            return;
          }
          writeSchedulable({ kubeconfigPath: args.kubeconfigPath, name: args.name, schedulable: false, context: args.context }).then(
            () => {
              progress.cordon = { state: "done" };
              emit();
              setTimeout(tick, fixtures.drainStepMs);
            },
            (e) => {
              progress.cordon = e.kind === "not_allowed" ? { state: "not_allowed" } : { state: "failed", message: e.message };
              progress.end = "refused";
              emit();
              delete drainRuns[id];
            },
          );
        }, 0);
        return id;
      }
      case "list_drains":
        return fixtures.listedDrains;
      case "stop_drain": {
        (window.__drainStops ??= []).push(args.drainId);
        const run = drainRuns[args.drainId];
        if (run) run.stopped = true;
        return null;
      }
      case "list_daemonsets":
        return [{ name: "node-agent", namespace: "default" }];
      case "probe_cluster":
        (window.__probed ??= []).push(args.context);
        if (fixtures.probes[args.context]) return { context: args.context, ...fixtures.probes[args.context] };
        return args.context === "staging"
          ? { context: args.context, reachable: false, version: null, node_count: null, pod_count: null, issue_pod_count: null, capacity: null, error: "connection timed out" }
          : { context: args.context, reachable: true, version: "v1.30.2", node_count: 3, pod_count: 12, issue_pod_count: 0, capacity: { cpu_used_millis: 400, cpu_allocatable_millis: 4000, memory_used_bytes: 2147483648, memory_allocatable_bytes: 8589934592 }, error: null };
      case "start_port_forward": {
        const forward = { id: args.namespace + "/" + args.pod, localPort: args.localPort || 40001 };
        if (!window.__holdForwards) return forward;
        return new Promise((resolve) => (window.__answerForwards = () => resolve(forward)));
      }
      case "stop_port_forward":
        (window.__forwardStops ??= []).push(args.id);
        return null;
      case "watch_resources": return "w1";
      case "unwatch_resources": return null;
      case "watch_kubeconfig":
        (window.__kubeconfigWatches ??= []).push(args);
        return "kw1";
      case "unwatch_kubeconfig": return null;
      case "stream_logs": return "l1";
      case "stop_logs": return null;
      case "get_pod_containers": return fixtures.podContainers;
      case "stream_pod_log": {
        const id = String(streamIdCounter++);
        streamIdsByContainer[args.container ?? ""] = id;
        return id;
      }
      case "export_log": return "/home/test/Downloads/" + args.filename;
      case "get_resource_yaml": return "kind: Pod\\nmetadata:\\n  name: " + args.name + "\\n";
      case "start_exec": {
        window.__lastExec = args;
        execContexts[args.sessionId] = keyOf(args.context, args.expected?.cluster_server, args.expected?.cluster_ca);
        return null;
      }
      case "exec_send": {
        window.__execSent = [...(window.__execSent ?? []), args.data];
        return null;
      }
      case "stop_exec":
        delete execContexts[args.sessionId];
        return null;
      case "elastic_search": {
        window.__lastElasticSearch = args;
        return {
          total: 2,
          totalIsLowerBound: false,
          next: null,
          lines: [
            { time: "2026-11-03T08:00:02Z", level: "error", message: "e2e-history-newest", container: "worker",
              document: JSON.stringify({ "@timestamp": "2026-11-03T08:00:02Z", message: "e2e-history-newest", log: { level: "error" }, service: { name: "shop-api" }, ecs: { version: "8.11.0" } }) },
            { time: "2026-11-03T08:00:01Z", level: "info", message: "e2e-history-older", container: "worker",
              document: JSON.stringify({ "@timestamp": "2026-11-03T08:00:01Z", message: "e2e-history-older" }) },
          ],
        };
      }
      case "elastic_auth_method": return { method: "none", problem: null, otherEndpoint: false };
      case "integrations_detect": return window.__detectedIntegrations ?? null;
      case "elastic_test":
      case "elastic_save_auth":
      case "elastic_use_eck_credentials":
      case "prometheus_test":
      case "prometheus_save_auth": {
        window.__integrationCalls = [...(window.__integrationCalls ?? []), { cmd, args }];
        if (cmd === "elastic_test") return { version: "8.15.0", clusterName: "quickstart", health: "green", indices: 3 };
        if (cmd === "prometheus_test") return { version: "2.54.1", cadvisor: true, kubeStateMetrics: true, clusters: [] };
        return cmd === "elastic_use_eck_credentials" ? "eck-user" : null;
      }
      case "prometheus_metrics": {
        window.__lastPromMetrics = args;
        const charts = ["cpu", "cpu-request", "cpu-limit", "memory", "memory-request", "memory-limit", "restarts", "restarts-total", "network-rx", "network-tx"];
        const value = { cpu: 0.25, "cpu-request": 0.5, "cpu-limit": 1, memory: 104857600, "memory-request": 134217728, "memory-limit": 268435456, restarts: 2, "restarts-total": 1, "network-rx": 2048, "network-tx": 1024 };
        return {
          start: 0, end: 3600, step: 15,
          charts: charts.map((chart) => ({
            chart,
            query: "e2e-" + chart,
            series: [{ label: chart.startsWith("network") ? "" : "api", points: [[0, value[chart] / 2], [1800, value[chart]], [3600, value[chart]]] }],
            error: null,
          })),
        };
      }
      case "prometheus_sparklines":
        return { cpu: { "default/api-0": [[0, 0.1], [120, 0.2], [240, 0.15]] }, memory: { "default/api-0": [[0, 1], [120, 2]] } };
      case "prometheus_cluster_usage":
      case "prometheus_node_metrics": {
        const charts = cmd === "prometheus_cluster_usage"
          ? ["cpu", "cpu-allocatable", "memory", "memory-allocatable"]
          : ["cpu", "cpu-allocatable", "memory", "memory-allocatable", "pods", "network-rx", "network-tx", "filesystem", "filesystem-capacity"];
        const value = { cpu: 1.5, "cpu-allocatable": 4, memory: 2147483648, "memory-allocatable": 8589934592, pods: 18, "network-rx": 2048, "network-tx": 1024 };
        return {
          start: 0, end: 3600, step: 15,
          charts: charts.map((chart) => {
            const v = value[chart];
            return {
              chart,
              source: v === undefined ? null : chart === "pods" || chart.endsWith("allocatable") ? "kube-state-metrics" : "cadvisor",
              query: "e2e-" + chart,
              series: v === undefined ? [] : [{ label: "", points: [[0, v / 2], [1800, v], [3600, v]] }],
              error: null,
            };
          }),
        };
      }
      case "prometheus_alerts":
        return {
          source: "alerts-api",
          alerts: [
            { name: "KubeNodeNotReady", severity: "critical", namespace: null, pod: null, node: "node-1", summary: "Node is not ready.", activeAt: "2026-01-01T00:00:00Z", expr: "kube_node_status_condition == 0", labels: {} },
            { name: "Watchdog", severity: "none", namespace: null, pod: null, node: null, summary: "Alerting pipeline check.", activeAt: "2026-01-01T00:00:00Z", expr: "ALERTS-watchdog", labels: {} },
          ],
        };
      case "prometheus_alert_expr":
        return args.alert && args.alert.name === "Watchdog" ? "vector(1)" : "e2e-rule";
      case "prometheus_auth_method": return { method: "none", problem: null, otherEndpoint: false };
      case "open_grafana_explore": {
        window.__grafanaOpened = args;
        return null;
      }
      case "grafana_port_forward": {
        window.__grafanaForwards = [...(window.__grafanaForwards ?? []), args];
        return 43000;
      }
      case "kibana_port_forward": {
        window.__kibanaForwards = (window.__kibanaForwards ?? 0) + 1;
        return 45601;
      }
      case "open_kibana_discover":
      case "open_kibana_workload": {
        window.__kibanaOpened = args;
        return null;
      }
      case "discover_resource_kinds": return fixtures.resourceKinds;
      case "list_resource_table":
        return args.resource.plural === "daemonsets" ? fixtures.daemonSetTable : { columns: fixtures.daemonSetTable.columns, items: [] };
      case "get_dynamic_resource_yaml":
        return "apiVersion: apps/v1\\nkind: DaemonSet\\nmetadata:\\n  name: " + args.name + "\\n";
      case "apply_resource_yaml": {
        window.__lastApply = args;
        return null;
      }
      case "delete_pod":
        (window.__podDeletes ??= []).push(args);
        return null;
      case "deployment_history": {
        if (args.namespace !== "default" || args.name !== "api") throw new Error('deployments.apps "' + args.name + '" not found');
        if (fixtures.apiHistory === null) throw new Error("Not allowed to list ReplicaSets in this namespace.");
        return fixtures.apiHistory;
      }
      case "compare_revisions": {
        (window.__revisionCompares ??= []).push(args);
        const known = fixtures.apiComparisons[args.from + "-" + args.to];
        if (known) return known;
        const kept = (fixtures.apiHistory?.revisions ?? []).map((r) => r.revision);
        for (const n of [args.from, args.to]) {
          if (!kept.includes(n)) throw new Error("Revision " + n + " is no longer kept: Kubernetes deleted its ReplicaSet.");
        }
        return { from: args.from, to: args.to, containers: [{ name: "worker", init: false }, { name: "envoy", init: true }], changes: [], other: [], override_change: null, other_fields: 0 };
      }
      case "rollback_deployment": {
        // A stand-in for the core's (#663 §7.1): the version test, the dry run,
        // and the revision brought back under the next number.
        (window.__rollbacks ??= []).push(args);
        const h = fixtures.apiHistory;
        if (args.namespace !== "default" || args.name !== "api" || !h) {
          throw { kind: "failed", message: 'deployments.apps "' + args.name + '" not found' };
        }
        const changed = { kind: "changed", message: "The deployment changed while you were reviewing. Check the changes again." };
        if (args.generation !== h.generation) throw changed;
        if (args.dryRun && fixtures.rollbackDryRunError) throw { kind: "failed", message: fixtures.rollbackDryRunError };
        const next = Math.max(...h.revisions.map((r) => r.revision)) + 1;
        if (!args.dryRun) {
          if (fixtures.rollbackChangedOnce) {
            // Someone changed the spec under the review.
            fixtures.rollbackChangedOnce = false;
            h.generation += 1;
            throw changed;
          }
          const back = h.revisions.find((r) => r.revision === args.revision);
          const now = h.revisions.find((r) => r.current);
          const rest = h.revisions.filter((r) => r !== back).map((r) => ({ ...r, current: false, replicas: 0, ready_replicas: 0 }));
          const came = {
            ...back,
            revision: next,
            current: true,
            earlier_numbers: [...back.earlier_numbers, back.revision],
            replicas: now ? now.replicas : 0,
            ready_replicas: now ? now.ready_replicas : 0,
          };
          fixtures.apiHistory = {
            ...h,
            resource_version: String(Number(h.resource_version) + 1),
            generation: h.generation + 1,
            revisions: [came, ...rest],
          };
          const deployment = deploymentOf(args.namespace, args.name);
          if (deployment) deployment.revision = next;
        }
        return { revision: args.revision, new_revision: next, dry_run: Boolean(args.dryRun) };
      }
      case "resource_facts":
        return JSON.parse(JSON.stringify(factsOf(args.namespace, args.name)));
      case "evaluate_resources":
        return evaluate(args.facts, args.proposal);
      case "apply_resources": {
        window.__lastResourcesApply = args;
        window.__resourcesApplies = [...(window.__resourcesApplies ?? []), args];
        if (args.dryRun && fixtures.dryRunError) throw new Error(fixtures.dryRunError);
        if (!args.dryRun && fixtures.applyError) throw new Error(fixtures.applyError);
        const facts = factsOf(args.namespace, args.name);
        const evaluation = evaluate(facts, args.proposal);
        // The core refuses a blocked change even when the caller sends it.
        const blocked = evaluation.findings.find((f) => f.level === "blocked");
        if (blocked) throw new Error(blocked.message);
        if (!args.dryRun) commit(facts, args.proposal);
        return evaluation;
      }
      case "clear_resources_override": {
        window.__lastClearOverride = args;
        if (fixtures.clearOverrideError) throw new Error(fixtures.clearOverrideError);
        const deployment = deploymentOf(args.namespace, args.name);
        if (deployment) deployment.resources_override = null;
        const facts = fixtures.resourceFacts;
        if (facts && facts.workload.namespace === args.namespace && facts.workload.name === args.name) {
          facts.workload.override_annotation = null;
          facts.seen.override_annotation = null;
        }
        return null;
      }
      default: return null;
    }
  };

  // event name -> Map<eventId, handlerCallbackId>, mirroring the registry
  // Tauri's real event plugin keeps so listen/unlisten/emit round-trip.
  const eventListeners = {};

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    plugins: {},
    transformCallback(callback) {
      const id = callbackId++;
      window["_" + id] = callback;
      return id;
    },
    async invoke(cmd, args) {
      if (popout && !cmd.startsWith("plugin:event|") && !POPOUT_COMMANDS.includes(cmd)) {
        (window.__wrongWindow ??= []).push(cmd);
        throw { kind: "wrong_window", message: "This window cannot do that. Do it in the main window." };
      }
      if (cmd.startsWith("plugin:path|")) return "/home/test";
      if (cmd === "plugin:dialog|open") return ["/home/test/.kube/extra.yaml"];
      if (cmd === "plugin:app|version") return "0.12.0";
      if (cmd === "plugin:event|listen") {
        const eventId = callbackId++;
        const handlers = eventListeners[args.event] ?? (eventListeners[args.event] = new Map());
        handlers.set(eventId, args.handler);
        return eventId;
      }
      if (cmd === "plugin:event|unlisten") {
        eventListeners[args.event]?.delete(args.eventId);
        return null;
      }
      if (cmd.startsWith("plugin:event|")) return callbackId++;
      guard(cmd, args ?? {});
      if (NAMESPACED_LISTS.includes(cmd)) return scopedList(cmd, args ?? {});
      authorize(cmd, args ?? {});
      return responses(cmd, args ?? {});
    },
  };

  // Test hook: fire a Tauri event to every listener registered for the
  // given event name via @tauri-apps/api/event's listen(), e.g.
  // window.__emitTauriEvent("pod-log-line:1", { ... }).
  window.__emitTauriEvent = (name, payload) => {
    const handlers = eventListeners[name];
    if (!handlers) return;
    for (const [eventId, handlerId] of handlers) {
      const callback = window["_" + handlerId];
      callback?.({ event: name, id: eventId, payload });
    }
  };

  // Test hook: look up the stream id last handed out for a given container
  // by the mocked stream_pod_log, e.g. window.__streamIdFor("worker").
  window.__streamIdFor = (container) => streamIdsByContainer[container] ?? null;
})();
`;
}

/**
 * Emits a `pod-log-line` event on whichever stream id the mock last assigned
 * to `container` via `stream_pod_log` — the per-container sub-stream that
 * `ContainerStream` opens for each pod container in merged ("all
 * containers") mode. Waits for that sub-stream to have opened first.
 */
export async function emitPodLogLine(
  page: Page,
  container: string,
  message: string,
  overrides: Partial<{ pod: string; namespace: string; time: string; level: string }> = {},
): Promise<void> {
  await page.waitForFunction((c) => Boolean(window.__streamIdFor?.(c)), container);
  const { pod = "api-0", namespace = "default", time = "2026-08-04T10:00:00Z", level = "info" } =
    overrides;
  await page.evaluate(
    ({ container, message, pod, namespace, time, level }) => {
      const id = window.__streamIdFor?.(container);
      window.__emitTauriEvent?.(`pod-log-line:${id}`, { pod, namespace, time, level, message });
    },
    { container, message, pod, namespace, time, level },
  );
}
