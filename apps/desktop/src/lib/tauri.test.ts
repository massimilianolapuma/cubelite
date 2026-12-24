import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock @tauri-apps/api/core before importing tauri.ts
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import {
  copyConfigMapValue,
  readConfigMapValue,
  elasticCloseCursor,
  elasticSaveAuth,
  elasticSearch,
  elasticTest,
  kubeconfigSources,
  listContexts,
  getCurrentContext,
  setContext,
  listPods,
  listNamespaces,
  listDeployments,
  listServices,
  listIngresses,
  listConfigMaps,
  listSecrets,
  listEvents,
  listHelmReleases,
  listPodMetrics,
  listJobs,
  listCronJobs,
  listStatefulSets,
  listDaemonSets,
  listPvcs,
  prometheusSparklines,
  watchResources,
  unwatchResources,
  watchKubeconfig,
  unwatchKubeconfig,
  discoverResourceKinds,
  listResourceTable,
  getDynamicResourceYaml,
  resourceFacts,
  evaluateResources,
  applyResources,
  clearResourcesOverride,
  deploymentHistory,
  compareRevisions,
  isRollbackChanged,
  rollbackDeployment,
  isNodeWriteNotAllowed,
  setNodeSchedulable,
  drainPlan,
  startDrain,
  stopDrain,
  listDrains,
  revealSecretValue,
  copySecretValue,
  exportSecretEnv,
  clusterSettings,
  elasticUseEckCredentials,
  setClusterEnvironment,
  setEnvironmentVariants,
  makeClusterWritable,
  makeClusterReadOnly,
  setClusterAccessPreferences,
  applyResourceYaml,
  deletePod,
  restartDeployment,
  scaleDeployment,
  setAnotherServerHandler,
  startExec,
} from "#lib/tauri.ts";
import type {
  EsEndpoint,
  HistoryQuery,
  ContextInfo,
  PodInfo,
  NamespaceInfo,
  DeploymentInfo,
  PromEndpoint,
  ResourceFacts,
  ResourceProposal,
  ResourceEvaluation,
  SeenState,
} from "#lib/tauri.ts";
import type { NamespaceSelection } from "#lib/namespace-scope.ts";

const mockedInvoke = vi.mocked(invoke);

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// kubeconfigSources
// ---------------------------------------------------------------------------

/** What the context of these calls means (#808). */
const EXPECTED = { cluster_server: "https://prod:443", source: "/k", cluster_source: "/k", user_source: "/k" };

describe("kubeconfigSources", () => {
  it("invokes kubeconfig_sources and returns the spec and file list", async () => {
    const payload = {
      spec: "/home/u/.kube/config:/home/u/.kube/team.yaml",
      sources: [
        { path: "/home/u/.kube/config", exists: true, contexts: 2, shadowed: [] },
        { path: "/home/u/.kube/team.yaml", exists: true, contexts: 1, shadowed: ["prod"] },
      ],
    };
    mockedInvoke.mockResolvedValueOnce(payload);

    const result = await kubeconfigSources();

    expect(mockedInvoke).toHaveBeenCalledWith("kubeconfig_sources", {
      customPaths: [],
    });
    expect(result).toEqual(payload);
  });
});

// ---------------------------------------------------------------------------
// listContexts
// ---------------------------------------------------------------------------

describe("listContexts", () => {
  it("invokes list_contexts and returns contexts", async () => {
    const mockContexts: ContextInfo[] = [
      {
        name: "minikube",
        cluster_server: "https://127.0.0.1:8443",
        namespace: "default",
        is_active: true,
      },
      {
        name: "production",
        cluster_server: "https://k8s.example.com",
        namespace: "default",
        is_active: false,
      },
    ];
    mockedInvoke.mockResolvedValueOnce(mockContexts);

    const result = await listContexts();

    expect(mockedInvoke).toHaveBeenCalledWith("list_contexts", {
      kubeconfigPath: null,
    });
    expect(result).toEqual(mockContexts);
    expect(result).toHaveLength(2);
  });

  it("returns empty array when no contexts", async () => {
    mockedInvoke.mockResolvedValueOnce([]);

    const result = await listContexts();

    expect(result).toEqual([]);
  });

  it("propagates errors from invoke", async () => {
    mockedInvoke.mockRejectedValueOnce(new Error("No kubeconfig found"));

    await expect(listContexts()).rejects.toThrow("No kubeconfig found");
  });
});

// ---------------------------------------------------------------------------
// getCurrentContext
// ---------------------------------------------------------------------------

