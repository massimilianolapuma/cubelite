import { invoke } from "@tauri-apps/api/core";
import { errorMessage, isAnotherServer } from "#lib/errors.ts";
import type { NamespaceSelection } from "#lib/namespace-scope.ts";

// --- Types matching Rust structs ---

/** A Kubernetes quantity as the cluster writes it, with its amount (millicores, bytes); `amount` is null when `text` cannot be parsed. */
export type QuantityInfo = { text: string; amount: number | null };
export type ResourcePairInfo = { request: QuantityInfo | null; limit: QuantityInfo | null };
export type ContainerResourcesInfo = { cpu: ResourcePairInfo; memory: ResourcePairInfo };
/** A container of a workload's pod template; `sidecar` is a native sidecar (init container with `restartPolicy: Always`). */
export type TemplateContainerInfo = {
  name: string;
  image: string | null;
  sidecar: boolean;
  resources: ContainerResourcesInfo;
};
/** CPU/memory usage of one container of a pod. */
export type ContainerUsageInfo = { name: string; cpu_millis: number; memory_bytes: number };

/** A container of a pod: app containers, then native sidecars; plain init containers are not sent. */
export type ContainerInfo = {
  name: string;
  image: string | null;
  ready: boolean;
  /** A native sidecar (init container with `restartPolicy: Always`); absent in a payload from an older core. */
  sidecar?: boolean;
  /** Requests and limits; absent in a payload from an older core. */
  resources?: ContainerResourcesInfo;
};

export type PodInfo = {
  name: string;
  namespace: string;
  phase: string | null;
  ready: boolean;
  restarts: number;
  ready_containers: number;
  total_containers: number;
  node: string | null;
  pod_ip: string | null;
  qos_class: string | null;
  containers: ContainerInfo[];
  labels: Record<string, string>;
  creation_timestamp: string | null;
  /** The Deployment whose ReplicaSet controls the pod; null for any other owner or none, absent from an older core. */
  deployment?: string | null;
  /** A controller creates the pod again once it is deleted; false for one created by hand, gone for good. */
  has_controller: boolean;
};

export type NamespaceInfo = {
  name: string;
  phase: string | null;
};

export type DeploymentConditionInfo = {
  condition_type: string;
  status: string;
  reason: string | null;
};

/** Who manages a workload, from its labels and annotations. */
export type ManagerKind =
  | "argo_cd"
  | "flux_kustomization"
  | "flux_helm_release"
  | "helm"
  | "possibly_managed"
  | "none";
/** `release` is the Helm release name, set for `helm` only. */
export type ManagerInfo = { kind: ManagerKind; release: string | null };
/** A request and a limit as text; null is not set. */
export type PairText = { request: string | null; limit: string | null };
export type ResourceTexts = { cpu: PairText; memory: PairText };
/** One container of the override mark: its values before the first change and the ones applied last. */
export type OverrideContainer = { name: string; original: ResourceTexts; applied: ResourceTexts };
/** The active override mark of a deployment; `containers` in name order. */
export type OverrideInfo = { at: string; containers: OverrideContainer[] };

// --- A change of a deployment's requests and limits (resource_facts, evaluate_resources, apply_resources) ---

export type ResourceName = "cpu" | "memory";
export type ResourceField = "request" | "limit";
/** A part of the facts that may be missing, with the reason in the user's terms. */
export type Fact<T> = { state: "known"; value: T } | { state: "missing"; reason: string };
/** Millicores and bytes. */
export type Amounts = { cpu_millis: number; memory_bytes: number };
/** A pod's figures as the scheduler computes them; a null limit is no limit. */
export type PodFigures = {
  request: Amounts;
  cpu_limit: number | null;
  memory_limit: number | null;
  /** The limits as a node adds them up: a container without a limit counts 0. */
  set_limits: Amounts;
};
/** Millicores and bytes, or plain numbers for a ratio; null is not set. */
export type PerResource = { cpu: number | null; memory: number | null };
/** One item of a LimitRange; `kind` is its type ("Container", "Pod"). */
export type LimitRangeItemFacts = {
  kind: string;
  min: PerResource;
  max: PerResource;
  default: PerResource;
  default_request: PerResource;
  max_ratio: PerResource;
};
export type LimitRangeFacts = { name: string; items: LimitRangeItemFacts[] };
/** The rollout strategy, its counts resolved against the replicas. */
export type RolloutFacts = { recreate: boolean; max_surge: number; max_unavailable: number };
export type WorkloadFacts = {
  namespace: string;
  name: string;
  resource_version: string | null;
  generation: number;
  replicas: number;
  rollout: RolloutFacts;
  /** Regular containers, spec order. */
  containers: TemplateContainerInfo[];
  /** Every init container, spec order; `sidecar` marks the native sidecars. */
  init_containers: TemplateContainerInfo[];
  overhead: Amounts;
  manager: ManagerInfo;
  /** The override annotation as read, whatever it holds. */
  override_annotation: string | null;
};
/** What the editor saw when it opened; sent back with the apply. */
export type SeenState = {
  generation: number;
  resources: Record<string, ContainerResourcesInfo>;
  override_annotation: string | null;
};
export type OwnPodFacts = {
  name: string;
  node: string | null;
  figures: PodFigures;
  /** Empty when metrics-server has no sample. */
  usage: ContainerUsageInfo[];
};
export type NodeFacts = {
  name: string;
  /** Ready and not cordoned. */
  schedulable: boolean;
  allocatable: Amounts;
  /** Requests of the pods of other workloads on the node. */
  others_requests: Amounts;
  others_cpu_limits: number;
  others_memory_limits: number;
  memory_used: number | null;
};
export type QuotaFacts = {
  name: string;
  /** Has scopes or a scope selector: not evaluated. */
  scoped: boolean;
  hard: Record<string, number>;
  used: Record<string, number>;
};
export type HpaFacts = { name: string; cpu_utilization: boolean; memory_utilization: boolean };
export type VpaFacts = { name: string; update_mode: string };
/** Everything a change is checked against; held by the frontend and sent back with each proposal. */
export type ResourceFacts = {
  workload: WorkloadFacts;
  seen: SeenState;
  pods: OwnPodFacts[];
  usage: Fact<null>;
  nodes: Fact<NodeFacts[]>;
  limit_ranges: Fact<LimitRangeFacts[]>;
  quotas: Fact<QuotaFacts[]>;
  hpas: Fact<HpaFacts[]>;
  vpas: Fact<VpaFacts[]>;
};
export type ProposalKind = "adjust" | "restore";
/** The four values wanted for one container, as typed. */
export type ContainerProposal = { name: string; resources: ResourceTexts };
/** `containers` is ignored for a restore. */
export type ResourceProposal = { kind: ProposalKind; containers: ContainerProposal[] };
export type FindingLevel = "blocked" | "warning" | "not_checked" | "note";
export type FindingCode =
  | "b1"
  | "b2"
  | "b3"
  | "b4"
  | "b5"
  | "cleared"
  | "unknown_container"
  | "no_override"
  | "w0"
  | "w1"
  | "w1r"
  | "w2"
  | "w3"
  | "w4"
  | "w5"
  | "w6"
  | "w7"
  | "w8"
  | "milli_memory"
  | "w9"
  | "note_fits"
  | "note_cpu_limits"
  | "note_qos"
  | "note_no_pods";
/** One finding of the check, with its sentence. */
export type Finding = {
  code: FindingCode;
  level: FindingLevel;
  message: string;
  container: string | null;
  resource: ResourceName | null;
  field: ResourceField | null;
  node: string | null;
};
/** One field a proposal changes; a null `after` removes the value (restore only). */
export type ResourceChange = {
  container: string;
  sidecar: boolean;
  resource: ResourceName;
  field: ResourceField;
  before: string | null;
  after: string | null;
};
/** A percent of a node's allocatable, before and after. */
export type BeforeAfter = { before: number; after: number };
export type NodeProjection = {
  name: string;
  schedulable: boolean;
  own_pods: number;
  cpu_requests: BeforeAfter;
  memory_requests: BeforeAfter;
  cpu_limits: BeforeAfter;
  memory_limits: BeforeAfter;
  /** Null without usage. */
  memory_if_full: BeforeAfter | null;
};
/** The outcome of the check: findings worst first, changes in template order, hosting nodes first. */
export type ResourceEvaluation = {
  findings: Finding[];
  changes: ResourceChange[];
  nodes: NodeProjection[];
};

