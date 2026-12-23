import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("#lib/tauri.ts", () => ({
  discoverResourceKinds: vi.fn(),
  listResourceTable: vi.fn(),
}));

import {
  discoverResourceKinds,
  listResourceTable,
  type ResourceKindInfo,
  type ResourceTable,
  type TableRow,
} from "#lib/tauri.ts";
import { dynamic } from "./dynamic.svelte";
import { app } from "./app.svelte";

const discover = vi.mocked(discoverResourceKinds);
const table = vi.mocked(listResourceTable);

function kind(group: string, version: string, plural: string, namespaced = true): ResourceKindInfo {
  return { group, version, kind: plural, plural, namespaced, short_names: [] };
}

function row(name: string, namespace: string | null = "default"): TableRow {
  return { name, namespace, creation_timestamp: null, cells: [] };
}

const tableOf = (...rows: TableRow[]): ResourceTable => ({ columns: [], items: rows, failed: [] });

// The discovery cache lives for the session: every test uses its own context.
let n = 0;
const fresh = () => `ctx-${++n}`;

beforeEach(() => {
  vi.resetAllMocks();
  app.kubeconfigPath = "/k";
  app.activeCluster = fresh();
  app.namespaces = null;
  dynamic.clear();
});

describe("discovery", () => {
  it("caches discovery per context", async () => {
    discover.mockResolvedValueOnce([kind("apps", "v1", "daemonsets")]);
    await dynamic.discover("a");
    await dynamic.discover("a");
    expect(discover).toHaveBeenCalledTimes(1);
    app.activeCluster = "b";
    expect(dynamic.isUnavailable("daemonsets")).toBe(false);
    expect(dynamic.isUnavailable("storageclasses")).toBe(false);
    app.activeCluster = "a";
    expect(dynamic.isUnavailable("daemonsets")).toBe(false);
    expect(dynamic.isUnavailable("storageclasses")).toBe(true);
  });

  it("force refreshes the cache", async () => {
    discover.mockResolvedValue([]);
    await dynamic.discover("c");
    await dynamic.discover("c", true);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("failed discovery greys nothing and uses the registry version", async () => {
    const ctx = fresh();
    discover.mockRejectedValueOnce(new Error("boom"));
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.isUnavailable("hpas")).toBe(false);
    expect(dynamic.refFor("hpas")).toEqual({
      group: "autoscaling",
      version: "v2",
      plural: "horizontalpodautoscalers",
      namespaced: true,
    });
  });

  it("a null discovery answer counts as failed", async () => {
    const ctx = fresh();
    discover.mockResolvedValueOnce(null as unknown as ResourceKindInfo[]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.isUnavailable("roles")).toBe(false);
    discover.mockResolvedValueOnce([]);
    await dynamic.discover(ctx);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(dynamic.isUnavailable("roles")).toBe(true);
  });

  it("picks the discovered version", async () => {
    const ctx = fresh();
    discover.mockResolvedValueOnce([kind("autoscaling", "v1", "horizontalpodautoscalers")]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.refFor("hpas").version).toBe("v1");
  });

  it("matches on group as well as plural", async () => {
    const ctx = fresh();
    discover.mockResolvedValueOnce([kind("example.com", "v1", "roles")]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.isUnavailable("roles")).toBe(true);
  });
});

describe("tables", () => {
  it("loads a cluster-scoped kind without namespace and counts it in any namespace", async () => {
    app.namespaces = ["team-a"];
    table.mockResolvedValueOnce(tableOf(row("fast", null)));
    await dynamic.load("storageclasses");
    expect(table).toHaveBeenCalledWith(
      "/k",
      expect.objectContaining({ plural: "storageclasses", namespaced: false }),
      null,
      app.activeCluster,
    );
    expect(dynamic.count("storageclasses")).toBe(1);
    app.namespaces = ["team-b"];
    expect(dynamic.count("storageclasses")).toBe(1);
  });

  it("counts a namespaced kind only for the namespace it was loaded for", async () => {
    table.mockResolvedValueOnce(tableOf(row("a"), row("b")));
    await dynamic.load("serviceaccounts");
    expect(table).toHaveBeenCalledWith("/k", expect.objectContaining({ plural: "serviceaccounts" }), null, app.activeCluster);
    expect(dynamic.count("serviceaccounts")).toBe(2);
    app.namespaces = ["x"];
    expect(dynamic.count("serviceaccounts")).toBeNull();
    expect(dynamic.count("daemonsets")).toBeNull();
  });

  it("drops a late answer after the namespace changed", async () => {
    let resolve!: (t: ResourceTable) => void;
    table.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const first = dynamic.load("roles");
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(1));
    app.namespaces = ["b"];
    table.mockResolvedValueOnce(tableOf());
    await dynamic.load("roles");
    resolve(tableOf(row("stale")));
    await first;
    expect(dynamic.tables.roles?.items).toEqual([]);
    expect(dynamic.count("roles")).toBe(0);
  });

  it.each([
    ["selection", () => void (app.namespaces = ["b"])],
    ["cluster", () => void (app.activeCluster = fresh())],
  ])("drops an answer after another %s, though no newer load runs", async (_what, change) => {
    let resolve!: (t: ResourceTable) => void;
    table.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const load = dynamic.load("roles");
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(1));
    change();
    resolve(tableOf(row("stale")));
    await load;
    expect(dynamic.tables.roles).toBeUndefined();
    expect(dynamic.loading.roles).toBe(false);
  });

  it("drops a failure the same way", async () => {
    let reject!: (reason: unknown) => void;
    table.mockReturnValueOnce(new Promise((_r, r) => (reject = r)));
    const load = dynamic.load("roles");
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(1));
    app.namespaces = ["b"];
    reject("403 Forbidden");
    await load;
    expect(dynamic.errors.roles).toBeUndefined();
  });

  it("keeps a cluster-scoped kind's answer whatever is selected meanwhile", async () => {
    let resolve!: (t: ResourceTable) => void;
    table.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const load = dynamic.load("storageclasses");
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(1));
    app.namespaces = ["b"];
    resolve(tableOf(row("fast", null)));
    await load;
    expect(dynamic.count("storageclasses")).toBe(1);
  });

  it("asks for several namespaces in one command, and a cluster-scoped kind for the cluster", async () => {
    app.namespaces = ["a", "b"];
    table.mockResolvedValueOnce(tableOf(row("x", "a"), row("y", "b")));
    await dynamic.load("roles");
    expect(table).toHaveBeenCalledTimes(1);
    expect(table).toHaveBeenLastCalledWith("/k", expect.objectContaining({ plural: "roles" }), ["a", "b"], app.activeCluster);
    expect(dynamic.count("roles")).toBe(2);
    expect(dynamic.missing("roles")).toEqual([]);

    table.mockResolvedValueOnce(tableOf(row("fast", null)));
    await dynamic.load("storageclasses");
    expect(table).toHaveBeenLastCalledWith("/k", expect.objectContaining({ plural: "storageclasses" }), null, app.activeCluster);
    expect(dynamic.count("storageclasses")).toBe(1);
  });

  it("some namespaces refused: the rows of the others, and who is missing until they answer", async () => {
    app.namespaces = ["a", "b"];
    const refused = { namespace: "b", message: "refused", forbidden: true };
    table.mockResolvedValueOnce({ ...tableOf(row("x", "a")), failed: [refused] });
    await dynamic.load("roles");
    expect(dynamic.errors.roles).toBeUndefined();
    expect(dynamic.count("roles")).toBe(1);
    expect(dynamic.missing("roles")).toEqual([refused]);

    table.mockResolvedValueOnce(tableOf(row("x", "a"), row("y", "b")));
    await dynamic.load("roles");
    expect(dynamic.missing("roles")).toEqual([]);
  });

  it("every namespace failed: a failed list, though the command resolved", async () => {
    app.namespaces = ["a", "b"];
    const failed = (forbidden: boolean) => ["a", "b"].map((namespace) => ({ namespace, message: `${namespace} failed`, forbidden }));
    table.mockResolvedValueOnce({ ...tableOf(), failed: failed(true) });
    await dynamic.load("roles");
    expect(dynamic.errors.roles).toMatchObject({ message: "a failed", forbidden: true });
    expect(dynamic.tables.roles).toBeUndefined();
    expect(dynamic.missing("roles")).toEqual([]);

    table.mockResolvedValueOnce({ ...tableOf(), failed: failed(false) });
    await dynamic.load("roles");
    expect(dynamic.errors.roles).toMatchObject({ forbidden: false });
  });

  it("a namespace change drops the previous namespace's rows and error at once", async () => {
    table.mockResolvedValueOnce(tableOf(row("a")));
    await dynamic.load("roles");
    app.namespaces = ["b"];
    table.mockReturnValueOnce(new Promise(() => {}));
    void dynamic.load("roles");
    expect(dynamic.tables.roles).toBeUndefined();
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(2));

    table.mockRejectedValueOnce("403 Forbidden");
    app.namespaces = ["c"];
    await dynamic.load("roles");
    expect(dynamic.errors.roles?.message).toContain("Forbidden");
    app.namespaces = ["d"];
    table.mockReturnValueOnce(new Promise(() => {}));
    void dynamic.load("roles");
    expect(dynamic.errors.roles).toBeUndefined();
  });

  it("a reload in the same namespace, or of a cluster-scoped kind, keeps the rows", async () => {
    table.mockResolvedValueOnce(tableOf(row("a")));
    await dynamic.load("roles");
    table.mockReturnValueOnce(new Promise(() => {}));
    void dynamic.load("roles");
    expect(dynamic.tables.roles?.items).toHaveLength(1);

    table.mockResolvedValueOnce(tableOf(row("fast", null)));
    await dynamic.load("storageclasses");
    app.namespaces = ["b"];
    table.mockReturnValueOnce(new Promise(() => {}));
    void dynamic.load("storageclasses");
    expect(dynamic.tables.storageclasses?.items).toHaveLength(1);
  });

  it("drops a late answer after clear (cluster switch)", async () => {
    let resolve!: (t: ResourceTable) => void;
    table.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const first = dynamic.load("roles");
    await vi.waitFor(() => expect(table).toHaveBeenCalledTimes(1));
    dynamic.clear();
    resolve(tableOf(row("old-cluster")));
    await first;
    expect(dynamic.tables.roles).toBeUndefined();
    expect(dynamic.count("roles")).toBeNull();
  });

  it("records the error and skips unavailable kinds", async () => {
    table.mockRejectedValueOnce("403 Forbidden: roles.rbac.authorization.k8s.io is forbidden");
    await dynamic.load("roles");
    expect(dynamic.errors.roles?.message).toContain("Forbidden");
    expect(dynamic.loading.roles).toBe(false);

    const ctx = fresh();
    discover.mockResolvedValueOnce([]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    table.mockClear();
    await dynamic.load("roles");
    expect(table).not.toHaveBeenCalled();
  });

  it("a successful load clears the previous error", async () => {
    table.mockRejectedValueOnce(new Error("boom"));
    await dynamic.load("pdbs");
    table.mockResolvedValueOnce(tableOf());
    await dynamic.load("pdbs");
    expect(dynamic.errors.pdbs).toBeUndefined();
  });

  it("waits for the in-flight discovery before loading", async () => {
    let resolve!: (k: ResourceKindInfo[]) => void;
    discover.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const ctx = app.activeCluster as string;
    const discovering = dynamic.discover(ctx);
    table.mockResolvedValueOnce(tableOf());
    const loading = dynamic.load("hpas");
    resolve([kind("autoscaling", "v1", "horizontalpodautoscalers")]);
    await Promise.all([discovering, loading]);
    expect(table).toHaveBeenCalledWith("/k", expect.objectContaining({ version: "v1" }), null, ctx);
  });

  it("does nothing without a cluster, and never rejects", async () => {
    app.activeCluster = null;
    await dynamic.load("roles");
    expect(table).not.toHaveBeenCalled();
    app.activeCluster = fresh();
    table.mockImplementationOnce(() => {
      throw new Error("No export on the mock");
    });
    await expect(dynamic.load("roles")).resolves.toBeUndefined();
    discover.mockImplementationOnce(() => {
      throw new Error("No export on the mock");
    });
    await expect(dynamic.discover(fresh())).resolves.toBeUndefined();
  });

  it("clear drops tables but keeps discovery", async () => {
    const ctx = app.activeCluster as string;
    discover.mockResolvedValueOnce([kind("rbac.authorization.k8s.io", "v1", "roles")]);
    await dynamic.discover(ctx);
    table.mockResolvedValueOnce(tableOf(row("r")));
    await dynamic.load("roles");
    dynamic.clear();
    expect(dynamic.tables).toEqual({});
    expect(dynamic.count("roles")).toBeNull();
    expect(dynamic.isUnavailable("daemonsets")).toBe(true);
    expect(dynamic.isUnavailable("roles")).toBe(false);
  });
});