describe("getCurrentContext", () => {
  it("invokes get_current_context and returns name", async () => {
    mockedInvoke.mockResolvedValueOnce("minikube");

    const result = await getCurrentContext();

    expect(mockedInvoke).toHaveBeenCalledWith("get_current_context", {
      kubeconfigPath: null,
    });
    expect(result).toBe("minikube");
  });

  it("returns null when no active context", async () => {
    mockedInvoke.mockResolvedValueOnce(null);

    const result = await getCurrentContext();

    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// setContext
// ---------------------------------------------------------------------------

describe("setContext", () => {
  it("invokes set_context with context name", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);

    await setContext("production");

    expect(mockedInvoke).toHaveBeenCalledWith("set_context", {
      contextName: "production",
      kubeconfigPath: null,
    });
  });

  it("rejects when context does not exist", async () => {
    mockedInvoke.mockRejectedValueOnce(
      new Error("context 'nonexistent' not found"),
    );

    await expect(setContext("nonexistent")).rejects.toThrow(
      "context 'nonexistent' not found",
    );
  });
});

// ---------------------------------------------------------------------------
// listPods
// ---------------------------------------------------------------------------

describe("listPods", () => {
  const kubeconfigPath = "/home/user/.kube/config";

  it("invokes list_pods with all parameters", async () => {
    const mockPods: PodInfo[] = [
      {
        name: "nginx-abc",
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
      },
    ];
    mockedInvoke.mockResolvedValueOnce({ items: mockPods, failed: [] });

    const result = await listPods(kubeconfigPath, ["default"], "minikube");

    expect(mockedInvoke).toHaveBeenCalledWith("list_pods", {
      kubeconfigPath,
      namespaces: ["default"],
      context: "minikube",
    });
    expect(result).toEqual({ items: mockPods, failed: [] });
  });

  it("passes null for all namespaces and for a context omitted", async () => {
    mockedInvoke.mockResolvedValueOnce({ items: [], failed: [] });

    await listPods(kubeconfigPath, null);

    expect(mockedInvoke).toHaveBeenCalledWith("list_pods", {
      kubeconfigPath,
      namespaces: null,
      context: null,
    });
  });

  it("handles pods with null phase", async () => {
    const mockPods: PodInfo[] = [
      {
        name: "unknown-pod",
        namespace: "default",
        phase: null,
        ready: false,
        restarts: 3,
        ready_containers: 1,
        total_containers: 1,
        node: null,
        pod_ip: null,
        qos_class: null,
        has_controller: true,
        containers: [],
        labels: {},
        creation_timestamp: null,
      },
    ];
    mockedInvoke.mockResolvedValueOnce({ items: mockPods, failed: [] });

    const { items } = await listPods(kubeconfigPath, null);

    expect(items[0].phase).toBeNull();
    expect(items[0].ready).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// listNamespaces
// ---------------------------------------------------------------------------

describe("listNamespaces", () => {
  const kubeconfigPath = "/home/user/.kube/config";

  it("invokes list_namespaces with context", async () => {
    const mockNamespaces: NamespaceInfo[] = [
      { name: "default", phase: "Active" },
      { name: "kube-system", phase: "Active" },
    ];
    mockedInvoke.mockResolvedValueOnce(mockNamespaces);

    const result = await listNamespaces(kubeconfigPath, "minikube");

    expect(mockedInvoke).toHaveBeenCalledWith("list_namespaces", {
      kubeconfigPath,
      context: "minikube",
    });
    expect(result).toHaveLength(2);
  });

  it("passes null context when omitted", async () => {
    mockedInvoke.mockResolvedValueOnce([]);

    await listNamespaces(kubeconfigPath);

    expect(mockedInvoke).toHaveBeenCalledWith("list_namespaces", {
      kubeconfigPath,
      context: null,
    });
  });
});

// ---------------------------------------------------------------------------
// listDeployments
// ---------------------------------------------------------------------------

describe("listDeployments", () => {
  const kubeconfigPath = "/home/user/.kube/config";

  it("invokes list_deployments with all parameters", async () => {
    const mockDeployments: DeploymentInfo[] = [
      { name: "nginx", namespace: "default", replicas: 3, ready_replicas: 3, images: [], selector: {}, strategy: null, conditions: [], creation_timestamp: null },
    ];
    mockedInvoke.mockResolvedValueOnce({ items: mockDeployments, failed: [] });

    const result = await listDeployments(kubeconfigPath, ["default"], "minikube");

    expect(mockedInvoke).toHaveBeenCalledWith("list_deployments", {
      kubeconfigPath,
      namespaces: ["default"],
      context: "minikube",
    });
    expect(result).toEqual({ items: mockDeployments, failed: [] });
  });

  it("handles degraded deployments", async () => {
    const mockDeployments: DeploymentInfo[] = [
      { name: "api", namespace: "prod", replicas: 5, ready_replicas: 2, images: [], selector: {}, strategy: null, conditions: [], creation_timestamp: null },
    ];
    mockedInvoke.mockResolvedValueOnce({ items: mockDeployments, failed: [] });

    const { items } = await listDeployments(kubeconfigPath, ["prod"]);

    expect(items[0].ready_replicas).toBeLessThan(items[0].replicas);
  });
});

// ---------------------------------------------------------------------------
// Commands that take a selection of namespaces (#704)
// ---------------------------------------------------------------------------

describe("the commands that take a selection of namespaces", () => {
  const RESOURCE = { group: "apps", version: "v1", plural: "daemonsets", namespaced: true };
  const ENDPOINT = { target: { kind: "url", url: "http://prom" }, cluster: null } as unknown as PromEndpoint;
  const CALLS: [command: string, call: (namespaces: NamespaceSelection) => Promise<unknown>][] = [
    ["list_pods", (ns) => listPods("/k", ns, "prod")],
    ["list_deployments", (ns) => listDeployments("/k", ns, "prod")],
    ["list_services", (ns) => listServices("/k", ns, "prod")],
    ["list_ingresses", (ns) => listIngresses("/k", ns, "prod")],
    ["list_configmaps", (ns) => listConfigMaps("/k", ns, "prod")],
    ["list_secrets", (ns) => listSecrets("/k", ns, "prod")],
    ["list_events", (ns) => listEvents("/k", ns, "prod")],
    ["list_helm_releases", (ns) => listHelmReleases("/k", ns, "prod")],
    ["list_pod_metrics", (ns) => listPodMetrics("/k", ns, "prod")],
    ["list_jobs", (ns) => listJobs("/k", ns, "prod")],
    ["list_cronjobs", (ns) => listCronJobs("/k", ns, "prod")],
    ["list_statefulsets", (ns) => listStatefulSets("/k", ns, "prod")],
    ["list_daemonsets", (ns) => listDaemonSets("/k", ns, "prod")],
    ["list_pvcs", (ns) => listPvcs("/k", ns, "prod")],
    ["list_resource_table", (ns) => listResourceTable("/k", RESOURCE, ns, "prod")],
    ["watch_resources", (ns) => watchResources("/k", "pod", ns, "prod")],
    ["prometheus_sparklines", (ns) => prometheusSparklines("/k", "prod", ENDPOINT, ns)],
  ];

  // Tauri ignores an argument it does not know: a wrapper that still sent
  // `namespace` would list every namespace, and nothing would say so.
  it.each(CALLS)("%s sends `namespaces`, and never `namespace`", async (command, call) => {
    for (const [selection, sent] of [
      [null, null],
      [["a"], ["a"]],
      [["a", "b"], ["a", "b"]],
    ] as const) {
      mockedInvoke.mockReset();
      mockedInvoke.mockResolvedValueOnce({ items: [], failed: [] });
      await call(selection);
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
      const [name, args] = mockedInvoke.mock.calls[0];
      expect(name).toBe(command);
      expect(args).toMatchObject({ namespaces: sent, context: "prod" });
      expect(args).not.toHaveProperty("namespace");
    }
  });
});

// ---------------------------------------------------------------------------
// watchResources / unwatchResources
// ---------------------------------------------------------------------------

describe("watchResources", () => {
  it("invokes watch_resources and returns watch ID", async () => {
    mockedInvoke.mockResolvedValueOnce("watch-abc-123");

    const result = await watchResources(
      "/kube/config",
      "pods",
      ["default"],
      "minikube",
    );

    expect(mockedInvoke).toHaveBeenCalledWith("watch_resources", {
      kubeconfigPath: "/kube/config",
      resourceType: "pods",
      namespaces: ["default"],
      context: "minikube",
    });
    expect(result).toBe("watch-abc-123");
  });

  it("passes null for all namespaces and for a context omitted", async () => {
    mockedInvoke.mockResolvedValueOnce("watch-xyz");

    await watchResources("/kube/config", "deployments", null);

    expect(mockedInvoke).toHaveBeenCalledWith("watch_resources", {
      kubeconfigPath: "/kube/config",
      resourceType: "deployments",
      namespaces: null,
      context: null,
    });
  });
});

describe("unwatchResources", () => {
  it("invokes unwatch_resources with watch ID", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);

    await unwatchResources("watch-abc-123");

    expect(mockedInvoke).toHaveBeenCalledWith("unwatch_resources", {
      watchId: "watch-abc-123",
    });
  });
});

describe("kubeconfig wrapper arguments", () => {
  it("kubeconfigSources passes customPaths", async () => {
    mockedInvoke.mockResolvedValueOnce({ spec: "", sources: [], origin: "default" });
    await kubeconfigSources(["/a"]);
    expect(mockedInvoke).toHaveBeenCalledWith("kubeconfig_sources", {
      customPaths: ["/a"],
    });
  });

  it("setContext passes contextName and kubeconfigPath", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);
    await setContext("x", "/spec");
    expect(mockedInvoke).toHaveBeenCalledWith("set_context", {
      contextName: "x",
      kubeconfigPath: "/spec",
    });
  });

  it("listContexts passes kubeconfigPath", async () => {
    mockedInvoke.mockResolvedValueOnce([]);
    await listContexts("/spec");
    expect(mockedInvoke).toHaveBeenCalledWith("list_contexts", {
      kubeconfigPath: "/spec",
    });
  });

  // #740: the watch follows the list's origin, resolved like kubeconfig_sources.
  it("watchKubeconfig passes customPaths", async () => {
    mockedInvoke.mockResolvedValueOnce("kw1");
    await watchKubeconfig(["/p"]);
    expect(mockedInvoke).toHaveBeenCalledWith("watch_kubeconfig", {
      customPaths: ["/p"],
    });
  });

  it("unwatchKubeconfig passes watchId", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);
    await unwatchKubeconfig("kw1");
    expect(mockedInvoke).toHaveBeenCalledWith("unwatch_kubeconfig", {
      watchId: "kw1",
    });
  });
});