export type DeploymentInfo = {
  name: string;
  namespace: string;
  /** Desired replicas (`spec.replicas`). */
  replicas: number;
  ready_replicas: number;
  // The rollout counts (#660), 0 when the API does not report them. Absent in a
  // payload from an older core: the status then reads the deployment as settled.
  /** Pods running now, old template and new (`status.replicas`); above `replicas` during a surge. */
  total_replicas?: number;
  /** Pods running the current template (`status.updatedReplicas`). */
  updated_replicas?: number;
  /** Pods ready for at least `minReadySeconds` (`status.availableReplicas`). */
  available_replicas?: number;
  /** Pods still missing for full availability (`status.unavailableReplicas`). */
  unavailable_replicas?: number;
  /** The spec's version (`metadata.generation`). */
  generation?: number;
  /** The spec version the controller last acted on (`status.observedGeneration`). */
  observed_generation?: number;
  images: string[];
  selector: Record<string, string>;
  strategy: string | null;
  conditions: DeploymentConditionInfo[];
  creation_timestamp: string | null;
  /** Template containers (regular, then native sidecars); absent in a payload from an older core. */
  containers?: TemplateContainerInfo[];
  /** Who manages the deployment; absent in a payload from an older core. */
  manager?: ManagerInfo;
  /** The active override mark; null when there is none or it is stale. */
  resources_override?: OverrideInfo | null;
  /**
   * The current revision (`deployment.kubernetes.io/revision`): null until the
   * controller numbers it, absent in a payload from an older core. The
   * history reloads when it changes.
   */
  revision?: number | null;
};

export type ContextInfo = {
  name: string;
  cluster_server: string | null;
  namespace: string;
  is_active: boolean;
  /** Kubeconfig file that defines this context (first file wins). */
  source?: string | null;
  /**
   * The files that supply its cluster (server, CA) and its user (exec plugin,
   * token): `source`, else the first that defines the name; null when none does.
   */
  cluster_source?: string | null;
  user_source?: string | null;
  /** The digest of the CA the server is checked against; null for none, or when it is not checked; "unreadable" for one that cannot be read. */
  cluster_ca?: string | null;
  /**
   * The rest of what the kubeconfig says of the connection, as one opaque
   * value (proxy, name to check, exec plugin with its environment). Of this run
   * of the backend only: compare it, never store it.
   */
  connection_mark?: string | null;
};

/** One file of the resolved kubeconfig list, in merge order. */
export type KubeconfigSource = {
  path: string;
  exists: boolean;
  contexts: number;
  /** Context names hidden by an earlier file with the same name. */
  shadowed: string[];
  /**
   * Cluster / user names an earlier file defines differently. This file's
   * contexts still use this file's definition (informational).
   */
  redefined_clusters?: string[];
  redefined_users?: string[];
};

/** Which precedence level produced the kubeconfig list (spec §1.1). */
export type KubeconfigOrigin = "custom" | "env" | "default";

export type KubeconfigSources = {
  /** Loaded files joined like KUBECONFIG; pass as `kubeconfigPath`. */
  spec: string;
  sources: KubeconfigSource[];
  origin: KubeconfigOrigin;
  /**
   * ~/.kube/config for the default resolution, whether it exists or not: the
   * one file of that list the user chose. Null for a list the user wrote.
   */
  primary?: string | null;
};

/** Why no kubeconfig loaded: no listed file exists, or one cannot be read as a kubeconfig. */
export type KubeconfigLoadErrorKind = "missing" | "unreadable";

/** `kubeconfig_sources`' error (#740): told apart by `kind`, never by the text. */
export type KubeconfigLoadError = {
  kind: KubeconfigLoadErrorKind;
  /** The precedence level that chose the files. */
  origin: KubeconfigOrigin;
  /** The files looked for, joined like KUBECONFIG; empty when none could be named. */
  spec: string;
  message: string;
};

export type ServiceInfo = {
  name: string;
  namespace: string;
  service_type: string | null;
  cluster_ip: string | null;
  external_ips: string[];
  ports: string[];
  creation_timestamp: string | null;
};

export type IngressInfo = {
  name: string;
  namespace: string;
  class: string | null;
  hosts: string[];
  addresses: string[];
  tls: boolean;
  creation_timestamp: string | null;
};

/** One key of a ConfigMap: its name and what its value is like, not the value (#668). */
export type ConfigMapKeyInfo = {
  key: string;
  /** Length of the value as stored, in bytes. */
  size: number;
  /** The key is under `binaryData`. */
  binary: boolean;
};

/**
 * A ConfigMap as the list carries it: key names and sizes, not the values
 * (#668), so the list stays light. One value is read when it is asked for
 * (`readConfigMapValue`).
 */
export type ConfigMapInfo = {
  name: string;
  namespace: string;
  /** One entry per key of `data` and `binaryData`, sorted by key. */
  keys: ConfigMapKeyInfo[];
  /** Lets the view drop a shown value when the ConfigMap changes. */
  resource_version: string | null;
  creation_timestamp: string | null;
};

/** What a ConfigMap command's error is about; the view switches on it. */
export type ConfigMapErrorKind = "forbidden" | "configmap_missing" | "key_missing" | "binary" | "too_large" | "other";

/** A ConfigMap command's error, as the backend answers it. */
export type ConfigMapCommandError = { kind: ConfigMapErrorKind; message: string };

export type EventInfo = {
  event_type: string | null;
  reason: string | null;
  object: string;
  message: string | null;
  namespace: string;
  count: number;
  last_timestamp: string | null;
};

/** One key of a Secret: its name and what its value is like, never the value (#661). */
export type SecretKeyInfo = {
  key: string;
  /** Length of the decoded value, in bytes. */
  size: number;
  /** The value is not valid UTF-8. */
  binary: boolean;
};

/**
 * A Secret as the list carries it: key names and sizes, never the values
 * (#661). One value is read only when it is asked for (`revealSecretValue`).
 */
export type SecretInfo = {
  name: string;
  namespace: string;
  secret_type: string | null;
  /** One entry per key, sorted by key. */
  keys: SecretKeyInfo[];
  /** `type: helm.sh/release.v1`: its payload is a Helm release, not a value. */
  helm_release: boolean;
  /** Lets the view drop a shown value when the Secret changes. */
  resource_version: string | null;
  creation_timestamp: string | null;
};

/** One value, and the resource version of the Secret (or the ConfigMap) it was read from. */
export type RevealedSecretValue = { value: string; resource_version: string | null };

/** What a Secret command's error is about; the view switches on it. */
export type SecretErrorKind =
  | "forbidden"
  | "secret_missing"
  | "key_missing"
  | "not_a_value"
  | "binary"
  | "too_large"
  /** The context means another cluster than the one on screen by now. */
  | "another_server"
  | "other";

/** A Secret command's error, as the backend answers it. */
export type SecretCommandError = { kind: SecretErrorKind; message: string };

/** How a copied value went to the clipboard: text as it is, binary as base64. Never the value. */
export type CopyFormat = "text" | "base64";

/** Why a key is not in a `.env` file. */
export type EnvLeftOutReason = "not_a_name" | "binary" | "nul";

/** What `exportSecretEnv` did: no value, only key names and where the file went. */
export type EnvExport = {
  /** false when the save dialog was cancelled: nothing was read or written. */
  saved: boolean;
  path: string | null;
  written: string[];
  left_out: { key: string; reason: EnvLeftOutReason }[];
};

// --- Invoke wrappers ---

/**
 * What a context means (#808): its cluster and the files it came from. Sent with
 * every change of a cluster and every read of a Secret's value: the backend
 * refuses when the kubeconfig says otherwise by then, or when it is missing.
 */
export type ExpectedCluster = Pick<
  ContextInfo,
  "cluster_server" | "source" | "cluster_source" | "user_source" | "cluster_ca" | "connection_mark"
>;

/** Told when the backend refused a command because its context means another cluster now. */
let onAnotherServer: ((context: string, expected: ExpectedCluster | null, message: string) => void) | null = null;

/** Who hears of those refusals: the kubeconfig the app holds is out of date. */
export function setAnotherServerHandler(handler: typeof onAnotherServer): void {
  onAnotherServer = handler;
}

/** `invoke` for a command bound to the server `args.expected` says. */
async function invokeOn<T>(
  command: string,
  args: Record<string, unknown> & { context: string; expected: ExpectedCluster | null },
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    if (isAnotherServer(e)) onAnotherServer?.(args.context, args.expected, errorMessage(e));
    throw e;
  }
}

/** Resolve the kubeconfig list; a non-empty `customPaths` replaces KUBECONFIG. Rejects with a `KubeconfigLoadError`. */
export function kubeconfigSources(customPaths: string[] = []): Promise<KubeconfigSources> {
  return invoke<KubeconfigSources>("kubeconfig_sources", { customPaths });
}

export function listContexts(kubeconfigPath?: string): Promise<ContextInfo[]> {
  return invoke<ContextInfo[]>("list_contexts", { kubeconfigPath: kubeconfigPath ?? null });
}

export function getCurrentContext(kubeconfigPath?: string): Promise<string | null> {
  return invoke<string | null>("get_current_context", { kubeconfigPath: kubeconfigPath ?? null });
}

