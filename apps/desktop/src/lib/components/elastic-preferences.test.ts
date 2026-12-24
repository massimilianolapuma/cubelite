import { describe, it, expect, beforeEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  elasticDetect: vi.fn(),
  elasticTest: vi.fn(),
  elasticSaveAuth: vi.fn(async () => {}),
  elasticAuthMethod: vi.fn(async () => ({ method: "none", problem: null, otherEndpoint: false })),
  elasticUseEckCredentials: vi.fn(async () => "eck-user"),
  elasticDisconnect: vi.fn(async () => {}),
}));

import ElasticPreferences from "./ElasticPreferences.svelte";
import { app } from "#lib/stores/app.svelte.ts";
import { elastic } from "#lib/stores/elastic.svelte.ts";
import {
  elasticAuthMethod,
  elasticDetect,
  elasticDisconnect,
  elasticSaveAuth,
  elasticTest,
  elasticUseEckCredentials,
} from "#lib/tauri.ts";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(elasticAuthMethod).mockResolvedValue({ method: "none", problem: null, otherEndpoint: false });
  app.activeCluster = "prod";
  app.kubeconfigPath = "/k";
  elastic.setEndpoint("prod", null);
});

async function chooseInCluster() {
  render(ElasticPreferences);
  await fireEvent.click(screen.getByRole("radio", { name: "In cluster" }));
}