describe("cluster settings bindings (#662)", () => {
  it("clusterSettings passes each context with its server", async () => {
    mockedInvoke.mockResolvedValueOnce({ contexts: [], variants: {}, recovered: false });
    await clusterSettings([{ name: "a", server: "https://a", ca: "c" }, { name: "b", server: null, ca: null }]);
    expect(mockedInvoke).toHaveBeenCalledWith("cluster_settings", {
      contexts: [{ name: "a", server: "https://a", ca: "c" }, { name: "b", server: null, ca: null }],
    });
  });

  it("setClusterEnvironment passes the context and the setting as the backend reads it", async () => {
    mockedInvoke.mockResolvedValueOnce({ contexts: [], variants: {}, recovered: false });
    await setClusterEnvironment("a", { server: "https://a", ca: null }, { source: "manual", value: "test" });
    expect(mockedInvoke).toHaveBeenCalledWith("set_cluster_environment", {
      context: "a",
      server: "https://a", ca: null,
      setting: { source: "manual", value: "test" },
    });
  });

  it("setEnvironmentVariants passes the variants", async () => {
    const variants = { development: ["dev"], test: [], staging: [], production: ["prod"] };
    mockedInvoke.mockResolvedValueOnce(variants);
    await setEnvironmentVariants(variants);
    expect(mockedInvoke).toHaveBeenCalledWith("set_environment_variants", { variants });
  });

  it("makeClusterWritable passes the context and the duration as the backend reads it", async () => {
    mockedInvoke.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await makeClusterWritable("a", { server: "https://a", ca: null }, 15);
    expect(mockedInvoke).toHaveBeenLastCalledWith("make_cluster_writable", { context: "a", server: "https://a", ca: null, duration: 15 });
    await makeClusterWritable("a", { server: "https://a", ca: null }, "always");
    expect(mockedInvoke).toHaveBeenLastCalledWith("make_cluster_writable", { context: "a", server: "https://a", ca: null, duration: "always" });
  });

  it("makeClusterReadOnly passes the context", async () => {
    mockedInvoke.mockResolvedValueOnce({ contexts: [], variants: {}, recovered: false });
    await makeClusterReadOnly("a", { server: "https://a", ca: null });
    expect(mockedInvoke).toHaveBeenCalledWith("make_cluster_read_only", { context: "a", server: "https://a", ca: null });
  });

  it("setClusterAccessPreferences sends only what is set, in the names Tauri maps to snake case", async () => {
    mockedInvoke.mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await setClusterAccessPreferences({ confirmUnlock: false });
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_cluster_access_preferences", { confirmUnlock: false });
    await setClusterAccessPreferences({ readOnlyFromStart: ["production", "test"] });
    expect(mockedInvoke).toHaveBeenLastCalledWith("set_cluster_access_preferences", {
      readOnlyFromStart: ["production", "test"],
    });
  });
});