export function setContext(contextName: string, kubeconfigPath?: string): Promise<void> {
  return invoke("set_context", { contextName, kubeconfigPath: kubeconfigPath ?? null });
}

/** A namespace of a chosen set that did not answer a list. */
export type NamespaceFailure = {
  namespace: string;
  /** The text the list would fail with for this namespace alone. */
  message: string;
  /** The API server refused it (a 403). */
  forbidden: boolean;
};

/**
 * What a list command answers: the items of the namespaces that did, and those
 * that did not. `failed` is always empty for all namespaces, whose failure
 * rejects the call. A Table comes with its `columns` beside the two.
 */
export type ScopedList<T> = {
  items: T[];
  failed: NamespaceFailure[];
};

export function listPods(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<PodInfo>> {
  return invoke<ScopedList<PodInfo>>("list_pods", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listNamespaces(
  kubeconfigPath: string,
  context?: string,
): Promise<NamespaceInfo[]> {
  return invoke<NamespaceInfo[]>("list_namespaces", {
    kubeconfigPath,
    context: context ?? null,
  });
}

export function listDeployments(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<DeploymentInfo>> {
  return invoke<ScopedList<DeploymentInfo>>("list_deployments", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listServices(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<ServiceInfo>> {
  return invoke<ScopedList<ServiceInfo>>("list_services", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listIngresses(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<IngressInfo>> {
  return invoke<ScopedList<IngressInfo>>("list_ingresses", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listConfigMaps(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<ConfigMapInfo>> {
  return invoke<ScopedList<ConfigMapInfo>>("list_configmaps", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listSecrets(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<SecretInfo>> {
  return invoke<ScopedList<SecretInfo>>("list_secrets", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

/**
 * Read one value of a Secret, at this moment, from the API server. Text only:
 * the backend refuses a binary value and a text over 64 KiB. Rejects with a
 * `SecretCommandError` (read it with `secretCommandError` of `lib/secret-reveal.svelte.ts`).
 */
export function revealSecretValue(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  key: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<RevealedSecretValue> {
  return invokeOn<RevealedSecretValue>("reveal_secret_value", {
    kubeconfigPath,
    namespace,
    name,
    key,
    context,
    expected,
  });
}

/**
 * Copy one value of a Secret to the clipboard, from the backend: the value
 * never reaches the webview. Text is copied as it is, binary as base64; the
 * answer is the format used. With `clearAfterSecs` (0 is Never, sent as no
 * time) the backend clears the clipboard after that time if it still holds
 * the value. Rejects with a `SecretCommandError`.
 */
export function copySecretValue(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  key: string,
  clearAfterSecs: number,
  context: string,
  expected: ExpectedCluster | null,
): Promise<CopyFormat> {
  return invokeOn<CopyFormat>("copy_secret_value", {
    kubeconfigPath,
    namespace,
    name,
    key,
    clearAfterSecs: clearAfterSecs > 0 ? clearAfterSecs : null,
    context,
    expected,
  });
}

/**
 * Read one value of a ConfigMap, at this moment, from the API server, with
 * the resource version it was read at. Text only: the backend refuses a
 * `binaryData` value and a text over 64 KiB. Rejects with a
 * `ConfigMapCommandError` (read it with `configMapCommandError` of `lib/configmap-values.ts`).
 */
export function readConfigMapValue(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  key: string,
  context?: string,
): Promise<RevealedSecretValue> {
  return invoke<RevealedSecretValue>("read_configmap_value", {
    kubeconfigPath,
    namespace,
    name,
    key,
    context: context ?? null,
  });
}

/**
 * Copy one value of a ConfigMap to the clipboard, from the backend: text as
 * it is, `binaryData` as base64, written plain (no clear). The answer is the
 * format used, never the value. Rejects with a `ConfigMapCommandError`.
 */
export function copyConfigMapValue(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  key: string,
  context?: string,
): Promise<CopyFormat> {
  return invoke<CopyFormat>("copy_configmap_value", {
    kubeconfigPath,
    namespace,
    name,
    key,
    context: context ?? null,
  });
}

/**
 * Save a Secret as a `.env` file: the backend opens the system's save dialog,
 * reads the Secret and writes the file. No path is sent; none can be. Rejects
 * with a `SecretCommandError`.
 */
export function exportSecretEnv(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<EnvExport> {
  return invokeOn<EnvExport>("export_secret_env", {
    kubeconfigPath,
    namespace,
    name,
    context,
    expected,
  });
}

export function listEvents(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<EventInfo>> {
  return invoke<ScopedList<EventInfo>>("list_events", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export type HelmReleaseInfo = {
  name: string;
  namespace: string;
  revision: number;
  status: string | null;
  chart: string | null;
  app_version: string | null;
  updated: string | null;
  /** The release's data is over the size limit: its chart was not read. */
  too_large: boolean;
};

export type PodMetricsInfo = {
  name: string;
  namespace: string;
  cpu_millis: number;
  memory_bytes: number;
  /** Usage per container; absent in a payload from an older core. */
  containers?: ContainerUsageInfo[];
};

export type NodeCapacityInfo = {
  name: string;
  cpu_used_millis: number;
  cpu_allocatable_millis: number;
  memory_used_bytes: number;
  memory_allocatable_bytes: number;
};

export type JobInfo = {
  name: string;
  namespace: string;
  completions: number;
  succeeded: number;
  active: number;
  failed: number;
  creation_timestamp: string | null;
};

export type CronJobInfo = {
  name: string;
  namespace: string;
  schedule: string;
  suspend: boolean;
  active: number;
  last_schedule: string | null;
  creation_timestamp: string | null;
};

export type StatefulSetInfo = {
  name: string;
  namespace: string;
  replicas: number;
  ready_replicas: number;
  creation_timestamp: string | null;
};

export type NodeInfo = {
  name: string;
  status: string;
  roles: string[];
  version: string | null;
  creation_timestamp: string | null;
  /** `spec.unschedulable`: cordoned, takes no new pods. */
  unschedulable: boolean;
  /** `spec.taints`, in the API server's order. */
  taints: TaintInfo[];
};

/** One taint of a node; `value` is null when absent or empty. */
export type TaintInfo = {
  key: string;
  value: string | null;
  effect: string;
};

export type PvcInfo = {
  name: string;
  namespace: string;
  status: string | null;
  volume: string | null;
  capacity: string | null;
  access_modes: string[];
  storage_class: string | null;
  creation_timestamp: string | null;
};

export type CapacityTotals = {
  cpu_used_millis: number;
  cpu_allocatable_millis: number;
  memory_used_bytes: number;
  memory_allocatable_bytes: number;
};

export type ClusterHealthInfo = {
  context: string;
  reachable: boolean;
  version: string | null;
  node_count: number | null;
  /** Pods across all namespaces; null when forbidden or timed out. */
  pod_count: number | null;
  /** Pods needing attention (same rule as `resources.issuePods`). */
  issue_pod_count: number | null;
  /** Cluster CPU/memory totals; null without metrics-server. */
  capacity: CapacityTotals | null;
  error: string | null;
};

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogLine = {
  pod: string;
  namespace: string;
  time: string | null;
  level: LogLevel;
  message: string;
  /** Which part of a line over 256 KiB this is, from 1; absent on a whole line. */
  part?: number;
  /** The line goes on in the next part. */
  continues?: boolean;
  /** Frontend-only: source container, tagged by ContainerStream. Absent on aggregated-view lines. */
  container?: string;
  /** Frontend-only: the stored Elasticsearch `_source` (history lines, #501); JSON/ECS modes render it. */
  document?: string;
};

export type PodRef = {
  namespace: string;
  name: string;
};

/// Full per-container detail for the log-panel container picker.
export type ContainerDetail = {
  name: string;
  init: boolean;
  sidecar: boolean;
  restarts: number;
  ready: boolean;
  state: "running" | "waiting" | "terminated";
  state_reason: string | null;
  last_terminated_reason: string | null;
  last_terminated_at: string | null;
};

export type PodLogStreamOptions = {
  container?: string;
  previous?: boolean;
  tailLines?: number;
  sinceTime?: string;
};

export function listHelmReleases(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<HelmReleaseInfo>> {
  return invoke<ScopedList<HelmReleaseInfo>>("list_helm_releases", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listPodMetrics(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<PodMetricsInfo>> {
  return invoke<ScopedList<PodMetricsInfo>>("list_pod_metrics", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function clusterCapacity(
  kubeconfigPath: string,
  context?: string,
): Promise<NodeCapacityInfo[]> {
  return invoke<NodeCapacityInfo[]>("cluster_capacity", {
    kubeconfigPath,
    context: context ?? null,
  });
}

export function listJobs(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<JobInfo>> {
  return invoke<ScopedList<JobInfo>>("list_jobs", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listCronJobs(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<CronJobInfo>> {
  return invoke<ScopedList<CronJobInfo>>("list_cronjobs", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listStatefulSets(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<StatefulSetInfo>> {
  return invoke<ScopedList<StatefulSetInfo>>("list_statefulsets", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

/** A namespaced object by name (#529). */
export type WorkloadRef = { name: string; namespace: string };

/** DaemonSets by name, for the Logs view's workload picker (#529). */
export function listDaemonSets(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<WorkloadRef>> {
  return invoke<ScopedList<WorkloadRef>>("list_daemonsets", { kubeconfigPath, namespaces, context: context ?? null });
}

export function listPvcs(
  kubeconfigPath: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ScopedList<PvcInfo>> {
  return invoke<ScopedList<PvcInfo>>("list_pvcs", {
    kubeconfigPath,
    namespaces,
    context: context ?? null,
  });
}

export function listNodes(
  kubeconfigPath: string,
  context?: string,
): Promise<NodeInfo[]> {
  return invoke<NodeInfo[]>("list_nodes", {
    kubeconfigPath,
    context: context ?? null,
  });
}

export type YamlResourceType =
  | "pod"
  | "deployment"
  | "service"
  | "configmap"
  | "secret"
  | "ingress";

export function getResourceYaml(
  kubeconfigPath: string,
  resourceType: YamlResourceType,
  namespace: string,
  name: string,
  context?: string,
): Promise<string> {
  return invoke<string>("get_resource_yaml", {
    kubeconfigPath,
    resourceType,
    namespace,
    name,
    context: context ?? null,
  });
}

/** One line of shell output (#488); mirrors `cubelite_core::exec::ExecLine`. */
export type ExecLine = { channel: "stdout" | "stderr" | "status"; text: string };

/**
 * Starts a line-based shell (`/bin/sh`, no TTY) in the pod's first container.
 * `sessionId` is chosen by the caller so it can listen to
 * `exec-output:{sessionId}` / `exec-end:{sessionId}` before starting.
 */
export function startExec(
  kubeconfigPath: string,
  sessionId: string,
  namespace: string,
  pod: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn<void>("start_exec", {
    kubeconfigPath,
    sessionId,
    namespace,
    pod,
    container: null,
    context,
    expected,
  });
}

/** Writes `data` to the shell's stdin (include the trailing newline). */
export function execSend(sessionId: string, data: string): Promise<void> {
  return invoke<void>("exec_send", { sessionId, data });
}

/** Ends a shell session; resolves even when it already ended. */
export function stopExec(sessionId: string): Promise<void> {
  return invoke<void>("stop_exec", { sessionId });
}

/**
 * Replace a resource with an edited YAML manifest (PUT, `kubectl replace`).
 * Rejects with a message ready to show (invalid manifest, conflict, API error).
 */
export function applyResourceYaml(
  kubeconfigPath: string,
  resourceType: YamlResourceType,
  namespace: string,
  name: string,
  yaml: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn<void>("apply_resource_yaml", {
    kubeconfigPath,
    resourceType,
    namespace,
    name,
    yaml,
    context,
    expected,
  });
}

/**
 * Read what a change of a deployment's requests and limits is checked against.
 * Rejects only when the deployment or its pods cannot be read; any other part
 * that cannot be read is a `missing` fact with its reason.
 */
export function resourceFacts(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context?: string,
): Promise<ResourceFacts> {
  return invoke<ResourceFacts>("resource_facts", {
    kubeconfigPath,
    namespace,
    name,
    context: context ?? null,
  });
}

/** Check a proposal against facts already read: no cluster call. */
export function evaluateResources(
  facts: ResourceFacts,
  proposal: ResourceProposal,
): Promise<ResourceEvaluation> {
  return invoke<ResourceEvaluation>("evaluate_resources", { facts, proposal });
}

/**
 * Apply a proposal (or, with `dryRun`, have the API server check the exact
 * patch without saving it). The core reads the facts again and refuses a
 * blocked change or one made underneath `seen`. Rejects with a message ready
 * to show.
 */
export function applyResources(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  proposal: ResourceProposal,
  seen: SeenState,
  dryRun: boolean,
  context: string,
  expected: ExpectedCluster | null,
): Promise<ResourceEvaluation> {
  return invokeOn<ResourceEvaluation>("apply_resources", {
    kubeconfigPath,
    namespace,
    name,
    proposal,
    seen,
    dryRun,
    context,
    expected,
  });
}

/** Remove the override mark and nothing else ("Keep these values"). Rejects with a message ready to show. */
export function clearResourcesOverride(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn<void>("clear_resources_override", {
    kubeconfigPath,
    namespace,
    name,
    context,
    expected,
  });
}

// --- A deployment's rollout history (deployment_history, compare_revisions; #663) ---

/** One image of a revision's template; `init` for init containers, native sidecars included. */
export type ContainerImage = { container: string; init: boolean; image: string };
/** A container of the templates compared: regular ones first, then init ones. */
export type ContainerRef = { name: string; init: boolean };
export type ChangeKind = "container" | "image" | "env" | "resources" | "ports" | "command" | "args";
/**
 * One field of one container that differs: `before` is the older side (the
 * revision opened), `after` the newer. Null is not set. A `valueFrom` variable
 * reads as its reference (`secret api-credentials · API_KEY`), never a value.
 * A `container` change is a container in one template only, its image as the values.
 */
export type FieldChange = {
  container: string;
  init: boolean;
  kind: ChangeKind;
  /** `Image`, `Env LOG_LEVEL`, `Memory limit`, `Ports`, `Command`, `Args`, `Container`. */
  label: string;
  before: string | null;
  after: string | null;
};
export type DiffOp = "context" | "removed" | "added";
export type DiffLine = { op: DiffOp; text: string };
/** A unified YAML diff of the value at `path`, three lines of context; a path can have several. */
export type DiffHunk = { path: string; lines: DiffLine[] };
/** What a revision changed from the one before it. */
export type RevisionSummary = {
  changes: FieldChange[];
  /** Containers whose probes changed. */
  probes: string[];
  /** Other fields of the template that changed. */
  other_fields: number;
};
export type RevisionInfo = {
  revision: number;
  replica_set: string;
  /** RFC 3339 creation time of its ReplicaSet (first creation: a rollback keeps it); empty when unknown. */
  created: string;
  change_cause: string | null;
  /** Its numbers before rollbacks brought it back (`revision-history`). */
  earlier_numbers: number[];
  images: ContainerImage[];
  /** Pods it runs now. */
  replicas: number;
  ready_replicas: number;
  current: boolean;
  /** Null for the oldest revision kept. */
  summary: RevisionSummary | null;
};
export type DeploymentHistory = {
  /** Newest first. */
  revisions: RevisionInfo[];
  /** `spec.revisionHistoryLimit`, 10 when unset. */
  history_limit: number;
  paused: boolean;
  resource_version: string;
  /** `metadata.generation`: what a rollback's review is built on; it moves with the spec, not the status. */
  generation: number;
  /** ReplicaSets it controls without a readable revision number: not listed. */
  without_number: number;
  /** `spec.replicas`, 1 when unset: the pods a rollback replaces. */
  replicas: number;
  /** How it rolls out, its counts resolved against `replicas`. */
  rollout: RolloutFacts;
};
/** What the override mark (#650) records CubeLite did to a request or limit. */
export type OverrideEdit = "raised" | "lowered" | "set" | "removed" | "changed";
/** A request or limit CubeLite changed that moves between the two templates; `value` is the `to` side's, null not set. */
export type OverrideField = {
  container: string;
  resource: ResourceName;
  field: ResourceField;
  value: string | null;
  edit: OverrideEdit;
};
/**
 * What going from the `from` template to the `to` one does to the override
 * mark: it applies again (`applies`), or no longer does. `fields` is empty when
 * only a value CubeLite left alone moves.
 */
export type OverrideChange = { applies: boolean; fields: OverrideField[] };
/** Revision `from` (left of each arrow) compared with `to`. */
export type RevisionComparison = {
  from: number;
  to: number;
  /** Every container of either template, so the unchanged ones can be named. */
  containers: ContainerRef[];
  changes: FieldChange[];
  /** Every other difference of the pod template, `pod-template-hash` left out. */
  other: DiffHunk[];
  /** The fields `other` covers, counted as the history's summary counts them. */
  other_fields: number;
  /** What going from `from` to `to` does to the deployment's override mark; null for nothing. */
  override_change: OverrideChange | null;
};

/** The revisions of a deployment, newest first. Rejects with a message ready to show. */
export function deploymentHistory(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context?: string,
): Promise<DeploymentHistory> {
  return invoke<DeploymentHistory>("deployment_history", {
    kubeconfigPath,
    namespace,
    name,
    context: context ?? null,
  });
}

/** Revision `from` of a deployment compared with revision `to`. Rejects with a message ready to show. */
export function compareRevisions(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  from: number,
  to: number,
  context?: string,
): Promise<RevisionComparison> {
  return invoke<RevisionComparison>("compare_revisions", {
    kubeconfigPath,
    namespace,
    name,
    from,
    to,
    context: context ?? null,
  });
}

/** A rollback written, or checked by a dry run; `new_revision` is the number it takes. */
export type RollbackOutcome = { revision: number; new_revision: number; dry_run: boolean };
export type RollbackFailureKind = "changed" | "failed";
/** Why a rollback was not written; `changed`: the deployment moved since the review was built. */
export type RollbackFailure = { kind: RollbackFailureKind; message: string };

/**
 * Roll a deployment back to `revision`, if its spec is still at `generation`
 * (the one its review was built on); `dryRun` only checks it. A write:
 * refused on a read-only cluster (#662). Rejects with a {@link RollbackFailure}.
 */
export function rollbackDeployment(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  revision: number,
  generation: number,
  dryRun: boolean,
  context: string,
  expected: ExpectedCluster | null,
): Promise<RollbackOutcome> {
  return invokeOn<RollbackOutcome>("rollback_deployment", {
    kubeconfigPath,
    namespace,
    name,
    revision,
    generation,
    dryRun,
    context,
    expected,
  });
}

/** The rollback was refused because the deployment changed under the review; matched on `kind`. */
export function isRollbackChanged(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "changed";
}

// ── Node maintenance (#664) ─────────────────────────────────────────────────

export type NodeWriteFailureKind = "not_allowed" | "failed";
/** Why a cordon or an uncordon was not written; `not_allowed`: RBAC refused it, and the message names the cluster. */
export type NodeWriteFailure = { kind: NodeWriteFailureKind; message: string };

/**
 * Cordon the node `name` (`schedulable` false: it takes no new pods) or
 * uncordon it (true). A write: refused on a read-only cluster (#662).
 * Rejects with a {@link NodeWriteFailure}.
 */
export function setNodeSchedulable(
  kubeconfigPath: string,
  name: string,
  schedulable: boolean,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn("set_node_schedulable", {
    kubeconfigPath,
    name,
    schedulable,
    context,
    expected,
  });
}

/** RBAC refused a cordon or an uncordon; matched on `kind`, never the text. */
export function isNodeWriteNotAllowed(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "not_allowed";
}

// ── Drain (#664 §5) ──────────────────────────────────────────────────────────

/** What becomes of a pod in a drain, as kubectl decides it. */
export type DrainGroup = "recreated" | "deleted" | "finished" | "daemon_set" | "static";
/** A pod's controller. */
export type PodOwner = { kind: string; name: string };
/** One pod on the node. `empty_dir`: the volumes it loses; `requests`: the room it needs elsewhere. */
export type DrainPod = {
  namespace: string;
  name: string;
  uid: string;
  group: DrainGroup;
  controller: PodOwner | null;
  empty_dir: string[];
  requests: Amounts;
};
/** A PodDisruptionBudget covering evicted pods; `pods`: their names, in its namespace. */
export type BudgetInfo = {
  namespace: string;
  name: string;
  disruptions_allowed: number;
  current_healthy: number;
  desired_healthy: number;
  expected_pods: number;
  min_available: string | null;
  max_unavailable: string | null;
  pods: string[];
};
/** The recreated pods' requests against the free room of the other Ready, schedulable nodes; `short` is zero where there is enough. */
export type DrainRoom = { requested: Amounts; free: Amounts; other_nodes: number; short: Amounts };
/** A managed cluster's node pool. */
export type NodePool = { provider: string; name: string };
export type PlanPart = "budgets" | "room";
/** A part of the review that could not be read, and why. */
export type PlanGap = { part: PlanPart; reason: string };
/** What a drain of one node would do. */
export type DrainPlan = {
  node: string;
  cordoned: boolean;
  pods: DrainPod[];
  budgets: BudgetInfo[];
  room: DrainRoom | null;
  pool: NodePool | null;
  missing: PlanGap[];
};

export type PodDrainStateKind = "waiting" | "evicting" | "waiting_for_budget" | "terminating" | "gone" | "refused";
/** One pod of a running drain; `refusals`, `seconds_left` with `waiting_for_budget`, `message` with it and with `refused`. */
export type PodProgress = {
  namespace: string;
  name: string;
  state: PodDrainStateKind;
  refusals?: number;
  seconds_left?: number;
  message?: string;
};
export type CordonStepKind = "already" | "pending" | "done" | "not_allowed" | "failed";
/** The cordon that comes first; `message` with `failed`. */
export type CordonStep = { state: CordonStepKind; message?: string };
/** `arrived`: every reviewed pod is gone, but pods that arrived after the review are still there. */
export type DrainEnd = "drained" | "arrived" | "stopped" | "read_only" | "timed_out" | "refused";
/**
 * A drain's progress, sent whole as `drain-progress:{id}` on every change;
 * `arrived`: evictable pods found once cordoned that the review did not show
 * (not evicted); `end` is null while it runs.
 */
export type DrainProgress = {
  node: string;
  cordon: CordonStep;
  pods: PodProgress[];
  arrived: PodRef[];
  end: DrainEnd | null;
};
/** A reviewed pod to evict: its UID is the eviction's precondition. */
export type DrainTarget = { namespace: string; name: string; uid: string };

/**
 * What a drain of the node `name` would do. A read. Rejects with a
 * {@link NodeWriteFailure}: `not_allowed` when the node's pods cannot be
 * listed across namespaces (no review, so no drain), its message naming the cluster.
 */
export function drainPlan(kubeconfigPath: string, name: string, context?: string): Promise<DrainPlan> {
  return invoke("drain_plan", { kubeconfigPath, name, context: context ?? null });
}

/**
 * Start the reviewed drain of `name`: cordon it first unless it is cordoned
 * now, then evict `pods`. `drainId` is chosen by the caller, so it listens to
 * `drain-progress:{drainId}` first; it is returned. A write: refused on a
 * read-only cluster (#662). Rejects with a {@link NodeWriteFailure}.
 */
export function startDrain(
  kubeconfigPath: string,
  drainId: string,
  name: string,
  pods: DrainTarget[],
  context: string,
  expected: ExpectedCluster | null,
): Promise<string> {
  return invokeOn("start_drain", { kubeconfigPath, drainId, name, pods, context, expected });
}

/** A drain the backend runs, or ended within a minute; `progress` is its last, null before the first. */
export type DrainInfo = {
  id: string;
  kubeconfig_path: string;
  context: string;
  /** What its context meant when it started: its evictions, and what is done about it later, go there. */
  expected: ExpectedCluster;
  node: string;
  progress: DrainProgress | null;
};

/** The drains the backend runs, for a webview that reloaded and listens to them again. A read. */
export function listDrains(): Promise<DrainInfo[]> {
  return invoke("list_drains");
}

/** Stop the drain `drainId`: no new eviction is asked. Writes nothing: allowed on a read-only cluster. */
export function stopDrain(drainId: string): Promise<void> {
  return invoke("stop_drain", { drainId });
}

// ---------------------------------------------------------------------------
// Any resource kind: discovery, Table lists and YAML (resource-kinds design)
// ---------------------------------------------------------------------------

/** One kind the API server serves, from discovery (preferred version first). */
export interface ResourceKindInfo {
  /** API group; `""` for the core group. */
  group: string;
  version: string;
  kind: string;
  plural: string;
  namespaced: boolean;
  short_names: string[];
}

/** Which resource to list or fetch. */
export interface ResourceRef {
  group: string;
  version: string;
  plural: string;
  namespaced: boolean;
}

/** One `priority: 0` column of the API server's Table. */
export interface TableColumn {
  name: string;
  /** OpenAPI type: `string`, `integer`, `number`, `boolean` or `date`. */
  column_type: string;
  format: string;
  description: string;
}

/** One object of a Table: its identity plus the cells of the columns. */
export interface TableRow {
  name: string;
  namespace: string | null;
  creation_timestamp: string | null;
  cells: unknown[];
}

/** A list as `kubectl get` prints it: its rows are the `items`. */
export interface ResourceTable extends ScopedList<TableRow> {
  columns: TableColumn[];
}

export function discoverResourceKinds(
  kubeconfigPath: string,
  context?: string,
): Promise<ResourceKindInfo[]> {
  return invoke<ResourceKindInfo[]>("discover_resource_kinds", {
    kubeconfigPath,
    context: context ?? null,
  });
}

/** Any kind as the API server's Table; in the namespaces of a selection. */
export function listResourceTable(
  kubeconfigPath: string,
  resource: ResourceRef,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<ResourceTable> {
  return invoke<ResourceTable>("list_resource_table", {
    kubeconfigPath,
    resource,
    namespaces,
    context: context ?? null,
  });
}

/** Any object as clean YAML (read-only). */
export function getDynamicResourceYaml(
  kubeconfigPath: string,
  resource: ResourceRef,
  namespace: string | undefined,
  name: string,
  context?: string,
): Promise<string> {
  return invoke<string>("get_dynamic_resource_yaml", {
    kubeconfigPath,
    resource,
    namespace: namespace ?? null,
    name,
    context: context ?? null,
  });
}

/**
 * Reachability probe (short timeouts). `summary` adds pod and capacity
 * totals for the All Clusters dashboard; leave it off on hot paths.
 */
export function probeCluster(
  kubeconfigPath: string,
  context: string,
  options: { summary?: boolean } = {},
): Promise<ClusterHealthInfo> {
  return invoke<ClusterHealthInfo>("probe_cluster", {
    kubeconfigPath,
    context,
    includeSummary: options.summary ?? false,
  });
}

export function streamLogs(
  kubeconfigPath: string,
  pods: PodRef[],
  context?: string,
): Promise<string> {
  return invoke<string>("stream_logs", {
    kubeconfigPath,
    pods,
    context: context ?? null,
  });
}

export function stopLogs(streamId: string): Promise<void> {
  return invoke("stop_logs", { streamId });
}

/** Close the log pop-out this is called from; the backend closes no other window for it. */
export function closeLogWindow(): Promise<void> {
  return invoke("close_log_window");
}

/** Write exported log contents to ~/Downloads; resolves to the written path. */
export function exportLog(filename: string, contents: string): Promise<string> {
  return invoke<string>("export_log", { filename, contents });
}

/**
 * Start a single-container log stream for the log panel.
 *
 * Lines arrive as `pod-log-line:{streamId}` events; a final
 * `pod-log-end:{streamId}` event signals that the stream ended (server drop
 * or completed previous-instance fetch). Tear down with {@link stopLogs}.
 */
export function streamPodLog(
  kubeconfigPath: string,
  namespace: string,
  pod: string,
  opts: PodLogStreamOptions = {},
  context?: string,
): Promise<string> {
  return invoke<string>("stream_pod_log", {
    kubeconfigPath,
    namespace,
    pod,
    container: opts.container ?? null,
    previous: opts.previous ?? false,
    tailLines: opts.tailLines ?? null,
    sinceTime: opts.sinceTime ?? null,
    context: context ?? null,
  });
}

/** Fetch one pod's containers (app, sidecar, init) with live status. */
export function getPodContainers(
  kubeconfigPath: string,
  namespace: string,
  pod: string,
  context?: string,
): Promise<ContainerDetail[]> {
  return invoke<ContainerDetail[]>("get_pod_containers", {
    kubeconfigPath,
    namespace,
    pod,
    context: context ?? null,
  });
}

export function deletePod(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn("delete_pod", {
    kubeconfigPath,
    namespace,
    name,
    context,
    expected,
  });
}

export function restartDeployment(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn("restart_deployment", {
    kubeconfigPath,
    namespace,
    name,
    context,
    expected,
  });
}

export function scaleDeployment(
  kubeconfigPath: string,
  namespace: string,
  name: string,
  replicas: number,
  context: string,
  expected: ExpectedCluster | null,
): Promise<void> {
  return invokeOn("scale_deployment", {
    kubeconfigPath,
    namespace,
    name,
    replicas,
    context,
    expected,
  });
}

/** Watches a kind in the namespaces of a selection, under one id. */
export function watchResources(
  kubeconfigPath: string,
  resourceType: string,
  namespaces: NamespaceSelection,
  context?: string,
): Promise<string> {
  return invoke<string>("watch_resources", {
    kubeconfigPath,
    resourceType,
    namespaces,
    context: context ?? null,
  });
}

export function unwatchResources(watchId: string): Promise<void> {
  return invoke("unwatch_resources", { watchId });
}

/** Tauri event emitted when a watched kubeconfig file changes on disk. */
export const KUBECONFIG_CHANGED = "kubeconfig-changed";
export type KubeconfigChanged = { paths: string[] };

/**
 * Watch the kubeconfig files `customPaths` resolves to, as `kubeconfigSources`
 * resolves them (the custom list, KUBECONFIG, or all of ~/.kube), whether
 * they load or not (#740).
 */
export function watchKubeconfig(customPaths: string[]): Promise<string> {
  return invoke<string>("watch_kubeconfig", { customPaths });
}

export function unwatchKubeconfig(watchId: string): Promise<void> {
  return invoke("unwatch_kubeconfig", { watchId });
}

// --- Cluster settings (#662): each context's environment label ---

export type Environment = "development" | "test" | "staging" | "production";
/** Detected from the context name, or chosen by hand (`value: null` is "Not set"). */
export type EnvironmentSetting = { source: "detected" } | { source: "manual"; value: Environment | null };
export type EnvironmentVariants = Record<Environment, string[]>;
export interface ContextEnvironment {
  name: string;
  environment: Environment | null;
  source: "detected" | "manual";
  /** What detection reads in the name, whatever the source. */
  detected: Environment | null;
  /** The access in force when answered; a running timed unlock reads `writable`. */
  access: "read_only" | "writable";
  /** The end of a running timed unlock, in Unix milliseconds; `null` otherwise. */
  writable_until: number | null;
  /**
   * Read-only now, but another CubeLite is saving its settings: saved as soon
   * as it can be, and maybe lost if the app quits before that.
   */
  not_saved_yet?: boolean;
  /**
   * Read-only because the name was, or was labelled by hand as a cluster that
   * starts so, on the cluster it had before: this may be the same one at a new
   * address.
   */
  read_only_kept?: boolean;
}
export interface ClusterSettings {
  /** In the order of the names asked for (none for a change of the preferences). */
  contexts: ContextEnvironment[];
  variants: EnvironmentVariants;
  /** True once, on the first answer after an unreadable settings file was reset. */
  recovered: boolean;
  /** Ask before a context is made writable. */
  confirm_unlock: boolean;
  /** The environments whose contexts start read-only when first seen. */
  read_only_from_start: Environment[];
  /**
   * Only on the answer of "make read-only" when the file could not be saved:
   * why. The context is read-only for this session anyway.
   */
  save_error?: string;
}
/** How long a context is made writable: minutes, or until it is made read-only again. */
export type UnlockFor = 5 | 15 | 60 | "always";
/** A change of the access preferences; a value left out is kept. */
export interface AccessPreferences {
  confirmUnlock?: boolean;
  readOnlyFromStart?: Environment[];
}

/** Tauri event emitted after any change of the cluster settings; payload `null`. */
export const CLUSTER_SETTINGS_CHANGED = "cluster-settings-changed";

/** A context and the server the kubeconfig gives it: its label and access are kept for both (#809). */
export type ServerRef = { server: string | null; ca: string | null };
export type ContextServer = { name: string } & ServerRef;

/** The environment of each context; records the names seen for the first time. */
export function clusterSettings(contexts: ContextServer[]): Promise<ClusterSettings> {
  return invoke<ClusterSettings>("cluster_settings", { contexts });
}

/** Answers the settings of that one context and the variants. */
export function setClusterEnvironment(
  context: string,
  on: ServerRef,
  setting: EnvironmentSetting,
): Promise<ClusterSettings> {
  return invoke<ClusterSettings>("set_cluster_environment", { context, ...on, setting });
}

/** Saves the variants (validated by the backend); rejects with the reason as text. */
export function setEnvironmentVariants(variants: EnvironmentVariants): Promise<EnvironmentVariants> {
  return invoke<EnvironmentVariants>("set_environment_variants", { variants });
}

/** Writable for 5, 15 or 60 minutes (in memory), or always (saved); answers that context. */
export function makeClusterWritable(
  context: string,
  on: ServerRef,
  duration: UnlockFor,
): Promise<ClusterSettings> {
  return invoke<ClusterSettings>("make_cluster_writable", { context, ...on, duration });
}

/** Read-only (saved), ending a timed unlock; answers that context. */
export function makeClusterReadOnly(context: string, on: ServerRef): Promise<ClusterSettings> {
  return invoke<ClusterSettings>("make_cluster_read_only", { context, ...on });
}

/** Saves the access preferences; answers the settings with no contexts. */
export function setClusterAccessPreferences(p: AccessPreferences): Promise<ClusterSettings> {
  const args: Record<string, unknown> = {};
  if (p.confirmUnlock !== undefined) args.confirmUnlock = p.confirmUnlock;
  if (p.readOnlyFromStart !== undefined) args.readOnlyFromStart = p.readOnlyFromStart;
  return invoke<ClusterSettings>("set_cluster_access_preferences", args);
}

/** Result of starting a port-forward session. */
export interface ForwardStartResult {
  id: string;
  /** The actually-bound local port (relevant when 0 = auto was requested). */
  localPort: number;
}

export function startPortForward(
  kubeconfigPath: string,
  namespace: string,
  pod: string,
  localPort: number,
  remotePort: number,
  context?: string,
): Promise<ForwardStartResult> {
  return invoke<ForwardStartResult>("start_port_forward", {
    kubeconfigPath,
    context: context ?? null,
    namespace,
    pod,
    localPort,
    remotePort,
  });
}

export function stopPortForward(id: string): Promise<void> {
  return invoke("stop_port_forward", { id });
}

// ── Elasticsearch / Kibana (#483, #500) ──────────────────────────────────

export type EsTarget =
  | { kind: "in-cluster"; namespace: string; service: string; port: number; https: boolean }
  | { kind: "external"; url: string };

export type FieldPreset = "ecs" | "fluent-bit";

/** A context's endpoint; secrets are never part of it (OS keychain). */
export type EsEndpoint = {
  target: EsTarget;
  indexPattern: string;
  preset: FieldPreset;
  kibanaUrl: string | null;
  /** In-cluster Kibana opened through a port-forward when there is no URL (#505). */
  kibanaService?: KibanaService | null;
  skipTlsVerify: boolean;
  /** Narrows a deployment shared by many clusters to this context's (#528). */
  clusterFilter?: ClusterFilter | null;
  /** Resolved from the default endpoint shared by every context (#528): the backend uses the default's credentials. */
  shared?: boolean;
};

/**
 * A `field: value` term added to every history query (#528); an empty field
 * means `orchestrator.cluster.name` with the ECS preset.
 */
export type ClusterFilter = { field: string; value: string };

/** A web UI service in the cluster picked from Detect (Kibana #505, Grafana #525). */
export type ServiceRef = { namespace: string; service: string; port: number; https: boolean };

export type KibanaService = ServiceRef;

export type EsAuth =
  | { method: "none" }
  | { method: "basic"; username: string; password: string }
  | { method: "api-key"; key: string }
  | { method: "bearer"; token: string }
  /** ECK's `elastic` user, read from the cluster at each connection (never stored). */
  | { method: "eck-user" };

export type EsAuthMethod = EsAuth["method"];

export type HistoryQuery = {
  namespace: string;
  /** One pod; "" (with no `workload`) for the whole namespace. */
  pod: string;
  /** A workload's pods instead of `pod` (#529), matched by a regexp in the core. */
  workload?: Workload | null;
  container: string | null;
  /** RFC 3339 or date math (`now-1h`). */
  from: string;
  to: string;
  text: string | null;
  /** The previous page's `next`, passed back untouched; null for the first page. */
  searchAfter: HistoryCursor | null;
  size: number | null;
};

/**
 * Opaque paging cursor from the backend (#531): the last hit's sort values
 * and, on servers with point-in-time support, the PIT id. Never inspected
 * here; pass it back as `searchAfter`, or to `elasticCloseCursor`.
 */
export type HistoryCursor = object;

export type HistoryLine = {
  time: string | null;
  level: LogLevel;
  message: string;
  container: string | null;
  /** Pod the line came from, when the document names it (#529). */
  pod?: string | null;
  /** Stored `_source`, compact JSON. */
  document: string;
  /** `_index` and `_id` of the hit (drop lines repeated between pages). */
  docIndex?: string | null;
  docId?: string | null;
};

export type HistoryPage = {
  lines: HistoryLine[];
  total: number | null;
  totalIsLowerBound: boolean;
  /** Cursor of the next (older) page; null at the end. */
  next: HistoryCursor | null;
};

export type EsInfo = { version: string; clusterName: string; health: string | null; indices: number | null };

export type DetectedService = {
  kind: "elasticsearch" | "kibana";
  namespace: string;
  name: string;
  port: number;
  https: boolean;
};

export function elasticDetect(kubeconfigPath: string, context: string): Promise<DetectedService[]> {
  return invoke<DetectedService[]>("elastic_detect", { kubeconfigPath, context });
}

/** `auth` tests credentials before saving; omit it to use the stored ones. */
export function elasticTest(
  kubeconfigPath: string,
  context: string,
  endpoint: EsEndpoint,
  auth?: EsAuth,
): Promise<EsInfo> {
  return invoke<EsInfo>("elastic_test", { kubeconfigPath, context, endpoint, auth: auth ?? null });
}

export function elasticSearch(
  kubeconfigPath: string,
  context: string,
  endpoint: EsEndpoint,
  query: HistoryQuery,
): Promise<HistoryPage> {
  return invoke<HistoryPage>("elastic_search", { kubeconfigPath, context, endpoint, query });
}

/** Releases the point in time behind a cursor whose search was replaced or closed (best effort). */
export function elasticCloseCursor(
  kubeconfigPath: string,
  context: string,
  endpoint: EsEndpoint,
  cursor: HistoryCursor,
): Promise<void> {
  return invoke("elastic_close_cursor", { kubeconfigPath, context, endpoint, cursor });
}

/**
 * Stores `auth` in the OS keychain, bound to `endpoint`'s origin and TLS
 * setting and, for a service in the cluster, to the cluster `context` means now.
 */
export function elasticSaveAuth(
  kubeconfigPath: string,
  context: string,
  endpoint: EsEndpoint,
  auth: EsAuth,
): Promise<void> {
  return invoke("elastic_save_auth", { kubeconfigPath, context, endpoint, auth });
}

/** What the keychain has for an endpoint, without the secret. */
export interface StoredAuth<M extends string> {
  method: M;
  /** Why it cannot be used here, and what to do. */
  problem: string | null;
  /** What is stored belongs to another endpoint: `method` is "none", and saving "none" removes it. */
  otherEndpoint: boolean;
}

/**
 * Stored method for this endpoint; `none` when the stored credentials belong
 * to another one, which `otherEndpoint` says. `problem` is a text for the user when they cannot be used on
 * the cluster `context` means now.
 */
export function elasticAuthMethod(
  kubeconfigPath: string,
  context: string,
  endpoint: EsEndpoint,
): Promise<StoredAuth<EsAuthMethod>> {
  return invoke("elastic_auth_method", { kubeconfigPath, context, endpoint });
}

/** Stores ECK's `elastic` user for this in-cluster endpoint; returns the stored method. */
export function elasticUseEckCredentials(
  kubeconfigPath: string,
  context: string,
  expected: ExpectedCluster | null,
  endpoint: EsEndpoint,
): Promise<EsAuthMethod> {
  return invokeOn<EsAuthMethod>("elastic_use_eck_credentials", { kubeconfigPath, context, expected, endpoint });
}

/**
 * Local port of a port-forward to an in-cluster Kibana (#505). The backend
 * keeps one per (kubeconfig, context, service), reused while its pod is
 * ready, and closes it when the context's endpoint changes.
 */
export function kibanaPortForward(kubeconfigPath: string, context: string, service: KibanaService): Promise<number> {
  return invoke<number>("kibana_port_forward", { kubeconfigPath, context, service });
}

export function elasticDisconnect(context: string): Promise<void> {
  return invoke("elastic_disconnect", { context });
}

export function kibanaDiscoverUrl(args: {
  kibanaUrl: string;
  preset: FieldPreset;
  namespace: string;
  pod: string;
  container: string | null;
  from: string;
  to: string;
  /** The context's cluster in a shared deployment (#528). */
  clusterFilter?: ClusterFilter | null;
}): Promise<string> {
  return invoke<string>("kibana_discover_url", args);
}

/** Opens Kibana Discover for a pod in the default browser (URL built and checked in Rust). */
export function openKibanaDiscover(args: {
  kibanaUrl: string;
  preset: FieldPreset;
  namespace: string;
  pod: string;
  container: string | null;
  from: string;
  to: string;
  /** The context's cluster in a shared deployment (#528). */
  clusterFilter?: ClusterFilter | null;
}): Promise<void> {
  return invoke("open_kibana_discover", args);
}

/**
 * Opens Kibana Discover for a workload's pods, or the whole namespace
 * without one (#526, #529): the same filter as the history.
 */
export function openKibanaWorkload(args: {
  kibanaUrl: string;
  preset: FieldPreset;
  namespace: string;
  workload: Workload | null;
  from: string;
  to: string;
  /** The context's cluster in a shared deployment (#528). */
  clusterFilter?: ClusterFilter | null;
}): Promise<void> {
  return invoke("open_kibana_workload", args);
}

/** Opens Kibana Discover without a filter (#526). */
export function openKibanaHome(kibanaUrl: string): Promise<void> {
  return invoke("open_kibana_home", { kibanaUrl });
}

// ── Prometheus / Grafana (#484, #509) ────────────────────────────────────

/** Where an integration's API lives (same shape for every integration). */
export type IntegrationTarget = EsTarget;

/** A context's Prometheus endpoint; secrets are never part of it (OS keychain). */
export type PromEndpoint = {
  target: IntegrationTarget;
  /** Value of the `cluster` label added to every query (shared workspaces). */
  cluster: string | null;
  grafanaUrl: string | null;
  /** Grafana datasource UID or name; null uses Grafana's default. */
  grafanaDatasource: string | null;
  /** In-cluster Grafana opened through a port-forward when there is no URL (#525). */
  grafanaService?: GrafanaService | null;
  skipTlsVerify: boolean;
  /** Resolved from the default endpoint shared by every context (#528): the backend uses the default's credentials. */
  shared?: boolean;
};

export type GrafanaService = ServiceRef;

export type PromAuth =
  | { method: "none" }
  | { method: "basic"; username: string; password: string }
  | { method: "bearer"; token: string }
  /** Azure Monitor: token from the Azure CLI at connect time (never stored). */
  | { method: "azure-cli" };

export type PromAuthMethod = PromAuth["method"];

export type MetricsRange = "1h" | "6h" | "24h" | "7d";

export type Workload =
  | { kind: "pod"; name: string }
  | { kind: "deployment"; name: string }
  | { kind: "stateful-set"; name: string }
  | { kind: "daemon-set"; name: string }
  | { kind: "job"; name: string };

export type Chart =
  | "cpu"
  | "cpu-request"
  | "cpu-limit"
  | "memory"
  | "memory-request"
  | "memory-limit"
  | "restarts"
  /** Restarts over the whole range, computed by Prometheus (one point). */
  | "restarts-total"
  | "network-rx"
  | "network-tx";

export type MetricsRequest = {
  namespace: string;
  workload: Workload;
  range: MetricsRange;
  perContainer: boolean;
};

/** `[unix seconds, value | null]` (null: NaN/Inf, the line breaks). */
export type Point = [number, number | null];

export type Series = { label: string; points: Point[] };

export type ChartData = { chart: Chart; query: string; series: Series[]; error: string | null };

export type MetricsResult = { start: number; end: number; step: number; charts: ChartData[] };

/** Last hour per `namespace/pod`. */
export type Sparklines = { cpu: Record<string, Point[]>; memory: Record<string, Point[]> };

export type PromInfo = {
  version: string;
  cadvisor: boolean;
  kubeStateMetrics: boolean;
  clusters: string[];
};

export type DetectedPrometheus = {
  kind: "prometheus" | "grafana";
  namespace: string;
  name: string;
  port: number;
  https: boolean;
};

export function prometheusDetect(kubeconfigPath: string, context: string): Promise<DetectedPrometheus[]> {
  return invoke<DetectedPrometheus[]>("prometheus_detect", { kubeconfigPath, context });
}

/**
 * The services the integrations would use, found when a context connects
 * (#527): the best guesses, whether Enable may skip the review (exactly one
 * operator-managed service), and every candidate best first.
 */
export type DetectedIntegrations = {
  elasticsearch: DetectedService | null;
  kibana: DetectedService | null;
  prometheus: DetectedPrometheus | null;
  grafana: DetectedPrometheus | null;
  elasticsearchOneClick: boolean;
  prometheusOneClick: boolean;
  elasticServices: DetectedService[];
  prometheusServices: DetectedPrometheus[];
};

/**
 * One listing of the services across namespaces, classified (#527). Only
 * the Kubernetes API is contacted; nothing is found when listing is forbidden.
 */
export function integrationsDetect(kubeconfigPath: string, context: string): Promise<DetectedIntegrations> {
  return invoke<DetectedIntegrations>("integrations_detect", { kubeconfigPath, context });
}

/** `auth` tests credentials before saving them; omitted uses the stored ones. */
export function prometheusTest(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  auth?: PromAuth,
): Promise<PromInfo> {
  return invoke<PromInfo>("prometheus_test", { kubeconfigPath, context, endpoint, auth: auth ?? null });
}

export function prometheusMetrics(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  request: MetricsRequest,
): Promise<MetricsResult> {
  return invoke<MetricsResult>("prometheus_metrics", { kubeconfigPath, context, endpoint, request });
}

export function prometheusSparklines(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  namespaces: NamespaceSelection,
): Promise<Sparklines> {
  return invoke<Sparklines>("prometheus_sparklines", { kubeconfigPath, context, endpoint, namespaces });
}

/** Saves credentials in the OS keychain, bound to the endpoint (`none` deletes them). */
export function prometheusSaveAuth(context: string, endpoint: PromEndpoint, auth: PromAuth): Promise<void> {
  return invoke("prometheus_save_auth", { context, endpoint, auth });
}

/** The stored method for this endpoint (never the secret). */
export function prometheusAuthMethod(context: string, endpoint: PromEndpoint): Promise<StoredAuth<PromAuthMethod>> {
  return invoke("prometheus_auth_method", { context, endpoint });
}

export function prometheusDisconnect(context: string): Promise<void> {
  return invoke("prometheus_disconnect", { context });
}

/**
 * Local port of a port-forward to an in-cluster Grafana (#525). The backend
 * keeps one per (kubeconfig, context, service), reused while its pod is
 * ready, and closes it when the context's Prometheus is disconnected.
 */
export function grafanaPortForward(kubeconfigPath: string, context: string, service: GrafanaService): Promise<number> {
  return invoke<number>("grafana_port_forward", { kubeconfigPath, context, service });
}

/** Opens Grafana Explore with `queries` (built in Rust, http(s) only). */
export function openGrafanaExplore(args: {
  grafanaUrl: string;
  datasource: string | null;
  queries: string[];
  range: MetricsRange;
}): Promise<void> {
  return invoke("open_grafana_explore", args);
}

/** Opens Grafana Explore with a workload's CPU query (built in Rust, #526). */
export function openGrafanaWorkload(args: {
  grafanaUrl: string;
  datasource: string | null;
  cluster: string | null;
  namespace: string;
  workload: Workload;
  range: MetricsRange;
}): Promise<void> {
  return invoke("open_grafana_workload", args);
}

/** Opens Grafana's home page (#526). */
export function openGrafanaHome(grafanaUrl: string): Promise<void> {
  return invoke("open_grafana_home", { grafanaUrl });
}

// ── Cluster and node history, alerts (#530) ───────────────────────────────

/** A chart of the Overview's cluster history or of a node's Metrics section. */
export type HostChart =
  | "cpu"
  | "cpu-allocatable"
  | "memory"
  | "memory-allocatable"
  | "pods"
  | "network-rx"
  | "network-tx"
  | "filesystem"
  | "filesystem-capacity";

/** The exporter a chart's data came from (null: no candidate had data). */
export type MetricSource = "node-exporter" | "cadvisor" | "kube-state-metrics" | "kubelet";

export type HostChartData = {
  chart: HostChart;
  source: MetricSource | null;
  query: string;
  series: Series[];
  error: string | null;
};

export type HostMetrics = { start: number; end: number; step: number; charts: HostChartData[] };

export type Alert = {
  name: string;
  severity: string | null;
  namespace: string | null;
  pod: string | null;
  node: string | null;
  /** `summary` annotation, else `description` / `message`. */
  summary: string | null;
  /** Firing since (RFC 3339); null from the `ALERTS` series. */
  activeAt: string | null;
  /** Its `ALERTS` series; Open in Grafana asks for the rule's expression. */
  expr: string;
  labels: Record<string, string>;
};

export type AlertsResult = { alerts: Alert[]; source: "alerts-api" | "alerts-metric" };

/** The Overview's cluster CPU and memory against allocatable. */
export function prometheusClusterUsage(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  range: MetricsRange,
): Promise<HostMetrics> {
  return invoke<HostMetrics>("prometheus_cluster_usage", { kubeconfigPath, context, endpoint, range });
}

/** A node's charts: node-exporter where it scrapes the node, else cAdvisor. */
export function prometheusNodeMetrics(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  node: string,
  range: MetricsRange,
): Promise<HostMetrics> {
  return invoke<HostMetrics>("prometheus_node_metrics", { kubeconfigPath, context, endpoint, node, range });
}

/** The alert's rule expression for Open in Grafana (rules fetched on demand, cached). */
export function prometheusAlertExpr(
  kubeconfigPath: string,
  context: string,
  endpoint: PromEndpoint,
  alert: Alert,
): Promise<string> {
  return invoke<string>("prometheus_alert_expr", { kubeconfigPath, context, endpoint, alert });
}

/** Firing alerts, most severe first. */
export function prometheusAlerts(kubeconfigPath: string, context: string, endpoint: PromEndpoint): Promise<AlertsResult> {
  return invoke<AlertsResult>("prometheus_alerts", { kubeconfigPath, context, endpoint });
}
