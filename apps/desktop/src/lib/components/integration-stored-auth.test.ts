import { describe, it, expect, beforeEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  elasticTest: vi.fn(async () => ({ version: "8.15.0", clusterName: "logs", health: null, indices: null })),
  elasticSaveAuth: vi.fn(async () => {}),
  elasticAuthMethod: vi.fn(),
  elasticDisconnect: vi.fn(async () => {}),
  prometheusTest: vi.fn(async () => ({ version: "2.54.1", cadvisor: true, kubeStateMetrics: true, clusters: [] })),
  prometheusSaveAuth: vi.fn(async () => {}),
  prometheusAuthMethod: vi.fn(),
  prometheusDisconnect: vi.fn(async () => {}),
}));

import ElasticPreferences from "./ElasticPreferences.svelte";
import PrometheusPreferences from "./PrometheusPreferences.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { elastic } from "#lib/stores/elastic.svelte.ts";
import { prometheus } from "#lib/stores/prometheus.svelte.ts";
import { elasticAuthMethod, elasticSaveAuth, prometheusAuthMethod, prometheusSaveAuth } from "#lib/tauri.ts";

const target = { kind: "external", url: "https://one.example" } as const;

/** The answer of the keychain, given when the test wants. */
function answer() {
  let give!: (method: "bearer" | "none") => void;
  let refuse!: (error: string) => void;
  const pending = new Promise<"bearer" | "none">((resolve, reject) => ([give, refuse] = [resolve, reject]));
  return { pending, give, refuse };
}

const FORMS = [
  {
    name: "Elasticsearch",
    component: ElasticPreferences,
    url: "Elasticsearch URL",
    setUp: () =>
      elastic.setEndpoint("prod", { target, indexPattern: "logs-*", preset: "ecs", kibanaUrl: null, skipTlsVerify: false }),
    savedUrl: () => (elastic.endpointFor("prod")?.target as { url?: string } | undefined)?.url,
    stored: (method: Promise<"bearer" | "none">) =>
      vi.mocked(elasticAuthMethod).mockImplementation(async () => ({ method: await method, problem: null })),
    sent: () => vi.mocked(elasticSaveAuth).mock.calls.map((c) => c[3]),
  },
  {
    name: "Prometheus",
    component: PrometheusPreferences,
    url: "Prometheus URL",
    setUp: () =>
      prometheus.setEndpoint("prod", { target, cluster: null, grafanaUrl: null, grafanaDatasource: null, skipTlsVerify: false }),
    savedUrl: () => (prometheus.endpointFor("prod")?.target as { url?: string } | undefined)?.url,
    stored: (method: Promise<"bearer" | "none">) => vi.mocked(prometheusAuthMethod).mockImplementation(() => method),
    sent: () => vi.mocked(prometheusSaveAuth).mock.calls.map((c) => c[2]),
  },
];

const select = () => screen.getByLabelText("Authentication");
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const setUrl = (label: string, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });

describe.each(FORMS)("the stored credentials in the $name form", (form) => {
  beforeEach(() => {
    vi.clearAllMocks();
    app.activeCluster = "prod";
    app.kubeconfigPath = "/k";
    form.setUp();
  });

  it("are not called absent, nor deleted by a save, when they cannot be read", async () => {
    const { pending, refuse } = answer();
    form.stored(pending);
    render(form.component);
    refuse("Keychain error: locked");
    expect(await screen.findByRole("alert")).toHaveTextContent("Keychain error: locked");
    expect(select()).toHaveDisplayValue("Not known");
    // Another path on the same server keeps the credentials.
    await setUrl(form.url, "https://one.example/path");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://one.example/path"));
    expect(form.sent()).toEqual([]);
  });

  it("are not deleted by a save before they are known", async () => {
    const { pending, give } = answer();
    form.stored(pending);
    render(form.component);
    expect(select()).toHaveDisplayValue("Checking…");
    await setUrl(form.url, "https://one.example/path");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://one.example/path"));
    expect(form.sent()).toEqual([]);
    give("bearer");
    await waitFor(() => expect(select()).toHaveValue("bearer"));
  });

  it("must be entered again for another server also when they are not known", async () => {
    form.stored(answer().pending);
    render(form.component);
    await setUrl(form.url, "https://two.example");
    await click("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("enter the credentials again");
    expect(form.savedUrl()).toBe("https://one.example");
  });

  it("are deleted when No authentication is chosen", async () => {
    const { pending, give } = answer();
    form.stored(pending);
    render(form.component);
    await fireEvent.change(select(), { target: { value: "none" } });
    // A late answer changes neither the choice nor what it does.
    give("bearer");
    expect(await screen.findByText("saved in the keychain: bearer")).toBeInTheDocument();
    expect(select()).toHaveValue("none");
    await click("Save");
    await waitFor(() => expect(form.sent()).toEqual([{ method: "none" }]));
  });

  it("do not replace the result of a test when they are known late", async () => {
    const { pending, refuse } = answer();
    form.stored(pending);
    render(form.component);
    await click("Test connection");
    const passed = await screen.findByRole("status");
    refuse("Keychain error: locked");
    expect(await screen.findByRole("alert")).toHaveTextContent("Keychain error");
    expect(passed).toBeInTheDocument();
  });

  it("are left alone by the first save of an endpoint, with the choice untouched", async () => {
    elastic.setEndpoint("prod", null);
    prometheus.setEndpoint("prod", null);
    form.stored(Promise.resolve("none"));
    render(form.component);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await setUrl(form.url, "https://two.example");
    expect(select()).toHaveValue("none");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://two.example"));
    expect(form.sent()).toEqual([]);
  });

  it("of the context before do not land in the next one's form", async () => {
    const slow = answer();
    form.stored(slow.pending);
    render(form.component);
    app.activeCluster = "staging";
    await waitFor(() => expect(screen.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true"));
    app.activeCluster = "prod";
    const next = answer();
    form.stored(next.pending);
    await waitFor(() => expect(screen.getByRole("radio", { name: "External" })).toHaveAttribute("aria-checked", "true"));
    await waitFor(() => expect(select()).toHaveDisplayValue("Checking…"));
    slow.give("bearer");
    await new Promise((done) => setTimeout(done, 20));
    expect(select()).toHaveDisplayValue("Checking…");
    next.give("none");
    await waitFor(() => expect(select()).toHaveValue("none"));
  });
});