describe("Elasticsearch bindings (#500)", () => {
  const endpoint: EsEndpoint = {
    target: { kind: "in-cluster", namespace: "logging", service: "quickstart-es-http", port: 9200, https: true },
    indexPattern: "logs-*",
    preset: "ecs",
    kibanaUrl: null,
    skipTlsVerify: false,
  };

  it("passes camelCase args and a null auth to elastic_test", async () => {
    mockedInvoke.mockResolvedValueOnce({ version: "8.15.0", clusterName: "c", health: "green", indices: 3 });
    const info = await elasticTest("/k", "prod", endpoint);
    expect(mockedInvoke).toHaveBeenCalledWith("elastic_test", { kubeconfigPath: "/k", context: "prod", endpoint, auth: null });
    expect(info.health).toBe("green");
  });

  it("sends the query to elastic_search and the auth to elastic_save_auth", async () => {
    mockedInvoke.mockResolvedValueOnce({ lines: [], total: 0, totalIsLowerBound: false, next: null });
    const query: HistoryQuery = {
      namespace: "shop",
      pod: "api-0",
      container: null,
      from: "now-1h",
      to: "now",
      text: null,
      searchAfter: null,
      size: null,
    };
    await elasticSearch("/k", "prod", endpoint, query);
    expect(mockedInvoke).toHaveBeenCalledWith("elastic_search", { kubeconfigPath: "/k", context: "prod", endpoint, query });
    mockedInvoke.mockResolvedValueOnce(undefined);
    const cursor = { pitId: "p", sort: [1, 2] };
    await elasticCloseCursor("/k", "prod", endpoint, cursor);
    expect(mockedInvoke).toHaveBeenCalledWith("elastic_close_cursor", {
      kubeconfigPath: "/k",
      context: "prod",
      endpoint,
      cursor,
    });
    mockedInvoke.mockResolvedValueOnce(undefined);
    await elasticSaveAuth("/k", "prod", endpoint, { method: "api-key", key: "k" });
    expect(mockedInvoke).toHaveBeenCalledWith("elastic_save_auth", {
      kubeconfigPath: "/k",
      context: "prod",
      endpoint,
      auth: { method: "api-key", key: "k" },
    });
  });
});

