import { describe, it, expect } from "vitest";
import {
  coresDetail,
  isForbiddenError,
  isRefusal,
  memoryDetail,
  summarize,
  type OverviewInput,
} from "./overview-summary";
import type {
  DeploymentInfo,
  HelmReleaseInfo,
  IngressInfo,
  PodInfo,
  SecretInfo,
  ServiceInfo,
} from "#lib/tauri.ts";

const pod = (phase: string | null): PodInfo => ({
  name: `p-${phase}`,
  namespace: "default",
  phase,
  ready: phase === "Running",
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
});
const deploy = (replicas: number, ready: number): DeploymentInfo => ({
  name: `d-${replicas}-${ready}`,
  namespace: "default",
  replicas,
  ready_replicas: ready,
  images: [],
  selector: {},
  strategy: null,
  conditions: [],
  creation_timestamp: null,
});
const service = (type: string | null): ServiceInfo => ({
  name: `s-${type}`,
  namespace: "default",
  service_type: type,
  cluster_ip: null,
  external_ips: [],
  ports: [],
  creation_timestamp: null,
});
const secret = (type: string | null): SecretInfo => ({
  name: `x-${type}`,
  namespace: "default",
  secret_type: type,
  keys: [],
  helm_release: type === "helm.sh/release.v1",
  resource_version: null,
  creation_timestamp: null,
});
const ingress = (tls: boolean): IngressInfo => ({
  name: `i-${tls}`,
  namespace: "default",
  class: null,
  hosts: [],
  addresses: [],
  tls,
  creation_timestamp: null,
});
const helm = (status: string | null): HelmReleaseInfo => ({
  name: `h-${status}`,
  namespace: "default",
  revision: 1,
  status,
  chart: null,
  app_version: null,
  too_large: false,
  updated: null,
});

const fixture: OverviewInput = {
  pods: [pod("Running"), pod("Running"), pod("Pending"), pod("Failed"), pod("Succeeded")],
  deployments: [deploy(2, 2), deploy(3, 1), deploy(0, 0)],
  namespaces: [
    { name: "default", phase: "Active" },
    { name: "old", phase: "Terminating" },
  ],
  services: [service("ClusterIP"), service("ClusterIP"), service("NodePort"), service("LoadBalancer"), service("ExternalName")],
  secrets: [secret("Opaque"), secret("kubernetes.io/tls"), secret("kubernetes.io/dockerconfigjson"), secret("kubernetes.io/service-account-token")],
  configmaps: [{ name: "c", namespace: "default", keys: [{ key: "k", size: 1, binary: false }], resource_version: "1", creation_timestamp: null }],
  ingresses: [ingress(true), ingress(false)],
  helm: [helm("deployed"), helm("failed"), helm("superseded")],
  nodes: 3,
};

describe("summarize", () => {
  it("counts the shared fixture", () => {
    expect(summarize(fixture)).toEqual({
      nodes: 3,
      pods: { total: 5, running: 2, pending: 1, failed: 1 },
      deployments: { total: 3, healthy: 2, degraded: 1 },
      namespaces: { total: 2, active: 1 },
      services: { total: 5, clusterIP: 2, nodePort: 1, loadBalancer: 1 },
      secrets: { total: 4, opaque: 1, tls: 1, docker: 1 },
      configmaps: { total: 1 },
      ingresses: { total: 2, tls: 1 },
      helm: { total: 3, deployed: 1, failed: 1 },
    });
  });

  it("counts a healthy rollout as healthy and a stalled one as degraded (#660)", () => {
    // A surge: more replicas ready than desired while the old ones still run.
    const surge = { ...deploy(2, 3), total_replicas: 3, updated_replicas: 1, available_replicas: 3 };
    const stalled = {
      ...deploy(2, 2),
      total_replicas: 3,
      updated_replicas: 1,
      available_replicas: 2,
      conditions: [{ condition_type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }],
    };
    expect(summarize({ ...fixture, deployments: [surge] }).deployments).toEqual({ total: 1, healthy: 1, degraded: 0 });
    expect(summarize({ ...fixture, deployments: [stalled] }).deployments).toEqual({ total: 1, healthy: 0, degraded: 1 });
  });

  it("keeps kinds that are not loaded as null", () => {
    const s = summarize({
      ...fixture,
      services: null,
      secrets: null,
      configmaps: null,
      ingresses: null,
      helm: null,
      nodes: null,
    });
    expect(s.services).toBeNull();
    expect(s.secrets).toBeNull();
    expect(s.configmaps).toBeNull();
    expect(s.ingresses).toBeNull();
    expect(s.helm).toBeNull();
    expect(s.nodes).toBeNull();
    expect(s.pods.total).toBe(5);
  });

  it("counts an empty cluster as zeros", () => {
    const s = summarize({ ...fixture, pods: [], deployments: [], namespaces: [], services: [] });
    expect(s.pods).toEqual({ total: 0, running: 0, pending: 0, failed: 0 });
    expect(s.deployments).toEqual({ total: 0, healthy: 0, degraded: 0 });
    expect(s.services?.total).toBe(0);
  });
});

