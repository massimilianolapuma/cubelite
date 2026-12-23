# Node maintenance: cordon, uncordon and drain — design (#664)

Status: written with the session's calls (the user said "vai pure con le tue scelte", 2026-12-06);
awaiting the user's reading. Each delivery is its own pull request, so nothing ships before the
user merges it.

## 1. Intent

Maintenance of a node from its panel, the way `kubectl cordon`, `uncordon` and `drain` do it, but
with what those commands leave implicit shown first. The user is about to take a node out of
service: for a node-pool upgrade, a node that misbehaves, or a node they want to replace. They need
to know three things before they act:

- which pods go and what becomes of each;
- what will hold the drain up;
- whether the rest of the cluster has room.

It came from the comparison with Kubelize of 2026-11-13 ("Node maintenance — cordon, uncordon, and
drain actions"). CubeLite goes further than a button. It reviews before it acts and reports what
happens to every pod, as the rollback (#663) and the resources editor (#650) do.

## 2. Goals, non-goals, anti-goals

Goals:
- A cordoned node is recognisable at a glance in the Nodes list and in its panel, and its taints
  are listed.
- Cordon and uncordon from the panel, with the result and a refusal shown plainly.
- Drain from the panel through the Eviction API, so PodDisruptionBudgets are honoured, after a
  review of every pod on the node across all namespaces. The drain shows progress pod by pod, can
  be stopped, and ends in a clear state.
- Refused when the cluster is read-only (#662), with the reason on the buttons, and stopped when it
  becomes read-only while the drain runs.

Non-goals:
- A grace-period override, `--disable-eviction` (plain deletes that bypass PDBs), pod selectors, or
  a drain of several nodes at once.
- Editing taints. They are shown, not written.
- Node-pool operations of the cloud provider (AKS scale or upgrade).

Anti-goals (failures even if it works):
- A drain that evicts anything before the user has seen the whole list. A list that shows only the
  selected namespace, as the panel's pod count does today, would be exactly this failure.
- A pod deleted for good, or emptyDir data lost, without the user having confirmed that exact
  number.
- A drain that runs without anyone seeing it. If the user closes the panel or switches cluster, the
  drain keeps running, and its progress is visible again when they come back.

## 3. Delivery 1: show it

### 3.1 Nodes list

`NodeInfo` gains `unschedulable: bool` and `taints: Vec<TaintInfo>` (`key`, `value: Option`,
`effect`). The Status cell reads as `kubectl get nodes` does:

```
Name            Status                        Roles    Version   Age
aks-pool1-0     ● Ready                       agent    v1.30.4   41d
aks-pool1-1     ◐ Ready, SchedulingDisabled   agent    v1.30.4   41d
aks-pool1-2     ✕ NotReady                    agent    v1.30.4   41d
```

- A cordoned Ready node takes the warn tone (the half glyph), not ok, because it takes no new pods.
  NotReady stays err whether cordoned or not, and its text still adds ", SchedulingDisabled".
- Sorting by Status keeps the existing order. A cordoned node sorts after Ready and before NotReady.

### 3.2 Node panel

```
aks-pool1-1                                                      ✕
◐ Ready · cordoned
  Takes no new pods.

[ Pods in default  4 ]   [ CPU  38% ]

Roles     agent
Version   v1.30.4
Age       41d

Taints
  node.kubernetes.io/unschedulable          NoSchedule
  dedicated=gpu                             NoSchedule
  CriticalAddonsOnly                        PreferNoSchedule

Metrics …
```

- The hero label is "Ready" or "Ready · cordoned", with the warn glyph; a cordoned node's hero
  has the reason "Takes no new pods." under it. A cordoned NotReady node reads "NotReady ·
  cordoned" with the same reason, and stays err.
- **Taints** is a `PANEL_SECTION` that lists `key=value` (or `key`) in `type-data` and the effect on
  the right. The section is left out when there are none. The taint the cordon adds,
  `node.kubernetes.io/unschedulable`, is listed like the others.

## 4. Delivery 2: cordon and uncordon

- The node panel gains a footer, as the Deployment panel has. Its secondary action is **Cordon**,
  or **Uncordon** when the node is cordoned (tonal). Delivery 3 puts **Drain…** after it as the
  primary.
- Cordon writes `spec.unschedulable: true` as a merge patch with `fieldManager=cubelite`. Uncordon
  writes `false`. No confirmation, because running pods are untouched and the action undoes in one
  click. While the write runs, the button is pending.
- On success, a toast reads "aks-pool1-1 cordoned: it takes no new pods." or "aks-pool1-1
  uncordoned: it takes new pods again.", with the cluster named only when it is not on screen
  (`elsewhere()`, #685).
- There is no node watch. After the write, when its cluster is on screen and the view is Nodes,
  the Nodes list is read again, so the list and the panel follow. About 2 s later the nodes are
  read a second time, under the same condition: the node lifecycle controller adds or removes the
  `node.kubernetes.io/unschedulable` taint shortly after the write, so the first read can show the
  new state without its taint. The button stays pending until the list shows the node in its new
  state; a failed read, or a bound of 5 s, ends it all the same.
- On a refusal, a toast gives the cluster's words. For RBAC it gives the sentence "You are not
  allowed to change nodes on prod-aks." (the `write_error` mapping of #650).
- On a read-only cluster, both buttons carry the lock reason (`blockedReason`, #662), and the
  footer shows `ReadOnlyNotice`, as the Deployment panel does.

## 5. Delivery 3: drain

### 5.1 Entry

**Drain…** is the panel footer's primary action. It is offered on any node, cordoned or not (a
drain cordons first). It opens a `ui/Modal` 720 px wide, `placement="top"`, like `RevisionModal`.
On a read-only cluster it carries the lock reason.

### 5.2 Review

Title: "Drain aks-pool1-1". Context line: "prod-aks · 23 pods on this node, in 6 namespaces".

```
Drain aks-pool1-1                                                    ✕
prod-aks · 23 pods on this node, in 6 namespaces

Evicted, and recreated by their controller                      16
  default      api-7c9f-x2k          ReplicaSet api-7c9f
  default      web-0                 StatefulSet web       emptyDir: cache
  payments     worker-5d8-qq1        ReplicaSet worker-5d8
  … 13 more                                             [ Show all ]

Deleted for good: no controller recreates them                   1
  default      debug-shell

Finished, removed                                                2
Left in place: DaemonSet pods                                    3
Left in place: static pods managed by the kubelet                1

Disruption budgets
  payments  worker-pdb   allows 0 disruptions now (2 of 2 healthy, min 2)
            ▲ evictions of worker-5d8-qq1 will wait until another pod is ready
  default   api-pdb      allows 1 disruption now

Room on the other nodes
  ● The evicted pods request 3.2 CPU and 6.5 GiB; the 4 other schedulable
    nodes have 7.9 CPU and 21 GiB free.

What happens
• aks-pool1-1 is cordoned first: it takes no new pods.
• 18 pods are evicted, one request each, respecting their disruption budgets.
  A refused eviction is retried every 5 s, for up to 10 minutes.
• 1 pod is deleted for good and 1 pod loses its emptyDir data.
• This node belongs to the AKS node pool pool1: the cluster autoscaler may
  remove it once it is empty.

[ ] I understand that 1 pod is deleted for good and 1 pod loses emptyDir data.

                                              [ Cancel ]  [ Drain ]
```

Groups follow kubectl's rules, decided per pod in core:

| Group | Rule | Action |
|---|---|---|
| Evicted, recreated by their controller | a controller owner (ReplicaSet, StatefulSet, Job, ReplicationController, or any controller kind other than DaemonSet) | evict |
| Deleted for good | no controller owner | evict (kubectl needs `--force`) |
| Finished, removed | phase Succeeded or Failed | evict |
| Left in place: DaemonSet pods | controller owner of kind DaemonSet | none |
| Left in place: static pods | the `kubernetes.io/config.mirror` annotation | none (the API cannot remove them) |

- **emptyDir** is a mark on an evicted pod, not a group. The row names the volumes, and the count
  goes into the confirmation (kubectl needs `--delete-emptydir-data`).
- **Confirmation.** When at least one pod is deleted for good or loses emptyDir data, Drain stays
  off until the checkbox naming those numbers is ticked. This follows "warn, don't block" (#650):
  the numbers are shown and the user decides. Nothing is refused because of them.
- **Disruption budgets.** These are the PDBs in the evicted pods' namespaces whose selector matches
  at least one evicted pod, each with `status.disruptionsAllowed`, its healthy count and its
  min/max. When a budget allows fewer disruptions than the number of its evicted pods, the review
  says which pods will wait. A PDB that allows 0 with no pod able to become ready elsewhere would
  block forever. The review cannot know that, so it says "will wait until another pod is ready" and
  states the timeout.
- **Room on the other nodes.** The sum of the evicted pods' requests (CPU and memory, the recreated
  ones only) is compared with the free allocatable, minus others' requests, of the other Ready,
  schedulable nodes. The figures come from the node facts of #650 (`NodeFacts`). The result is one
  line, ok or warn: "short by 1.4 CPU". It is a sum, not a scheduling simulation: affinity, taints
  and topology are not checked, and the line says "by requests". Not blocking.
- **Managed pools.** One note when the node carries a known node-pool label:
  `kubernetes.azure.com/agentpool` (AKS), `eks.amazonaws.com/nodegroup` (EKS),
  `cloud.google.com/gke-nodepool` (GKE). It is a note, not a check.
- **What could not be read.** Reading the plan needs a cluster-wide pod list (field selector
  `spec.nodeName=<node>`). If that is refused, there is no review and no drain: "You are not allowed
  to list pods in every namespace on prod-aks, so the drain cannot show what it would evict." A
  refused PDB list or node-facts read becomes a "not checked" line in its section. The drain stays
  possible, with the gap named.
- Rights to evict are not pre-checked (an access review per namespace adds calls for little). A
  refused eviction shows on its pod during the run (§5.3).

### 5.3 Progress

Drain starts the run, and the modal stays open on its progress view:

```
Draining aks-pool1-1                                                 ✕
prod-aks · cordoned · 12 of 18 evicted · 1 refused · 1 held by a budget · 1 min 20 s

  default      api-7c9f-x2k        ● gone
  payments     worker-5d8-qq1      ▲ waiting: worker-pdb allows 0 (retry 6, 9 min left)
  default      web-0               ◐ terminating
  default      cache-1             ■ refused: admission webhook "deny-evict" said …
  …

                                              [ Stop ]  [ Close ]
```

- Per pod: `waiting` (not yet asked), `evicting`, `waiting for budget` (429, retried every 5 s up to
  the timeout), `terminating` (eviction accepted, pod still there), `gone`, `refused` (any other
  error, in the cluster's words, not retried). A pod counts as gone when it no longer exists or has
  a new UID, as kubectl checks.
- Shapes: waiting is the dashed ring; evicting and terminating, in flight, a neutral half circle
  (◐, the glyph `busy`); waiting for budget the warn triangle; refused the err square; gone the ok
  circle. The context line, and the panel's line, add "· N refused · N held by a budget" when
  those are not zero; the panel's line is neutral while the run is healthy and turns warn then.
- **The cordon** is decided when the drain starts, from the node as it is then, not from the review:
  a node uncordoned since (another admin, GitOps, an Uncordon from the panel) is cordoned again; a
  node already cordoned is not written. Drain… and Drain are off while a cordon or an uncordon of the
  node is being written from the panel.
- **Pods that arrived after the review.** Once the node is cordoned, its pods are listed again. An
  evictable pod the review did not show (by UID) is named "still on the node (arrived after the
  review)" and is not evicted: the review is the safety. Retry reviews it. The drain cannot end
  drained while such a pod is there.
- Each eviction request and each read of an evicted pod is raced against Stop and the timeout: an
  API call that hangs holds neither.
- Evictions run with a small concurrency (5 at once). Grace period: each pod's own
  (`terminationGracePeriodSeconds`), with no override (non-goal).
- **Close** hides the view; the drain continues. The node panel then shows a progress line
  ("Draining: 12 of 18 evicted · Show") that reopens it. **Stop** asks for no confirmation. It
  stops asking for new evictions; pods already evicted finish terminating.
- **End states.**
  - Drained: "aks-pool1-1 is drained: 18 pods evicted, 4 left in place (DaemonSet and static pods).
    It stays cordoned." Offered actions: Uncordon and Close.
  - Not finished (stopped, timed out, refused, or pods that arrived after the review): "3 pods are
    still on aks-pool1-1", with each pod and its reason, refused first, then held back by a budget,
    then the rest. Offered actions: **Retry** (a new review of what is still there), **Uncordon**
    and Close. The sentence says the node stays cordoned.
  - Stopped because the cluster became read-only (#662): the end of a timed unlock, Make read-only,
    or a lock made by another instance. The drain stops before its next eviction: the access is asked
    again right before the cordon and before each eviction, and the lock also presses the drain's
    stop, so one that only waits for a budget ends at once. "The drain stopped because prod-aks
    became read-only: 7 of 18 pods were evicted. aks-pool1-1 is still cordoned." Evicted counts the
    pods whose eviction was accepted, gone or still terminating. The toast and the panel's line say
    the same. Offered: Retry, Uncordon with the lock reason, Close, and the notice that offers to
    make the cluster writable. Read-only before the cordon: "nothing was evicted, and aks-pool1-1 was
    not cordoned", without Uncordon.
  - Cordon refused: "aks-pool1-1 was not cordoned: … Nothing was evicted." Offered: Retry and Close.
    The toast and the panel's line say the same.
- A toast on the end state (cluster named via `elsewhere()`) for when the modal is closed, with a
  Show action that opens the end. An end seen in the modal or toasted is done with: the panel's line
  goes, and Drain… starts a fresh review. A Cordon or an Uncordon from the panel forgets an ended
  drain.
- **Review warnings in view.** When a budget allows fewer evictions than it covers, or the room is
  short, the status beside Drain adds one line ("1 budget holds pods back · short by 1.4 CPU
  (details below)"). A timed unlock with less left than the 10 minutes a drain may take adds "the
  unlock may end before the drain", with the time left and what happens then under What happens. It
  is a warning, not a block: most drains are quicker, and the unlock can be made longer.

### 5.4 Where the drain lives

The drain runs in the Tauri backend as a task with an id, the way exec and log streams do (event
`drain-progress:{id}` carrying the whole per-pod state, command `stop_drain(id)`). It is bound to
the cluster it was started on (`ClusterRef`, #685):

- A cluster or namespace switch does not stop it. Its progress line and toasts name its cluster.
- At most one drain per node. Drain… on a node being drained reopens the progress view.
- The backend records the drain's id before it builds its client, so a Stop pressed while the
  start is on its way is kept (the webview sends it once the start answers). It keeps each drain's
  last progress, and keeps an ended drain for a minute. A drain task that panics is forgotten
  through a drop guard.
- **A reload of the window** does not lose it: `list_drains` (a read) returns the drains running,
  and those ended within the minute, with their kubeconfig, context, node and last progress. On
  startup the webview listens to each again (listing twice around the listeners, so an end in
  between is not missed): the panel's line, the progress view, Stop and the end toast work again.
- Quitting the app stops it. The node stays cordoned, and that state is visible next time from the
  list.

## 6. How it is built (the parts decided here)

### 6.1 Core (`crates/cubelite-core`)

New module `nodes/` (maintenance), tested against the mock API server.

- `NodeInfo.unschedulable`, `NodeInfo.taints` (delivery 1), filled where `NodeInfo` is built today
  and in the node watch.
- `set_node_schedulable(name, schedulable)` (delivery 2): a merge patch of `spec.unschedulable`,
  `FIELD_MANAGER`, errors through `write_error`.
- `drain_plan(node) -> DrainPlan` (delivery 3):
  - reads: pods with field selector `spec.nodeName`, all namespaces; PDBs of the involved
    namespaces; node facts;
  - returns: `pods: Vec<DrainPod>` (namespace, name, uid, group, controller kind and name,
    emptyDir volume names, requests); `budgets: Vec<BudgetInfo>`; `room: Option<Room>`
    (requested, free, other_nodes, short); `pool: Option<NodePool>` (provider, name); `missing`
    (what could not be read, with the reason); `cordoned: bool`.
- `Drain` (delivery 3): driven by the Tauri task. It reads the node and cordons it unless it is
  cordoned now, lists the node's pods again (what arrived after the review is reported, not
  evicted), then evicts the plan's evictable pods: `POST pods/{name}/eviction` with a `policy/v1` Eviction body
  and a `uid` precondition, so a recreated namesake is not evicted. 429 is retried every 5 s within
  the timeout (10 min). It polls each pod until it is gone or has a new UID. The per-pod state goes
  to a callback, and a cancellation token stops it, with its reason: the user, or the cluster made
  read-only. The caller also gives a check, asked before each write.
- The grouping and the room sum are pure functions, tested without I/O.

### 6.2 Tauri and desktop

- **Commands.**
  - `set_node_schedulable` (Write), `drain_plan` (Read), `start_drain` (Write; returns the id; no
    cordon flag: the backend decides), `stop_drain` (Read), `list_drains` (Read).
  - Each write takes `context` for the read-only guard of #662. `stop_drain` is classified Read: it
    writes nothing, so it is never refused. A cluster made read-only mid-drain stops its drains by
    itself (§5.3): `start_drain` is checked by the guard when it is called, its evictions by the
    drain. `list_drains` changes nothing either.
  - Wrappers go in `tauri.ts`.
- **Stores.**
  - `stores/nodeMaintenance.svelte.ts` holds the pending cordon writes and reads the nodes after
    each (§4).
  - `stores/drains.svelte.ts` holds the drains by cluster and node: plan, run state, and listeners
    on `drain-progress:{id}`.
- **Components.**
  - `nodes/NodeDrawer.svelte` gains the hero label, the Taints section, the footer actions and the
    progress line.
  - `nodes/DrainModal.svelte` holds the review, the progress and the end states. It reuses the
    pinned-area and focus patterns of `RevisionModal` and the persistent `role="status"` region.
- **Pure helpers** in `lib/node-maintenance.ts`: status text and tone, taint text, group titles,
  the budget sentences, the room sentence, the confirmation sentence and the end-state sentences.
- **Tonal tokens only**: `PANEL_SECTION`, `PANEL_CARD`, `type-data` for names, status glyphs plus
  text for every state (never colour alone).
- **e2e (Tauri mock).** The mock gains nodes with taints and a cordoned node, a plan with every
  group, a budget that refuses twice and then allows, and a drain run driven by timers.

## 7. Scenario matrix

| Situation | What the user sees |
|---|---|
| Cordoned Ready node | list "Ready, SchedulingDisabled" warn; panel "cordoned"; Uncordon offered |
| Cordon refused (RBAC) | toast "You are not allowed to change nodes on prod-aks." |
| Read-only cluster | Cordon, Uncordon and Drain carry the lock reason; footer notice |
| Pods list refused cluster-wide | no review, the sentence of §5.2, no drain |
| PDB list refused | "Disruption budgets: not checked (reason)"; drain possible |
| Pod without controller / emptyDir | listed with its group or volume; Drain off until the checkbox |
| PDB allows 0 | review says which pods wait; progress shows retries and time left |
| Timeout reached | end state "not finished", pod and reason; Retry / Uncordon |
| Eviction refused by a webhook | that pod "refused" in the cluster's words; the others continue |
| User stops | evictions stop; end state lists what is left; node stays cordoned |
| Cluster becomes read-only mid-drain | evictions stop; the end says so and what was done; node stays cordoned |
| Unlock left shorter than the drain may take | the review warns; Drain stays possible |
| Modal closed or cluster switched mid-drain | drain continues; progress line in the panel; toast at the end |
| AKS / EKS / GKE node | note on the autoscaler in What happens |
| Node with only DaemonSet pods | review says nothing will be evicted; Drain only cordons |

## 8. Tests

- **Core**, against the mock API server:
  - grouping by owner, mirror annotation and phase; emptyDir detection;
  - the field-selector list across namespaces; PDB matching and counts; the room sum;
  - the merge patch of cordon; the Eviction body with its UID precondition;
  - 429 retry within the timeout; gone by absence and by a new UID; cancellation.
- **Tauri**: the four commands classified, with `stop_drain` allowed on a read-only cluster; a
  read-only refusal of `start_drain`; a running drain stopped by the end of an unlock, by Make
  read-only and by another instance, and no eviction asked after the lock.
- **Desktop unit**:
  - status text and tone; the taint list;
  - every review sentence; the confirmation gating; the progress states;
  - the end states and their actions; a drain surviving a modal close and a cluster switch.
- **e2e**:
  - a cordoned node in the list; cordon and uncordon with the toast;
  - a drain through the review with the checkbox, the progress with a budget retry, and the
    drained end state;
  - a read-only cluster showing the lock reasons.

## 9. Delivery

Three pull requests, as the issue proposes. Each is usable alone:

1. **Show it**: `NodeInfo` fields, list status, panel hero and Taints. Closes nothing.
2. **Cordon / uncordon**: the command, the guard entry, the footer, the toasts. Closes nothing.
3. **Drain**: plan, task, modal, progress. Closes #664.

## 10. Calls made in this spec, for review

- A cordoned Ready node is warn, not ok: it is healthy but takes no new pods.
- Cordon and uncordon need no confirmation; the drain needs a review and, for data or pod loss, a
  checkbox naming the numbers.
- Pods without a controller and pods with emptyDir are drained after an explicit confirmation, not
  refused (#650 "warn, don't block").
- PDB-refused evictions are retried every 5 s for 10 minutes. The timeout is fixed and shown, not
  editable.
- No grace-period override in this version.
- Room is a sum of requests against free allocatable, clearly labelled as such; no scheduling
  simulation.
- No pre-check of eviction rights; a refusal shows on its pod.
- The drain runs in the backend and survives the modal and a cluster switch, but not quitting the
  app.
- A refused cluster-wide pod list means no drain at all: the review is the safety, and it cannot be
  partial.

## 11. Left to the builder

- Exact wording of counts, the "Show all" threshold (proposal: 5 rows per group), and the progress
  list's scroll cap.
- The poll interval for "gone" (proposal: 2 s) and the event cadence.
- How the progress line in the panel is laid out.
- The skeleton of the review while the plan loads.
