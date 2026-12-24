// Node maintenance (#664): delivery 1 (§3), a cordoned node is recognisable in
// the Nodes list and in its panel, and its taints are listed; delivery 2 (§4),
// cordon and uncordon from the panel; delivery 3 (§5), the drain through its
// review, its progress and its end. The Tauri mock answers list_nodes from
// NODES (tauri-mock.ts): node-1 NotReady, aks-pool1-0 Ready, aks-pool1-1
// cordoned with three taints; set_node_schedulable updates them, the cordon's
// taint a second later, as the node lifecycle controller does. drain_plan
// answers from DRAIN_PLANS (a pod of every group on aks-pool1-0), and
// start_drain runs on timers, worker-pdb holding worker-5d8-qq1 back twice.
import { type Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { FIXTURES, tauriMockScript } from "./tauri-mock";

async function boot(page: Page, overrides: Partial<typeof FIXTURES> = {}) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(tauriMockScript(overrides));
  await page.addInitScript(() => {
    window.localStorage.setItem("cubelite.onboardingSeen", "true");
    window.localStorage.setItem("cubelite.theme", '"dark"');
  });
  await page.goto("/");
  await page.getByRole("complementary").getByText("Nodes", { exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Nodes" })).toBeVisible();
}

/** The row of a node, a button named after it. */
const row = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}\\b`) });

test("a cordoned node reads Ready, SchedulingDisabled in the warn tone, between Ready and NotReady", async ({ page }) => {
  await boot(page);
  const badge = (name: string) => row(page, name).locator("[data-state]");
  await expect(badge("aks-pool1-1")).toHaveText("Ready, SchedulingDisabled");
  await expect(badge("aks-pool1-1")).toHaveAttribute("data-state", "warn");
  await expect(badge("aks-pool1-0")).toHaveText("Ready");
  await expect(badge("aks-pool1-0")).toHaveAttribute("data-state", "ok");
  await expect(badge("node-1")).toHaveAttribute("data-state", "err");

  const chips = page.getByRole("group", { name: "Filter by status" });
  await expect(chips.getByRole("button", { name: /Cordoned/ })).toContainText("1");

  await page.getByRole("button", { name: /^Sort by Status/ }).click();
  const names = await page.locator("[data-testid='list-scroller'] [role='button']").evaluateAll((rows) =>
    rows.map((r) => r.textContent?.trim().split(/\s/)[0] ?? ""),
  );
  const order = names.filter((n) => n === "node-1" || n.startsWith("aks-"));
  expect([order, [...order].reverse()]).toContainEqual(["aks-pool1-0", "aks-pool1-1", "node-1"]);
});

test("the panel of a cordoned node says it takes no new pods and lists its taints", async ({ page }) => {
  await boot(page);
  await row(page, "aks-pool1-1").click();
  const panel = page.getByRole("dialog", { name: "aks-pool1-1" });
  const hero = panel.locator("[data-hero]");
  await expect(hero).toHaveAttribute("data-hero", "warning");
  await expect(hero.getByText("Ready · cordoned", { exact: true })).toBeVisible();
  await expect(hero.getByText("Takes no new pods.", { exact: true })).toBeVisible();
  await expect(hero.locator("[data-glyph='warn']")).toHaveCount(1);

  const taints = panel.getByRole("list", { name: "Taints" }).getByRole("listitem");
  await expect(taints).toHaveText([
    /^node\.kubernetes\.io\/unschedulable\s*NoSchedule$/,
    /^dedicated=gpu\s*NoSchedule$/,
    /^CriticalAddonsOnly\s*PreferNoSchedule$/,
  ]);

  // A node without taints has no Taints section.
  await panel.getByRole("button", { name: "Close" }).click();
  await row(page, "aks-pool1-0").click();
  const plain = page.getByRole("dialog", { name: "aks-pool1-0" });
  await expect(plain.locator("[data-hero]")).toHaveAttribute("data-hero", "none");
  await expect(plain.getByText("Taints", { exact: true })).toHaveCount(0);
});

/** The toast of a write: an alert or a status line at the bottom. */
const toast = (page: Page, text: string | RegExp) => page.getByText(text, { exact: true });

test("cordon then uncordon from the panel: pending, the toast, and the list and the panel follow", async ({ page }) => {
  await boot(page, { nodeWriteMs: 600 });
  await row(page, "aks-pool1-0").click();
  const panel = page.getByRole("dialog", { name: "aks-pool1-0" });
  const footer = panel.locator("footer");
  await expect(footer.getByTestId("read-only-notice")).toHaveCount(0);

  const cordon = footer.getByRole("button", { name: "Cordon" });
  await cordon.click();
  await expect(cordon).toHaveAttribute("aria-busy", "true");
  await expect(toast(page, "aks-pool1-0 cordoned: it takes no new pods.")).toBeVisible();
  const uncordon = footer.getByRole("button", { name: "Uncordon" });
  await expect(uncordon).toBeVisible();
  await expect(uncordon).not.toHaveAttribute("aria-busy");
  await expect(panel.locator("[data-hero]").getByText("Ready · cordoned", { exact: true })).toBeVisible();
  const badge = row(page, "aks-pool1-0").locator("[data-state]");
  await expect(badge).toHaveText("Ready, SchedulingDisabled");
  await expect(badge).toHaveAttribute("data-state", "warn");
  // The controller's taint is not there yet on the first read after the
  // write (the mock adds it a second later); the second read brings it.
  const taints = panel.getByRole("list", { name: "Taints" });
  await expect(taints).toHaveCount(0);
  await expect(taints.getByRole("listitem")).toHaveText([/^node\.kubernetes\.io\/unschedulable\s*NoSchedule$/]);

  await uncordon.click();
  await expect(toast(page, "aks-pool1-0 uncordoned: it takes new pods again.")).toBeVisible();
  await expect(footer.getByRole("button", { name: "Cordon" })).toBeVisible();
  await expect(panel.locator("[data-hero]")).toHaveAttribute("data-hero", "none");
  await expect(badge).toHaveText("Ready");
  await expect(badge).toHaveAttribute("data-state", "ok");
  // The same lag the other way: the taint goes on the second read.
  await expect(taints.getByRole("listitem")).toHaveCount(1);
  await expect(panel.getByText("Taints", { exact: true })).toHaveCount(0);

  const writes = await page.evaluate(() => window.__nodeWrites);
  expect(writes).toEqual([
    expect.objectContaining({ name: "aks-pool1-0", schedulable: false, context: "prod-aks" }),
    expect.objectContaining({ name: "aks-pool1-0", schedulable: true, context: "prod-aks" }),
  ]);
});

test("a refusal of RBAC is the toast's sentence, and the node stays as it was", async ({ page }) => {
  const message = "You are not allowed to change nodes on prod-aks.";
  await boot(page, { nodeWriteError: { kind: "not_allowed", message } });
  await row(page, "aks-pool1-1").click();
  const footer = page.getByRole("dialog", { name: "aks-pool1-1" }).locator("footer");
  await footer.getByRole("button", { name: "Uncordon" }).click();
  await expect(toast(page, message)).toBeVisible();
  await expect(footer.getByRole("button", { name: "Uncordon" })).not.toHaveAttribute("aria-busy");
  await expect(row(page, "aks-pool1-1").locator("[data-state]")).toHaveText("Ready, SchedulingDisabled");
});

test("on a read-only cluster Cordon, Uncordon and Drain… carry the lock reason, under the notice", async ({ page }) => {
  await boot(page, { clusterAccess: { "prod-aks": "read_only" } });
  const reason = "prod-aks is read-only";
  for (const [name, action] of [
    ["aks-pool1-0", "Cordon"],
    ["aks-pool1-1", "Uncordon"],
  ] as const) {
    await row(page, name).click();
    const panel = page.getByRole("dialog", { name });
    await expect(panel.getByTestId("read-only-notice")).toHaveText(/prod-aks is read-only\s*Make writable/);
    const control = panel.locator("footer").getByRole("button", { name: action });
    await expect(control).toHaveAttribute("aria-disabled", "true");
    await expect(control).toHaveAttribute("title", reason);
    await expect(control).toHaveAccessibleDescription(reason);
    // A press does nothing (forced: Playwright will not press an aria-disabled control).
    await control.click({ force: true });
    const drain = panel.locator("footer").getByRole("button", { name: "Drain…" });
    await expect(drain).toHaveAttribute("aria-disabled", "true");
    await expect(drain).toHaveAccessibleDescription(reason);
    await drain.click({ force: true });
    await expect(page.getByRole("dialog", { name: `Drain ${name}` })).toHaveCount(0);
    await panel.getByRole("button", { name: "Close" }).click();
  }
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__nodeWrites ?? [])).toEqual([]);
  await expect(row(page, "aks-pool1-0").locator("[data-state]")).toHaveText("Ready");
});

// ── Drain (§5) ───────────────────────────────────────────────────────────────

/** The node panel; the drain's modal is a dialog too, named after its title. */
const panelOf = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
/** The drain's modal, whatever its step's title. */
const drainModal = (page: Page) => page.locator("[role='dialog'][aria-modal='true']").filter({ has: page.locator("[data-drain-body]") });

async function openDrain(page: Page, name = "aks-pool1-0") {
  await row(page, name).click();
  await panelOf(page, name).locator("footer").getByRole("button", { name: "Drain…" }).click();
  const modal = drainModal(page);
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText(`Drain ${name}`);
  await expect(modal.getByText("What happens", { exact: true })).toBeVisible();
  return modal;
}

test("a drain through the review with the checkbox, the progress with a budget retry, and the drained end", async ({ page }) => {
  await boot(page);
  const modal = await openDrain(page);
  await expect(modal.getByTestId("drain-context")).toHaveText("prod-aks · 12 pods on this node, in 5 namespaces");
  for (const title of [
    "Evicted, and recreated by their controller",
    "Deleted for good: no controller recreates them",
    "Finished, removed",
    "Left in place: DaemonSet pods",
    "Left in place: static pods managed by the kubelet",
  ]) {
    await expect(modal.getByRole("heading", { level: 3, name: new RegExp(`^${title}`) })).toBeVisible();
  }
  // The pod that loses its emptyDir comes first; five rows, then the rest on request.
  const recreated = modal.locator("[data-group='recreated'] li");
  await expect(recreated).toHaveCount(5);
  await expect(recreated.first()).toContainText("web-0");
  await expect(recreated.first()).toContainText("emptyDir: cache");
  await expect(modal.locator("[data-budget='worker-pdb']")).toContainText(
    "evictions of worker-5d8-qq1 will wait until another pod is ready, for up to 10 minutes",
  );
  await expect(modal.locator("[data-budget='api-pdb']")).toContainText("allows 1 disruption now (3 of 3 healthy, max unavailable 1)");
  await expect(modal.getByText(/This node belongs to the AKS node pool pool1/)).toBeVisible();

  const drain = modal.getByRole("button", { name: "Drain", exact: true });
  await expect(drain).toHaveAttribute("aria-disabled", "true");
  await expect(drain).toHaveAccessibleDescription(
    "2 budgets hold pods back (details below) Tick the box above to drain: it names what is lost.",
  );
  await modal.getByRole("checkbox", { name: "I understand that 1 pod is deleted for good and 1 pod loses emptyDir data." }).check();
  await expect(drain).not.toHaveAttribute("aria-disabled");
  await drain.click();

  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Draining aks-pool1-0");
  await expect(modal.getByRole("heading", { level: 2 })).toBeFocused();
  const worker = modal.locator("[data-pod='worker-5d8-qq1'] [data-pod-state]");
  await expect(worker).toHaveText(/waiting: worker-pdb allows 0 \(retry 1, \d+ min left\)$/);
  await expect(worker.locator("[data-glyph='warn']")).toHaveCount(1);
  await expect(worker).toHaveText(/waiting: worker-pdb allows 0 \(retry 2, \d+ min left\)$/);
  await expect(modal.getByTestId("drain-context")).toHaveText(/^prod-aks · cordoned · \d+ of 9 evicted · \d+ s$/);

  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("aks-pool1-0 drained", { timeout: 15_000 });
  await expect(modal.getByTestId("drain-status")).toHaveText(
    "aks-pool1-0 is drained: 9 pods evicted, 3 left in place (DaemonSet and static pods). It stays cordoned.",
  );
  await expect(modal.locator("footer").getByRole("button")).toHaveText(["Uncordon", "Close"]);
  const started = await page.evaluate(() => window.__drains);
  expect(started).toEqual([
    expect.objectContaining({ name: "aks-pool1-0", context: "prod-aks", pods: expect.any(Array) }),
  ]);
  // The cordon is the backend's call: it went through the cordon's own write.
  expect(await page.evaluate(() => window.__nodeWrites)).toEqual([
    expect.objectContaining({ name: "aks-pool1-0", schedulable: false, context: "prod-aks" }),
  ]);
  expect((started?.[0].pods as unknown[]).length).toBe(9);
  // The list follows the cordon.
  await expect(row(page, "aks-pool1-0").locator("[data-state]")).toHaveText("Ready, SchedulingDisabled");

  await modal.locator("footer").getByRole("button", { name: "Close" }).click();
  await expect(drainModal(page)).toHaveCount(0);
  await expect(panelOf(page, "aks-pool1-0").locator("footer").getByRole("button", { name: "Drain…" })).toBeFocused();
});

test("closed mid-drain, it goes on: the panel's line, and a toast at its end", async ({ page }) => {
  await boot(page, { drainStepMs: 300 });
  const modal = await openDrain(page);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Draining aks-pool1-0");
  await modal.locator("footer").getByRole("button", { name: "Close" }).click();
  const line = panelOf(page, "aks-pool1-0").getByTestId("drain-line");
  await expect(line).toHaveText(/Draining: \d+ of 9 evicted/);
  // Neutral while it runs well, warn once the budget holds a pod back.
  await expect(line.locator("[data-glyph='warn']")).toHaveCount(1);
  await expect(line).toContainText("1 held by a budget");
  await expect(toast(page, "aks-pool1-0 drained: 9 pods evicted. It stays cordoned.")).toBeVisible({ timeout: 15_000 });
  // The end was toasted: the line goes, and the toast shows the end.
  await expect(line).toHaveCount(0);
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expect(drainModal(page).getByRole("heading", { level: 2 })).toHaveText("aks-pool1-0 drained");
});

test("Stop: no new eviction, the pods still there and why, then Retry reviews what is left", async ({ page }) => {
  await boot(page, { drainBudgetRefusals: { "worker-5d8-qq1": 50 } });
  const modal = await openDrain(page);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  const worker = modal.locator("[data-pod='worker-5d8-qq1'] [data-pod-state]");
  await expect(worker).toHaveText(/waiting: worker-pdb allows 0/);
  await modal.getByRole("button", { name: "Stop" }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Drain of aks-pool1-0 not finished");
  await expect(modal.getByRole("heading", { level: 2 })).toBeFocused();
  await expect(modal.getByTestId("drain-status")).toHaveText(/\d+ pods? (is|are) still on aks-pool1-0: the drain was stopped\. The node stays cordoned\.$/);
  await expect(modal.getByRole("list", { name: "Still on aks-pool1-0" })).toContainText("held back: worker-pdb allows 0");
  await expect(modal.locator("footer").getByRole("button")).toHaveText(["Retry", "Uncordon", "Close"]);
  expect(await page.evaluate(() => window.__drainStops?.length)).toBe(1);

  await modal.getByRole("button", { name: "Retry" }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Drain aks-pool1-0");
  await expect(modal.getByText(/is cordoned already: it takes no new pods\./)).toBeVisible();
});

/** The cluster's access changed elsewhere: another instance, or the end of a timed unlock. */
const changeAccess = (page: Page, cmd: string, args: Record<string, unknown>) =>
  page.evaluate(
    ([c, a]) =>
      (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> } }).__TAURI_INTERNALS__.invoke(
        c as string,
        a,
      ),
    [cmd, args] as const,
  );

test("the cluster made read-only mid-drain: the drain stops, and the toast, the end and the panel say why", async ({ page }) => {
  await boot(page, { drainBudgetRefusals: { "worker-5d8-qq1": 50 } });
  const modal = await openDrain(page);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  await expect(modal.locator("[data-pod='worker-5d8-qq1'] [data-pod-state]")).toHaveText(/waiting: worker-pdb allows 0/);
  await modal.locator("footer").getByRole("button", { name: "Close" }).click();
  await page.locator("header").first().getByRole("button", { name: /^prod-aks/ }).click();
  await page.getByRole("menuitem", { name: "Make read-only" }).click();
  await expect(
    toast(page, /^Drain of aks-pool1-0 stopped: prod-aks became read-only\. \d of 9 pods evicted(, \d still terminating)?; the node is still cordoned\.$/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expect(drainModal(page).getByRole("heading", { level: 2 })).toHaveText("Drain of aks-pool1-0 not finished");
  await expect(modal.getByTestId("drain-status")).toHaveText(
    /The drain stopped because prod-aks became read-only: \d of 9 pods (is|are) gone(, \d (more )?(is|are) still terminating)?\. aks-pool1-0 is still cordoned\.$/,
  );
  await expect(modal.getByTestId("read-only-notice")).toContainText("prod-aks is read-only");
  await expect(modal.locator("footer").getByRole("button", { name: "Uncordon" })).toHaveAttribute("aria-disabled", "true");
  await expect(modal.getByRole("list", { name: "Still on aks-pool1-0" })).toContainText("held back: worker-pdb allows 0");
});

test("the review warns of an unlock shorter than the drain may take, without blocking it", async ({ page }) => {
  await boot(page);
  await changeAccess(page, "make_cluster_writable", { context: "prod-aks", duration: 5 });
  const modal = await openDrain(page);
  await expect(modal.getByTestId("drain-status")).toContainText("the unlock may end before the drain");
  await expect(modal.getByTestId("drain-unlock")).toHaveText(
    "prod-aks is writable for 5 min more, and a drain can take up to 10 minutes. If it becomes read-only first, the drain stops: the pods not evicted yet stay, and the node stays cordoned.",
  );
  await modal.getByRole("checkbox").check();
  await expect(modal.getByRole("button", { name: "Drain", exact: true })).not.toHaveAttribute("aria-disabled");
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Draining aks-pool1-0");
  await changeAccess(page, "make_cluster_read_only", { context: "prod-aks" });
  await expect(modal.getByTestId("drain-status")).toContainText("The drain stopped because prod-aks became read-only");
});

test("a refused list of the node's pods: no review, the sentence, no drain", async ({ page }) => {
  const message = "You are not allowed to list pods in every namespace on prod-aks, so the drain cannot show what it would evict.";
  await boot(page, { drainPlanError: { kind: "not_allowed", message } });
  await row(page, "aks-pool1-0").click();
  await panelOf(page, "aks-pool1-0").locator("footer").getByRole("button", { name: "Drain…" }).click();
  const modal = drainModal(page);
  await expect(modal.getByTestId("drain-status")).toHaveText(message);
  const drain = modal.getByRole("button", { name: "Drain", exact: true });
  await expect(drain).toHaveAttribute("aria-disabled", "true");
  await expect(drain).toHaveAccessibleDescription(message);
  await drain.click({ force: true });
  expect(await page.evaluate(() => window.__drains ?? [])).toEqual([]);
});

test("a cordon refused inside a drain: nothing evicted, said as the cordon's refusal", async ({ page }) => {
  const message = "You are not allowed to change nodes on prod-aks.";
  await boot(page, { nodeWriteError: { kind: "not_allowed", message } });
  const modal = await openDrain(page);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Drain of aks-pool1-0 not finished");
  await expect(modal.getByTestId("drain-status")).toHaveText(
    "aks-pool1-0 was not cordoned: You are not allowed to change nodes on prod-aks. Nothing was evicted.",
  );
  await expect(modal.locator("footer").getByRole("button")).toHaveText(["Retry", "Close"]);
  // The drain's cordon goes through the same write as Cordon.
  expect(await page.evaluate(() => window.__nodeWrites)).toEqual([
    expect.objectContaining({ name: "aks-pool1-0", schedulable: false, context: "prod-aks" }),
  ]);
  await expect(row(page, "aks-pool1-0").locator("[data-state]")).toHaveText("Ready");
});

test("an eviction refused by a webhook: that pod in the cluster's words, the others go", async ({ page }) => {
  const words = 'admission webhook "deny-evict.policy.example" denied the request: debug-shell is protected';
  await boot(page, { drainRefusals: { "debug-shell": words }, drainBudgetRefusals: {} });
  const modal = await openDrain(page);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("button", { name: "Drain", exact: true }).click();
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Drain of aks-pool1-0 not finished", { timeout: 15_000 });
  await expect(modal.getByTestId("drain-status")).toHaveText(
    "1 pod is still on aks-pool1-0: its eviction was refused. The node stays cordoned.",
  );
  const left = modal.getByRole("list", { name: "Still on aks-pool1-0" });
  await expect(left.getByRole("listitem")).toHaveCount(1);
  await expect(left).toContainText(`refused: ${words}`);
  await expect(left.locator("[data-glyph='err']")).toHaveCount(1);
  await expect(modal.getByRole("list", { name: "Evicted" }).getByRole("listitem")).toHaveCount(8);
  await expect(modal.getByTestId("drain-context")).toContainText("8 of 9 evicted · 1 refused");
});

test("a drain the backend runs when the window loads: its line, its progress, its end", async ({ page }) => {
  const running = {
    node: "aks-pool1-0",
    cordon: { state: "done" as const },
    pods: [
      { namespace: "default", name: "api-7c9f-x2k", state: "gone" as const },
      { namespace: "default", name: "web-0", state: "terminating" as const },
    ],
    arrived: [],
    end: null,
  };
  await boot(page, {
    listedDrains: [{ id: "d9", kubeconfig_path: "/home/test/.kube/config", context: "prod-aks", expected: FIXTURES.contexts[0], node: "aks-pool1-0", progress: running }],
  });
  await row(page, "aks-pool1-0").click();
  const line = panelOf(page, "aks-pool1-0").getByTestId("drain-line");
  await expect(line).toHaveText(/Draining: 1 of 2 evicted/);
  await line.getByRole("button", { name: "Show the drain of aks-pool1-0" }).click();
  const modal = drainModal(page);
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("Draining aks-pool1-0");
  await expect(modal.getByTestId("drain-context")).toHaveText("prod-aks · cordoned · 1 of 2 evicted");
  await page.evaluate((p) => {
    window.__emitTauriEvent?.("drain-progress:d9", { ...p, pods: p.pods.map((pod) => ({ ...pod, state: "gone" })), end: "drained" });
  }, running);
  await expect(modal.getByRole("heading", { level: 2 })).toHaveText("aks-pool1-0 drained");
  await expect(modal.getByTestId("drain-status")).toHaveText("aks-pool1-0 is drained: 2 pods evicted. It stays cordoned.");
});