describe("capacity details", () => {
  it("formats cores from millicores and memory in GiB, one decimal", () => {
    expect(coresDetail(1200, 4000)).toBe("1.2 / 4.0 cores");
    expect(memoryDetail(3.5 * 1024 ** 3, 16 * 1024 ** 3)).toBe("3.5 / 16.0 GiB");
  });

  it("is null without allocatable capacity", () => {
    expect(coresDetail(100, 0)).toBeNull();
    expect(memoryDetail(100, 0)).toBeNull();
  });
});

describe("isForbiddenError", () => {
  it("recognises apiserver RBAC denials", () => {
    expect(
      isForbiddenError(
        'kubernetes client error: ApiError: services is forbidden: User "dev" cannot list resource "services" (Forbidden)',
      ),
    ).toBe(true);
    expect(isForbiddenError("request failed: 403")).toBe(true);
  });

  it("ignores other failures", () => {
    expect(isForbiddenError("connection refused")).toBe(false);
    expect(isForbiddenError("timeout after 4030ms")).toBe(false);
  });
});

describe("isRefusal: the API server answered 403 (#764)", () => {
  it("is a refusal by the API server", () => {
    expect(
      isRefusal(
        'kubernetes client error: ApiError: pods is forbidden: User "dev" cannot list resource "pods" (Status { status: Some(Failure), code: 403, reason: "Forbidden" })',
      ),
    ).toBe(true);
    expect(isRefusal('pods is forbidden: User "dev" cannot list resource "pods"')).toBe(true);
  });

  // kube prints a Status twice: its message, then the whole of it, quotes escaped.
  const status = (code: number, message: string, reason: string) =>
    `kubernetes client error: ApiError: ${message}: ${reason} (Status { status: Some(Failure), code: ${code}, message: ${JSON.stringify(message)}, metadata: None, reason: "${reason}", details: None })`;

  it.each([
    "admission webhook: auth error: group not mapped",
    "ServiceError: the authorizer answered no",
    "upstream said code: 500",
    'proxy: ApiError: gone (Status { status: Some(Failure), code: 410, message: "gone", metadata: None, reason: "Gone", details: None })',
  ])("a 403 is one whatever its message says: %s", (message) => {
    expect(isRefusal(status(403, message, "Forbidden"))).toBe(true);
  });

  it.each([
    [500, "pods is forbidden: 403"],
    [401, 'proxy: ApiError: no (Status { status: Some(Failure), code: 403, message: "no", metadata: None, reason: "Forbidden", details: None })'],
    [503, "code: 403"],
  ])("a %i is not, whatever its message quotes: %s", (code, message) => {
    expect(isRefusal(status(code, message, "Other"))).toBe(false);
  });

  it("a transport failure that quotes an ApiError is not", () => {
    expect(isRefusal("kubernetes client error: ServiceError: ApiError: forbidden (Status { code: 403, reason: \"\" })")).toBe(false);
  });

  it.each([
    ["a 401", 'ApiError: Unauthorized (Status { code: 401, reason: "Unauthorized" })'],
    ["another status that quotes a 403", 'ApiError: webhook answered 403 Forbidden (Status { code: 500, reason: "InternalError" })'],
    ["a dead host with 403 in its name", "ServiceError: client error (Connect): https://aks-403.example:6443"],
    ["a credential plugin refused by its own server", "auth error: auth exec command 'kubelogin' failed: 403 Forbidden"],
    ["a timeout", "deadline has elapsed"],
  ])("%s is not", (_name, message) => {
    expect(isRefusal(message)).toBe(false);
  });
});