describe("custom kinds", () => {
  const sm = { group: "monitoring.coreos.com", version: "v1", kind: "ServiceMonitor", plural: "servicemonitors", namespaced: true, short_names: ["smon"] };
  const pm = { group: "monitoring.coreos.com", version: "v1", kind: "PodMonitor", plural: "podmonitors", namespaced: true, short_names: [] };
  const cert = (group: string) => ({ group, version: "v1", kind: "Certificate", plural: "certificates", namespaced: true, short_names: [] });
  const es = { group: "elasticsearch.k8s.elastic.co", version: "v1", kind: "Elasticsearch", plural: "elasticsearches", namespaced: true, short_names: ["es"] };

  async function discovered(...kinds: ResourceKindInfo[]) {
    const ctx = fresh();
    discover.mockResolvedValueOnce([kind("apps", "v1", "daemonsets"), ...kinds]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
  }

  it("custom groups of the active context, sorted", async () => {
    expect(dynamic.customKnown).toBe(false);
    expect(dynamic.customGroups).toEqual([]);
    await discovered(sm, es, pm);
    expect(dynamic.customKnown).toBe(true);
    expect(dynamic.customGroups.map((g) => [g.group, g.kinds.map((k) => k.kind)])).toEqual([
      ["elasticsearch.k8s.elastic.co", ["Elasticsearch"]],
      ["monitoring.coreos.com", ["PodMonitor", "ServiceMonitor"]],
    ]);
    expect(dynamic.customGroups[1].kinds[1]).toMatchObject({ view: "crd:monitoring.coreos.com/servicemonitors", plural: "servicemonitors", shortNames: ["smon"] });
  });

  it("same kind name in two groups gives two views", async () => {
    await discovered(cert("cert-manager.io"), cert("acme.example.com"));
    const views = dynamic.customGroups.flatMap((g) => g.kinds.map((k) => k.view));
    expect(views).toEqual(["crd:acme.example.com/certificates", "crd:cert-manager.io/certificates"]);
  });

  it("meta of a custom kind comes from discovery, else from the id", async () => {
    await discovered(sm);
    expect(dynamic.meta("crd:monitoring.coreos.com/servicemonitors")).toEqual({
      label: "ServiceMonitor",
      nouns: ["servicemonitor", "servicemonitors"],
      namespaced: true,
      group: "monitoring.coreos.com",
    });
    expect(dynamic.meta("crd:example.com/widgets")).toMatchObject({ label: "widgets", group: "example.com" });
    expect(dynamic.meta("roles")).toMatchObject({ label: "Roles", group: "rbac.authorization.k8s.io", namespaced: true });
  });

  it("a custom kind loads and counts like a ★ kind", async () => {
    await discovered(sm);
    table.mockResolvedValueOnce(tableOf(row("a"), row("b")));
    await dynamic.load("crd:monitoring.coreos.com/servicemonitors");
    expect(table).toHaveBeenCalledWith(
      "/k",
      { group: "monitoring.coreos.com", version: "v1", plural: "servicemonitors", namespaced: true },
      null,
      app.activeCluster,
    );
    expect(dynamic.count("crd:monitoring.coreos.com/servicemonitors")).toBe(2);
  });

  it("an undiscovered custom kind is unavailable once discovery is known", async () => {
    expect(dynamic.isUnavailable("crd:example.com/widgets")).toBe(false);
    await discovered(sm);
    expect(dynamic.isUnavailable("crd:example.com/widgets")).toBe(true);
    await dynamic.load("crd:example.com/widgets");
    expect(table).not.toHaveBeenCalled();
  });
});

describe("custom kinds robustness", () => {
  it("skips kinds whose id would not parse, keeps hyphenated plurals", async () => {
    const ctx = fresh();
    discover.mockResolvedValueOnce([
      { group: "k8s.cni.cncf.io", version: "v1", kind: "NetworkAttachmentDefinition", plural: "network-attachment-definitions", namespaced: true, short_names: ["net-attach-def"] },
      { group: "weird.example.com", version: "v1", kind: "Weird", plural: "Weird_Things", namespaced: true, short_names: [] },
    ]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.customGroups.map((g) => g.group)).toEqual(["k8s.cni.cncf.io"]);
  });

  it("remembers a failed discovery for the active context until it succeeds", async () => {
    const ctx = fresh();
    discover.mockRejectedValueOnce(new Error("boom"));
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.customKnown).toBe(false);
    expect(dynamic.discoveryFailed).toBe(true);
    discover.mockResolvedValueOnce([]);
    await dynamic.discover(ctx, true);
    expect(dynamic.discoveryFailed).toBe(false);
    expect(dynamic.customKnown).toBe(true);
  });
});