// ---------------------------------------------------------------------------
// Resource kinds (phase 2 of the resource-kinds design)
// ---------------------------------------------------------------------------

describe("resource kinds", () => {
  it("discoverResourceKinds invokes discover_resource_kinds", async () => {
    mockedInvoke.mockResolvedValueOnce([]);
    await discoverResourceKinds("/k", "prod");
    expect(mockedInvoke).toHaveBeenCalledWith("discover_resource_kinds", { kubeconfigPath: "/k", context: "prod" });
  });

  it("listResourceTable passes the resource and null for all namespaces", async () => {
    const resource = { group: "apps", version: "v1", plural: "daemonsets", namespaced: true };
    mockedInvoke.mockResolvedValueOnce({ columns: [], items: [], failed: [] });
    await listResourceTable("/k", resource, null, "prod");
    expect(mockedInvoke).toHaveBeenCalledWith("list_resource_table", {
      kubeconfigPath: "/k",
      resource,
      namespaces: null,
      context: "prod",
    });
  });

  it("getDynamicResourceYaml passes namespace and name", async () => {
    const resource = { group: "", version: "v1", plural: "serviceaccounts", namespaced: true };
    mockedInvoke.mockResolvedValueOnce("kind: ServiceAccount");
    await getDynamicResourceYaml("/k", resource, "default", "builder", "prod");
    expect(mockedInvoke).toHaveBeenCalledWith("get_dynamic_resource_yaml", {
      kubeconfigPath: "/k",
      resource,
      namespace: "default",
      name: "builder",
      context: "prod",
    });
  });
});

// ---------------------------------------------------------------------------
// A change of a deployment's requests and limits (#655)
// ---------------------------------------------------------------------------

