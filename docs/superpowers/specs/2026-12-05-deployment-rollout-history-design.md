# A Deployment's rollout history, and rollback to an earlier revision — design (#663)

Status: approved by the user, 2026-12-05 · desktop and core · issue #663

## 1. Intent

A deploy went out and something broke. The user has two questions, usually in this order: **which
deploy changed what**, and **how do I get back to the one that worked**. Today CubeLite answers
neither: the Deployment panel shows the current state only, and going back means
`kubectl rollout history` and `kubectl rollout undo --to-revision` in a terminal, reading pod
templates by eye.

CubeLite shows a Deployment's revisions in its panel, each with what it changed from the one
before, so the deploy that broke things can be found at a glance. Opening a revision compares it
with what runs now, field by field. From there one action rolls back to it, through the same kind
of review the resources editor has (#650): what changes, what the rollout does to the pods, what
the tool that manages the workload will do next, and a dry run on the cluster.

Like the resources editor, a rollback is a **temporary intervention on the live cluster**. The
real fix comes from git; the app says so when a GitOps tool or Helm manages the workload, and lets
the user decide (warn, don't block).

## 2. Goals, non-goals, anti-goals

- Goal: see a Deployment's revisions in its panel, newest first, the current one marked, each with
  its time, its change cause when set, and a one-line summary of what it changed from the revision
  before (an image tag first).
- Goal: compare any older revision with the current one: images, environment, resources, ports,
  command and arguments as rows of "before → after", and every other difference of the pod
  template as a YAML line diff.
- Goal: roll back to an older revision in a few seconds, after a review that says what changes and
  what will happen, with a server-side dry run before the write.
- Goal: say when the history is short because Kubernetes deleted older revisions
  (`revisionHistoryLimit`).
- Non-goal: StatefulSets and DaemonSets (ControllerRevisions). They have no detail panel yet; they
  follow once they have one.
- Non-goal: Helm release history and `helm rollback`. The app is read-only on Helm: a real Helm
  rollback rewrites the release Secret and runs hooks.
- Non-goal: comparing two arbitrary older revisions with each other. A revision is compared with
  the one before it (the summary in the list) and with the current one (the comparison).
- Non-goal: pausing, resuming or undoing a rollout in progress as separate actions.
- Non-goal: editing a revision before rolling back to it.
- Anti-goal: a rollback that lands on something other than what the review showed. The write
  carries the generation the review was built on; if the Deployment's spec changed meanwhile, the
  write is refused and the review is built again.
- Anti-goal: a rollback that looks permanent on a workload Argo CD or Flux will put back. The
  review says it, every time.
- Anti-goal: a history that silently hides revisions. When Kubernetes has deleted older ones, the
  section says so.

## 3. What the user sees

### 3.1 History section in the Deployment panel

A new **History** section in `DeploymentDrawer`, after Conditions and before Metrics. It loads
when the panel opens (one request; §7.1) and again when the Deployment's revision changes.

```
History                                            7 revisions
┌──────────────────────────────────────────────────────────┐
│ ● 7  current             2 h ago                         │
│      api  2.1.4 → 2.1.5                                  │
├──────────────────────────────────────────────────────────┤
│   6                      yesterday                       │
│      api  env +1 · memory limit                          │
│      "raise worker pool" (change cause)                  │
├──────────────────────────────────────────────────────────┤
│   5                      3 days ago      2 pods running  │
│      api  2.1.3 → 2.1.4                                  │
├──────────────────────────────────────────────────────────┤
│   4  was 2               5 days ago                      │
│      envoy  1.29.1 → 1.29.2                              │
└──────────────────────────────────────────────────────────┘
  Show 3 older
Kubernetes keeps the last 10 old revisions of this deployment.
```

- One row per revision, newest first. A row is a button: it opens the comparison (§3.2). The
  current revision is marked with the status glyph and the word "current", and does not open a
  comparison with itself: it opens the comparison with the revision before it, so "what did the
  last deploy change?" is one click.
- **Summary line**: what the revision changed from the one before it, in at most two parts, most
  telling first: an image change as `container  old tag → new tag` (the tag only when the
  repository is the same, the full reference otherwise); then counts by kind of change
  (`env +1 −0 ~2`, `memory limit`, `command`, `ports`, `probes`, `3 other fields`). The oldest
  revision kept has no predecessor: its line lists its images.
- **Change cause** (`kubernetes.io/change-cause`) under the summary, quoted, when set.
- **Pods still running** on the right when an older revision still has replicas (a rollout in
  progress, or stuck): `2 pods running`. This is what tells the user a rollout is draining.
- **"was 2"**: a revision that came back through a rollback takes a new number; Kubernetes keeps
  its old numbers in `deployment.kubernetes.io/revision-history`. The row shows them.
- Time is relative ("2 h ago"), with the exact time as the title.
- Four rows show; "Show N older" expands the rest in place.
- The note under the list says how many old revisions Kubernetes keeps
  (`spec.revisionHistoryLimit`, 10 when unset). When the count of old revisions equals the limit,
  it reads "Kubernetes keeps the last 3 old revisions of this deployment; older ones were deleted."
- States: loading (the section's skeleton rows), error (the API message, with Retry), a deployment
  with a single revision ("Only the current revision. Earlier ones were deleted, or this
  deployment has not changed since it was created."), not allowed to list ReplicaSets ("Not
  allowed to list ReplicaSets in this namespace").

### 3.2 Comparison (modal)

A row opens a `ui/Modal`, 720 px wide like the YAML window, `placement="top"`. Title
"Revision 5 · api". Header line: namespace · cluster · `3 days ago` · change cause when set.

```
Revision 5 · api                                                     ✕
default · prod-aks · 3 days ago · "bump api"
Compared with revision 7, current

Changes
api     Image           ghcr.io/x/api:2.1.3  →  ghcr.io/x/api:2.1.5
api     Env LOG_LEVEL   debug  →  info
api     Env NEW_FLAG    –  →  "true"
api     Memory limit    512Mi  →  768Mi
envoy   (unchanged)

Other differences in the pod template
  spec.template.metadata.annotations
-   prometheus.io/scrape: "false"
+   prometheus.io/scrape: "true"

                                   [ Close ]  [ Roll back to revision 5 ]
```

- The comparison always reads **from the revision opened to the current one**, the way the
  rollback would go backwards: left of the arrow what the opened revision has, right what runs now.
  The line "Compared with revision 7, current" says it. For the current revision's own row (§3.1)
  the comparison is with the revision before it, and reads "Compared with revision 6, before it";
  that comparison has no rollback button.
- **Changes**: one row per container and field, in the same grid as the resources editor's review
  (container, label, `before → after`): image; each environment variable added, removed or
  changed (a `valueFrom` reads as its reference, `secret api-credentials · API_KEY`, never a
  value); requests and limits; ports; command and arguments. Containers without changes are listed
  as "(unchanged)" so none is forgotten. Init containers are included, labelled "init".
- **Other differences in the pod template**: every remaining difference as a unified YAML diff of
  the pod template, grouped by top-level path, with three lines of context. Removed lines in
  `text-error` with "−", added in `text-success` with "+", both also marked by the sign, never by
  colour alone. Long diffs scroll inside the modal body. The `pod-template-hash` label and fields
  already shown in Changes are left out.
- No differences at all ("Revision 5 has the same pod template as the current one") can happen
  when a rollback has already brought it back; then the button is replaced by that sentence.
- **Roll back to revision 5** is the dialog's one primary action (48 px, §7 of the design system).
  It is not shown for the current revision. On a read-only cluster it carries the lock reason
  (`blockedReason`, #662). On a paused deployment it carries "The deployment is paused. Resume it
  before rolling back." (Kubernetes ignores template changes while paused; `kubectl` refuses the
  same.)

### 3.3 Review step

The same modal goes to its second step, as the resources editor does. Title
"Roll back to revision 5 · api": the number before the name, so a long name never hides it.

```
Roll back to revision 5 · api                                        ✕

api     Image           ghcr.io/x/api:2.1.5  →  ghcr.io/x/api:2.1.3
api     Env LOG_LEVEL   info  →  debug
api     Env NEW_FLAG    "true"  →  –
api     Memory limit    768Mi  →  512Mi
(and 1 other difference in the pod template)

What happens
• The deployment rolls out: 3 pods are replaced (RollingUpdate, 1 at a time).
• Revision 5 becomes revision 8, the current one.
• Argo CD manages this workload. If self-heal is on, it will put the current
  revision back at its next sync.
• Memory limit goes back to 512Mi, which CubeLite had raised: the override
  mark no longer applies.

Dry run  ● The cluster accepts this change.

                                          [ Back ]  [ Roll back ]
```

- **Changes** read now in the direction of the rollback: current → revision 5. Same rows as the
  comparison; the YAML differences are counted, not repeated, with "Show" to expand them.
- **What happens**:
  - the rollout sentence of the resources editor (`rolloutSentence`), from the deployment's
    strategy and replicas;
  - the new number: "Revision 5 becomes revision 8, the current one.";
  - the manager sentence, worded for a rollback (§5);
  - when a rollout is in progress: "A rollout is in progress (4 of 6 pods updated). Rolling back
    replaces it.";
  - the override sentence, only when the rollback touches requests or limits a CubeLite override
    mark lists (§6).
- **Dry run**, pinned as in the resources editor: "Checking with the cluster…", then "The cluster
  accepts this change." or the cluster's refusal (admission webhook, policy, quota) in its own
  words. **Roll back** is enabled only after an accepted dry run.
- On success the modal closes, a toast says "api rolled back to revision 5 (now revision 8)",
  naming the cluster as #685 does when it is no longer on screen ("… to revision 5 on prod-aks
  (now revision 8)"), and the History section reloads.
- On a conflict (the Deployment's spec changed after the review was built: the write carries its
  `metadata.generation`, which moves with the spec and not with the status a rollout updates every
  few seconds) the review is built again with the new state and says "The deployment changed while
  you were reviewing. Check the changes again." The user confirms again.

### 3.4 Where else it shows

- The Deployment table and the status hero do not change. A rollback starts a rollout, which both
  already show (#660).
- The ReplicaSets generic list is unchanged.

## 4. What a revision is

- A **revision** is a ReplicaSet controlled by the Deployment: its `ownerReferences` hold a
  `controller: true` entry with the Deployment's UID (not its name: a deleted and re-created
  Deployment of the same name has a new UID, and its old ReplicaSets are not its history).
- Its number is the ReplicaSet's `deployment.kubernetes.io/revision` annotation. A ReplicaSet
  without a parseable number is left out, and counted in the note ("1 ReplicaSet without a
  revision number is not shown").
- The **current** revision is the one whose number equals the Deployment's own
  `deployment.kubernetes.io/revision` annotation. When the Deployment has none yet (just created,
  the controller has not synced), the section shows its loading state until the watch delivers
  the annotation, then loads.
- The pod template compared is the ReplicaSet's `spec.template` without the `pod-template-hash`
  label (the controller adds it; it is never part of the Deployment's template).
- Times are the ReplicaSet's `creationTimestamp`. A revision brought back by a rollback keeps its
  ReplicaSet, so its time is when it was **first** created; the row's "was N" says it came back.
  This is how Kubernetes records it, and the app does not invent a later time.

## 5. Who manages the workload

The manager comes from `DeploymentInfo.manager` (`ManagerInfo`, detected as in #650). The review
uses rollback wording; the facts are the same as `managerSentence`'s:

| Manager | Sentence |
|---|---|
| Argo CD | "Argo CD manages this workload. If self-heal is on, it will put the current revision back at its next sync." |
| Flux Kustomization | "Flux manages this workload. It will put the current revision back at its next reconciliation." |
| Flux HelmRelease | "Flux manages this workload through a Helm release. The rollback stays until the next upgrade of the release, or less if drift detection is on." |
| Helm | "Helm release `name` manages this workload. Helm does not see the rollback: the release still records the current revision, and its next upgrade replaces this one." |
| Possibly managed | "This workload carries labels that GitOps tools use, but no tool was recognised. If one applies it, the rollback will be undone." |
| None | "Nothing that manages this workload was recognised. The rollback stays until something applies the deployment again." |

Nothing is blocked because of the manager.

## 6. The override mark of #650

A rollback replaces the whole pod template, requests and limits included. The mark
(`cubelite.app/resources-override`) is left **untouched**, and that is enough:

- The mark is active only while the cluster's values equal the values it says CubeLite applied
  (`active_override`). A rollback to a revision from before the override brings back other
  values: the mark stops applying, the banner goes away, and a later adjustment starts a new mark
  (`next_mark` ignores an inactive one).
- A rollback to a revision that carries the override's values (the revision the adjustment
  created, for instance) makes the mark apply again, with the right "original" values. That is
  correct: the override is in place again.

The review says it when it matters (§3.3): "Memory limit goes back to 512Mi, which CubeLite had
raised: the override mark no longer applies." or "…goes back to 768Mi, the value CubeLite set:
the override mark applies again." Nothing else in the feature reads or writes the mark.

## 7. How it is built (the parts decided here)

### 7.1 Core (`crates/cubelite-core`)

A new module `rollout/` (history, compare, rollback), tested against the mock API server
(`test_support::mock_client`).

- `deployment_history(namespace, name) -> DeploymentHistory`: one GET of the Deployment, one LIST
  of ReplicaSets in its namespace with the Deployment's selector as label selector, then the
  ownership filter by UID (§4). Returns:
  - `revisions: Vec<RevisionInfo>`, newest first: `revision: u64`, `replica_set: String`,
    `created: String`, `change_cause: Option<String>`, `earlier_numbers: Vec<u64>` (from
    `revision-history`), `images: Vec<ContainerImage>`, `replicas: i32`, `ready_replicas: i32`,
    `current: bool`, `summary: RevisionSummary` (the difference from the revision before, §3.1;
    `None` for the oldest);
  - `history_limit: i32` (10 when unset), `paused: bool`, `resource_version: String`,
    `generation: i64` (what a rollback's review is built on), `without_number: u32`.
- `compare_revisions(namespace, name, from, to) -> RevisionComparison`: reads both ReplicaSets
  fresh, strips `pod-template-hash`, and returns `changes: Vec<FieldChange>` (container, init,
  kind, label, before, after; `valueFrom` rendered as its reference) and `other: Vec<DiffHunk>`
  (path, lines with `-`/`+`/context), the YAML of the remaining template differences.
  The line diff uses the `similar` crate (Apache-2.0); the YAML comes from `serde_yaml`, which
  core already uses, with keys in the API's order.
- `rollback_deployment(namespace, name, revision, generation, dry_run) -> RollbackOutcome`:
  - refuses `paused`, a revision that is current, and a revision whose template already equals
    the current one (the same three refusals as `kubectl rollout undo`);
  - writes one **JSON patch**: `test` `/metadata/generation` equals the generation the review was
    built on (not the resource version: it moves with every status update, so during a rollout in
    progress the user would chase it); `replace` `/spec/template` with the revision's template (without
    `pod-template-hash`); and sets `kubernetes.io/change-cause` to the revision's own cause, or
    removes it when the revision has none (what `kubectl rollout undo` leaves). No other
    annotation of the Deployment is touched (§11);
  - `PatchParams { field_manager: FIELD_MANAGER, dry_run }` as the resources editor;
  - a Deployment read at another generation, a 409, or a 422 after which the generation or the
    change cause the patch touches is no longer as read comes back as `RollbackError::Changed`, so
    the UI builds the review again (§3.3); a status-only change is not a change; other API errors
    come back with their message.
- `DeploymentInfo` gains `revision: Option<u64>` from the Deployment's revision annotation, so the
  panel knows when to reload the history (watch events already carry the object).

### 7.2 Tauri and desktop

- Commands `deployment_history`, `compare_revisions` (Read) and `rollback_deployment` (Write, dry
  run included, as `apply_resources`) in `src-tauri/src/commands/`, each taking `context` so the
  read-only guard of #662 classifies and checks them; wrappers in `tauri.ts`.
- `stores/rolloutHistory.svelte.ts`: the history of the Deployment the panel shows, bound to the
  cluster it was read on (`ClusterRef`, #685): an answer that lands after a cluster or namespace
  switch, or after the panel closed, is dropped. Reload when `DeploymentInfo.revision` changes.
- `deployments/HistorySection.svelte` (the section, §3.1) and `deployments/RevisionModal.svelte`
  (comparison and review, §3.2–3.3), with the change grid shared with the resources editor's
  review (extract it into a `ui/` component if the two would otherwise duplicate it).
- Pure helpers in `lib/rollout-history.ts`: the summary line, the "was N" text, the history note,
  the manager sentences of §5, the override sentence of §6.
- Tonal tokens only: `PANEL_SECTION` heading, `PANEL_CARD` rows, `type-data` for tags and numbers,
  status glyph for the current revision, `text-error`/`text-success` plus the sign for diff lines.

## 8. Scenario matrix

| Situation | History | Roll back |
|---|---|---|
| Normal, 7 revisions, limit 10 | all, note "keeps the last 10" | allowed on any older one |
| Limit 3, 3 old revisions kept | 4 rows, note "older ones were deleted" | allowed |
| Rollout in progress | draining revision shows "N pods running" | allowed, review says it replaces the rollout |
| Paused deployment | normal | refused, reason on the button |
| Read-only cluster (#662) | normal | refused, lock reason on the button and in the footer notice |
| Revision equal to current (came back) | normal | sentence instead of the button |
| Deployment changed during review | – | write refused, review rebuilt |
| Dry run refused (webhook, quota) | – | refusal shown in the cluster's words, Roll back off |
| Not allowed to list ReplicaSets | section says so | – |
| Deployment re-created with the same name | only the new one's ReplicaSets | – |
| Argo CD / Flux / Helm managed | normal | allowed, review warns (§5) |
| Override mark active, rollback changes its values | normal | review says the mark no longer applies |
| Cluster switch while the history loads | late answer dropped | modal closes on switch, as other dialogs (#685) |

## 9. Tests

- Core, against the mock API server: ownership by UID (a ReplicaSet of a deleted namesake is not
  history), ordering and current flag, `revision-history` numbers, summary by kind of change,
  `valueFrom` never rendered as a value, `pod-template-hash` stripped, the YAML hunks, the JSON
  patch body (test + replace + change cause), dry run flag, the three refusals, 409 and failed
  test → `Changed`.
- Tauri: the three commands classified (two Read, one Write); a rollback on a read-only cluster
  refused by the guard.
- Desktop unit: summary and note texts, the history section states, comparison direction,
  review sentences (manager, override, in-progress rollout), the button's blocked reasons, a late
  answer after a switch dropped, conflict → review rebuilt.
- e2e (Tauri mock): open History, open a revision, read the comparison, roll back through the
  review, the toast and the reloaded list; read-only cluster shows the lock reason.

## 10. Delivery

Two pull requests, as the issue proposes:

1. **History, read-only**: core `deployment_history` and `compare_revisions`, `DeploymentInfo.revision`,
   the History section and the comparison modal without the rollback button. Closes nothing.
2. **Rollback**: core `rollback_deployment`, the guard entry, the button, the review step, the
   toast. Closes #663.

## 11. Calls made in this spec, for review

- The history lives in the panel as a compact list; the comparison and the rollback in a 720 px
  modal, since a pod-template diff does not fit 360 px.
- The list's summary is the difference from the **previous** revision (to find the deploy that
  broke), the modal's comparison is with the **current** one (what a rollback would change).
- The current revision's row opens "what the last deploy changed" instead of nothing.
- Field rows for images, env, resources, ports, command/args; everything else as a YAML line diff.
  The diff is computed in core (`similar` crate), the desktop only renders it.
- The rollback writes a JSON patch guarded by a `test` of the generation (the spec's version: the
  resource version also moves with the status, which a rollout updates every few seconds), and
  touches only the template and the change cause. `kubectl rollout undo` also replaces every
  other annotation of the Deployment with the ReplicaSet's copy; the app does not, so annotations
  added since (by other tools, or the override mark) are not rolled back silently.
- The override mark is left untouched: its own "active only while the values match" rule already
  gives the right result in both directions (§6).
- No rollback on a paused deployment, as `kubectl`.
- Nothing blocked by Argo CD, Flux or Helm: warned in the review, every time.

## 12. Left to the builder

- Exact wording of the summary's counts and of "Show N older".
- Whether the change grid is extracted into `ui/` or shared another way.
- How many context lines the YAML hunks carry beyond the default three, and the scroll cap.
- The skeleton of the loading state.