describe("custom kinds by vendor", () => {
  it("groups every custom kind under its vendor, kinds by name", async () => {
    const ctx = fresh();
    const k = (group: string, kind: string, plural: string) => ({ group, version: "v1", kind, plural, namespaced: true, short_names: [] });
    discover.mockResolvedValueOnce([
      k("monitoring.coreos.com", "ServiceMonitor", "servicemonitors"),
      k("agent.k8s.elastic.co", "Agent", "agents"),
      k("monitoring.coreos.com", "Alertmanager", "alertmanagers"),
      k("kibana.k8s.elastic.co", "Kibana", "kibanas"),
      k("cert-manager.io", "Certificate", "certificates"),
      k("acme.cert-manager.io", "Certificate", "certificates"),
      k("apps", "Deployment", "deployments"),
    ]);
    await dynamic.discover(ctx);
    app.activeCluster = ctx;
    expect(dynamic.customVendors.map((v) => [v.vendor, v.kinds.map((x) => `${x.kind}@${x.group}`)])).toEqual([
      ["cert-manager.io", ["Certificate@acme.cert-manager.io", "Certificate@cert-manager.io"]],
      ["coreos.com", ["Alertmanager@monitoring.coreos.com", "ServiceMonitor@monitoring.coreos.com"]],
      ["elastic.co", ["Agent@agent.k8s.elastic.co", "Kibana@kibana.k8s.elastic.co"]],
    ]);
    expect(dynamic.customKindCount).toBe(6);
  });
});

describe("a context that a kubeconfig reload made another server", () => {
  it.each(["answers", "fails"])("a discovery of the old one that %s late says nothing of the new one", async (how) => {
    const ctx = fresh();
    app.activeCluster = ctx;
    let resolve!: (kinds: ResourceKindInfo[]) => void;
    let reject!: (e: unknown) => void;
    discover.mockReturnValueOnce(new Promise((res, rej) => ([resolve, reject] = [res, rej])));
    const old = dynamic.discover(ctx);
    app.repointed([ctx]);
    dynamic.forget(ctx);
    if (how === "answers") resolve([kind("old.example.com", "v1", "widgets")]);
    else reject(new Error("gone"));
    await old;
    expect([dynamic.customKnown, dynamic.discoveryFailed]).toEqual([false, false]);
  });
});