describe("resource limits commands", () => {
  const texts = { cpu: { request: "250m", limit: "500m" }, memory: { request: "256Mi", limit: "768Mi" } };
  const proposal: ResourceProposal = { kind: "adjust", containers: [{ name: "api", resources: texts }] };
  const seen: SeenState = { generation: 7, resources: {}, override_annotation: null };
  const facts: ResourceFacts = {
    workload: {
      namespace: "default",
      name: "api",
      resource_version: "812",
      generation: 7,
      replicas: 3,
      rollout: { recreate: false, max_surge: 1, max_unavailable: 0 },
      containers: [],
      init_containers: [],
      overhead: { cpu_millis: 0, memory_bytes: 0 },
      manager: { kind: "none", release: null },
      override_annotation: null,
    },
    seen,
    pods: [],
    usage: { state: "known", value: null },
    nodes: { state: "missing", reason: "not allowed to list nodes" },
    limit_ranges: { state: "known", value: [] },
    quotas: { state: "known", value: [] },
    hpas: { state: "known", value: [] },
    vpas: { state: "known", value: [] },
  };
  const evaluation: ResourceEvaluation = {
    findings: [
      {
        code: "w9",
        level: "not_checked",
        message: "Not checked: room on the nodes (not allowed to list nodes).",
        container: null,
        resource: null,
        field: null,
        node: null,
      },
    ],
    changes: [
      {
        container: "api",
        sidecar: false,
        resource: "memory",
        field: "limit",
        before: "512Mi",
        after: "768Mi",
      },
    ],
    nodes: [],
  };

  it("resourceFacts invokes resource_facts, context null when omitted", async () => {
    mockedInvoke.mockResolvedValueOnce(facts);
    const result = await resourceFacts("/k", "default", "api");
    expect(mockedInvoke).toHaveBeenCalledWith("resource_facts", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      context: null,
    });
    expect(result).toEqual(facts);
  });

  it("evaluateResources sends the facts back with the proposal", async () => {
    mockedInvoke.mockResolvedValueOnce(evaluation);
    const result = await evaluateResources(facts, proposal);
    expect(mockedInvoke).toHaveBeenCalledWith("evaluate_resources", { facts, proposal });
    expect(result).toEqual(evaluation);
  });

  it("applyResources passes the proposal, what the editor saw, dryRun and the context", async () => {
    mockedInvoke.mockResolvedValueOnce(evaluation);
    const result = await applyResources("/k", "default", "api", proposal, seen, true, "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("apply_resources", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      proposal,
      seen,
      dryRun: true,
      context: "prod",
      expected: EXPECTED,
    });
    expect(result).toEqual(evaluation);
  });

  it("applyResources sends a real apply with dryRun false, and says so when what the context means is not known", async () => {
    mockedInvoke.mockResolvedValueOnce(evaluation);
    await applyResources("/k", "default", "api", { kind: "restore", containers: [] }, seen, false, "prod", null);
    expect(mockedInvoke).toHaveBeenCalledWith("apply_resources", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      proposal: { kind: "restore", containers: [] },
      seen,
      dryRun: false,
      context: "prod",
      expected: null,
    });
  });

  it("applyResources rejects with the message the command gives", async () => {
    mockedInvoke.mockRejectedValueOnce("You are not allowed to change this deployment.");
    await expect(applyResources("/k", "default", "api", proposal, seen, true, "prod", EXPECTED)).rejects.toBe(
      "You are not allowed to change this deployment.",
    );
  });

  it("clearResourcesOverride invokes clear_resources_override", async () => {
    mockedInvoke.mockResolvedValueOnce(undefined);
    await clearResourcesOverride("/k", "default", "api", "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("clear_resources_override", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      context: "prod",
      expected: EXPECTED,
    });
  });
});

// ---------------------------------------------------------------------------
// revealSecretValue (#661)
// ---------------------------------------------------------------------------

describe("revealSecretValue", () => {
  it("asks the backend for one key of one Secret", async () => {
    mockedInvoke.mockResolvedValueOnce({ value: "v", resource_version: "41" });
    const answer = await revealSecretValue("/k", "shop", "api", "DB_PASSWORD", "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("reveal_secret_value", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "api",
      key: "DB_PASSWORD",
      context: "prod",
      expected: EXPECTED,
    });
    expect(answer).toEqual({ value: "v", resource_version: "41" });
  });
});

describe("copySecretValue (#661)", () => {
  it("asks the backend to copy one key with the clearing time, and gets the format only", async () => {
    mockedInvoke.mockResolvedValueOnce("text");
    const format = await copySecretValue("/k", "shop", "api", "DB_PASSWORD", 30, "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("copy_secret_value", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "api",
      key: "DB_PASSWORD",
      clearAfterSecs: 30,
      context: "prod",
      expected: EXPECTED,
    });
    expect(format).toBe("text");
  });

  it("sends no time for Never", async () => {
    mockedInvoke.mockResolvedValueOnce("base64");
    await copySecretValue("/k", "shop", "api", "ca.crt", 0, "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("copy_secret_value", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "api",
      key: "ca.crt",
      clearAfterSecs: null,
      context: "prod",
      expected: EXPECTED,
    });
  });
});

