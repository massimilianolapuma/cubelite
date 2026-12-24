# Features

## Kubeconfig handling

- **Merge** — resolves `KUBECONFIG` env paths or `~/.kube/config`; multiple files merged, first file's `current-context` wins; duplicate context names from later files are skipped.
- **Auto-discovery** — scans `~/.kube/` for additional kubeconfig files (`kind: Config` marker) and merges them automatically.
- **Custom paths** — Settings lets you pin an explicit list of kubeconfig files instead.
- **Live reload** — CubeLite watches kubeconfig files on disk and reloads when they change (e.g. after `aws eks update-kubeconfig`).
- **Context switch** — persisted back to the kubeconfig file, exactly like `kubectl config use-context`. Only `current-context` is rewritten; the rest of your file is untouched.
- **Proxies** — a cluster behind an HTTP, HTTPS or SOCKS5 proxy is reached through the cluster's `proxy-url`, or `HTTPS_PROXY` and `NO_PROXY` as `kubectl` reads them ([details](faq.md#clusters--credentials))

## Security

- **Keychain-backed credentials** — bearer tokens are migrated into the OS keychain on load (keyed by cluster server URL) and stripped from memory; client certificates become `SecIdentity` entries. Reset anytime from Settings → Advanced.
- **Exec credential plugins** — `exec` blocks (EKS `aws eks get-token`, GKE `gke-gcloud-auth-plugin`, OIDC `kubelogin`, …) run exactly as kubectl runs them, with results cached until their expiration. Plugin binaries are resolved against your PATH plus common install locations (Homebrew, cloud SDKs).
- **No telemetry** — no analytics, no call-home, no accounts.
- **Secrets stay opaque** — the Secrets list shows names and key counts only; values are never fetched or displayed.

## Cluster views

- **All Clusters dashboard** — cross-cluster health: online / offline / RBAC-limited for the active context and those you have opened; one never opened is not contacted, and says so.
- **Resource lists** — Pods, Namespaces, Deployments, Services, Secrets, ConfigMaps, Ingresses, Nodes, Jobs, StatefulSets, CronJobs, PVCs, Helm releases (deduplicated to the latest revision).
- **Live pod updates** — Kubernetes watch stream (`?watch=true`) with debounced reloads.
- **RBAC-restricted clusters** — a role that covers only some namespaces is enough. When you may not list pods in every namespace, CubeLite opens on the context's own; when you may not list namespaces, you type the one you want in the namespace menu.
- **Remembered namespaces** — with Preferences → Navigation → Remember namespaces on, each cluster reopens with the namespaces it had, after a restart and when you switch back to it. Off by default.

## Pod operations

- **Logs** — live stream with follow; per-container.
- **Shell (exec)** — line-based interactive session over the Kubernetes WebSocket protocol (`v4.channel.k8s.io`).
- **Port forward** — local TCP listener bridged to the pod over the Kubernetes port-forward WebSocket; multiple simultaneous sessions with status per session.
- **Manifest view & edit** — full JSON manifest with apply (kubectl replace semantics).
- **Restart / Delete** — restart is a delete that lets the controller recreate the pod. A pod with no controller would not come back: Restart then asks for the confirmation of Delete.

## Interface

- **Command palette** — ⌘K; jump to any context or view. ⌘1–⌘5 for the main views.
- **Logs & errors console** — every warning/error CubeLite itself produces, with suggested actions.
- **Light/dark** — follows the system or forced in Settings.

## Platform notes

CubeLite is a cross-platform desktop app (Tauri v2 + Svelte 5) for macOS, Linux, and Windows, built on the Rust core.

Next: [FAQ & Troubleshooting →](faq.md)
