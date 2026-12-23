// Preferences with unsaved edits asks before it closes (#747). Following
// "warn, don't block": every way out (Esc, the close button, the backdrop,
// the onboarding link, a view chosen in the palette) names what is not saved
// and lets the user keep editing or discard it. A form with nothing unsaved
// closes as before.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, within, cleanup } from "@testing-library/svelte";

vi.mock("#lib/tauri.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/tauri.ts")>()),
  elasticAuthMethod: vi.fn(async () => ({ method: "none", problem: null, otherEndpoint: false })),
  elasticSaveAuth: vi.fn(async () => {}),
  elasticDisconnect: vi.fn(async () => {}),
  prometheusAuthMethod: vi.fn(async () => ({ method: "none", problem: null, otherEndpoint: false })),
  prometheusSaveAuth: vi.fn(async () => {}),
  prometheusDisconnect: vi.fn(async () => {}),
  kubeconfigSources: vi.fn(async () => ({ spec: "", sources: [], origin: "default" })),
  setEnvironmentVariants: vi.fn(async (v: unknown) => v),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "1.0.0") }));
vi.mock("mode-watcher", () => ({ setMode: vi.fn() }));

import PreferencesModal from "./PreferencesModal.svelte";
import ConnectingOverlay from "./ui/ConnectingOverlay.svelte";
import { handleEscape } from "#lib/escape-key.ts";
import { app } from "#lib/stores/app.svelte.ts";
import { clusters } from "#lib/stores/clusters.svelte.ts";
import { elastic } from "#lib/stores/elastic.svelte.ts";
import { prometheus } from "#lib/stores/prometheus.svelte.ts";
import { profiles } from "#lib/stores/profiles.svelte.ts";
import { installLocalStorageMock } from "#lib/stores/storage-mock.ts";
import { newEndpoint } from "#lib/elastic.ts";
import { setEnvironmentVariants } from "#lib/tauri.ts";

/** Let focus moves and unmounts queued in microtasks and ticks settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  installLocalStorageMock();
  app.activeCluster = "prod";
  app.kubeconfigPath = "/k";
  app.kubeconfigSources = [];
  app.onboardingOpen = false;
  app.preferencesLeave = null;
  app.preferencesOpen = true;
  vi.mocked(setEnvironmentVariants).mockClear();
  clusters.contexts = [
    { name: "prod", cluster_server: "https://prod:6443", namespace: "default", is_active: true },
    { name: "staging", cluster_server: "https://staging:6443", namespace: "default", is_active: false },
  ];
  elastic.setEndpoint("prod", null);
  elastic.setDefault(null);
  prometheus.setEndpoint("prod", null);
  prometheus.setDefault(null);
});

afterEach(() => {
  cleanup();
  app.preferencesOpen = false;
  app.preferencesLeave = null;
});

const prefs = () => screen.getByRole("dialog", { name: "Preferences" });
const confirmation = () => screen.queryByRole("dialog", { name: "Discard unsaved changes?" });
const elasticForm = () => screen.getByTestId("elastic-prefs");

/** Preferences open, with an Elasticsearch URL typed and not saved. */
async function editElasticUrl(url = "https://es.example:9243") {
  render(PreferencesModal);
  await settle();
  const form = within(elasticForm());
  await fireEvent.click(form.getByRole("radio", { name: "External" }));
  const field = form.getByLabelText("Elasticsearch URL");
  await fireEvent.input(field, { target: { value: url } });
  field.focus();
  return field as HTMLInputElement;
}

describe("Preferences with nothing unsaved", () => {
  it("closes from its close button with no question", async () => {
    render(PreferencesModal);
    await settle();
    await fireEvent.click(within(prefs()).getAllByRole("button", { name: "Close" })[0]);
    expect(app.preferencesOpen).toBe(false);
    expect(confirmation()).toBeNull();
  });

  it("closes on Esc with no question", async () => {
    render(PreferencesModal);
    await settle();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(app.preferencesOpen).toBe(false);
  });

  it("an edit typed back to what was loaded is not unsaved", async () => {
    const field = await editElasticUrl("https://es.example:9243");
    await fireEvent.input(field, { target: { value: "" } });
    await fireEvent.click(within(elasticForm()).getByRole("radio", { name: "Off" }));
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(app.preferencesOpen).toBe(false);
  });
});

