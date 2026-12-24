# Several namespaces at once: design (#704)

Status: Approved by the user on 2026-12-22, with one change: the fix for users who cannot list
everything goes first, on its own issue (#764; decision 12, §15). On the other eleven decisions the
proposal stands; the alternatives are kept for the record. Desktop only (the macOS app is not part
of this issue).

Mockup (not committed): a self-contained page with the top bar in each state and the Preferences
entry, dark and light, in the Tonal tokens, shared with the user next to this spec.

## Decisions for the user

Each one: the question, what this spec proposes, the alternative, and why.

1. **What a click on a namespace row does.** Proposal: the row's name shows only that namespace and
   closes the menu, exactly as today; the box at the row's start adds or removes it and keeps the
   menu open (keyboard: Enter shows only this one, Space adds or removes). Alternative: every click
   toggles (a plain checklist), with an "Only" link on the hovered row. Why: switching to one
   namespace is still the most common move, and it stays one click with no new habit to learn; the
   checklist reading costs a second click and an Esc for the commonest case.
2. **Trigger label with several selected.** Proposal: the first name in A to Z order plus a count
   that never truncates, `shop-api +2`; the full list in the tooltip and the accessible name.
   Alternative: a count only ("3 namespaces") or the names joined and truncated. Why: at about 16
   characters (1100 px window) a joined list shows one name and a half; a bare count hides which
   ones. The name plus `+N` tells both what and how many.
3. **An "exclude" mode (all except X, Y).** Proposal: not in this issue. The stored format leaves
   room for it (§10.2). Alternative: a third state per row ("hidden") and a label such as
   `all −5`. Why: the issue's case is "the four namespaces I work on", which checking covers; exclude
   doubles the row states and the label rules, and it can only be served by a cluster-wide list,
   which is exactly what fails for users with namespace-scoped RBAC (§9).
4. **A remembered namespace that no longer exists at restart.** Proposal: it is left out of the
   selection, the user is told once (a toast and a line in the menu for the session), and the
   memory follows. If none is left, the cluster opens on the default and says why. Alternative: keep
   it selected and show it marked "not on this cluster", or drop it silently. Why: "tell, don't
   hide"; a selection that silently shrinks reads as missing data, one that keeps a ghost shows an
   empty list for a name the user did not just choose.
5. **Default of the Preferences switch.** Proposal: off. Alternative: on. Why: the issue says "only
   if the user wants it" and asks that with the switch off the start matches today's. On by
   default would also reopen a cluster on a narrow selection without the user having asked, and an
   incident in a namespace left out would not show on the first screen. One switch turns it on for
   good.
6. **Where the switch lives and what it covers.** Proposal: one global switch in Preferences →
   Navigation, "Remember namespaces"; the selections themselves are kept per cluster. With it on,
   a cluster keeps its selection across a restart and across switching away and back. Alternative:
   a per-cluster switch in the Clusters table of Preferences. Why: one decision about how the app
   behaves, not a setting to manage per context; per-cluster memory already gives each cluster its
   own namespaces.
7. **Backend: per-namespace requests or one cluster-wide request.** Proposal: a chosen set is
   listed and watched one namespace at a time, batched in the backend on one client per command;
   "All namespaces" stays one cluster-wide request as today (§7). Alternative: cluster-wide always,
   filtered, or a hybrid with a threshold. Why: it is the only way that works for namespace-scoped
   RBAC, a refusal stays local to its namespace, and the bytes follow what the user looks at, not
   the size of the cluster.
8. **Users whose RBAC refuses cluster-wide lists.** Proposal: a refusal (HTTP 403) is an answer,
   not "Cluster unreachable"; when "All namespaces" is refused at connect and nothing was chosen,
   the app falls back once to the kubeconfig context's namespace and says so; when the namespace
   list itself is refused, the menu lets the user type names. Alternative: stay on "All
   namespaces" showing "not allowed" in every list and let the user pick. Why: today these users
   cannot use the app at all (§3.3); the context's namespace is what `kubectl` would use.
9. **When a change in the menu applies.** Proposal: when the menu closes (Esc, Enter, a click
   outside, Tab); the trigger shows the pending set while it is open. Alternative: each tick
   reloads at once. Why: ticking four namespaces would otherwise run four loads and restart the
   watches four times; one reload per visit to the menu is what the user means.
10. **The default selection when nothing is remembered.** Proposal: "All namespaces", as today,
    with the context's namespace only as the RBAC fallback of point 8. Alternative: start on the
    kubeconfig context's namespace, as `kubectl` does. Why: the issue asks that the start stay as
    today with the switch off.
11. **Elasticsearch log history with several namespaces.** Proposal: the Logs view's history keeps
    its current rule and asks for one namespace or one workload, as it does with "All namespaces".
    Alternative: a `terms` query over the set (a small core change). Why: it is not a resource list
    and not in the acceptance criteria; it can follow on its own.
12. **Where the RBAC fix goes.** Decided: its own bug issue first, #764, because it is broken today
    independently of multi-select: these users cannot use the app at all. The proposal was
    delivery 4 of this issue (same files, same tests).

## 1. Intent

The namespace chip in the top bar takes one namespace or "All namespaces". Two common ways of
working do not fit:

- a product spread over several namespaces (`shop-api`, `shop-web`, `shop-workers`): today the user
  picks "All" and wades through everything else, or switches back and forth;
- "the four namespaces I work on", without `kube-system`, `kube-public`, the Elastic and monitoring
  namespaces.

And the choice is lost on restart and reset on every cluster switch.

After this change the user checks several namespaces in the chip's menu; every list, count, watch
and grouping shows their union and nothing else; and, if they turn it on, each cluster reopens with
the namespaces it had.

## 2. Goals, non-goals, anti-goals

Goals:
- Check two or more namespaces at once; "All namespaces" stays its own choice and clears the others.
- Every resource list, the sidebar and palette counts, the Overview, namespace grouping (#547), the
  Logs view's live stream, the warnings chip and the Prometheus sparklines follow the set.
- A long namespace list stays fully listed and quick to use: a filter field, the selected ones on
  top, the keyboard alone is enough.
- A refusal in one namespace is shown and does not blank the others.
- Users who may list only some namespaces can use the app, including when they may not list the
  namespaces themselves.
- Optional per-cluster memory across restarts and switches, off by default.

Non-goals:
- An exclude mode (decision 3).
- Elasticsearch history across several namespaces (decision 11).
- Saved, named namespace sets ("shop", "payments") or sets shared between clusters.
- Namespace switching from the ⌘K palette.
- The macOS app.

Anti-goals (failures even if it works):
- A list that shows rows from a namespace that is not selected, or from another cluster, even for
  a moment after a change.
- A namespace that failed to load looking like a namespace with nothing in it.
- A selection that changes on its own without the user being told.
- Making the single-namespace switch slower or different from today's one click.
- Opening dozens of connections without the user being able to see why.

## 3. How the namespace flows today

Traced on `main` at `fe307f1`.

### 3.1 The state

- `app.namespace: string | null` in `apps/desktop/src/lib/stores/app.svelte.ts` (null = all).
  `groupedLists` is `lists.groupByNamespace && namespace === null`. `resetForClusterSwitch()` sets
  it back to null; `ClusterSession` carries it so a cancelled switch (#693) puts it back
  (`clusterSession()`, `restoreClusterSession()`).
- `ui/NamespaceDropdown.svelte`: a bits-ui `DropdownMenu` with a `RadioGroup`. `select(ns)` sets
  `app.namespace`, then `resources.load()` and `resources.startWatching()`. Each row shows a pod
  count from `resources.podCountsByNamespace`, which mixes live counts with the last "all
  namespaces" snapshot (`#allNsPodCounts`). The trigger shows `app.namespace ?? 'all'`; `fit()`
  drops the "Namespace" label before the value truncates (#683). The chip is at most 26 % of the
  top bar (34 % below 44 rem).
- On startup (`routes/+page.svelte`) the active cluster is the kubeconfig's current context and
  the namespace is null. Nothing about namespaces is persisted.
- The kubeconfig context's namespace is read by the core (`ContextInfo.namespace`,
  `crates/cubelite-core/src/types.rs:172`, filled with `"default"` when absent at
  `kubeconfig.rs:442`) but nothing in the desktop app uses it.

### 3.2 Who reads it

| Where | What it does with the namespace |
|---|---|
| `stores/resources.svelte.ts` `load()` | `listPods`, `listEvents` with `ns ?? undefined`; `listNamespaces` always; deployments through `#loadDeployments` |
| `resources` `#loadDeployments` | `list_deployments` needs a namespace, so "All" fans out one command per namespace; some refusing keeps the others' rows silently, all refusing is a failed list |
| `resources` `#loadMetrics` | `listPodMetrics(ns)`, `clusterCapacity` |
| `resources` `loadKind` / `#fetchKind` / `loadOverviewExtras` | services, ingresses, config maps, secrets, Helm, stateful sets, jobs, cron jobs, PVCs with `ns`; nodes cluster-scoped |
| `resources` `startWatching()` | `watchResources(kc, "pod" / "deployment", ns, cluster)` |
| `resources` `mainLoaded`, `listError`, `kindError`, `kindCount`, `podCountsByNamespace` | compare what was loaded with `app.namespace` by `===`, so an answer for another namespace is never shown |
| `stores/dynamic.svelte.ts` `load`, `#dropOtherNamespace`, `count` | Table API (`listResourceTable`) with `ns` for namespaced kinds; same `===` rule |
| `stores/nav-counts.svelte.ts` `countFor` | reads `resources` and `dynamic`: follows the lists |
| `CommandPalette.svelte` | "Go to resource" rows show `countFor`; the palette searches types, not objects |
| `views/*View.svelte` | effects keyed on `[app.namespace, app.activeCluster]` reload their kind |
| `lib/list-state.ts` `scope()`, `ui/ResourceList.svelte`, `views/EventsView.svelte`, `views/GenericKindView.svelte` | "No pods in payments", "You are not allowed to list pods in any namespace", the empty hint |
| `PodTable.svelte`, `DeploymentTable.svelte`, `GenericKindView.svelte` | Namespace column shown when wide or with "All"; `prometheus.loadSparklines(app.namespace)` |
| `ui/ListCard.svelte:148`, `ui/GroupedRows.svelte` | grouping toggle and groups only with "All" |
| `nodes/NodeDrawer.svelte:50` | tile "Pods in payments" |
| `stores/logs.svelte.ts` `scope` getter | a picked workload holds only while the namespace matches |
| `views/LogsView.svelte` | DaemonSets listed with `ns`; StatefulSets and Jobs via `loadKind`; live stream over `resources.pods`; history via `logsHistoryMapping(app.namespace, …)` in `lib/log-scope.ts`, which needs one namespace or a workload; workload labels prefixed with the namespace under "All" |
| `stores/rolloutHistory.svelte.ts`, `deployments/HistorySection.svelte` | key and `#inPlace` include `app.namespace` |
| `stores/prometheus.svelte.ts` `loadSparklines` | core `prometheus::sparkline_queries(Option<&str>)`, one `namespace="x"` matcher or none |
| `shell/TopBar.svelte` | re-fits the chips when the namespace changes |
| `stores/clusters.svelte.ts` | `switchCluster` calls `resetForClusterSwitch`; `#returnTo` restores the session; `retry()` loads and watches |

Not affected: every action works on an object and carries that object's namespace (delete,
restart, scale, YAML apply of an existing object, exec, port-forward, pod logs, resources editor,
rollback). There is no "create in the current namespace". The All Clusters dashboard probe
(`probe_cluster` with `include_summary`) counts pods cluster-wide; the node drain plan lists the
node's pods in every namespace on purpose (#664 §2); Prometheus alerts on the Overview are cluster
health. These stay as they are.

### 3.3 Backend

- Tauri `commands/kubernetes.rs`: `list_pods`, `list_services`, `list_ingresses`,
  `list_configmaps`, `list_secrets`, `list_events`, `list_helm_releases`, `list_pod_metrics`,
  `list_jobs`, `list_cronjobs`, `list_statefulsets`, `list_daemonsets`, `list_pvcs`,
  `list_resource_table` take `namespace: Option<String>`; `list_deployments` takes a `String`;
  `watch_resources` takes `Option<String>`. Each command builds its own client
  (`KubeClient::new`): the kubeconfig files are merged again, a new connection pool opens, and an
  exec credential plugin (kubelogin, aws) runs again on the first request.
- Core `crates/cubelite-core/src/client.rs`: each `list_*` maps `Some(ns)` to `Api::namespaced`
  and `None` to `Api::all`, after `names::check_scope` (DNS-1123 labels only).
  `watcher.rs` `ResourceWatcher::watch_resources(Option<&str>, …)` does the same with kube-rs's
  `watcher` (an initial list, then a watch).
- kube-client 4.2 speaks HTTP/1.1 only (its hyper features are `http1`): every request in flight
  and every open watch holds its own TCP and TLS connection.
- A watch is only a change signal: `watch_resources` emits `resource-updated` / `resource-deleted`
  to the window with no cluster or watch id, and the window answers any of them with a full
  `load()` 300 ms after the last one. The default refresh interval adds a full `load()` every 30 s.
- A user who may not list pods in every namespace, or may not list namespaces, never gets past
  "Cluster unreachable": `load()` sets `this.error = failure(podsR) ?? failure(nsR)`
  (`resources.svelte.ts:233`) and `clusters.retry()` / `switchCluster()` turn any error into
  `connectionState = "unreachable"`. With "All namespaces" the pod list is cluster-wide and 403s;
  and even with one namespace chosen, the refused namespace list fails the load. The menu cannot
  help: with no namespace list it offers only "All". So the issue's "RBAC users must keep working"
  is in fact "must start working".

### 3.4 Settings

- Window preferences: `persisted()` in `stores/settings.svelte.ts`, `localStorage` under the
  `cubelite.` prefix, validated on read. Per-context maps already live there (`identityColors`,
  `integrationDismissals`, `lastSeen`), keyed by context name. `lists.groupByNamespace` uses it too.
- Per-cluster labels and access (#662): `stores/cluster-settings.svelte.ts`, held by the backend
  in `cluster-access.json`, which the write guard reads before every write and watches across
  instances. It is the wrong place for a namespace selection: a view preference, written on every
  change, would go through a backend write and an event to every window, in a file whose job is
  security. The selection goes to `persisted()` (§10.2).

## 4. The selection

### 4.1 Model

`lib/namespace-scope.ts` (new, pure):

```ts
/** null = all namespaces; otherwise 1 or more names, sorted, unique. Never empty. */
export type NamespaceSelection = readonly string[] | null;

normalize(names): NamespaceSelection   // sort, dedupe, drop invalid; [] becomes null
selectionKey(sel): string              // "*" or "a,b,c": the identity of a load
single(sel): string | null             // the one name, or null for all or several
includes(sel, ns): boolean
describe(sel): { short, long, count }  // "shop-api +2" / "shop-api, shop-web and shop-workers"
```

- `app.namespaces: NamespaceSelection` replaces `app.namespace`. `app.namespaceKey` is the derived
  key. Every place in §3.2 that compared `=== app.namespace` compares keys instead.
- The set is never empty: unchecking the last namespace selects "All namespaces".
- `groupedLists` becomes `lists.groupByNamespace && single(app.namespaces) === null`: grouping
  applies whenever more than one namespace is shown, "All" or a set.
- `ClusterSession.namespace` becomes `namespaces`.

### 4.2 Rules

- "All namespaces" and a set are exclusive. Choosing "All" clears the set; checking a namespace
  while "All" is on starts a set of one.
- A change made in the menu belongs to the cluster the menu was opened on; if the active cluster
  changed before it applies, it is dropped.
- New namespaces created while a set is selected are not added to it (they are listed in the menu,
  unchecked).
- A selected namespace deleted during the session stays selected; its row in the menu says "not on
  this cluster" (§5.6). The lists show nothing from it.

## 5. The selector

Same place and shape as today: a scope chip (`surface-container-high`, `rounded-full`,
`h-(--chip-h)`) after the cluster chip. The menu becomes a popover with a filter field and a
multi-select list.

### 5.1 Trigger

```
One           ( Namespace   shop-api                    ▾ )
Several       ( Namespaces  shop-api  +2                ▾ )
All           ( Namespace   all                         ▾ )
Narrow        ( shop-api-backe… +2 ▾ )          label dropped first (#683), then the name cut
Long name     ( Namespaces  payments-processing… +4     ▾ )
```

- Label "Namespace" (`type-body-sm`, `text-subtle`), "Namespaces" when several are selected.
  Dropped first when room is short, kept for the accessible name.
- Value in `type-data`, `text`: the one name, the first name A to Z, or `all`. Truncates.
- `+N` in `type-data-sm`, `text-muted`, in its own span that never shrinks: the count is always
  visible, also at 800 × 600.
- The tooltip lists every selected name.
- Accessible name: "Namespace: shop-api", "Namespaces: shop-api, shop-web and shop-workers",
  "Namespace: all namespaces". Over five names: "Namespaces: 12 selected, shop-api, shop-web,
  shop-workers and 9 more".
- `fit()` keeps its job; the `+N` span is outside the measured value.

### 5.2 Open

Built on bits-ui `Popover` (content `MENU_CONTENT`: `surface-overlay`, `radius-lg`,
`shadow-overlay`) holding a combobox: a filter field (`role="combobox"`) that controls a listbox
(`aria-multiselectable="true"`). bits-ui `Combobox` with `type="multiple"` fits; a hand-built
listbox is the builder's call as long as §12 holds. Width 18 rem minimum, up to the longest name;
height up to what the window leaves (`MENU_SCROLL`), the field and the footer pinned, the list
scrolling between them.

```
( Namespaces  shop-api  +2  ▴ )
┌──────────────────────────────────────────────┐
│ ⌕  Filter namespaces                         │  field
├──────────────────────────────────────────────┤
│ ○  All namespaces                       187  │
│ ──────────────────────────────────────────── │
│ ☑  shop-api                              12  │  selected: on top, as they were at opening
│ ☑  shop-web                               8  │
│ ☑  shop-workers                           5  │
│ ──────────────────────────────────────────── │
│ ☐  default                                0  │
│ ☐  elastic-system                         9  │
│ ☐  kube-public                            0  │
│ ☐  kube-system                           23  │
│ ☐  monitoring                            14  │
│ ☐  payments                              31  │
│    …                                         │
├──────────────────────────────────────────────┤
│ 3 selected · Enter only this · Space add     │  footer, type-micro, text-subtle
└──────────────────────────────────────────────┘
```

- Rows are menu items (`MENU_ITEM`: 36 px, `radius-md`, highlighted `surface-container-high`).
  Name in `type-data`; pod count right-aligned in `type-data-sm`, `text-subtle`, when known (live
  for selected namespaces, from the last all-namespaces load for the others, absent otherwise).
- The selected namespaces are listed first, then a separator, then the others, both A to Z. The
  order is taken when the menu opens and does not move while it is open, so a row does not jump
  away under the pointer when ticked.
- **The box** (`☐`/`☑`): a 16 px square with an `outline-strong` edge (3:1, the `CONTROLS` table);
  checked: `primary` fill with an `on-primary` check. The hit area of the box zone is the row's
  first 36 px, so the target is 36 × 36.
- **"All namespaces"** has a round mark (`○`/`◉`), not a box: it is exclusive, and the shape says
  so. Its count is all pods, when known.
- **Pointer**: a click on the name shows only that namespace and closes the menu (as today). A
  click on the box adds or removes and keeps the menu open. A click on "All namespaces" selects it
  and closes.
- The trigger shows the pending set while the menu is open; the change applies on close
  (decision 9).
- With 20 or more namespaces checked, the footer adds one line, warning glyph and words:
  "▲ 24 namespaces are listed and watched one by one. All namespaces may be lighter here." It
  does not block.

### 5.3 Filtering

```
┌──────────────────────────────────────────────┐
│ ⌕  shop                                   ✕  │
├──────────────────────────────────────────────┤
│ ☐  Check the 3 shown                         │  "Uncheck the 3 shown" when all are checked
│ ──────────────────────────────────────────── │
│ ☑  shop-api                              12  │
│ ☐  shop-web                               8  │
│ ☐  shop-workers                           5  │
├──────────────────────────────────────────────┤
│ 1 selected · Enter only this · Space add     │
└──────────────────────────────────────────────┘
```

- Case-insensitive substring match on the name. The selected-first grouping stays; "All
  namespaces" is hidden while the field is not empty.
- The first row while filtering checks or unchecks every row shown: the "product spread over
  several namespaces" case is "type `shop`, Enter on the first row". It is a row of the list, so the
  keyboard reaches it like any other.
- No match: one line "No namespace matches "shop-x"". When the user cannot list namespaces, this
  becomes the add row of §5.7.
- The ✕ clears the field (an icon disc with the name "Clear filter").

### 5.4 Keyboard

| Key | Where | Does |
|---|---|---|
| Enter, Space, ↓ | trigger | open, focus in the field |
| typing | field | filters |
| ↓ ↑, Home End, PageDown PageUp | field | move the highlighted row (`aria-activedescendant`) |
| Space | field | add or remove the highlighted row (namespace names never contain a space, so Space is free) |
| Enter | field | the highlighted row only, and close; on "All namespaces", all and close; on "Check the N shown", check them and stay |
| Esc | field | clears the field if it has text; otherwise closes (the change applies) and focus goes back to the trigger |
| Tab | field | closes (the change applies), focus moves on |

The footer names the two main keys, so they are found without a manual.

### 5.5 Several selected, closed: what the user sees in the app

```
Top bar   ( ● aks-test-01-web  AKS  1.31 ▾ )  ( Namespaces  shop-api +2 ▾ )        ( ▲ 3 warnings )

Pods  12 · 1 needs attention                         [≡ group]  [Filter pods…        ]
┌───────────────────────────────────────────────────────────────────────────────────┐
│ ▾ shop-api                                            5   ● 1                     │
│   api-7d9f…        Running    1/1   2d   …                                        │
│ ▾ shop-web                                            4                           │
│ ▾ shop-workers                                        3                           │
└───────────────────────────────────────────────────────────────────────────────────┘
```

The Namespace column, the grouping toggle and the groups behave as under "All" (§6).

### 5.6 A namespace that vanished

At restore (decision 4), the menu carries one line above the list for the rest of the session:

```
┌──────────────────────────────────────────────┐
│ ⌕  Filter namespaces                         │
├──────────────────────────────────────────────┤
│ ▲  shop-old is no longer on this cluster,    │  warning glyph + body-sm, text-muted
│    so it was left out.                       │
├──────────────────────────────────────────────┤
│ ○  All namespaces                       187  │
│ ☑  shop-api                              12  │
│ ☑  shop-web                               8  │
```

and a toast at restore, warn tone: "shop-old is no longer on aks-test-01-web, so it was left out.
Showing shop-api and shop-web." When nothing is left: "None of the namespaces remembered for
aks-test-01-web exist any more (shop-old, shop-tmp). Showing all namespaces."

Deleted during the session: the row stays checked, its count becomes "not on this cluster"
(`type-body-sm`, `text-subtle`, with the warning glyph), until the user unchecks it.

A vanished namespace can only be seen when the namespace list is readable; without it (§9) the
selection is restored as it was.

### 5.7 No permission to list namespaces

```
( Namespace   team-a   ▾ )
┌──────────────────────────────────────────────┐
│ ⌕  Type a namespace                          │
├──────────────────────────────────────────────┤
│ ▲  You are not allowed to list namespaces    │
│    on aks-prod-01-web. Type the ones you     │
│    can use.                                  │
├──────────────────────────────────────────────┤
│ ○  All namespaces              not allowed   │  only once a cluster-wide list was refused
│ ☑  team-a                  kubeconfig        │  the context's namespace, always offered
│ ☐  team-b                                    │  typed earlier in this session
└──────────────────────────────────────────────┘

typing "team-c":
│ +  Add team-c                                │  Enter or Space adds and checks it
```

- The rows are: the context's namespace (`ContextInfo.namespace`, marked "kubeconfig"), the
  namespaces in the selection, and those typed in this session.
- "Add …" appears when the text is a valid namespace name (DNS-1123 label) not already listed;
  otherwise the line says "A namespace name has lowercase letters, digits and '-'".
- "All namespaces" stays offered (warn, don't block) with the words "not allowed" once a
  cluster-wide list has been refused on this cluster in this session.
- A typed namespace that does not exist cannot be told from an empty one: the lists say "No pods
  in team-c", as Kubernetes answers.

## 6. What each view does with a set

| View or element | With a set |
|---|---|
| Pods, Deployments, Events, every on-demand kind, generic and custom kinds | union of the set; Namespace column shown (also when narrow, as under "All"); grouping toggle offered |
| Grouping (#547) | groups the namespaces of the set; ordering, collapse and filter rules unchanged |
| Sidebar counts, ⌘K "Go to resource" counts, warnings chip | count what is loaded for the set (they read the same stores) |
| Pods' attention badge | over the set |
| Overview | tiles and grid over the set; the Namespaces card keeps the cluster's totals and adds a line "Selected: 3" |
| Nodes | cluster-scoped, unchanged; the node panel's tile reads "Pods in shop-api", "Pods in 3 namespaces" or "Pods" |
| Logs, live | streams the pods of the set (it already follows `resources.pods`); workload labels keep the `namespace/` prefix unless exactly one namespace is selected |
| Logs, history | as under "All": "Pick one namespace (or a workload) to search its history" (decision 11) |
| Prometheus sparklines | one query with `namespace=~"a|b|c"` (namespace names are DNS-1123 labels: no regex characters to escape) |
| Rollout history | keyed on `namespaceKey`; behaves as today on a change |
| Helm | per namespace like the other kinds |
| All Clusters dashboard, drain plan, Prometheus alerts | unchanged (§3.2) |

**Empty states** (`lib/list-state.ts`), the scope words:

| Selection | Words |
|---|---|
| all | "in any namespace" (today) |
| one | "in shop-api" (today) |
| two or three | "in shop-api, shop-web or shop-workers" |
| four or more | "in the 5 selected namespaces" |

"No pods in shop-api or shop-web", with the hint "Other namespaces may have some: change the
namespaces in the top bar." The forbidden state reads "You are not allowed to list pods in shop-api
or shop-web."

## 7. Backend: one request per namespace, batched

### 7.1 The options, with numbers

One reload of the main lists loads pods, events, deployments and pod metrics (four namespaced
lists), plus the namespace list and node capacity, plus the open on-demand kind if any. It runs at
every refresh (30 s by default) and after every watch event. Two watches run (pods, deployments).
For a set of k namespaces:

| | Per namespace (A) | Cluster-wide, filtered (B) | Hybrid (C) |
|---|---|---|---|
| Requests per reload | 4k + 2 (+k with an on-demand kind open): 42 at k = 10, 122 at k = 30 | 6 (+1), whatever k | A below a threshold, B above |
| Bytes per reload | what the set holds | the whole cluster, every time: a pod as listed is several KB of JSON with its managed fields, so a cluster of a few thousand pods sends tens of MB per reload (estimate) | as A or B |
| Watch connections | 2k: 20 at k = 10, 60 at k = 30 | 2, but each starts with a list of the whole cluster and then carries every change in it | |
| Namespace-scoped RBAC | works: each namespace is asked on its own | 403 on the first request: needs A as a fallback anyway | needs both paths |
| One namespace refused | that namespace's failure, the others load | all or nothing | |
| Code | the core already takes one namespace per call | a filter per kind, in Rust or TypeScript | both, plus the threshold and the switch between them |

What the existing code makes cheap: every core `list_*` already lists one namespace or all; the
window already fans out and settles per namespace for deployments (`#loadDeployments`) and keeps
going when some refuse. What is expensive today is a command per namespace: each builds a client
(§3.3), so the "All" deployments fan-out already costs one client, one TLS handshake and possibly
one exec plugin run per namespace of the cluster, at every reload.

### 7.2 Choice: A, batched in the backend

- **Lists.** For a set, each list command takes the set and lists its namespaces in one command,
  on one client, a few at a time (6 in flight), and answers the items of the namespaces that
  answered plus one failure per namespace that did not. For "All", one cluster-wide request as
  today. Per reload that is one client per kind, whatever k; at k = 30 about 120 small requests
  every 30 s, around 4 per second, which an API server does not notice.
- **Deployments under "All"** stop fanning out: `list_deployments` gains the cluster-wide form the
  others have (`Api::all`), one request instead of one client per namespace. Only when that
  request is refused (403) and the namespace list was read, the store asks again per namespace
  over the namespace list, as a set, in one command: a user allowed to list deployments in some
  namespaces only keeps the rows they see today, now with the "Not shown" line of §8 instead of
  silence.
- **Watches.** One `watch_resources` call per kind takes the set and opens one watcher per
  namespace on one client, merged into one stream, under one id; `unwatch_resources` stops them
  all. 2k connections (HTTP/1.1), each with a small initial list. Under "All", one cluster-wide
  watch as today.
- **Why not C now**: the watch is only a "reload" signal, so if 60 connections ever prove too
  many, the watch alone can move to one cluster-wide watch filtered in the backend, with no change
  to lists, errors or the interface. Until a measurement says so, one path is simpler to test and
  to reason about. The footer line of §5.2 tells the user when a set gets large.

### 7.3 Core (`crates/cubelite-core`)

- `NamespaceScope` (new, in `names.rs` or its own module): `All` or `Only(Vec<String>)`, built
  from the wire form `null | string[]`; every name checked with `check_namespace`; an empty list
  refused; at most 200 names (refused beyond, with a message).
- `ScopedList<T> { items: Vec<T>, failed: Vec<NamespaceFailure> }` and
  `NamespaceFailure { namespace, message, forbidden: bool }`.
- A private helper `per_namespace(scope, |ns| …)`: `All` → the closure once with `None`, an error
  is the command's error; `Only` → the closure per name with `buffer_unordered(6)`, results put back
  in the set's order, failures collected.
- Every namespaced `list_*` of `client.rs` gets a `_in(scope)` form (or changes in place; builder's
  call) using it; `list_deployments` accepts `None`.
- `dynamic.rs` `list_table`: per namespace, rows concatenated; columns from the first answer (a
  Table's columns are per resource type, so they are the same).
- `watcher.rs`: `watch_scope(scope, kind)` merges per-namespace streams (`select_all`); an error of
  one namespace is an `Error` event naming it; the others continue.
- `prometheus::sparkline_queries` takes the scope: one name `namespace="a"`, several
  `namespace=~"a|b"`.

### 7.4 Tauri and `tauri.ts`

- The list commands of §3.3 take `namespaces: Option<Vec<String>>` in place of `namespace`, and
  return `ScopedList<T>`. Their wrappers in `tauri.ts` take a `NamespaceSelection`. The TypeScript
  types `ScopedList` and `NamespaceFailure` are checked by `ts_parity.rs`.
- `watch_resources` takes `namespaces: Option<Vec<String>>`.
- `prometheus_sparklines` takes the selection.
- All of them stay `Read` in the command table of `commands/write_guard.rs`; the guard's
  "every command classified" test covers a new one.

## 8. Errors and partial failure

Per list and per load, the store keeps the selection key it loaded for, the items, the failed
namespaces and an overall error. An answer for another key is never shown (the existing rule,
with keys).

| What happened | What the list shows |
|---|---|
| every namespace answered | rows |
| some refused (403) | rows of the others, and one line above the rows: "▲ Not shown: pods in payments and billing. You are not allowed to list them." |
| some failed otherwise | rows, and "▲ Not shown: pods in payments: connection reset. Retry" (Retry reloads) |
| all refused | the forbidden state: "You are not allowed to list pods in payments or billing." |
| all failed otherwise | the error state with the first message and Retry, as today |
| "All namespaces" refused | the forbidden state "…in any namespace", plus "Choose the namespaces you can use in the top bar." and a button that opens the namespace menu |

- The line is `type-body-sm`, `text-muted`, with the warning glyph: never colour alone. It is part
  of the list card, above the column headers, and does not move the rows on each reload (it stays
  while the failure lasts and goes when it clears).
- Counts in the sidebar and the palette are the rows loaded; the list says what is missing.
- The Overview names refused namespaces once, under its tiles: "Not counted: payments (not
  allowed)."
- A watch that fails in one namespace does not stop the others; the 30 s refresh still covers it.

## 9. Users who cannot list everything

Changes to the connection (delivery 4):

- **A refusal is an answer.** `load()` counts the cluster as answering when it answered, refusal
  included: `connectionState` is `unreachable` only for transport, TLS, timeout and 401 failures,
  not 403. The lists show their forbidden states.
- **Namespace list refused**: `resources.namespacesForbidden = true`; the menu turns into §5.7.
- **"All namespaces" refused at connect.** When the pod list for "All" is refused and the selection
  was not chosen by the user (the default, not remembered), the app selects the context's
  namespace once and reloads. A notice in the pod list area, and a toast: "You are not allowed to
  list pods in every namespace of aks-prod-01-web. Showing team-a, the namespace of this context in
  the kubeconfig." It happens once per connect; a later explicit "All" is respected and shows the
  forbidden states.
- With "Remember namespaces" on, that fallback is remembered like any selection, so the next start
  goes straight to it.

## 10. Remembering

### 10.1 Preferences entry

Preferences → Navigation, after "Group by namespace":

```
 Group by namespace                                                       [ off ]
 With more than one namespace shown, lists get one collapsible group per namespace.

 Remember namespaces                                                      [ off ]
 Each cluster reopens with the namespaces it had, after a restart and when you
 switch back to it. Off: every cluster opens on all namespaces.
     Remembered for 4 clusters · Forget all                    (only when on, and any)
```

- `ui/Switch` with the label "Remember namespaces"; text `type-body` / `type-body-sm text-muted`,
  like the section above it.
- The grouping description changes from "With all namespaces shown" to "With more than one
  namespace shown".
- "Forget all" is a text button (`ACCENT_LINK_CLASS`); no confirmation (nothing in the cluster
  changes); a toast "Forgot the namespaces of 4 clusters".

### 10.2 Format

Two `persisted()` keys in `stores/settings.svelte.ts` (or a small `stores/namespaces.svelte.ts`
beside `lists`):

```json
"cubelite.namespaces.remember": false
"cubelite.namespaces.byContext": {
  "aks-test-01-web": { "names": ["shop-api", "shop-web", "shop-workers"] },
  "minikube":        { "names": null }
}
```

- Keyed by context name, as `identityColors`; read with `Object.hasOwn` (a context may be named
  `constructor`, #609).
- `names: null` is "All namespaces"; a list is 1 to 200 DNS-1123 labels. A future exclude mode
  would add `except` beside `names`, so old builds read it as invalid and fall back to the default.
- Validation on read: an entry that fails is ignored (the default applies); invalid names inside
  an otherwise valid list are dropped.
- Written only on a user's change (menu close with a change) and on the RBAC fallback of §9, for the
  cluster it was made on, and only while the switch is on. A restore never writes, except to drop a
  vanished name (decision 4): the memory follows by itself, so the vanished line has no button. When
  none of the names is left the entry is removed, and the cluster opens on the default next time. It
  follows only as the user is told: a restore cut short (a switch, a quit) starts over the next time.
  A fallback to a namespace that is not in the cluster's own list is not remembered.
- Turning the switch on stores the active cluster's current selection, unless that cluster has not
  answered yet: "all namespaces", stored then, would rule out its fallback of §9. Turning it off
  removes `byContext` entirely.
- No migration: both keys are new; nothing about namespaces was stored before. Absent keys read as
  off and nothing remembered.

### 10.3 When it applies

| Moment | Switch off | Switch on |
|---|---|---|
| App start | the default (§9 fallback included) | the active cluster's remembered selection, else the default |
| Cluster switch | the default, as today | the target's remembered selection, else the default |
| Cancelled switch (#693) | the selection before the switch, as today | same |
| Kubeconfig reloaded, active cluster kept | unchanged | unchanged |

- Restored in `app.resetForClusterSwitch()` (it runs once the switch has written the context and
  set `activeCluster`) and in `routes/+page.svelte` before the first `clusters.retry()`.
- Vanished names are checked after the first load that has the namespace list (§5.6).

## 11. Cluster switch and late answers

Several past bugs showed one cluster's data under another's name. The rules, all tied to keys:

- Every load records the cluster and the selection key it was asked for and commits only if both
  are still current (the sequence counters stay; the key replaces the namespace in every
  `loadedFor` comparison of `resources` and `dynamic`).
- A selection change while a load runs drops that load's answer; the list shows Loading, never the
  previous set's rows (the existing rule, extended to keys).
- The menu's pending change is dropped if the active cluster changed while it was open (§4.2).
- The remembered selection is written for the cluster the change was made on, never for
  `app.activeCluster` read later.
- The RBAC fallback and the vanished-name pruning run only if the cluster and the key are still
  the ones their load was for.
- Watches: the watch id of a set is one id; `stopWatching()` before a switch stops all its
  namespaces.

## 12. Accessibility

- Trigger: a `button` with `aria-haspopup="listbox"`, `aria-expanded`, and the accessible name of
  §5.1. The visible label may be dropped; the name keeps it.
- Field: `role="combobox"`, `aria-expanded`, `aria-controls` the listbox, `aria-autocomplete="list"`,
  `aria-activedescendant` the highlighted row; label "Filter namespaces" (or "Type a namespace").
- Listbox: `aria-multiselectable="true"`, name "Namespaces on aks-test-01-web". Options carry
  `aria-selected`. "All namespaces" has the description "Clears the others"; the "Check the N
  shown" row is an option with `aria-selected` reflecting whether all shown are checked.
- A polite live region inside the popover says the count after each change ("3 namespaces
  selected", "All namespaces") and the filter result count ("3 namespaces match").
- Keyboard: §5.4, with the footer naming the keys. Focus returns to the trigger on close.
- States are never colour alone: box and check, round mark, warning glyph plus words, "not
  allowed", "kubeconfig", "not on this cluster" in words.
- Targets: rows 36 px high; the box zone 36 × 36; the clear button 24 px (WCAG 2.5.8 minimum).
- Forced colours: the box takes a `CanvasText` edge and `Highlight` when checked; the highlighted
  row takes `Highlight`/`HighlightText` as other menu items do. More contrast: `text-subtle` turns
  `text-muted` (generated). Reduced motion: the popover appears without its pop-in.
- Contrast: every pair used is in the Tonal matrices already (`text`, `text-muted`, `text-subtle`
  on `surface-overlay`; `outline-strong` box edge 3:1; `primary` checked box).

## 13. Out of scope

Exclude mode; named namespace sets; namespace switching from ⌘K; multi-namespace Elasticsearch
history; filtering Prometheus alerts by the set; the All Clusters dashboard following the set;
the macOS app. The debounce and watch observations of §17 are separate.

## 14. Tests

**Desktop unit (Vitest)**
- `namespace-scope.ts`: normalize (sort, dedupe, invalid dropped, empty to all), keys, `single`,
  `describe` for one, two, three, five, twelve names, long names.
- `app` store: unchecking the last selects all; `groupedLists` with one, several, all; the session
  round trip of a cancelled switch keeps the set.
- `resources` store: a set loads each list through the scoped command; partial failures stored
  per list and shown only for the current key; all refused is a forbidden list; a load for an old
  key or cluster is dropped; `podCountsByNamespace` with a set; deployments under "All" make one
  request, and on a 403 one scoped request over the namespace list; 403 does not make `load()` report the cluster as not answering (delivery 4).
- `dynamic` store: keys, drop on change, counts.
- `list-state.ts`: the scope words of §6 and the partial line's text.
- Selector component: closed states and accessible names; opening, filtering, "Check the N
  shown"; Space, Enter, Esc, Tab; the box and the name as two click zones; apply on close, once;
  pending change dropped on a cluster change; the 20-namespace line; vanished line; no-permission
  state with the add row and its validation.
- Persistence: validate and round trip; written only on user changes and only while on; per
  cluster; turning off forgets; restore on start and on switch; vanished pruning and its toast;
  `constructor` as a context name.

**Rust**
- Core, against the mock API server: `per_namespace` asks each namespace, keeps the set's order,
  bounds concurrency, collects a 403 as `forbidden` and another failure as a message; `All` is one
  request; `list_deployments(None)` is cluster-wide; `list_table` concatenates rows; a merged watch
  keeps going when one namespace errs; the sparkline matcher for one and several names; the scope
  refuses an empty list, an invalid name and more than 200.
- Tauri: the changed commands still `Read` in the guard table; `ScopedList` and
  `NamespaceFailure` match `tauri.ts` (`ts_parity.rs`).

**e2e (Playwright, Tauri mock)**
- The mock answers per namespace and can refuse one namespace, all namespaces, or the namespace
  list.
- Check two namespaces: Pods shows exactly their union; the sidebar count matches; grouping groups
  them; "All namespaces" clears them.
- Keyboard only: open, filter "shop", check the shown, Esc twice; the trigger reads `shop-api +2`.
- One namespace refused: rows of the others plus the "Not shown" line.
- Remember on: reload the page, the cluster reopens with its set; switch away and back, the set
  returns; remember off: reload opens on all.
- A remembered namespace missing from the mock's list: toast and menu line, set without it.
- Namespace list refused: the typed-name menu, the context's namespace offered, add a name.
- "All" refused at connect: no "Cluster unreachable"; the fallback to the context's namespace with
  its notice.
- 800 × 600: the `+N` stays visible; `a11y-tonal.spec.ts` gains the open menu in forced colours
  and more contrast.

## 15. Deliveries

Each is its own pull request and leaves the app working.

1. **Selection model** (desktop only, no visible change). `lib/namespace-scope.ts`;
   `app.namespaces` and `namespaceKey` in place of `app.namespace`; every consumer of §3.2 moved to
   keys; `ClusterSession` updated. The dropdown still sets a set of one or all. Closes nothing.
2. **Scoped lists and watches** (core and Tauri, wrappers in `tauri.ts`, stores adapted). §7.3 and
   §7.4; the stores call the scoped commands and keep per-namespace failures; deployments under
   "All" become one request, with the per-namespace retry of §7.2 on a refusal. Visible change:
   none for one namespace; "All" deployments faster; a partial refusal of deployments under "All"
   now shows the "Not shown" line of §8. Closes nothing.
3. **Multi-select selector** (desktop). The popover, filter, boxes, trigger label, apply on close,
   the 20-namespace line, the views of §6 (column, grouping, empty words, node tile, Logs labels,
   sparklines with the regex matcher), the partial-failure line in every list (delivery 2 brought
   it to Deployments). Closes nothing.
4. **Users who cannot list everything** (desktop). Built first (decision 12). §9 and §5.7: 403 is
   not unreachable, the typed-name menu, the context's namespace, the "All" fallback at connect. On
   today's single-choice menu: a row or a typed name shows only that namespace; delivery 3 brings
   the boxes. Closes #764.
5. **Remember namespaces** (desktop). Preferences entry, `persisted()` keys, restore on start and
   switch, vanished notice and toast, "Forget all". Closes #704.

Order: 4 first, alone. Then 1 and 2, which can be built in parallel (2 touches the stores only
where 1 is done, so 2 is brought up to date with 1); 3 needs both and carries the typed-name menu
of 4 over to the new selector; 5 needs 3.

## 16. Left to the builder

- bits-ui `Combobox` (multiple) inside a `Popover`, or a hand-built listbox, as long as §12 holds.
- Whether `_in(scope)` functions sit beside the core's `list_*` or replace their `Option<&str>`.
- The concurrency per command (proposal: 6) and the cap on a set (proposal: 200).
- Exact wording of toasts and lines within the patterns above.
- Whether the popover is wider than the trigger at 800 × 600 (proposal: 18 rem, clamped to the
  window).

## 17. Found while tracing (not part of this design)

- **Namespace-scoped RBAC users are stuck on "Cluster unreachable"** (§3.3). Fixed by delivery 4;
  tracked as #764.
- **Watch reloads can starve on a busy cluster**: `#scheduleReload` (`resources.svelte.ts:568`)
  is a pure trailing debounce, reset by every event, so a cluster-wide watch that sees an event
  more often than every 300 ms never reloads through the watch; only the 30 s refresh does. A
  maximum wait would fix it. Tracked as #765.
- **Every watch start sends one event per existing object**: kube-rs's initial list arrives as
  `InitApply` events, each emitted to the window (`kubernetes.rs` `watch_resources`); harmless with
  the debounce, but a few thousand events per start under "All".
- **Watch events carry no cluster or watch id**, and `watch-error` is not listened to anywhere in
  the window.
- **"All" deployments are one command, one client, per namespace** (`#loadDeployments`), and a
  partial refusal there is silent. Delivery 2 changes both.
- `ContextInfo.namespace` is `"default"` when the context has none, so "set to default" and "not
  set" cannot be told apart; harmless for the fallback of §9, which uses it as `kubectl` would.