describe("exportSecretEnv (#661)", () => {
  it("names the Secret and no path: the backend asks for one", async () => {
    const answer = { saved: true, path: "/home/u/api.env", written: ["K"], left_out: [] };
    mockedInvoke.mockResolvedValueOnce(answer);
    expect(await exportSecretEnv("/k", "shop", "api", "prod", EXPECTED)).toEqual(answer);
    expect(mockedInvoke).toHaveBeenCalledWith("export_secret_env", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "api",
      context: "prod",
      expected: EXPECTED,
    });
  });
});

describe("readConfigMapValue (#668)", () => {
  it("asks the backend for one key of one ConfigMap", async () => {
    mockedInvoke.mockResolvedValueOnce({ value: "info", resource_version: "77" });
    const answer = await readConfigMapValue("/k", "shop", "app-config", "LOG_LEVEL", "prod");
    expect(mockedInvoke).toHaveBeenCalledWith("read_configmap_value", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "app-config",
      key: "LOG_LEVEL",
      context: "prod",
    });
    expect(answer).toEqual({ value: "info", resource_version: "77" });
  });
});

describe("copyConfigMapValue (#668)", () => {
  it("asks the backend to copy one key, with no clearing time, and gets the format only", async () => {
    mockedInvoke.mockResolvedValueOnce("base64");
    const format = await copyConfigMapValue("/k", "shop", "app-config", "logo.png");
    expect(mockedInvoke).toHaveBeenCalledWith("copy_configmap_value", {
      kubeconfigPath: "/k",
      namespace: "shop",
      name: "app-config",
      key: "logo.png",
      context: null,
    });
    expect(format).toBe("base64");
  });
});

// ---------------------------------------------------------------------------
// A deployment's rollout history (#663)
// ---------------------------------------------------------------------------

describe("rollout history", () => {
  it("deploymentHistory names the deployment and the context it reads from", async () => {
    const history = { revisions: [], history_limit: 10, paused: false, resource_version: "1", without_number: 0 };
    mockedInvoke.mockResolvedValueOnce(history);
    const result = await deploymentHistory("/k", "default", "api", "prod");
    expect(mockedInvoke).toHaveBeenCalledWith("deployment_history", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      context: "prod",
    });
    expect(result).toEqual(history);
  });

  it("rollbackDeployment sends the revision, the generation the review was built on and the dry run", async () => {
    const outcome = { revision: 5, new_revision: 8, dry_run: true };
    mockedInvoke.mockResolvedValueOnce(outcome);
    const result = await rollbackDeployment("/k", "default", "api", 5, 3, true, "prod", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("rollback_deployment", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      revision: 5,
      generation: 3,
      dryRun: true,
      context: "prod",
      expected: EXPECTED,
    });
    expect(result).toEqual(outcome);
  });

  it("isRollbackChanged matches the kind, never the text", () => {
    const message = "The deployment changed while you were reviewing. Check the changes again.";
    expect(isRollbackChanged({ kind: "changed", message })).toBe(true);
    expect(isRollbackChanged({ kind: "failed", message })).toBe(false);
    expect(isRollbackChanged(message)).toBe(false);
    expect(isRollbackChanged(null)).toBe(false);
  });

  it("compareRevisions sends both revision numbers, the opened one first", async () => {
    mockedInvoke.mockResolvedValueOnce({ from: 5, to: 7, containers: [], changes: [], other: [], override_change: null });
    await compareRevisions("/k", "default", "api", 5, 7);
    expect(mockedInvoke).toHaveBeenCalledWith("compare_revisions", {
      kubeconfigPath: "/k",
      namespace: "default",
      name: "api",
      from: 5,
      to: 7,
      context: null,
    });
  });
});