describe("Preferences with an unsaved Elasticsearch edit", () => {
  it("Esc asks, naming the integration and its context, with Keep editing focused", async () => {
    await editElasticUrl();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    const dialog = confirmation();
    expect(dialog).not.toBeNull();
    const list = within(dialog!).getByRole("list", { name: "Unsaved changes" });
    expect(list).toHaveTextContent("Elasticsearch for prod");
    expect(within(dialog!).getByRole("button", { name: "Keep editing" })).toHaveFocus();
    expect(within(dialog!).getByRole("button", { name: "Discard changes" })).toBeInTheDocument();
  });

  it("Keep editing leaves Preferences open on the form, the text kept and the focus back in it", async () => {
    const field = await editElasticUrl();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Keep editing" }));
    await settle();
    expect(confirmation()).toBeNull();
    expect(app.preferencesOpen).toBe(true);
    expect(field).toHaveValue("https://es.example:9243");
    expect(field).toHaveFocus();
  });

  it("Esc on the question is Keep editing", async () => {
    const field = await editElasticUrl();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(confirmation()).toBeNull();
    expect(app.preferencesOpen).toBe(true);
    expect(field).toHaveValue("https://es.example:9243");
  });

  it("Discard changes closes Preferences", async () => {
    await editElasticUrl();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Discard changes" }));
    expect(app.preferencesOpen).toBe(false);
  });

  it("the close button asks; Keep editing puts the focus in the form", async () => {
    await editElasticUrl();
    const scrolled = vi.fn();
    elasticForm().scrollIntoView = scrolled;
    const close = within(prefs()).getAllByRole("button", { name: "Close" })[0];
    close.focus();
    await fireEvent.click(close);
    await settle();
    expect(app.preferencesOpen).toBe(true);
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Keep editing" }));
    await settle();
    // Back on the form; what had the focus (the close button) is not in it: its first field takes it.
    expect(scrolled).toHaveBeenCalledWith({ block: "start" });
    expect(elasticForm().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(within(elasticForm()).getByLabelText("Elasticsearch URL"));
  });

  it("the backdrop asks", async () => {
    await editElasticUrl();
    const backdrop = document.querySelector<HTMLElement>('[data-modal-depth="0"]');
    await fireEvent.click(backdrop!);
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(confirmation()).not.toBeNull();
  });

  it("the question opens above Preferences", async () => {
    await editElasticUrl();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    const z = (el: Element) => Number((el as HTMLElement).style.zIndex);
    expect(z(confirmation()!)).toBeGreaterThan(z(prefs()));
    expect(prefs().closest("[inert]")).not.toBeNull();
  });

  it("Show first-launch onboarding again asks; Discard closes and opens the onboarding", async () => {
    await editElasticUrl();
    await fireEvent.click(screen.getByRole("button", { name: "Show first-launch onboarding again" }));
    await settle();
    expect(app.onboardingOpen).toBe(false);
    expect(confirmation()).not.toBeNull();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Discard changes" }));
    expect(app.preferencesOpen).toBe(false);
    expect(app.onboardingOpen).toBe(true);
  });

  it("saving clears it: Preferences then closes with no question", async () => {
    await editElasticUrl();
    await fireEvent.click(within(elasticForm()).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(elastic.endpointFor("prod")).not.toBeNull());
    await settle();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(app.preferencesOpen).toBe(false);
  });
});

describe("other forms of Preferences", () => {
  it("an unsaved Prometheus edit is named with its context", async () => {
    render(PreferencesModal);
    await settle();
    const form = within(screen.getByTestId("prometheus-prefs"));
    await fireEvent.click(form.getByRole("radio", { name: "External" }));
    await fireEvent.input(form.getByLabelText("Prometheus URL"), { target: { value: "https://prom.example" } });
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      "Prometheus for prod",
    );
  });

  it("the default endpoint is named for every context", async () => {
    render(PreferencesModal);
    await settle();
    const form = within(elasticForm());
    await fireEvent.click(form.getByRole("radio", { name: "All contexts (default)" }));
    await settle();
    await fireEvent.click(form.getByRole("radio", { name: "External" }));
    await fireEvent.input(form.getByLabelText("Elasticsearch URL"), { target: { value: "https://es.example" } });
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      "Elasticsearch for every context",
    );
  });

  it("a profile name typed and not created is unsaved", async () => {
    render(PreferencesModal);
    await settle();
    await fireEvent.input(screen.getByLabelText("Profile name"), { target: { value: "ops" } });
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      "New profile named ops",
    );
  });

  it("a rename typed and not confirmed is unsaved", async () => {
    expect(profiles.create("Team", "empty")).toBeNull();
    const created = profiles.active.id;
    render(PreferencesModal);
    await settle();
    const name = "Team";
    await fireEvent.click(screen.getByRole("button", { name: `Rename ${name}` }));
    await fireEvent.input(screen.getByLabelText(`New name for ${name}`), { target: { value: "Mine" } });
    await fireEvent.click(within(prefs()).getAllByRole("button", { name: "Close" })[0]);
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      `New name for ${name}`,
    );
    profiles.remove(created);
  });

  it("environment names the app refused are unsaved", async () => {
    render(PreferencesModal);
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Environment names" }));
    const staging = screen.getByRole("textbox", { name: "Staging" });
    staging.focus();
    await fireEvent.input(staging, { target: { value: "stg, prod" } });
    await fireEvent.blur(staging);
    await screen.findByText('"prod" is already in Production');
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      "Environment names for Staging",
    );
  });

  it("several unsaved forms are all named", async () => {
    await editElasticUrl();
    await fireEvent.input(screen.getByLabelText("Profile name"), { target: { value: "ops" } });
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    const items = within(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).getAllByRole(
      "listitem",
    );
    expect(items.map((li) => li.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "New profile named ops",
      "Elasticsearch for prod",
    ]);
  });
});

