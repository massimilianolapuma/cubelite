/**
 * Overview counts (parity v2 §4). Pure, so the counting rules are unit-tested.
 * A `null` list means "not loaded" and yields `null` counts (the UI shows the empty value).
 */
import { deploymentProblem } from "#lib/status.ts";
import type {
  ConfigMapInfo,
  DeploymentInfo,
  HelmReleaseInfo,
  IngressInfo,
  NamespaceInfo,
  PodInfo,
  SecretInfo,
  ServiceInfo,
} from "#lib/tauri.ts";

export type OverviewInput = {
  pods: PodInfo[];
  deployments: DeploymentInfo[];
  namespaces: NamespaceInfo[];
  services: ServiceInfo[] | null;
  secrets: SecretInfo[] | null;
  configmaps: ConfigMapInfo[] | null;
  ingresses: IngressInfo[] | null;
  helm: HelmReleaseInfo[] | null;
  /** Node inventory count, else metrics node count, else null. */
  nodes: number | null;
};

export type OverviewSummary = {
  nodes: number | null;
  pods: { total: number; running: number; pending: number; failed: number };
  deployments: { total: number; healthy: number; degraded: number };
  namespaces: { total: number; active: number };
  services: { total: number; clusterIP: number; nodePort: number; loadBalancer: number } | null;
  secrets: { total: number; opaque: number; tls: number; docker: number } | null;
  configmaps: { total: number } | null;
  ingresses: { total: number; tls: number } | null;
  helm: { total: number; deployed: number; failed: number } | null;
};

function count<T>(items: T[], predicate: (item: T) => boolean): number {
  let n = 0;
  for (const item of items) if (predicate(item)) n++;
  return n;
}

/** Counts for the Overview stat row and resource grid. */
export function summarize(input: OverviewInput): OverviewSummary {
  const { pods, deployments, namespaces, services, secrets, configmaps, ingresses, helm } = input;
  // The deployment list's status (#660): a healthy rollout and one scaled to 0 are healthy.
  const healthy = count(deployments, (d) => !deploymentProblem(d));
  return {
    nodes: input.nodes,
    pods: {
      total: pods.length,
      running: count(pods, (p) => p.phase === "Running"),
      pending: count(pods, (p) => p.phase === "Pending"),
      failed: count(pods, (p) => p.phase === "Failed"),
    },
    deployments: { total: deployments.length, healthy, degraded: deployments.length - healthy },
    namespaces: {
      total: namespaces.length,
      active: count(namespaces, (n) => n.phase === "Active"),
    },
    services: services && {
      total: services.length,
      clusterIP: count(services, (s) => s.service_type === "ClusterIP"),
      nodePort: count(services, (s) => s.service_type === "NodePort"),
      loadBalancer: count(services, (s) => s.service_type === "LoadBalancer"),
    },
    secrets: secrets && {
      total: secrets.length,
      opaque: count(secrets, (s) => s.secret_type === "Opaque"),
      tls: count(secrets, (s) => s.secret_type === "kubernetes.io/tls"),
      docker: count(secrets, (s) => s.secret_type === "kubernetes.io/dockerconfigjson"),
    },
    configmaps: configmaps && { total: configmaps.length },
    ingresses: ingresses && { total: ingresses.length, tls: count(ingresses, (i) => i.tls) },
    helm: helm && {
      total: helm.length,
      deployed: count(helm, (h) => h.status === "deployed"),
      failed: count(helm, (h) => h.status === "failed"),
    },
  };
}

const GIB = 1024 ** 3;

/** `"1.2 / 4.0 cores"` from millicores; null without allocatable. */
export function coresDetail(usedMillis: number, allocatableMillis: number): string | null {
  if (allocatableMillis <= 0) return null;
  return `${(usedMillis / 1000).toFixed(1)} / ${(allocatableMillis / 1000).toFixed(1)} cores`;
}

/** `"3.1 / 16.0 GiB"` from bytes; null without allocatable. */
export function memoryDetail(usedBytes: number, allocatableBytes: number): string | null {
  if (allocatableBytes <= 0) return null;
  return `${(usedBytes / GIB).toFixed(1)} / ${(allocatableBytes / GIB).toFixed(1)} GiB`;
}

/** True when a backend error is an RBAC denial (HTTP 403 / "… is forbidden"). */
export function isForbiddenError(message: string): boolean {
  return /\bforbidden\b|\b403\b/i.test(message);
}

/**
 * The code of the Status that ends kube's text of an answered error,
 * `ApiError: <message>: <reason> (Status { status: …, code: 403, message: "…" … })`.
 * The message is any text and is there twice, so it may quote a Status of its
 * own: the first copy comes before the real one, and in the second the quotes
 * are escaped, which this does not match. So the last match is the real one.
 */
function statusCode(message: string): string | null {
  const own = [...message.matchAll(/\(Status \{ (?:status: [\w()]+, )?code: (\d+), \w+: "/g)].at(-1);
  return own?.[1] ?? null;
}

/**
 * True when the API server answered with a 403: the cluster is there and
 * refused the request (#764). Stricter than `isForbiddenError`, as it tells a
 * reachable cluster from one that is not: the text of a transport failure may
 * hold a host name, and a credential plugin its own server's 403.
 */
export function isRefusal(message: string): boolean {
  // An answer of the API server: its code says which, whatever its text quotes.
  if (/^(?:kubernetes client error: )?ApiError: /.test(message)) {
    const code = statusCode(message);
    if (code !== null) return code === "403";
  } else if (/\b(ServiceError|HyperError|auth error)\b/i.test(message)) {
    return false;
  }
  return isForbiddenError(message);
}