describe("node maintenance (#664)", () => {
  it("setNodeSchedulable sends the node, the state to write and the context", async () => {
    mockedInvoke.mockResolvedValueOnce(null);
    await setNodeSchedulable("/k", "aks-pool1-1", false, "prod-aks", EXPECTED);
    expect(mockedInvoke).toHaveBeenCalledWith("set_node_schedulable", {
      kubeconfigPath: "/k",
      name: "aks-pool1-1",
      schedulable: false,
      context: "prod-aks",
      expected: EXPECTED,
    });
  });

  it("isNodeWriteNotAllowed matches the kind, never the text", () => {
    const message = "You are not allowed to change nodes on prod-aks.";
    expect(isNodeWriteNotAllowed({ kind: "not_allowed", message })).toBe(true);
    expect(isNodeWriteNotAllowed({ kind: "failed", message })).toBe(false);
    expect(isNodeWriteNotAllowed({ kind: "read_only", context: "prod-aks", message })).toBe(false);
    expect(isNodeWriteNotAllowed(message)).toBe(false);
    expect(isNodeWriteNotAllowed(null)).toBe(false);
  });

  it("drainPlan reads the node's review on the cluster named", async () => {
    mockedInvoke.mockResolvedValueOnce({ node: "aks-pool1-1" });
    await drainPlan("/k", "aks-pool1-1", "prod-aks");
    expect(mockedInvoke).toHaveBeenCalledWith("drain_plan", {
      kubeconfigPath: "/k",
      name: "aks-pool1-1",
      context: "prod-aks",
    });
  });

  it("startDrain sends its id, the reviewed pods with their UIDs and the context: the cordon is the backend's call", async () => {
    mockedInvoke.mockResolvedValueOnce("d1");
    const pods = [{ namespace: "default", name: "api", uid: "u1" }];
    await expect(startDrain("/k", "d1", "aks-pool1-1", pods, "prod-aks", EXPECTED)).resolves.toBe("d1");
    expect(mockedInvoke).toHaveBeenCalledWith("start_drain", {
      kubeconfigPath: "/k",
      drainId: "d1",
      name: "aks-pool1-1",
      pods,
      context: "prod-aks",
      expected: EXPECTED,
    });
  });

  it("listDrains asks for every drain the backend runs", async () => {
    mockedInvoke.mockResolvedValueOnce([]);
    await expect(listDrains()).resolves.toEqual([]);
    expect(mockedInvoke).toHaveBeenCalledWith("list_drains");
  });

  it("stopDrain names the drain only: it writes nothing", async () => {
    mockedInvoke.mockResolvedValueOnce(null);
    await stopDrain("d1");
    expect(mockedInvoke).toHaveBeenCalledWith("stop_drain", { drainId: "d1" });
  });
});

describe("a command bound to the server the user saw (#808)", () => {
  const commands: [string, () => Promise<unknown>][] = [
    ["reveal_secret_value", () => revealSecretValue("/k", "d", "s", "K", "prod", EXPECTED)],
    ["copy_secret_value", () => copySecretValue("/k", "d", "s", "K", 30, "prod", EXPECTED)],
    ["export_secret_env", () => exportSecretEnv("/k", "d", "s", "prod", EXPECTED)],
    ["elastic_use_eck_credentials", () => elasticUseEckCredentials("/k", "prod", EXPECTED, {} as never)],
    ["start_exec", () => startExec("/k", "id", "d", "p", "prod", EXPECTED)],
    ["apply_resource_yaml", () => applyResourceYaml("/k", "pod", "d", "p", "kind: Pod", "prod", EXPECTED)],
    ["apply_resources", () => applyResources("/k", "d", "api", { kind: "restore", containers: [] }, {} as never, true, "prod", EXPECTED)],
    ["clear_resources_override", () => clearResourcesOverride("/k", "d", "api", "prod", EXPECTED)],
    ["rollback_deployment", () => rollbackDeployment("/k", "d", "api", 1, 2, true, "prod", EXPECTED)],
    ["set_node_schedulable", () => setNodeSchedulable("/k", "n", true, "prod", EXPECTED)],
    ["start_drain", () => startDrain("/k", "id", "n", [], "prod", EXPECTED)],
    ["delete_pod", () => deletePod("/k", "d", "p", "prod", EXPECTED)],
    ["restart_deployment", () => restartDeployment("/k", "d", "api", "prod", EXPECTED)],
    ["scale_deployment", () => scaleDeployment("/k", "d", "api", 3, "prod", EXPECTED)],
  ];
  const refusal = { kind: "another_server", message: "prod now means another server in the kubeconfig. Nothing was done." };

  it.each(commands)("%s sends it, and a refusal is told once and still rejects", async (command, call) => {
    const told = vi.fn();
    setAnotherServerHandler(told);
    mockedInvoke.mockResolvedValueOnce(undefined);
    await call();
    expect(mockedInvoke).toHaveBeenLastCalledWith(command, expect.objectContaining({ context: "prod", expected: EXPECTED }));
    expect(told).not.toHaveBeenCalled();
    mockedInvoke.mockRejectedValueOnce(refusal);
    await expect(call()).rejects.toBe(refusal);
    expect(told).toHaveBeenCalledExactlyOnceWith("prod", EXPECTED, refusal.message);
    mockedInvoke.mockRejectedValueOnce({ kind: "read_only", context: "prod", message: "prod is read-only." });
    await expect(call()).rejects.toMatchObject({ kind: "read_only" });
    expect(told).toHaveBeenCalledOnce();
    setAnotherServerHandler(null);
  });
});