describe("review fixes", () => {
  it("Keep editing gives the focus back where it was, not to the first unsaved form", async () => {
    render(PreferencesModal);
    await settle();
    await fireEvent.input(screen.getByLabelText("Profile name"), { target: { value: "ops" } });
    const form = within(elasticForm());
    await fireEvent.click(form.getByRole("radio", { name: "External" }));
    const url = form.getByLabelText("Elasticsearch URL");
    await fireEvent.input(url, { target: { value: "https://es.example" } });
    url.focus();
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Keep editing" }));
    await settle();
    expect(url).toHaveFocus();
  });

  /** Environment names open, `text` typed in Staging, the focus still in the field. */
  async function typeStaging(text: string) {
    const view = render(PreferencesModal);
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Environment names" }));
    const staging = screen.getByRole("textbox", { name: "Staging" }) as HTMLInputElement;
    staging.focus();
    await fireEvent.focus(staging);
    await fireEvent.input(staging, { target: { value: text } });
    return { view, staging };
  }

  it("environment names typed and not yet left: a word of another environment asks, naming why", async () => {
    const { staging } = await typeStaging("stg, prod");
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    const item = within(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).getByRole("listitem");
    expect(item).toHaveTextContent("Environment names for Staging");
    expect(item).toHaveTextContent('"prod" is already in Production');
    // The question taking the focus does not save the field: the text waits for the answer.
    expect(setEnvironmentVariants).not.toHaveBeenCalled();
    expect(staging).toHaveValue("stg, prod");
  });

  it("environment names with words that would be left out ask, naming them, and save nothing", async () => {
    const { staging } = await typeStaging("stg, foo-bar");
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    const item = within(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).getByRole("listitem");
    expect(item).toHaveTextContent('Left out "foo-bar": letters and digits only');
    expect(setEnvironmentVariants).not.toHaveBeenCalled();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Keep editing" }));
    await settle();
    expect(staging).toHaveValue("stg, foo-bar");
    expect(staging).toHaveFocus();
  });

  it("clean environment names: Esc in the field does not ask, and the text saves as Preferences closes", async () => {
    vi.mocked(setEnvironmentVariants).mockClear();
    const { view } = await typeStaging("stg, stage2");
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(confirmation()).toBeNull();
    expect(app.preferencesOpen).toBe(false);
    // Preferences leaves the page (the app unmounts it): the field saves as leaving it does.
    view.unmount();
    await vi.waitFor(() => expect(setEnvironmentVariants).toHaveBeenCalled());
    expect(vi.mocked(setEnvironmentVariants).mock.calls.at(-1)?.[0].staging).toEqual(["stg", "stage2"]);
  });

  it("Discard on a switch question gives the focus back where it was once the switch has ended", async () => {
    const switchCluster = vi.spyOn(clusters, "switchCluster").mockImplementation(async (name) => {
      app.connecting = name;
      await settle();
      app.connecting = null;
    });
    render(PreferencesModal);
    render(ConnectingOverlay);
    await settle();
    const form = within(elasticForm());
    await fireEvent.click(form.getByRole("radio", { name: "External" }));
    await fireEvent.input(form.getByLabelText("Elasticsearch URL"), { target: { value: "https://es.example" } });
    const profileName = screen.getByLabelText("Profile name");
    profileName.focus();
    clusters.requestSwitch("staging");
    await settle();
    await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Discard changes" }));
    await vi.waitFor(() => expect(switchCluster).toHaveBeenCalledWith("staging"));
    await settle();
    await settle();
    expect(app.connecting).toBeNull();
    expect(profileName).toHaveFocus();
    switchCluster.mockRestore();
  });

  it("a cluster filter carried by Override is unsaved", async () => {
    elastic.setDefault(newEndpoint({ kind: "external", url: "https://es.default" }));
    render(PreferencesModal);
    await settle();
    const form = within(elasticForm());
    await fireEvent.input(form.getByLabelText("Cluster filter field"), { target: { value: "cluster" } });
    await fireEvent.input(form.getByLabelText("Cluster filter value"), { target: { value: "prod" } });
    await fireEvent.click(form.getByRole("button", { name: "Override" }));
    await settle();
    expect(form.getByLabelText("Cluster filter value")).toHaveValue("prod");
    handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    expect(app.preferencesOpen).toBe(true);
    expect(within(confirmation()!).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent(
      "Elasticsearch for prod",
    );
  });

  describe("a cluster switch with Preferences open", () => {
    it("asks when an integration form is unsaved: Keep editing stays, Discard switches", async () => {
      const switchCluster = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
      const field = await editElasticUrl();
      clusters.requestSwitch("staging");
      await settle();
      const dialog = confirmation()!;
      expect(dialog).toHaveTextContent("switch to staging");
      expect(within(dialog).getByRole("list", { name: "Unsaved changes" })).toHaveTextContent("Elasticsearch for prod");
      await fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
      await settle();
      expect(switchCluster).not.toHaveBeenCalled();
      expect(field).toHaveValue("https://es.example:9243");

      clusters.requestSwitch("staging");
      await settle();
      await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Discard changes" }));
      expect(switchCluster).toHaveBeenCalledWith("staging");
      expect(app.preferencesOpen).toBe(true);
      switchCluster.mockRestore();
    });

    it("an edit the switch keeps (a profile name) does not ask", async () => {
      const switchCluster = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
      render(PreferencesModal);
      await settle();
      await fireEvent.input(screen.getByLabelText("Profile name"), { target: { value: "ops" } });
      clusters.requestSwitch("staging");
      await settle();
      expect(switchCluster).toHaveBeenCalledWith("staging");
      expect(confirmation()).toBeNull();
      switchCluster.mockRestore();
    });

    it("a switch asked while the close question is up replaces it", async () => {
      const switchCluster = vi.spyOn(clusters, "switchCluster").mockResolvedValue();
      await editElasticUrl();
      handleEscape(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      await settle();
      expect(confirmation()).toHaveTextContent("close Preferences");
      clusters.requestSwitch("staging");
      await settle();
      expect(confirmation()).toHaveTextContent("switch to staging");
      await fireEvent.click(within(confirmation()!).getByRole("button", { name: "Discard changes" }));
      expect(switchCluster).toHaveBeenCalledWith("staging");
      expect(app.preferencesOpen).toBe(true);
      switchCluster.mockRestore();
    });
  });
});
