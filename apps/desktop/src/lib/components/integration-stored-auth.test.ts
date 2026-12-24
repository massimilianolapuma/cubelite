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
import { elasticAuthMethod, elasticSaveAuth, elasticTest, prometheusAuthMethod, prometheusSaveAuth, prometheusTest } from "#lib/tauri.ts";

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
      vi.mocked(elasticAuthMethod).mockImplementation(async () => ({ method: await method, problem: null, otherEndpoint: false })),
    asked: vi.mocked(elasticAuthMethod),
    testing: vi.mocked(elasticTest),
    saving: vi.mocked(elasticSaveAuth),
    sent: () => vi.mocked(elasticSaveAuth).mock.calls.map((c) => c[3]),
  },
  {
    name: "Prometheus",
    component: PrometheusPreferences,
    url: "Prometheus URL",
    setUp: () =>
      prometheus.setEndpoint("prod", { target, cluster: null, grafanaUrl: null, grafanaDatasource: null, skipTlsVerify: false }),
    savedUrl: () => (prometheus.endpointFor("prod")?.target as { url?: string } | undefined)?.url,
    stored: (method: Promise<"bearer" | "none">) =>
      vi.mocked(prometheusAuthMethod).mockImplementation(async () => ({ method: await method, problem: null, otherEndpoint: false })),
    asked: vi.mocked(prometheusAuthMethod),
    testing: vi.mocked(prometheusTest),
    saving: vi.mocked(prometheusSaveAuth),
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

  it("are read once after a save, which does not wait for them", async () => {
    form.stored(Promise.resolve("bearer"));
    render(form.component);
    await waitFor(() => expect(select()).toHaveValue("bearer"));
    const slow = answer();
    form.stored(slow.pending);
    form.asked.mockClear();
    await setUrl(form.url, "https://one.example/path");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://one.example/path"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(form.asked).toHaveBeenCalledTimes(1);
    expect(app.unsavedEdits()).toEqual([]);

    // Typed before the answer: unsaved, and still so after it.
    await setUrl(form.url, "https://one.example/other");
    expect(app.unsavedEdits()).not.toEqual([]);
    slow.give("bearer");
    await waitFor(() => expect(select()).toHaveValue("bearer"));
    expect(app.unsavedEdits()).not.toEqual([]);
    expect(screen.getByLabelText(form.url)).toHaveValue("https://one.example/other");
  });

  it("do not cost what is typed while they are being saved", async () => {
    form.stored(Promise.resolve("none"));
    render(form.component);
    await waitFor(() => expect(select()).toHaveValue("none"));
    await fireEvent.change(select(), { target: { value: "bearer" } });
    const token = () => screen.getByLabelText("Bearer token");
    await fireEvent.input(token(), { target: { value: "first" } });
    let done!: () => void;
    form.saving.mockImplementationOnce(() => new Promise<void>((resolve) => (done = resolve)));
    form.stored(Promise.resolve("bearer"));
    await click("Save");
    await setUrl(form.url, "https://one.example/other");
    done();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(screen.getByLabelText(form.url)).toHaveValue("https://one.example/other");
    expect(app.unsavedEdits()).not.toEqual([]);
    // What was saved is no longer in the form.
    expect(token()).toHaveValue("");
    await setUrl(form.url, "https://one.example");
    expect(app.unsavedEdits()).toEqual([]);
  });

  it("stay typed when they are refused", async () => {
    form.stored(Promise.resolve("none"));
    render(form.component);
    await waitFor(() => expect(select()).toHaveValue("none"));
    await fireEvent.change(select(), { target: { value: "bearer" } });
    await fireEvent.input(screen.getByLabelText("Bearer token"), { target: { value: "typed" } });
    form.saving.mockRejectedValueOnce("The credentials were not saved");
    await click("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent("were not saved");
    expect(screen.getByLabelText("Bearer token")).toHaveValue("typed");
    expect(app.unsavedEdits()).not.toEqual([]);
  });

  const OTHER = { method: "none", problem: "They belong to another endpoint", otherEndpoint: true } as const;

  it("of another endpoint are removed by a first save with No authentication", async () => {
    elastic.setEndpoint("prod", null);
    prometheus.setEndpoint("prod", null);
    form.asked.mockResolvedValue(OTHER);
    render(form.component);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await setUrl(form.url, "https://two.example");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://two.example"));
    expect(form.sent()).toEqual([{ method: "none" }]);
  });

  it("of another endpoint are said, and removed by a save with No authentication", async () => {
    form.asked.mockResolvedValue(OTHER);
    render(form.component);
    expect(await screen.findByRole("alert")).toHaveTextContent("another endpoint");
    expect(select()).toHaveValue("none");
    form.stored(Promise.resolve("none"));
    await click("Save");
    await waitFor(() => expect(form.sent()).toEqual([{ method: "none" }]));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("are not removed by a first save when they cannot be read", async () => {
    elastic.setEndpoint("prod", null);
    prometheus.setEndpoint("prod", null);
    form.asked.mockRejectedValue("Keychain error: locked");
    render(form.component);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await setUrl(form.url, "https://two.example");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://two.example"));
    expect(form.sent()).toEqual([]);
  });

  it("are read once after a save that changes nothing else", async () => {
    form.stored(Promise.resolve("bearer"));
    render(form.component);
    await waitFor(() => expect(select()).toHaveValue("bearer"));
    form.asked.mockClear();
    await fireEvent.input(screen.getByLabelText("Bearer token"), { target: { value: "new" } });
    await click("Save");
    await waitFor(() => expect(form.sent()).toEqual([{ method: "bearer", token: "new" }]));
    await waitFor(() => expect(app.unsavedEdits()).toEqual([]));
    await waitFor(() => expect(select()).toHaveValue("bearer"));
    expect(form.asked).toHaveBeenCalledTimes(1);
  });

  it("are removed by a first save also when the context changes meanwhile", async () => {
    elastic.setEndpoint("prod", null);
    prometheus.setEndpoint("prod", null);
    const slow = answer();
    form.asked.mockImplementationOnce(async () => {
      await slow.pending;
      return OTHER;
    });
    render(form.component);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await setUrl(form.url, "https://two.example");
    await click("Save");
    app.activeCluster = "staging";
    await waitFor(() => expect(screen.queryByLabelText(form.url)).not.toBeInTheDocument());
    slow.give("none");
    await waitFor(() => expect(form.savedUrl()).toBe("https://two.example"));
    expect(form.saving.mock.calls.map((call) => call.includes("prod"))).toEqual([true]);
  });

  /** The keychain has credentials of https://two.example; the saved endpoint is another. */
  const ofTwo = () =>
    form.asked.mockImplementation(async (...args) =>
      JSON.stringify(args).includes("two.example") ? { method: "bearer", problem: null, otherEndpoint: false } : OTHER,
    );

  it("of another endpoint stay when its URL is typed back and saved", async () => {
    ofTwo();
    render(form.component);
    expect(await screen.findByRole("alert")).toHaveTextContent("another endpoint");
    await setUrl(form.url, "https://two.example");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://two.example"));
    await waitFor(() => expect(select()).toHaveValue("bearer"));
    expect(form.sent()).toEqual([]);
  });

  it("of another endpoint are removed by a save for a third one", async () => {
    ofTwo();
    render(form.component);
    await screen.findByRole("alert");
    await setUrl(form.url, "https://three.example");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://three.example"));
    expect(form.sent()).toEqual([{ method: "none" }]);
  });

  it("of another endpoint stay when they cannot be read for the new one", async () => {
    form.asked.mockResolvedValueOnce(OTHER).mockRejectedValue("Keychain error: locked");
    render(form.component);
    expect(await screen.findByRole("alert")).toHaveTextContent("another endpoint");
    await setUrl(form.url, "https://three.example");
    await click("Save");
    await waitFor(() => expect(form.savedUrl()).toBe("https://three.example"));
    expect(form.sent()).toEqual([]);
  });

  it("of another endpoint are used by a test with its URL typed back", async () => {
    ofTwo();
    render(form.component);
    await screen.findByRole("alert");
    await setUrl(form.url, "https://two.example");
    await click("Test connection");
    await waitFor(() => expect(form.testing).toHaveBeenCalledTimes(1));
    expect(form.testing.mock.calls[0][3]).toBeUndefined();
  });
});