describe("ElasticPreferences (#501)", () => {
  it("services found on the server the context was before a kubeconfig reload are not offered", async () => {
    const found = [{ kind: "elasticsearch" as const, namespace: "logging", name: "of-the-old-one", port: 9200, https: true }];
    vi.mocked(elasticDetect).mockResolvedValueOnce(found);
    await chooseInCluster();
    await fireEvent.click(screen.getByRole("button", { name: "Detect" }));
    await screen.findByRole("button", { name: /Use elasticsearch/ });
    app.repointed(["prod"]);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Use elasticsearch/ })).toBeNull());

    // Nor those a Detect still running finds there.
    let answer!: (services: typeof found) => void;
    vi.mocked(elasticDetect).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await fireEvent.click(screen.getByRole("button", { name: "Detect" }));
    app.repointed(["prod"]);
    answer(found);
    await waitFor(() => expect(screen.getByRole("button", { name: "Detect" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: /Use elasticsearch/ })).toBeNull();
  });

  it("detects services and fills the in-cluster target", async () => {
    vi.mocked(elasticDetect).mockResolvedValueOnce([
      { kind: "elasticsearch", namespace: "logging", name: "quickstart-es-http", port: 9200, https: true },
      { kind: "kibana", namespace: "logging", name: "quickstart-kb-http", port: 5601, https: true },
    ]);
    await chooseInCluster();
    await fireEvent.click(screen.getByRole("button", { name: "Detect" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Use elasticsearch/ }));
    expect(screen.getByLabelText("Namespace")).toHaveValue("logging");
    expect(screen.getByLabelText("Service")).toHaveValue("quickstart-es-http");
    expect(screen.getByLabelText("Port")).toHaveValue(9200);
    expect(elasticDetect).toHaveBeenCalledWith("/k", "prod");

    // The detected Kibana is opened through a port-forward when no URL is set (#505).
    await fireEvent.click(screen.getByRole("button", { name: /Use kibana/ }));
    expect(screen.getByTestId("kibana-service")).toHaveTextContent("logging/quickstart-kb-http:5601");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(elastic.endpointFor("prod")?.kibanaService).toEqual({
        namespace: "logging",
        service: "quickstart-kb-http",
        port: 5601,
        https: true,
      }),
    );
    // Saving closes the context's old forwards.
    await waitFor(() => expect(elasticDisconnect).toHaveBeenCalledWith("prod"));
  });

  it("tests with the typed API key, saves the endpoint and sends the secret only to the keychain", async () => {
    vi.mocked(elasticTest).mockResolvedValueOnce({ version: "8.15.0", clusterName: "logs", health: "green", indices: 4 });
    render(ElasticPreferences);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await fireEvent.input(screen.getByLabelText("Elasticsearch URL"), { target: { value: " https://es.example:9243 " } });
    await fireEvent.change(screen.getByLabelText("Authentication"), { target: { value: "api-key" } });
    await fireEvent.input(screen.getByLabelText("API key"), { target: { value: "s3cret" } });
    await fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    const passed = await screen.findByRole("status");
    expect(passed).toHaveTextContent("Elasticsearch 8.15.0 · logs · health green · 4 matching");
    // A passed test is a circle, not only a colour (Tonal §9.3).
    expect(passed.querySelector("[data-glyph]")).toHaveAttribute("data-glyph", "ok");
    const [, , endpoint, auth] = vi.mocked(elasticTest).mock.calls[0]!;
    expect(endpoint.target).toEqual({ kind: "external", url: "https://es.example:9243" });
    expect(auth).toEqual({ method: "api-key", key: "s3cret" });

    vi.mocked(elasticAuthMethod).mockResolvedValue({ method: "api-key", problem: null, otherEndpoint: false });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(elastic.endpointFor("prod")?.target).toEqual({ kind: "external", url: "https://es.example:9243" }));
    expect(elasticSaveAuth).toHaveBeenCalledWith("/k", "prod", expect.objectContaining({ indexPattern: "logs-*,filebeat-*,logstash-*" }), {
      method: "api-key",
      key: "s3cret",
    });
    const stored = JSON.stringify(window.localStorage);
    expect(stored).not.toContain("s3cret");
    expect(await screen.findByText("saved in the keychain: api-key")).toBeInTheDocument();
  });

  it("shows a failed test as an alert", async () => {
    vi.mocked(elasticTest).mockRejectedValueOnce("Cannot reach Elasticsearch: no ready pod behind logging/es");
    await chooseInCluster();
    await fireEvent.input(screen.getByLabelText("Namespace"), { target: { value: "logging" } });
    await fireEvent.input(screen.getByLabelText("Service"), { target: { value: "es" } });
    await fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    const failed = await screen.findByRole("alert");
    expect(failed).toHaveTextContent("no ready pod");
    // A failed test is a square, not only a colour (Tonal §9.3).
    expect(failed.querySelector("[data-glyph]")).toHaveAttribute("data-glyph", "err");
  });

  it("uses ECK credentials for an in-cluster endpoint", async () => {
    await chooseInCluster();
    await fireEvent.input(screen.getByLabelText("Namespace"), { target: { value: "logging" } });
    await fireEvent.input(screen.getByLabelText("Service"), { target: { value: "quickstart-es-http" } });
    await fireEvent.change(screen.getByLabelText("Authentication"), { target: { value: "eck-user" } });
    await fireEvent.click(screen.getByRole("button", { name: "Use ECK credentials" }));
    await waitFor(() => expect(elasticUseEckCredentials).toHaveBeenCalledWith(expect.anything(), "prod", app.expectedOf("prod"), expect.anything()));
    expect(elastic.endpointFor("prod")).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent("Save to use this endpoint");
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(elastic.endpointFor("prod")?.target).toMatchObject({ kind: "in-cluster", service: "quickstart-es-http" }),
    );
  });

  it("asks for the credentials again when the endpoint changes", async () => {
    elastic.setEndpoint("prod", {
      target: { kind: "external", url: "https://es.example" },
      indexPattern: "logs-*",
      preset: "ecs",
      kibanaUrl: null,
      skipTlsVerify: false,
    });
    vi.mocked(elasticAuthMethod).mockResolvedValue({ method: "basic", problem: null, otherEndpoint: false });
    render(ElasticPreferences);
    expect(await screen.findByText("saved in the keychain: basic")).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Elasticsearch URL"), { target: { value: "https://other.example" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("enter the credentials again");
    expect(elastic.endpointFor("prod")?.target).toEqual({ kind: "external", url: "https://es.example" });
    expect(elasticSaveAuth).not.toHaveBeenCalled();
  });

  it("says why saved credentials cannot be used on this cluster, and saves new ones", async () => {
    const target = { kind: "in-cluster", namespace: "logging", service: "es", port: 9200, https: false } as const;
    elastic.setEndpoint("prod", { target, indexPattern: "logs-*", preset: "ecs", kibanaUrl: null, skipTlsVerify: false });
    vi.mocked(elasticAuthMethod).mockResolvedValue({
      method: "api-key",
      problem: "Enter the Elasticsearch credentials for this cluster",
      otherEndpoint: false,
    });
    render(ElasticPreferences);
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the Elasticsearch credentials for this cluster");
    expect(elasticAuthMethod).toHaveBeenCalledWith("/k", "prod", expect.objectContaining({ target }));
    expect(screen.getByLabelText("Authentication")).toHaveValue("api-key");
    // A test with the stored ones fails for the same reason: said once.
    vi.mocked(elasticTest).mockRejectedValueOnce("Enter the Elasticsearch credentials for this cluster");
    await fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(elasticTest).toHaveBeenCalled());
    expect(await screen.findAllByRole("alert")).toHaveLength(1);

    await fireEvent.input(screen.getByLabelText("API key"), { target: { value: "again" } });
    vi.mocked(elasticAuthMethod).mockResolvedValue({ method: "api-key", problem: null, otherEndpoint: false });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("saved in the keychain: api-key")).toBeInTheDocument();
    expect(elasticSaveAuth).toHaveBeenCalledWith("/k", "prod", expect.objectContaining({ target }), {
      method: "api-key",
      key: "again",
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("refuses credentials inside the URLs", async () => {
    render(ElasticPreferences);
    await fireEvent.click(screen.getByRole("radio", { name: "External" }));
    await fireEvent.input(screen.getByLabelText("Elasticsearch URL"), { target: { value: "https://elastic:pw@es.example" } });
    expect(screen.getByText(/Remove the credentials from the URL/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
  });

  it("does not carry one context's form into another", async () => {
    elastic.setEndpoint("prod", {
      target: { kind: "in-cluster", namespace: "logging", service: "es-http", port: 9200, https: true },
      indexPattern: "logs-*",
      preset: "ecs",
      kibanaUrl: "https://kb.prod",
      skipTlsVerify: false,
    });
    render(ElasticPreferences);
    expect(await screen.findByDisplayValue("es-http")).toBeInTheDocument();
    app.activeCluster = "staging";
    await waitFor(() => expect(screen.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true"));
    await fireEvent.click(screen.getByRole("radio", { name: "In cluster" }));
    expect(screen.getByLabelText("Service")).toHaveValue("");
    expect(screen.getByLabelText("Kibana URL")).toHaveValue("");
  });

  it("turning it off removes the endpoint", async () => {
    elastic.setEndpoint("prod", {
      target: { kind: "external", url: "https://es.example" },
      indexPattern: "logs-*",
      preset: "ecs",
      kibanaUrl: null,
      skipTlsVerify: false,
    });
    render(ElasticPreferences);
    expect(await screen.findByText("current: https://es.example")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("radio", { name: "Off" }));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(elastic.endpointFor("prod")).toBeNull());
    expect(elasticSaveAuth).toHaveBeenCalledWith("/k", "prod", expect.objectContaining({ indexPattern: "logs-*" }), { method: "none" });
  });
});
