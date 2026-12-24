# FAQ & Troubleshooting

## Installation

**macOS says the app "is damaged and can't be opened. You should eject the disk image."**
It isn't damaged — this is Gatekeeper's message for unsigned downloads on recent macOS, and the right-click → Open trick does not bypass it. The builds are not signed/notarized yet ([#121](https://github.com/massimilianolapuma/cubelite/issues/121)). Drag the app to Applications, then clear the quarantine flag:

```sh
xattr -dr com.apple.quarantine /Applications/CubeLite.app
```

**Windows SmartScreen blocks the desktop installer.**
The installer is unsigned for now. **More info → Run anyway**.

## Clusters & credentials

**CubeLite shows "no kubeconfig found".**
Check that `~/.kube/config` exists or `KUBECONFIG` is set. In Preferences → Kubeconfig you can add kubeconfig files; a custom list replaces `KUBECONFIG`. If `kubectl` works in your terminal but CubeLite finds nothing, your `KUBECONFIG` is probably set only in your shell profile — launch CubeLite from that shell or add the files in Preferences.

**I switched to a cluster in CubeLite and now `kubectl` says "context not found".**
CubeLite merges every kubeconfig it lists (`KUBECONFIG`, `~/.kube/config` plus the other kubeconfig files in `~/.kube/`, or your custom list) and writes `current-context` into the first file, exactly like `kubectl config use-context` with `KUBECONFIG` set. A plain `kubectl` without `KUBECONFIG` reads only `~/.kube/config`, so a context that lives in another file is invisible to it. Set `KUBECONFIG` to the same list in your shell, or merge the files.

**A cluster shows as offline but kubectl reaches it.**
VPN-only clusters need the VPN up. A cluster behind a proxy needs CubeLite to know the proxy: see the next question. Clusters using exec credential plugins (`kubelogin`, `aws eks get-token`, `gke-gcloud-auth-plugin`) are supported: CubeLite runs the plugin exactly like kubectl does and caches the returned token until it expires. If the plugin binary isn't found, CubeLite shows which command is missing — install it or use an absolute path in the kubeconfig's `exec.command`. Legacy `auth-provider` blocks (pre-exec OIDC/GCP) are not supported; migrate them to an exec plugin.

**My cluster is behind an HTTP or SOCKS5 proxy.**
Name the proxy in the kubeconfig, as for `kubectl`:

```sh
kubectl config set-cluster <cluster> --proxy-url=http://proxy.example:3128
```

`http://`, `https://`, `socks5://` and `socks5h://` work, with a user and password if the proxy asks for them (`http://user:password@proxy.example:3128`; write `@`, `:`, `/`, `\`, `?` and `#` in them as `%40`, `%3A`, `%2F`, `%5C`, `%3F` and `%23`). A SOCKS5 proxy resolves the server's name itself, with both spellings; `kubectl` takes only `socks5://` in a `proxy-url`. Everything goes through the proxy: lists, live updates, logs, the shell and port-forwards. The certificate of an `https://` proxy is checked with the cluster's own settings, as with `kubectl`: it must come from the cluster's `certificate-authority` when there is one, and carry its `tls-server-name` when there is one. With `insecure-skip-tls-verify` it is not checked at all, so anybody in between can read the proxy's user and password.

A context without a `proxy-url` uses the proxy of the environment, as `kubectl` does: `HTTPS_PROXY`, or `HTTP_PROXY` for a server with an `http://` address, except for the servers in `NO_PROXY` (hosts, domains, addresses, CIDR blocks, each with a port if you like, or `*`), all also in lower case. A server on `localhost`, `127.0.0.1`, `::1` or `0.0.0.0` never uses it, so kind and k3d keep working. A local cluster with another address must be in `NO_PROXY`: `kubernetes.docker.internal`, which Docker Desktop can write in the kubeconfig, or the address of a virtual machine, as minikube can have.

On macOS and Linux, an app started from the Dock or the desktop does not see the variables your shell sets. A cluster reached only through `HTTPS_PROXY` then works in the terminal and not in CubeLite: put the proxy in `proxy-url`, or start CubeLite from the terminal.

**What can the proxy see?**
With an `https://` API server, its name and port and how much you exchange, nothing else, unless `insecure-skip-tls-verify` is set: your credentials are inside the TLS connection to the server. With an `http://` API server everything is in clear text, your token included, and anybody between you and the server can read it, proxy or not. CubeLite asks an HTTP proxy for a tunnel (`CONNECT`) to such a server too, where `kubectl` hands it the requests, so the proxy must allow `CONNECT` to the server's port. The user and password of the proxy itself are in clear text on the way to an `http://` or `socks5://` proxy; an `https://` proxy whose certificate is checked protects them.

**A cluster says "Not checked until you open it".**
CubeLite checks the health of the active context and of the contexts you have opened before. Checking one runs the credential plugin its kubeconfig names and sends its credentials, and kubeconfig files in `~/.kube/` are picked up by themselves, so a context you have never opened is not checked. Open it once and it is checked from then on, also after a restart. If the same name later has another server, or it, its cluster or its user comes from another file, it counts as never opened.

CubeLite also connects by itself, at the start and when the active context disappears or changes. It does so only to a context you have opened before, or to one that comes whole from files you chose: `~/.kube/config`, the files in `KUBECONFIG`, or your list in Preferences. A context can take its cluster or its user from another file than its own, when its own does not define them, and all of them count. When another file in `~/.kube/` comes to supply the active context, its server or its credentials, that cluster is closed and a message names the file. A file you have opened a cluster from is trusted: a command changed in it runs, as with `kubectl`.

**"Your RBAC role cannot list namespaces."**
Normal on locked-down clusters. Open the namespace menu in the top bar and type a namespace you can use; it stays in the menu until you quit the app; to find the selected ones again at the next start, turn on Preferences → Navigation → Remember namespaces. The context's own namespace is always there: set it with `kubectl config set-context <ctx> --namespace=<ns>`. CubeLite also opens on it when your role cannot list pods in every namespace.

**Certificate errors against self-signed clusters.**
Settings → **Skip TLS verification** disables certificate validation for all clusters. Use only for local/dev clusters you trust.

**Where are my tokens stored?**
In the OS keychain, keyed by cluster server URL, imported automatically on load. Your kubeconfig file is not modified. **Settings → Advanced → Reset stored credentials** deletes the stored copies; the next load re-imports from the file.

## Pods

**Logs or Shell button opens nothing.**
Fixed in the release following v0.3.0 — update to the latest version.

**Port forward says the local port is busy.**
Another process (or another CubeLite session) is listening on that port. Pick a different local port or stop the existing session from the pod detail panel.

## Data & privacy

**What does CubeLite send over the network?**
Requests to the API servers of the active cluster and of those you have opened (see "Not checked until you open it" above), to the Elasticsearch and Prometheus you set up, and one request to GitHub at each start to look for a new version. A credential plugin named in your kubeconfig makes its own requests. There is no telemetry.

Still stuck? [Open an issue](https://github.com/massimilianolapuma/cubelite/issues/new) with the app version, macOS/OS version, and what the Logs & Errors console shows.
