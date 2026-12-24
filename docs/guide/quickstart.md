# Quickstart

Five minutes from install to a live cluster view. This walkthrough uses the desktop app.

## 1. Launch and onboarding

On first launch CubeLite shows a short onboarding screen and looks for kubeconfig files:

- the `KUBECONFIG` environment variable, if set (colon-separated paths, all merged)
- otherwise `~/.kube/config`, plus any other valid kubeconfig files found in `~/.kube/`

If you can run `kubectl get pods`, CubeLite will find the same clusters.

## 2. Pick a context

The sidebar lists every context from the merged kubeconfigs. The active context is highlighted. Click any context to browse it; use **Set active** to persist the switch to disk (same effect as `kubectl config use-context`).

Prefer the keyboard? **⌘K** opens the command palette — type a context or view name and hit return. **⌘1–⌘5** jump between the main views.

## 3. Browse resources

Select a namespace in the top bar, then move through the resource tabs: Pods, Deployments, Services, Secrets, ConfigMaps, Ingresses, Nodes, Jobs, StatefulSets, CronJobs, PVCs, Helm releases. Pod lists update live via the Kubernetes watch API — no manual refresh.

The **All Clusters** dashboard shows the health of the active context and of every context you have opened before: online, offline, or RBAC-limited, at a glance. A context you have never opened says "Not checked until you open it": checking it would run its credential plugin and send its credentials, so CubeLite waits for you to open it once.

## 4. Work with a pod

Click a pod to open its detail panel:

- **Logs** — streamed live, with follow mode
- **Shell** — interactive shell session in the pod's first container
- **Describe** — full manifest; edit it and **Apply** (kubectl-replace semantics)
- **Port forward** — map a pod port to localhost
- **Restart** — deletes the pod at once, and its controller creates it again; for a pod with no controller, which would not come back, CubeLite asks first
- **Delete** — with confirmation

## Credentials note

On first load CubeLite moves bearer tokens from your kubeconfig into the OS keychain (keyed by cluster server) and keeps them out of memory afterwards. Your kubeconfig file on disk is never modified by this. To re-import fresh tokens, use **Settings → Advanced → Reset stored credentials**.

Next: [Features →](features.md)
