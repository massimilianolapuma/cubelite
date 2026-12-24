# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.14.0] - 2026-12-24

### Worth knowing when you update

- **Elasticsearch inside a cluster: enter its credentials once more**, for each context where you saved them. The saved ones do not say which cluster they are for, so they are no longer sent. External endpoints, Prometheus and the ECK user are not affected.
- **Look at the clusters you made writable.** Read-only and writable now belong to a cluster and not to a context name. What you had set goes to the cluster each name means the first time this version sees it.
- **A cluster you have never opened waits for a click** before CubeLite contacts it, when its kubeconfig is a file other than `~/.kube/config` that you did not choose yourself.

### Added

- Select several namespaces at once (#704). In the namespace menu each namespace has a checkbox: the box, or Space, adds or removes it and keeps the menu open; the name, or Enter, shows only that one, as before. A field at the top filters the names, and "Check the 3 shown" takes all it finds. What you check applies once, when the menu closes. Lists, counts, live updates, warnings and logs then show the namespaces selected and no others, with the Namespace column and the grouping of "all namespaces". The top bar shows the first name and how many follow ("shop-api +2"), all of them in its tooltip. The selected ones are listed first, unchecking the last goes back to all namespaces, and one that has left the cluster stays checked and says so. From 20 on the menu says that all namespaces may be lighter; 200 is the most, and the menu says so instead of dropping any. A user who may not list namespaces adds them by name in the same menu.
- Each cluster can reopen with the namespaces it had (#704). "Remember namespaces" in Preferences → Navigation, off by default, brings a cluster's namespaces back after a restart and when you switch back to it; off, every cluster opens on all namespaces as before, and nothing is saved. Turning it on starts from what the active cluster shows. A remembered namespace that is no longer on the cluster is left out: a message says which and what is shown instead, and that cluster's namespace menu keeps saying it until you quit the app. If none is left, the cluster opens on all namespaces. Where you may not list namespaces they come back as they were. Preferences says how many clusters have something remembered, with Forget all beside it; turning the switch off forgets them too.

### Changed

- The deployments of all namespaces come in one request instead of one per namespace, so they are there sooner on a cluster with many namespaces (#704). When the cluster refuses that request, the namespaces are asked one by one, as before.
- Only the clusters you have opened are checked in the background. CubeLite used to ask every context of your kubeconfig for its health each minute, which runs the context's credential plugin and sends its credentials, also for a file just dropped in ~/.kube. It now asks only those you have opened, the active one among them, told apart by name, server and the kubeconfig files that supply the context, its cluster and its user. One never opened says "Not checked until you open it" on the rail and in All Clusters, and "Not opened yet" in the palette; "Contexts watched" counts the checked ones. Opening it once is enough, also after a restart. After the update, the contexts that had answered before go on being checked. CubeLite connects by itself, at the start or when the active context goes, only to a context you have opened before or to one that comes whole from files you chose: ~/.kube/config, KUBECONFIG or your list in Preferences. A context whose user or cluster is defined in another file of ~/.kube waits for you too. With none, it shows All Clusters; it used to connect to the current context of any file in ~/.kube, or to the first in the list. When another file in ~/.kube comes to supply the active context, its server or its credentials, that cluster is closed and a message names the file; also during a switch to another cluster, where a Cancel then ends on All Clusters. When it is the cluster you are switching to, the switch ends where it started, with its port forwards and logs, and a message says why. With no cluster open, every view says "No cluster open" and leads to All Clusters, and the sidebar and the palette count nothing.

### Fixed

- A cluster behind an HTTP or SOCKS5 proxy can be reached (#807). A `proxy-url` in the kubeconfig, or `HTTPS_PROXY` in the environment, made every request fail. Lists, live updates, logs, the shell and port-forwards now go through the proxy: `http://`, `https://`, `socks5://` or `socks5h://`, with a user and password if it asks for them. As with `kubectl`, `HTTPS_PROXY` (`HTTP_PROXY` for an `http://` server) counts for a context without a `proxy-url`, `NO_PROXY` leaves servers out, and a cluster on this computer never uses it. On macOS and Linux an app started from the Dock or the desktop does not see the variables of your shell: use `proxy-url` there. A proxy that cannot be used is named with its context and the problem, never with its password. The open connections to Elasticsearch and Prometheus inside a cluster are opened again when its proxy changes.
- A kubeconfig that cannot be read is reported with the line and the problem only. The message quoted the lines around it, or the value found where another kind was expected, which can be a token or a password.
- A Helm release that unpacks to an enormous document no longer takes the app's memory. Its Secret is small, but compressed data can grow a thousand times, and opening the Overview or the Helm view unpacked it all, for every past revision too. CubeLite now keeps only the few texts it shows, stops reading at 32 MiB, and reads only the latest revision of each. A release over that stays in the list, with "too large to read" in the Chart column, and is not read again until it changes.
- A pod that writes without ever ending a line no longer takes the app's memory, and what it writes is shown as it comes. CubeLite used to wait for the end of the line, however long, with nothing on screen. A line over 256 KiB is now shown in parts, each with the time and level of the line and a mark, "part 1, continues", then "part 2, end". An export joins them again, also when the lines of several containers are mixed; it marks a line whose beginning is no longer in the view, "[part 3]", and "Export visible" with a filter writes the whole line when one of its parts matches. A log view also holds at most 32 MiB of text, the oldest lines leaving first, beside the number of lines it already had as a limit.
- Log lines with bytes that are not UTF-8 are shown, with � in place of those bytes. They were left out without a word.
- One log line can no longer hide the newer ones in JSON and ECS mode. A line nested some two thousand levels deep broke the view, on Windows: the lines after it, from any pod, were not shown until it had left the list. A line nested over 100 levels is now shown as text, with a note that says so, and a line that cannot be drawn for any other reason costs its own row only, with a note in every mode and an entry in the console that does not quote the line. A long run of brackets wraps like the rest of a line. A level named "constructor" no longer passes for a log level.
- A log line with thousands of fields, or with a match of the search at every other character, no longer stops the app. In JSON and ECS mode a row shows the first 50 fields and the number of the others, "… and 1,951 more fields"; a search that finds something in those names the field, "(match in user.id)". An opened line shows 500 fields, with a "Show more" button, and its objects start closed when together they hold more than 500. The search marks the first 1,000 matches of a line, and marks the right letters after a character such as "İ".
- A kubeconfig change that makes the active context another server leaves nothing of the old one on screen. A context is a name: another file added in Preferences can win it, or its own file can be edited to point elsewhere. The app then went on showing the old server's rows, panels and revealed values, and a scale, a restart or a delete made from them went to the new server. The app now reads the new kubeconfig before it takes it over, and in one step leaves the old server as a switch does: a scale not sent yet is dropped, dialogs, panels and editors close, port forwards and logs stop, and the lists are loaded again on the view you were on. A message says so. A switch running to such a context starts again on its new server, and a cancelled one that goes back to it opens it anew. What happened on the old server is told as "on the previous server of" the context. A change that leaves the active context as it is closes nothing, and the namespaces remembered for a cluster are not touched.
- A change never reaches a server other than the one whose data you acted on (#808). A kubeconfig edited while a scale was about to be sent, or in the instant before CubeLite noticed the edit, could send a delete, a restart, a YAML apply or a drain to the server the context had come to mean. Every change now says which server and which kubeconfig files it was meant for, and is refused when the context means something else by then, or is gone: "prod-aks now means another server in the kubeconfig. Nothing was done." The same address is not enough: another certificate authority, proxy, TLS server name or credential plugin is refused too, while a renewed token, client certificate or password is not. The lists then load again, and one message says both. The same holds for a dry run, a shell, a Secret's value that is revealed, copied or exported, and the credentials taken from ECK. A drain still running on the server a context had before is told, and can be shown and stopped, also after the window reloads; its node is uncordoned from a context that means that server.
- Read-only, writable and the environment you set belong to a cluster, not to a context name (#809). When the kubeconfig gave a name another server, that one inherited them: a production cluster could start writable because a test cluster of the same name had been made so. The other server now starts as a cluster never seen, read-only when its name says production, or when any cluster that name has had is read-only or set by hand as production; the app then says why. A cluster seen before keeps its own setting. A timed unlock ends, and what you set for the first server is there when it comes back. The same address with another certificate authority is another cluster. A server written another way, or a local one that only changes port and keeps its certificate authority, is the same. A local cluster that you delete and create again gets a new authority: the environment you set for it is to be set again, and if it was read-only it asks for one unlock. When the authority's file cannot be read, changes are refused and the message says so. What you set in 0.13.0 or before goes to the first server CubeLite sees for each context after the update, even if the name was moved to another cluster while the app was closed: check the clusters you had made writable.
- A port forward still starting when you switch cluster is stopped once it has started, and a message says so. It used to stay open, listed under the new cluster while it led to the old one, on a pod that need not exist there. A cancelled switch still keeps the forwards.
- A few cases of a kubeconfig that changes while CubeLite is busy are right. A Cancel back to a cluster that changed finds its custom resources and integrations again; a switch started from All Clusters lands on the cluster; a list changed in Preferences is watched also when a file changes at the same moment; and the port forwards and logs of a cluster that is gone from the kubeconfig stop when a switch away from it is cancelled.
- A log closed while it was still opening no longer goes on streaming in the background.
- The Deployments list and the Overview name the namespaces they leave out (#704). With all namespaces shown, the deployments of a namespace you may not list, or that did not answer, were missing without a word. A line above the list now says which namespaces are not shown and why, with a Retry when asking again can help; of many it names three and opens the others on a click or from the keyboard. The deployments of all namespaces no longer need the namespace list when the cluster lets you list them. A list that could not be loaded at all has no figure in the sidebar, on the Overview, on All Clusters and in the namespace menu, where it counted as zero; the Overview says which lists are not loaded, or not up to date.
- A user allowed to list only some namespaces can use the cluster (#764). A cluster that refused the list of all pods, or the list of namespaces, was shown as "Cluster unreachable", with no way past it. A refusal now counts as an answer: only a cluster that does not answer, or does not accept your credentials, is unreachable. If you may not list pods in every namespace, the cluster opens on the namespace its context has in the kubeconfig, and says so; choosing "all namespaces" afterwards is respected. If you may not list namespaces, the namespace menu has a field to type one in, with the context's own always offered. A list you may not see says so, with a button to choose a namespace; so do the deployments of all namespaces, which need the list of namespaces. The sidebar and the Overview no longer count such a list as zero. A live update stream the cluster refuses is tried again after a pause that grows from about a second to at most a minute, instead of without pause.
- Preferences opened with its shortcut while a menu is open closes the menu, and gives the focus back to the menu's button when it closes (#704). The menu used to stay open on top of Preferences.
- The namespace menu of a user who may not list namespaces opens with the current namespace in view (#799). With many names it could open at the top of the list, the current one out of sight below.
- The All Clusters button of the rail, while its dashboard is on screen, and the profile whose pins Preferences → Profiles shows carry the short bar in the cluster's colour that marks where you are elsewhere (#769). A pale fill alone, 1.3:1 to 2.1:1 against what is around it, used to say it. In a contrast theme the All Clusters button is now highlighted as well: nothing showed there that it was the current page.
- An unchecked checkbox can be seen on Linux (#785). Its outline, drawn by the system, had 1.6:1 to 1.9:1 contrast with the dialog, under the 3:1 a control needs. CubeLite now draws the checkbox itself, the same on every system: the outline of the fields beside it when unchecked, the cluster's colour with a tick when checked, in both themes; a contrast theme's own colours are used where one is on. Its size, its label and the keyboard work as before.
- The drop-down fields have the same outline and shape on every system (#782). In the log toolbars (lines, history range, log view, workload) they had square corners and, on macOS, no outline, a pale fill alone telling them from the toolbar at 1.2:1; on Linux, a grey box with a faint one. They are now the pill the search field beside them is, with a 3:1 outline in both themes. Those in Preferences lost their round corners on macOS, and on Linux showed a second, grey box behind the field. The arrow is now drawn by CubeLite, in the colour of the text, and a long value stops before it; the list that opens is still the system's, and a contrast theme keeps the system's arrow. On Windows only the arrow changes: it is slightly heavier.
- What you are looking at in a detail panel stays in place when something above it grows, on every system (#788). On macOS and Linux, and in some window heights on Windows, a deployment's rollout history that arrived after you had scrolled down pushed the panel's actions out of view, from under the pointer.
- On Linux, a text field that Tab or Shift+Tab brings into view in a detail panel or a dialog shows its whole focus ring (#784). The field used to stop flush with the edge it came from, with that side of the ring hidden under it: the port fields of a pod, the profile name in Preferences, the requests and limits of the resources editor. On every system the panel or dialog now scrolls by the few pixels of a ring that are missing, and only then: not when the ring is already whole, not under a mouse press, and not again when you scroll the field away.
- On macOS and Linux, the command palette opened with ⌘K in the instant after a click on a menu's button gives the focus back to that button when it closes (#786). The menu had not taken the focus yet and those systems do not focus a clicked button, so Esc left the focus nowhere.
- The username, password, API key or token of an Elasticsearch or Prometheus on your own computer (`http://localhost:9200`, `http://127.0.0.1:9090`) no longer passes through an HTTP proxy. With a proxy set in the environment or in the system settings, those requests went to the proxy in clear text, although plain http is accepted for them only because they stay on the computer. Every other address uses the proxy as before.
- A port-forward keeps its local port until you stop it. When the computer had no room for one more connection, the forward ended without a word: it stayed in the list, and another program could take its port, where the searches in an Elasticsearch inside the cluster could still send their credentials. It now waits a moment and goes on.
- The credentials saved for an Elasticsearch inside a cluster are sent only to the cluster they were saved for. They were tied to the context's name and the service: if the context came to mean another cluster, in another kubeconfig or in the same file written again, a search sent them to the service of the same name there. They are now also tied to the cluster itself: its server address, its certificate authority and the UID of its `kube-system` namespace. A cluster on this computer or at a private address, with a certificate authority of its own, can change address and keep them, as minikube, kind and k3d do at each start. When the credentials are for another cluster nothing is sent, and the search and Preferences → Integrations ask for those of this one. When the cluster cannot say which one it is, because it does not run or your user may not read that namespace, credentials saved with its UID are not sent either, and the app says so. Clusters behind one gateway, with one address and one certificate authority, are told apart by that UID; where your user could never read it, by the command that signs you in, with its arguments and environment, and two with the same command, or with none, still pass for one. Credentials are not saved for a cluster on this computer, or one whose certificate the kubeconfig does not verify, while the namespace cannot be read. **Credentials for an Elasticsearch inside a cluster saved before this version must be entered once more**: the app says so at the first search. An external Elasticsearch, a default endpoint, the ECK user and Prometheus keep working as saved.
- A kubeconfig file written again so that a context means another cluster no longer leaves the integrations on the previous one. The open connections to Elasticsearch and Prometheus inside the cluster, and the forwards to Kibana and Grafana, are closed and opened again on the new cluster at their next use; if the cluster is the same they are kept. A forward that is open, as for a Kibana tab in the browser, is closed only when the cluster is known to be another. While that cannot be told each click opens a new one, and the last five stay open.
- A cluster filter with a value but no field is refused with the Fluent Bit fields. It used to be left out without a word, so on an Elasticsearch shared by several clusters the search, and Open in Kibana, showed the logs of all of them. Preferences → Integrations now says that the field is missing and does not save until it is there; a filter saved before is refused by the search with the same explanation. With the ECS fields a blank field still means `orchestrator.cluster.name`.
- Saving an Elasticsearch or Prometheus endpoint no longer deletes its credentials when the app could not read, or had not yet read, how you sign in. The form showed "No authentication" then, and saving another field removed the stored key. It now says "Checking…" or "Not known", and the credentials change only when you choose another authentication or type new ones. Credentials left from another endpoint, which made the search fail, are now shown as such and removed when you save "No authentication".
- What you type in Preferences → Integrations while a save is under way stays there, and closing Preferences asks before it is lost. It was replaced by what had been saved, or counted as saved.
- Credentials for an external Elasticsearch over plain http on another computer are refused when you save them, as for Prometheus. They were saved, and refused only at the first search.
- An answer of Elasticsearch or Prometheus that is too large is refused while it is read, instead of filling the memory of the computer. The limit is 64 MiB for a page of log history, 32 MiB for Prometheus and 4 MiB for each chart of a Metrics section, far above what they normally send. The message says that it was too large and to narrow the time range or the namespaces, and the connection stays open. A long error text of either is cut to 200 characters.
- Restart asks before it deletes a pod that would not come back. A restart deletes the pod and its controller creates it again; a pod created by hand has no controller, and Restart removed it for good at the first click. It now opens the Delete confirmation, which says that the pod will not come back; Delete says so too. A pod with a controller restarts at once, as before.
- The dialog that makes a cluster writable names all it allows. Roll back, cordon and drain were missing from its list.
- A drain stops when its cluster becomes read-only. Once started, it went on evicting pods after the timed unlock had ended, or after you pressed Make read-only. It now stops before the next eviction, and the drain, its toast and the node's panel say that the cluster became read-only, how many pods are gone, how many more are still terminating, and that the node is still cordoned. The review warns when the unlock has less time left than the 10 minutes a drain can take; you can still start it.
- A cluster's settings no longer wait forever for another CubeLite. If a second one was stopped while it saved, every change to a cluster in the first hung with no word. The app now waits two seconds, then says "Another CubeLite is saving its settings: try again, or quit it if it does not respond.", and nothing is changed; neither of the two overwrites what the other saved, except in a folder whose file system has no locks (some network folders), where two changes saved in the same instant can still lose one. A cluster you make read-only refuses changes from the click; if that cannot be saved yet a message says so until it is, and the app saves it as soon as the other CubeLite is done, or when you quit. Changes to clusters are not held up meanwhile. An access written by a newer version, or a cluster's entry this one cannot read, now reads as read-only, not as writable. On macOS and Linux the app's settings can be read only by you, also those an earlier version left open to others.
- "Cluster unreachable" goes away by itself when the cluster answers again (#796). It stayed until Retry or a switch, also when a namespace chosen in the top bar, or the timed refresh, had loaded the lists behind it. Any load the cluster answers now ends it and starts the live updates, as Retry does. The timed refresh asks only on a cluster that has been connected: after a connection that failed, the lists are not asked for again until you do. And a Retry or a switch on a cluster that does not answer no longer ends "Connected" when the lists are asked for again meanwhile; after 35 seconds without an answer it ends "Cluster unreachable" and says so. The timed refresh no longer sends another request while one is still running, unless that one has gone 35 seconds without an answer.
- The Logs view offers the StatefulSets of the namespace you change to while the workload lists are still loading (#798). They could be missing from the workload menu for as long as the view stayed on that namespace. They are also back, with the Jobs, when you cancel a switch that had just started.
- When the app opens on the namespace of the kubeconfig context because you may not list every namespace, it says so also if the first load of that namespace got no answer (#804). The message, and what "Remember namespaces" stores, now come with the first load that succeeds; until then nothing said why only that namespace was shown. If you choose a namespace or start a switch before that, nothing is said or stored.
- Vietnamese and some Cyrillic letters in names, logs and YAML are drawn in the font of the text around them (#810). The page's security policy blocked the smallest font files, so those letters came from a system font.
- In a contrast theme the edge around a text button such as "Forget all", "Set up" or "Logs in Kibana" no longer cuts its first and last letters (#805). Nothing changes in the other themes.

### Security

- The updater installs a new version only when its signature names that version. Before, an update signed without a version number, as the ones up to v0.4.2 were, was accepted under whatever version was announced, so whoever could change the announcement, without holding the signing key, could have put an old build in place of a new one. Updating from any version to this one works as before.
- A log window can do only what it needs. A pod's log popped out into its own window had every permission of the main one. It can now read its log, its history and the pod's containers, export, open Kibana and close itself, no other window; anything else, from an update to a change to a cluster, is refused by the backend, and a window the app does not know is refused everything.
- No window can leave the app. A navigation to any address but the app's own page is refused, in the main window and in the log windows, and the page's security policy now also forbids frames, plug-ins, a form sent to an address and a changed base address. Links to Kibana and Grafana open in the browser, as before.

## [0.13.0] - 2026-12-10

### Added

- Copy a Secret value, or save a whole Secret as a `.env` file, without the value ever reaching the window (#661). Each key has a Copy button (Copy base64 for a binary value; still there for a text too large to show) that never reveals: the backend reads that one value and writes the clipboard itself, and the button reads "Copied" for 2 seconds. After the time set in Preferences → Secrets, now "Hide a shown value, and clear a copied one, after", the clipboard is cleared if it still holds what was copied, never if you have copied something else since; a new copy replaces the pending clear, Never leaves the clipboard alone, and a pending clear also runs when the app quits or restarts after an update (not after a crash or a kill). The copy is marked "do not keep" for clipboard history: Windows clipboard history and cloud sync, the convention clipboard managers follow on macOS and Linux; on macOS it also stays on this Mac, kept off Universal Clipboard. A clipboard manager that ignores the mark can still keep it, which the app cannot prevent. A new Export column has a `.env` button per Secret (none for a Helm release): its confirmation says, from the list alone, how many values will be written in plain text, which keys are left out and why (a binary value, a key that is not a variable name), and that the file is written for a shell (`set -a; . ./name.env`); the system's save dialog opens from the backend, and the file is readable only by you on macOS and Linux. The toast names the count, the Secret and the path.
- Read a ConfigMap's values one key at a time (#668). The ConfigMaps view lists each ConfigMap's keys under it, with the size of each value, as the Secrets view does; nothing is masked and nothing runs on a timer. Show reads that one value from the API server at that moment and shows it under its key, line breaks kept (past eight lines it scrolls inside the row); Hide drops it, and so do leaving the view, switching namespace or cluster, and a change of the ConfigMap. Several keys can be shown at once. Copy never shows the value: the backend reads it and writes the clipboard as any copy (no "do not keep" mark, no clear), and a pending clear of a copied Secret value is dropped, since the clipboard no longer holds it. A `binaryData` key reads "binary" and is copied as base64; a text over 64 KiB reads "too large to show" and can still be copied; an empty value reads "empty". The list no longer carries the values to count them: it carries the key names and sizes.
- Environment labels for clusters: detected from the context name (dev, test, staging, prod and their variants) or set by hand, shown on the active cluster and in Preferences → Clusters (#662).
- Read-only clusters: production clusters start read-only, enforced by the backend; make one writable for 5 minutes, 15 minutes, an hour or always from the cluster menu or Preferences → Clusters, with a confirmation you can turn off. Write controls stay visible and say why they are off (#662).
- A deployment's rollout history, and the rollback to an earlier revision (#663). The deployment panel has a History section: the revisions newest first, the current one marked, each with what it changed from the one before (an image tag first), its change cause, "was N" for a revision a rollback brought back, the pods an older revision still runs, and how many old revisions Kubernetes keeps. A revision opens its comparison with what runs now, field by field (images, environment, requests and limits, ports, command and arguments; a variable read from a Secret shows its reference, never its value) and every other difference of the pod template as YAML. From there, Roll back to revision N goes through a review, as the resources editor's: the changes in the rollback's direction, the rollout it starts, the number the revision takes, what Argo CD, Flux or Helm will do next, a rollout in progress it replaces, and the override mark when the rollback moves the values CubeLite set; Roll back is enabled once the cluster's dry run accepts it, and the toast names the cluster when it is no longer on screen. The write carries the generation the review was built on, which a rollout's status updates do not move: if the deployment's spec changed meanwhile, the review is built again, says so, and asks again. A paused deployment, a revision whose template is already the current one and a read-only cluster each say why there is no rollback; only the pod template and the change cause are written, never another annotation.
- Preferences → Updates names the installed version ("CubeLite 0.12.0 installed"), as text you can select and copy into a bug report (#721).
- A cordoned node is recognisable at a glance, and its taints are listed (#664, part 1). In the Nodes list its Status reads as `kubectl get nodes` does, "Ready, SchedulingDisabled", in the attention tone: it is healthy but takes no new pods. It has its own Cordoned status chip and sorts between Ready and NotReady; a NotReady node stays a failure, cordoned or not, with ", SchedulingDisabled" after it. The node panel says "Ready · cordoned", with "Takes no new pods." under it, and a Taints section lists each taint as `key=value` (or the key alone) with its effect, the cordon's own `node.kubernetes.io/unschedulable` included; a node without taints has no such section.
- Cordon and uncordon a node from its panel (#664, part 2). The node panel's footer offers Cordon, or Uncordon on a cordoned node: one write of `spec.unschedulable`, with no confirmation, since the pods the node runs are untouched and it undoes in one click. The button is pending while the write runs; the toast says "aks-pool1-1 cordoned: it takes no new pods." or "uncordoned: it takes new pods again.", and names the cluster when it is no longer on screen. The Nodes list is then read again, so the list and the panel show the new state. A refusal is the cluster's words; one of RBAC reads "You are not allowed to change nodes on prod-aks.". On a read-only cluster both buttons say why they are off, under the footer's notice with the way out.
- Drain a node from its panel, through a review, with each pod's progress (#664, part 3). Drain… opens the review of every pod on the node, in every namespace, in kubectl's groups: evicted and recreated by their controller, deleted for good (no controller), finished, and left in place (DaemonSet and static pods); a pod that loses emptyDir data names its volumes and comes first in its group. It lists the disruption budgets that cover the evicted pods, what each allows now and which pods will wait, the room the recreated pods need against what the other schedulable nodes have free (a sum by requests, not a scheduling check), the AKS, EKS or GKE node pool, and what happens. A part it cannot read is named as not checked; without the node's pods there is no review and no drain. When a pod is deleted for good or loses emptyDir data, Drain waits for a box that names those numbers; a budget that holds pods back and room that is short are summed up beside it. The drain cordons the node first, unless it is cordoned when the drain starts (a node uncordoned since the review is cordoned again), then evicts the reviewed pods through the Eviction API, at most 5 requests at once, each with its UID as a precondition; a pod a budget holds back is asked again every 5 s for up to 10 minutes, and a pod counts as gone once it no longer exists or has a new UID. A pod that arrived on the node after the review is named, not evicted, and keeps the drain from ending drained. Each pod shows its state in words and a shape: waiting, evicting, waiting for its budget (with the retry and the time left), terminating, gone, or refused in the cluster's words. Stop asks for nothing more, even when pressed while the drain is starting; Close hides the view and the drain goes on, its line in the node panel showing it again, and a toast at its end names the cluster when it is no longer on screen and shows the end on request. A reload of the window finds the drains still running. It ends drained, or not finished with each pod still there and why, offering Retry (a new review), Uncordon and Close; the node stays cordoned either way. On a read-only cluster Drain… says why it is off; Stop always works, since it writes nothing.

### Changed

- Secret values stay in the backend until you ask for one (#661). Opening the Secrets view or the Overview no longer sends any value to the window: the list carries each key's name, the size of its value and whether it is binary. Each key has its own Reveal, which reads that one value from the API server at that moment; a shown value hides itself after the time set in Preferences → Secrets (15 s, 30 s, 1 min, 5 min or Never; 30 s by default), and also on Hide, when you leave the view, switch namespace or cluster, or when the Secret changes. A new time applies to the values already shown, counted from when each was shown, and a value whose time passed while the computer slept hides as soon as the window is back. A binary value reads "binary" and a text over 64 KiB "too large to show", with no Reveal; a Helm release Secret's key reads "Helm release payload, shown in Helm". A shown value takes a line of its own under its key, as wide as the row. The per-Secret Reveal column is gone.

### Fixed

- The selected row of a list, the current row of the sidebar and the open log tab each carry a short bar in the cluster's colour, so you can tell where you are without relying on a pale fill (#645). The fill alone has 1.2:1 to 2.2:1 contrast with what is around it, too little for many eyes and screens; the bar has at least 4.4:1, on the fill and around it, in both themes and every cluster colour. Nothing moves when a row is selected. A list that scrolls sideways keeps the bar and the name in place at its left edge: there the name now keeps its usual gap from the edge, where it used to sit against it. In a contrast theme the bar takes the system's highlight text colour.
- At the smallest window (800 × 600) with the log panel open, every action of the pod, deployment and node panels can be scrolled to and clicked, however tall the log panel was left and with the update and integrations banners showing (#637). The log panel now gives way to the window: it shows less of its saved height when the window cannot hold it, down to its tab strip, toolbar and four lines; only then does the list beside the detail panel get shorter, and never below room for the panel's heading and a body that scrolls to its actions. Dragged up to its maximum, the log panel used to take that whole row, leaving the panel no height at all and running past the window's bottom edge. A drag of its edge starts from the height shown, so the edge follows the pointer at once. Larger windows look as before unless the log panel is dragged up that far.
- A context named like a JavaScript object key (`constructor`, `toString`, `__proto__`) gets its identity colour, where its avatar had none and the window kept the previous cluster's tint (#609).
- A scale made with the replica stepper goes to the cluster it was made on: switching cluster before it is sent drops it, where it used to scale the deployment of the same name on the new cluster (#682).
- An action goes to the cluster it was started on, whatever cluster is active when it ends (#685). A cluster switch (⌘1–5 or the rail) closes an open Delete pod dialog, where confirming it after the switch used to delete the pod of the same name on the new cluster; a delete already confirmed still goes to the cluster it was opened on, and its button takes no second click while it runs. A YAML editor reads and applies to the cluster it was opened on. A delete, restart, scale, YAML or resources apply still running no longer shows as running on the same-named object of the next cluster, nor locks its replica stepper, nor closes the panel opened there; when it ends on a cluster that is no longer on screen, its toast names that cluster (a YAML apply ended by a switch says so in a toast too, where it used to end silently) and the lists on screen are not reloaded for it.
- A Secret or ConfigMap value is read and copied on the cluster it was clicked on (#690). A copy that ends after you switch cluster, change namespace or leave the view no longer ends silently: a toast says the key and its object were copied, names the cluster when it is no longer on screen, and for a Secret says when the clipboard is cleared; a copy that fails then says why in a toast.
- A Secret's `.env` save that ends after you switch cluster no longer reads as the new cluster's: its toast names the cluster the Secret was read from, whether the file was saved or not, and while it runs it no longer holds Save on the cluster you switched to (#689).
- The namespace chip in the top bar shows a namespace of up to about 16 characters whole from a 1100 px window, in both densities: its "Namespace" label gives way first (still read out by a screen reader), where the value used to be cut, `kube-system` reading "kube-sy…" (#683).
- Cancel on the connecting overlay (or Esc) goes back to the cluster you were on, wherever the switch had got to (#693): that cluster is active again with its namespace, view, open panel, filters, sort, collapsed groups and status chips, its lists reload, its watches and auto-refresh restart, its log panel and port-forwards keep running, and if the switch had already written the new context to the kubeconfig, yours is written back. Cancel used to leave you on the new cluster with empty lists and nothing refreshing, or on yours with its lists emptied or no longer updating, and it closed your logs and port-forwards. With no cluster to go back to (the first connect, or a cluster gone from the kubeconfig), the new one stays, on the unreachable screen with Retry.
- A cluster switch whose context cannot be written to the kubeconfig no longer leaves the cluster you were on with empty lists that never update (#711): the toast still says why, and that cluster's lists reload and its watches and auto-refresh restart, as after a Cancel.
- The top bar no longer says a cluster you are switching to is Connected before it has answered (#712): once it is the cluster on screen it reads Connecting until its check answers, then Connected or Unreachable. A Cancel shows the state of the cluster you return to at once.
- A list whose columns need more room than the window has now shows that it scrolls sideways, where a column cut at its edge used to read as clipped (`kubernetes.io/d` in Secrets at 800 px): while a column is hidden on the right, the right edge of the list fades up to a fine line, and once it has scrolled, a fine line marks where the columns pass under the name column (in Events, which has no column that stays, the left edge of the list). The lines are stronger with more contrast and follow the system's colours in a contrast theme. The same for every list, generic kinds and custom resources included; no column is dropped (#679).
- A native sidecar (an init container with `restartPolicy: Always`) has its card in the pod panel, marked "sidecar" as in the deployment's Resources section, with its image, whether it is ready and its requests, limits and usage (#653). It used to be missing from the pod, though the deployment listed it. Ready in the pod list and the pod panel now counts the sidecars as `kubectl get pods` does (3/3 for two containers and a sidecar, where it read 2/2), a pod is ready only once its sidecars are, and its restarts include theirs; a plain init container still has no card and is not counted. The deployment's Resources section now also shows a sidecar's usage, which the pods did not carry before.
- Esc on an open menu closes the menu only (#635). With a detail panel open, Esc on the namespace menu, the cluster menu (and its "Make writable for" submenu), the profile menu, a pin's menu or the panel's own "Make writable" menu used to close the panel behind it too, and Esc on the "Make writable" menu in Preferences → Clusters closed Preferences; the next Esc now closes the panel, or Preferences. The log toolbar's container picker and "More log options" menu now close on Esc, focus back on their button, where Esc closed the pod panel and left the menu open; in the pop-out log window they did not close on Esc at all.
- The onboarding and the palette with no context, or more than five (#630). With no kubeconfig context, the first step no longer shows the success check beside "0 contexts found": it reads "No kubeconfig context found", with a warning mark, and says where CubeLite reads the contexts (the files listed in Preferences, else those in KUBECONFIG, else ~/.kube/config and the other kubeconfig files in ~/.kube); the clusters step, an empty list until now, says to add a context or pick another file, with Open Preferences on the kubeconfig files. A kubeconfig that cannot be read (invalid YAML, say) reads "Could not read the kubeconfig" with the error, and the clusters step says to fix the file or pick other files; a custom list that could not be loaded shows its files, not ~/.kube/config. Once a file added from there brings contexts, closing Preferences puts the focus back in the onboarding, where it used to be left on the page. With more than five contexts the clusters step lists the first five, as before, and says "and 9 more" under them, so the count and the list agree. The onboarding keeps one height on every step, so Skip and Continue no longer move under a still pointer (Continue moved by up to 73 px). The palette has no "Switch cluster" heading when there is no cluster under it.
- ⌘K (Ctrl+K) over an open dialog opens the command palette above it (#629). Over Preferences, the onboarding or a dialog such as Delete Pod or Drain, the palette used to open behind it, only its edges showing while its input took the keys, and the first Esc closed it unseen. It is now drawn above every open dialog, Tab stays inside it, and Esc closes it alone, leaving the dialog open with the focus back where it was. A view chosen in it (a resource, All Clusters, Tail logs, a pod's logs) closes the dialogs first, so the view is what shows; a dialog that cannot close yet (an edit being applied) stays in front and the view stays as it is. Preferences and Integrations settings open over the dialog, or go to their section when Preferences is open already, and a cluster row switches as ⌘1–5 does. ⌘, and ⌘1–5 pressed with the palette open close it first, so Preferences or the connecting overlay is what shows; the connecting overlay is now drawn above every dialog and holds the keyboard while the switch runs, with Cancel in reach and Esc cancelling it, whatever is open under it (Enter or Space no longer presses the control that had the focus under it); and a menu left open when the palette opens closes, the log toolbar's container picker and More log options included (now menus for a screen reader too), where it used to stay above the palette, out of reach.
- A kubeconfig created while CubeLite runs is read without a restart (#740). Started with no kubeconfig at all (no `~/.kube/config`, no `KUBECONFIG`), the app watched nothing, so the `~/.kube/config` the onboarding asks for changed nothing until the next start. What is watched now follows where the contexts come from, whether they loaded or not: the files listed in Preferences, the files in `KUBECONFIG`, or by default `~/.kube/config` and the other kubeconfig files in `~/.kube`, so a new kubeconfig file there (`team.yaml`, say) is read too, while the files other tools keep there (gke-gcloud-auth-plugin's token cache, kubectl's `config.lock`) are not taken for a kubeconfig change. A folder that does not exist yet, cannot be watched yet, or is removed and created again is looked for every second and watched once it can be. A `KUBECONFIG` that names a file that cannot be read no longer reads as "No kubeconfig context found" when `~/.kube/config` is missing: the onboarding says "Could not read the kubeconfig" with the parse error, the file and KUBECONFIG as its origin. With no kubeconfig at all, All Clusters reads "No clusters yet" rather than "Could not read the kubeconfig". A custom list in Preferences that fails to load at startup is shown there too, not only in a toast. A missing kubeconfig is told from one that cannot be read by the kind of the error, no longer by its words.
- The log toolbar's container picker and "More log options" menu work from the keyboard, as the app's other menus do (#748). Opened with Enter, Space or the Down arrow, the focus is on their first item, where it used to stay on the button; the Up and Down arrows move it (round the ends), Home and End go to the first and last item, a letter goes to the next item that starts with it, Enter and Space choose (Timestamps and Wrap lines are switched on or off, and the menu closes, as after any choice), Esc closes the menu with the focus back on its button, Tab closes it and moves on, and ⌘F (Ctrl+F) closes it and goes to the search field. In the log panel and in the pop-out log window alike. They are now drawn as the app's other menus: an item's text is muted until it is highlighted, and a click outside closes them.
- Dependency audit (#706): `cookie` 0.18.3 (RUSTSEC-2026-0594), `kube` 4.2.1 (RUSTSEC-2026-0600; CubeLite uses rustls, not the affected `openssl-tls`) and `url` 2.5.9 (RUSTSEC-2026-0592) in the Rust lockfile; `cross-spawn` 7.1.2 in the pnpm lockfile, which closes its Windows command and argument injection advisories (GHSA-m6qr-m48x-3xhh). `cross-spawn` reaches the tree only through `eslint`.
- Closing Preferences, or switching cluster while it is open, no longer loses unsaved edits without a word (#747). With an Elasticsearch or Prometheus form changed and not saved (a cluster filter carried over by Override included), a profile name typed and not created, a rename not confirmed, or environment names that would not save as typed (a word another environment has, or one that is not letters and digits), every way out of Preferences (Esc, ✕, a click outside it, "Show first-launch onboarding again", a view chosen in the command palette) first asks "Discard unsaved changes?", naming each one and where it applies ("Elasticsearch for prod-aks", "for every context" for the default endpoint), and for environment names why. Environment names that would save as typed are saved when Preferences closes, as leaving the field does, with no question. A cluster switch (⌘1–5, the palette, the rail) asks the same about the integration forms, which reload for the new cluster, and says "switch to staging"; a switch asked while the question is up replaces it. Keep editing, which has the focus and is also what Esc gives, leaves Preferences open with the focus back where it was (or on the first unsaved form, scrolled to it) and drops what was asked: the palette's view, the switch, and the onboarding or dialog under Preferences stay as they were. Discard changes does what was asked: Preferences closes, or stays open on the new cluster after a switch, the focus back where it was once the switch has ended. The question follows what is still unsaved: an edit saved meanwhile leaves the list, and with nothing left the close or switch goes on. With nothing unsaved Preferences closes as before.
- A kubeconfig reached through a symlink is reloaded when it changes (#751), as in a dotfiles setup: a `~/.kube` that links to a folder elsewhere, a `~/.kube/config` (or another kubeconfig in `~/.kube`, a file in `KUBECONFIG` or in Preferences) that links to a file in another folder, a chain of links, and a home whose path goes through a link. On macOS the changes are reported under the real path, which the watch did not take for the kubeconfig's, and a file a link points to changes in its own folder, which nothing watched. The watch now also watches the folder of each link's target, takes a change under a real path back to the kubeconfig it is, and follows a link pointed elsewhere (`ln -sf`, or `~/.kube` moved to another folder) within a second, reading the kubeconfig again. A link whose target does not exist yet is followed once it does; a link loop is ignored. Changes to the other files of a dotfiles folder are not taken for a kubeconfig change.
- The log panel keeps the height it was left at, however many lines it holds, and its lines scroll inside it (#770). In the Chromium engine (the one WebView2 uses on Windows), as measured in the test builds, its card grew with its lines (at 1280 × 800: 280 px with 5 lines, 1312 px with 60, 6112 px with 300) and ran past the window with nothing scrolling. In the WebKit engine (the one the macOS and Linux apps use), the panel never gave way to a short window, so at 800 × 600 a tall saved height ran past its bottom edge. In both it now shows less of its saved height when the window cannot hold it, down to its tab strip, its toolbar as wrapped and four lines (under History's strip too), and following keeps the newest line in view when the panel or the window gets smaller, even when no new line arrives.
- The lists follow a busy cluster live (#765). While pods or deployments change more often than every 300 ms (a rollout, a crash loop, a large namespace), the watch used to wait for a pause that never came, so the lists moved only with the timed refresh, or not at all with auto-refresh off; they now reload at least once a second while the changes last, and a single change still shows 300 ms after it. A reload that takes longer than that is not cut short by the next one: the next runs once it is done, or once it has gone 35 seconds without an answer. After a cluster switch or a namespace change, a reload still due for the cluster or namespace you left no longer runs.
- The log panel's open tab is always in view (#768). With more logs open than the tab strip can show (a third and a fourth at 800 × 600), the tab of a log just opened used to stay out of sight at the end, so no tab on screen was marked open; the same when a tab out of sight became the open one by other means. The strip now scrolls to the open tab when a log opens, when it is opened again from a list (also the log already open, after you scrolled the strip away), when you click a tab partly cut by the edge and when the open tab is closed and another takes over; a tab wider than the strip shows its start. Closing another tab leaves the strip where it is, so the next click lands where the pointer is. A tab whose control takes keyboard focus comes whole into view at once (in a tab wider than the strip, the control itself), and stays in view when the window is resized. The scroll is smooth, and immediate with reduced motion. Collapse and Close stay at the end of the strip, where they used to scroll away with the tabs. While tabs are hidden on a side, the strip shows it as a list does: the end fades up to a fine line, the start has a fine line, stronger with more contrast and in the system's colours in a contrast theme.
- A dialog takes the keyboard focus when it opens, keeps it, and gives it back when it closes (#628, #676, #723). Preferences, the onboarding and every confirmation (Delete pod, Drain, the rollback, the `.env` export) used to leave the focus on the page behind: Tab walked through the lists under the dialog. Now the focus starts on the dialog's title, or on Cancel where the dialog chose it, and never on a destructive confirm; Tab and Shift+Tab stay inside; the page behind cannot be reached; and on close the focus returns to the control that opened the dialog.
- The resources editor's review says the server's answer once, and Apply says why it cannot be pressed (#725). The dry run's "Checking…", its acceptance and a refusal are read by a screen reader as one status that changes, where a refusal used to arrive as a separate alert; Apply and Restore stay reachable by Tab while they are unavailable and name the reason, a read-only cluster included.
- A toast no longer covers the detail panel's actions (#636). With a pod, deployment or node panel open, a toast used to land on Open logs, Shell, YAML, Scale and Rollout Restart until it went away; toasts now sit just above the panel's action row, at every window size, docked or overlaid.

### Security

- The YAML of a Secret is redacted in the backend: every value under `data` and `stringData` reads `REDACTED (n bytes)`, and the `kubectl.kubernetes.io/last-applied-configuration` annotation (which holds the whole Secret after a `kubectl apply`), like any annotation that holds one of the values, reads `REDACTED`. Whether YAML is a Secret is decided by what the API server answered, so a Secret or a list of Secrets is redacted in the YAML of the generic kind views too. Applying a Secret from YAML is refused (#661).
- The generic kind views check the group, version and plural of a resource reference before any request (lowercase letters, digits, `-` and `.`): such a reference can no longer reach another resource through a `/` in its plural (#661).
- An error from listing, watching or reading Secrets no longer quotes an answer it could not read; it names the Secret instead (#661).
- A namespace or object name that is not a valid Kubernetes name is refused before any request, with a message that names the value (its first 80 characters) and nothing else: lists, watches, YAML views and edits, logs, shells, port-forwards, scale, restart, delete, events, Helm releases, metrics, the resource limits editor, revealing a Secret value, the generic kind views and the in-cluster integration tunnels. A crafted namespace such as `shop/secrets/api?x=` could otherwise turn a pod's log request into a read of a Secret (#671).
- Dependency audit (#744): `serde_json` 1.0.157 in the Rust lockfile, for RUSTSEC-2026-0649 and RUSTSEC-2026-0650.

## [0.12.0] - 2026-11-14

### Added

- Deployment and pod panels show each container's CPU and memory requests, limits and current usage (#652).
- Adjust a deployment's CPU and memory requests and limits from its panel, with a capacity check before anything is applied, a server-side dry run, and an override mark that can be restored (#650).

### Changed

- Pod and deployment panels show an image's name and tag apart from its registry path, the tag in bold, so the version that runs reads at a glance (#648).

### Fixed

- An open Deployment or Pod panel no longer jumps back to its top each time the lists reload (during a rollout, every few seconds); it starts at the top only when it shows another object, also one of the same name in another namespace. A reload no longer asks Prometheus for the panel's metrics again, nor fetches its open YAML again (#659).
- A rolling update shows in the Deployments list while the old replicas are still ready: the row says `Updating 1/2` (replicas updated of desired) with the whole progress in its tooltip, and the panel says the same. A healthy rollout is not counted as a problem; one past its progress deadline shows as `Stalled`, a failure; a deployment scaled to 0 reads `Scaled to 0` instead of a warning; missing replicas outside a rollout read `Degraded`. The status filters, the Status sort, the namespace markers and the Overview's healthy count follow the same reading (#660).

## [0.11.0] - 2026-11-13

### Added

- **The app follows your system's accessibility settings** (#632):
  - With **more contrast** asked for in the system (on macOS, Increase
    contrast), secondary text is darker in the light theme and brighter in
    the dark one, and every card, tile, dialog, menu and toast gets a
    visible edge.
  - In a **Windows contrast theme** the states that were told by a fill take
    a system colour, an edge or a shape instead: the selected row, the current
    sidebar item and cluster, pressed filters, the chosen option of a
    segmented control, a switch that is on, the highlighted menu item,
    palette row and log tab take the system's highlight colour; fields,
    toggles, avatars, badges and meters keep an edge; buttons, chips, the
    search buttons and key hints get one too; the main action of a panel or
    dialog stands out from the others; status shapes and icons take the
    system's text colour. Chart lines and their legend keys take the text
    colour, and each series a dash of its own (past eight series the dashes
    come round again); request and limit lines keep their short dash, which
    no series uses. The cluster colour swatches keep their colours and name them
    when you point at one. Rows of a resource list and of the sidebar show
    where the pointer is.
  - With **reduced motion** nothing moves: panels, dialogs, menus and toasts
    appear at once, chevrons and the cluster colour change at once, the
    loading rows and the paused pill stop pulsing, and spinners stand still.
    A busy button keeps its label in view, faded. While metrics reload,
    "Loading metrics" is written beside the still circle; on a first load
    the section says it once, below.
  - The Metrics header no longer moves while metrics load, with or without
    reduced motion.

### Changed

- **Tonal design system, foundations** (#604, #608): colours, fonts and corner
  radii now come from the Tonal tokens. The window takes its colour from the
  cluster you are on, so switching cluster changes the tint of the whole app;
  the All Clusters dashboard keeps the default tint. Fonts are Inter, Space
  Grotesk and JetBrains Mono.
- **New shell** (#611): the title bar and the status bar are gone. A top bar
  holds the cluster chip (name, provider, Kubernetes version, connection state;
  its menu has the server address, Copy and Reconnect), the namespace chip, a
  warnings chip that opens Events, and search. The cluster rail shows health as
  a shape as well as a colour, each avatar carries its own cluster's colour and
  the active one is a filled square. Sidebar rows are pills, sections no longer
  have coloured dots, and counts that need attention carry a triangle or a
  square. The content sits on one rounded card. Default window is 1360 × 860.
- **Controls in the new look** (#613): status is a shape and a word everywhere
  a status pill was used (circle healthy, triangle attention, square failure);
  switches are primary when on, not green; segmented controls, menus, dialogs,
  toasts, tiles, key hints and the pin and group toggles are restyled. A meter
  past 60 % or 75 % shows a triangle or a square and a bold value, and "no
  data" is an en dash. Menus mark the current item with a check.
- **Lists in the new look** (#615): every resource list shares one card: a large
  title with its count, the pin and group toggles, the filter, and rows without
  separators under a column header that stays in place while the rows scroll.
  Status is a shape and a word in every list. Lists with a status get **status
  chips** with counts (Pods: Failing, Pending, Running, Completed); pressing
  chips filters the list. They replace "Needs attention" and "Warnings only":
  Failing plus Pending are the pods that need attention. A number that needs
  attention (restarts, failed jobs) is bold instead of red. When a list has
  more columns than fit, it scrolls sideways and the name stays visible. The
  "logs" chip on the selected pod is gone: Enter on the selected row still
  opens its logs. The top bar stays on one row in a narrow window.
- **Detail panel beside the list** (#617): selecting a pod, a deployment, a node
  or any other object opens its panel as a card beside the list when the window
  is wide enough (about 1320 px), and over the list when it is not. Beside the
  panel the list keeps its five identifying columns; the rest is in the panel.
  The panel leads with the state (a filled block when something is wrong, with
  what explains it), two numbers, then the facts. A deployment is scaled and
  restarted from its panel; other objects get a Summary of every column above
  their YAML. Opening the panel moves keyboard focus to it and Esc gives it
  back to the row; Enter on a pod row and Enter again still opens its logs.
- **Dashboards in the new look** (#619): on All Clusters every cluster card is
  in its own cluster's colour, with its health as a shape and a word; an
  unreachable cluster says when it was last seen, and a card you point at
  turns one shade lighter. The count of pods that are not
  ready or keep restarting is now called "Pods needing attention" (on a card,
  "Attention"): it was labelled "Warnings" but never counted warning events.
  "Clusters online" warns only when a cluster is known to be unreachable, not
  while the others simply have not been checked yet. "No clusters yet" appears
  only once your kubeconfig has been read; if it cannot be read, the page shows
  why instead, and Open Preferences takes you straight to the kubeconfig
  files. The window takes a cluster's colour as soon as you start connecting
  to it. On Overview the resource cards lose their own colours: a count that
  needs attention (pending, failed, degraded) is bold with a triangle or a
  square, and alert severity is a shape and a word. Charts draw their lines in
  five data colours; past five lines the colours repeat with a different dash
  each round. Request and limit lines are dashed and grey. Pointing at a chart
  keeps its legend and adds each line's value to it. "Cluster unreachable"
  leads with the failure and its reason, with Retry as the main action.
- **Logs in the new look** (#623): the Logs view, the log panel and the pop-out
  window share one look, with a toolbar of chips and pill fields and the lines
  on a sunken area. The level is a word in its own column; warning and error
  lines get a faint wash instead of a coloured left edge, and INFO is neutral.
  Following and Paused are a chip with a circle or a pause icon. In a merged
  stream each container has one of five data colours; past five the colours
  repeat with a dashed, dotted or double underline. Search matches are filled
  and underlined, and the current one is outlined and bold. A stream's state
  (streaming, connecting, reconnecting, ended, error) is a shape and a word on
  its tab and in the pop-out. Tail size is a menu, and a size reached with
  "Load 500 earlier" shows in it. The log panel always keeps at least four
  lines visible. The pop-out window takes the colour of its pod's cluster and
  follows a change of that colour. The pod shell and YAML dialogs have a sunken
  code area, and the YAML editor fits its dialog in a small window.
- **Palette, Preferences, onboarding and the delete dialog in the new look**
  (#627): the palette is wider, and a cluster in it keeps its own colour
  and shows its health as a shape (and a word when it is not connected); a
  long cluster name wraps instead of being cut. Preferences is grouped
  under Appearance, Connection, Navigation, Integrations, Kubeconfig files
  and Updates; cluster colours are swatches, the chosen one with a check.
  Onboarding says which step you are on. The delete dialog names the pod,
  its namespace and the cluster. The one main action of a dialog is as tall
  as in the pod panel, and Install update keeps its label while it
  downloads.
- **Clearer states everywhere** (#632): a pressed status filter has a ring
  in its state's colour, and a meter's track has a visible edge, so neither
  depends on a faint fill. The log toolbar's previous-instance and filter
  toggles get the same ring when pressed. Search and filter fields and the
  menus in toolbars (the list filter, the log search, the label selector,
  the tail, workload and history menus, the custom resource filter) have a
  visible edge. A control that Tab scrolls into view in Preferences or a
  detail panel shows its whole focus ring. The Apply button of the YAML
  editor is the dialog's main action, as tall as the others. An empty value
  is an en dash (ages, metrics, Preferences, an event with no object), and
  CubeLite's own messages, the errors it reports included, no longer use an
  em dash as punctuation: "Log session for api-0 closed: the cluster
  changed", "authentication failed: check the credentials", the shell
  dialog is "api-0 shell" and the log window "api-0 logs".
- **Cluster colors** are now blue, magenta, teal, violet and indigo. A cluster
  saved as amber becomes indigo and one saved as pink becomes magenta: warm
  colours are reserved for warnings and errors.

### Fixed

- **Lists no longer say "No pods found" while they load, or when the load
  failed** (#606): a list shows placeholder rows until its first answer, then
  either its rows, "No pods in payments", "No pods match "abc"" with Clear
  filter, the error with the server's message and Retry, or "You are not
  allowed to list pods in payments". Changing namespace shows the placeholders
  instead of the previous namespace's rows. Pods, deployments and events each
  report their own failure, so being refused one of them no longer hides the
  others. The Pods list says when CPU and memory are missing because
  metrics-server did not answer.
- **The log pop-out window's menus open downwards** (#624): the container
  picker and "More log options" no longer open above the top of the window, so
  every container and option can be picked; in a short window a menu scrolls,
  and in a narrow one it stays inside the window.

### Removed

- **Preferences → Accent**: the accent is the active cluster's colour.

## [0.10.1] - 2026-11-07

### Fixed

- **Custom Resources shows its kinds right away** (#589): the section listed
  one row per API group to open one by one (ECK alone registers twelve
  groups with one kind each), and filtering switched to a different look.
  It now lists every custom kind at once, in the same rows as the other
  sections, under small vendor headers (`elastic.co`, `coreos.com`…); the
  filter narrows those same rows, the API group is in each row's tooltip,
  and a long list scrolls inside the section like any other.

## [0.10.0] - 2026-11-07

### Added

- **Custom Resources** (#586): every custom kind the cluster serves (any API
  group outside Kubernetes' own) is listed under `Custom Resources` in the
  sidebar, right before Observe: a filter, one row per API group with its
  number of kinds in an area of at most 8 rows that scrolls on its own, and
  the group's kinds when it opens. Each kind opens as a list with the
  columns `kubectl get` prints and a read-only YAML view, can be pinned like
  any other type (a pin the current cluster does not serve is greyed), and
  is in ⌘K by kind, plural, short name or group.
- **Go to any resource from ⌘K** (#583): the palette lists every resource
  type, hidden ones included, matched by name, kind or short name (`deploy`,
  `svc`, `pvc`, `hpa`, `netpol`, `sa`, `crb`…), with its section, its count
  and whether it is pinned or hidden. ↵ opens it; ⌘↵ (Ctrl+↵) opens it and
  pins it to the active profile. The "Go to Overview / Pods / Deployments"
  actions are gone: the resource list covers them.

## [0.9.0] - 2026-11-07

### Added

- **Sidebar with profiles and pinned resources** (#580): the sidebar now
  starts with a profile menu (On-call, Developer, Security, All, plus your
  own profiles; ⌥⌘1–9 switch, ⌘1–5 still switch clusters), `Go to resource`
  (⌘K) and the active profile's pinned resources (up to 9). Below,
  `All resources` lists every section with one open at a time, so the
  sidebar does not scroll on a laptop screen. Pin or unpin any list from the
  pin button in its title bar or right-click a pinned row; create, rename,
  delete and reorder profiles and their pins in Preferences › Navigation.
- **18 more resource types** (#578): Namespaces, DaemonSets, ReplicaSets,
  Autoscalers, Ingress Classes, EndpointSlices, Network Policies, Persistent
  Volumes, Storage Classes, Resource Quotas, Limit Ranges, Disruption
  Budgets, Priority Classes, Service Accounts, Roles, Role Bindings, Cluster
  Roles and Cluster Role Bindings. Each opens as a list with the columns
  `kubectl get` prints, sortable by Name, Namespace and Age, with a name
  filter and namespace grouping; a row opens its YAML read-only. The sidebar
  gains the Storage (PVCs move there) and Access Control sections; types the
  cluster does not serve are greyed and say "Not available on this
  cluster".
- **Needs attention / Warnings only filters** (#574): Pods has a
  `Needs attention` toggle and Events a `Warnings only` toggle in the title
  bar; both reset on context switch.
- **The Overview Alerts card shows every firing alert on request** (#568):
  past 8 alerts it read `and N more` with no way to see them. It now offers
  `Show N more` and `Show fewer`; the card collapses again when the context
  changes.

### Fixed

- **Sidebar counts no longer turn the whole total red** (#574): with 24 of
  187 pods failing the Pods row showed `187` in red. The total now stays
  neutral and a separate badge shows only the pods needing attention (red)
  or the warning events (amber); clicking it opens the list filtered to
  them.
- **The Overview's firing badge says what it counts and opens the list**
  (#566): it read just `8 firing`, with no hint of what it counted, and did
  nothing on click. It now reads `8 alerts firing`, its tooltip gives the
  split by severity (`3 critical, 5 warning`), and clicking it scrolls to
  the Alerts card and focuses it.

## [0.8.0] - 2026-11-06

### Removed

- **The native macOS app** (`apps/macos`, SwiftUI): CubeLite is now the
  desktop app only, on macOS, Windows and Linux. On macOS install
  `CubeLite-Desktop-macOS.dmg`; it updates itself. Releases no longer ship
  `CubeLite-macOS.zip` / `CubeLite-macOS.dmg`, and the macOS CI and the Swift
  code scanning are gone. The last native source is at the git tag
  `macos-native-final`.

### Added

- **Group the desktop resource lists by namespace** (#550, part of #547):
  with "All namespaces" selected, a "Group by namespace" toggle in each list's
  title bar (and in Preferences → Navigation, off by default, persisted) shows
  one header per namespace in Pods, Deployments, StatefulSets, Jobs, CronJobs,
  Services, Ingresses, ConfigMaps, Secrets, PVCs and Helm Releases. A header
  shows the row count and, on lists with a status, the worst status dot and
  how many rows are not ok; clicking it collapses the group, Option/Alt-click
  collapses or expands them all. Collapsed namespaces are shared by all lists
  for the session and reset on cluster switch; a filter shows every matching
  group expanded. The Namespace column is hidden while grouped, groups go
  A→Z (Z→A with a Namespace-descending sort) and rows keep the list's sort.
- **Namespace column in the desktop resource lists** (#546): Pods,
  Deployments, StatefulSets, Jobs, CronJobs, Services, Ingresses, ConfigMaps,
  Secrets and PVCs show each row's namespace next to its name, and the header
  sorts by namespace then name — as the Helm Releases list already did. With
  "All namespaces" selected, rows from different namespaces
  are no longer told apart only through the filter field.

### Fixed

- **A kubeconfig with `contexts: null` or `users: null` no longer hides
  every context** (#557): kubectl writes `null` for an empty list (for
  example after `kubectl config set-cluster --kubeconfig <new file>`). Such a
  file made the whole merge fail, so the app listed no context at all, and
  `~/.kube` discovery skipped it. A `null` list now reads as empty, as in
  kubectl.
- **An empty `current-context` no longer hides the next kubeconfig's**
  (#552): when the first merged file had `current-context: ""` (kubectl
  writes it into a new file, and after `kubectl config unset
  current-context`), the app showed no active context and a client built
  without an explicit context failed. The merged current context is now the
  first non-empty one, as in kubectl.
- **A context uses the cluster and user of its own kubeconfig file**
  (#543): when several kubeconfig files are merged
  (`~/.kube`, the Preferences list or `KUBECONFIG`), clusters and users were
  settled first-wins by name across the whole merge, so a stale cluster or
  user left in an earlier file (for example `~/.kube/config` after a cluster
  was recreated) redirected a context defined in a later file to the old API
  server and credentials. A context now resolves its `cluster` and `user`
  against the file that defines it; only names that file does not define fall
  back to the first file that does, so cross-file references keep working.
  Contexts and `current-context` are still first-wins. Preferences notes,
  per file, the clusters and users an earlier file defines differently
  ("N redefined").

## [0.7.0] - 2026-11-05

### Added

- **Node and cluster charts and active alerts from Prometheus** (desktop and
  macOS, #530): the Overview's Capacity card gets a cluster CPU and memory
  history (1h · 6h · 24h · 7d) against allocatable, next to the
  metrics-server meters, and an Alerts card lists the firing alerts
  (severity, name, the pod or node they are about with a link to it,
  summary, firing since, Open in Grafana on the alert's expression), with a
  "N firing" badge by the Overview title. Nodes open a detail (drawer on the
  desktop) with a Metrics section: CPU, memory, pods running, network rx/tx
  and filesystem. Each chart uses node-exporter where it scrapes the node,
  else cAdvisor (`node="<n>"`, or `instance="<n>"` on Azure Monitor), and
  says which; a chart no exporter has says "not available". node-exporter's
  `instance` (an IP:port) is matched to the node by `node_uname_info`'s
  host name, else by the node's `internal_ip` from `kube_node_info`. Alerts
  come from `/api/v1/alerts` (annotations, activeAt), else the `ALERTS`
  series; Open in Grafana fetches the alert's rule expression on click
  (rules cached 5 minutes per connection). Informational alerts (severity
  `none`: Watchdog) are listed last, muted, and not counted. A reference
  line (allocatable, capacity, size) always comes from its usage's
  exporter. Everything uses the
  context's Prometheus endpoint and cluster label, loads on the Overview's
  refresh at most every 30 s, and shows the "Set up Prometheus" hint without
  an endpoint. Core: `prometheus::nodes` and `prometheus::alerts`; Tauri:
  `prometheus_cluster_usage`, `prometheus_node_metrics`, `prometheus_alerts`.
- **Integration endpoints shared across contexts** (desktop and macOS,
  #528): Settings → Integrations has a "This context" / "All contexts
  (default)" switch for Elasticsearch and Prometheus. One external
  endpoint (an Azure Monitor workspace, an Elastic Cloud deployment) can
  serve every kube context without one of its own; a context can
  override it or turn it off. Each context keeps its own Prometheus
  `cluster` label, picked from the values Test connection finds
  (preselecting the one matching the context name), or its own
  Elasticsearch cluster filter (`orchestrator.cluster.name` with ECS).
  The default's credentials are saved once in the keychain and only sent
  to its URL; in-cluster services cannot be defaults. Settings saved by
  older versions load unchanged.
- **Elasticsearch history for workloads and the Logs view** (desktop and
  macOS, #529): the Logs view gets a Workload picker (deployments,
  StatefulSets, DaemonSets, Jobs; the deployment details' Logs button opens
  it on that deployment) that narrows the live stream to the workload's
  pods, and Live · History for its filter: one workload's pods, or the
  selected namespace. History matches the pods with the same name regexp as
  the Prometheus charts (deployment `name-<hash>-<suffix>`, StatefulSet
  `name-<n>`, DaemonSet `name-<suffix>`, Job `name-<suffix>` or, Indexed,
  `name-<index>-<suffix>` with an index of at most 7 digits so a CronJob's
  pods never match), so `api` never matches `api-gateway`; a Job also
  matches its `job-name` label (ECS). With the Fluent Bit preset every exact
  filter tries the field and its `.keyword` subfield (dynamic mapping or a
  keyword template). Every history line shows its pod. A label selector or
  every namespace at once keeps History disabled, with the reason as its
  tooltip; leaving the view releases the search's point in time. Open in
  Kibana uses the same filter (Lucene). The core's `HistoryQuery` takes an
  optional `workload` (backwards-compatible) and history lines carry their
  pod.
- **Detect Elasticsearch and Prometheus on connect, enable them in one
  click** (desktop and macOS, #527): after a context connects, CubeLite
  lists its services once (across namespaces, classified by the existing
  Elasticsearch/Kibana and Prometheus/Grafana detectors) and, for each
  integration that is not configured yet, shows a slim banner above the
  content naming the services it would use, e.g. "Elasticsearch found
  (logging/quickstart-es-http) and Prometheus (monitoring/prometheus-operated)
  — Enable · Review · ✕". Enable tests and saves the in-cluster endpoints
  with the defaults (the ECK elastic user, the default index pattern with
  ECS fields, the Kibana and Grafana next to them); a failed test saves
  nothing and the banner says why, and a Prometheus without cAdvisor series
  is saved with a warning. Enable is offered only when the service is the
  only candidate, selects its instance, and is controlled by an ECK
  `Elasticsearch` or a `Prometheus` resource verified through the
  Kubernetes API (it exists with the referenced uid); labels and names only
  rank candidates, so a look-alike Service cannot be enabled in one click.
  kube-prometheus-stack's `prometheus-operated` is not controlled by its
  Prometheus, so it gets Review. Otherwise Review opens
  Preferences pre-filled with the best guess and every candidate, not
  saved. ✕, or turning the
  integration off in Preferences, hides the banner for that context until
  Preferences → Integrations brings it back.
  Nothing reaches Elasticsearch or Prometheus and no secret is read before
  the click; a user who may not list services across namespaces gets no
  banner. The banner follows "Show integration hints in panels".
- **Discoverable history, metrics, Kibana and Grafana** (desktop and macOS,
  #526): without Elasticsearch the log panel still shows Live · History,
  with History disabled ("Connect Elasticsearch in Settings → Integrations
  to see older logs") and a Set up link; without Prometheus the pod and
  deployment details show a compact Metrics placeholder with Set up
  Prometheus and Hide. Both follow a new "Show integration hints in panels"
  setting (Settings → Integrations, on by default). The pod and deployment
  details add "Logs in Kibana" (Discover on the pod, or on a deployment's
  pods by name prefix) and "Metrics in Grafana" (Explore on the workload's
  CPU) when the context's Kibana or Grafana can be opened, and the command
  palette adds Open Kibana, Open Grafana and Integrations settings.
- **Open an in-cluster Grafana** (desktop and macOS, #525): Detect in the
  Prometheus preferences now lists Grafana services too (kube-prometheus-stack's
  `monitoring/<release>-grafana`) and can pick one; without a Grafana URL,
  Open in Grafana port-forwards to it (one forward per context and service,
  reused while its pod is ready, closed when the context's Prometheus is
  disconnected or its settings are saved) and opens Explore on 127.0.0.1.
  Kibana and Grafana share the forward code on both apps.
- **Open an in-cluster Kibana on macOS** (#519): Detect in Settings →
  Integrations → Elasticsearch can pick the cluster's Kibana service;
  without a Kibana URL, Open in Kibana forwards to it (one loopback forward
  per context, reused while its pod is ready, closed on disconnect) and
  opens Discover on 127.0.0.1.
- **Open an in-cluster Kibana** (desktop, #505): Detect in Preferences →
  Elasticsearch can pick the cluster's Kibana service; without a Kibana URL,
  Open in Kibana port-forwards to it (one forward per context, reused while
  its pod is ready, closed when the endpoint changes) and opens Discover on
  127.0.0.1.
- **Metrics history from Prometheus on macOS** (#512, closes #484): Settings
  → Integrations gets a Prometheus pane next to Elasticsearch (in-cluster
  with Detect, or external with basic, bearer or the Azure CLI; cluster
  label, Grafana URL and datasource, Test connection); pod and deployment
  details show a Metrics section (CPU and memory with requests and limits,
  restarts, network over 1 h – 7 d, per container or total, hover values,
  Open in Grafana), and the Pods and Deployments lists last-hour sparklines.
- **Prometheus service on macOS** (#511, part of #484): the native app can
  detect Prometheus servers, test a connection, chart a pod's or
  deployment's history and load list sparklines — in-cluster through the
  API server (a port-forward when the proxy is not allowed), or external
  with basic, bearer or an Azure CLI token for Azure Monitor — with
  credentials in the keychain bound to their endpoint. The UI comes in #512.
- **Metrics history from Prometheus** (desktop, #510, part of #484): with a
  Prometheus endpoint set for the cluster (Preferences → Prometheus: detect
  in-cluster servers or enter an external URL — basic, bearer or Azure CLI
  for Azure Monitor — with an optional cluster label and Grafana URL), pod
  and deployment drawers get a Metrics section (CPU and memory with
  requests and limits, restarts, network over 1 h – 7 d, per container or
  total, hover values, Open in Grafana) and the Pods and Deployments lists
  show last-hour sparklines.
- **Prometheus client** (core + desktop backend, #509, part of #484): the
  core builds the PromQL of a pod's or deployment's CPU, memory, restarts
  and network history, queries an in-cluster Prometheus through the API
  server (a port-forward when the proxy is not allowed) or an external
  endpoint (basic, bearer, or Azure Monitor with an Azure CLI token), and
  builds Grafana Explore links. Credentials are kept in the OS keychain,
  bound to their endpoint. The UI comes in #510. Integration plumbing is
  now shared with Elasticsearch, and redirects are no longer followed.
- **Log history from Elasticsearch on macOS** (#503, closes #483): Settings →
  Integrations sets a cluster's Elasticsearch endpoint (detect in-cluster
  services or enter an external URL, credentials in the keychain, Test
  connection); the log panel then gets a Live · History switch with time
  range, query, load older and Raw · JSON · ECS rendering of the stored
  documents, and "Open in Kibana" in the overflow menu.
- **Elasticsearch service on macOS** (#502, part of #483): the native app
  can detect Elasticsearch/Kibana services, test a connection and search a
  pod's log history (in-cluster through a loopback port-forward with ECK's
  CA pinned to the service name, or an external HTTPS endpoint), with
  credentials in the keychain bound to their endpoint. The UI comes in #503.
- **Log history from Elasticsearch** (desktop, #501, part of #483): with an
  Elasticsearch endpoint set for the cluster (Preferences → Elasticsearch:
  detect in-cluster services or enter an external URL, credentials kept in
  the OS keychain, Test connection), the log panel gets a Live · History
  switch: a pod's past logs with time range, query, Load older and the
  Raw · JSON · ECS modes rendering the stored documents; "Open in Kibana"
  opens Discover filtered on the pod.
- **Elasticsearch client** (core + desktop backend, #500, part of #483): the
  core can search a pod's log history in Elasticsearch (in-cluster through
  a port-forward with the ECK CA trusted, or an external endpoint), map hits
  to log lines, read version/health and detect Elasticsearch/Kibana services;
  the desktop app gets the Tauri commands and stores credentials in the OS
  keychain. The UI comes in #501.
- **Resource order and list sort** (macOS, #497): a Navigation tab in
  Preferences reorders the resource types within their groups, reorders the
  groups and hides types (Overview stays first), with the same rules as the
  desktop app; a default list sort (API order, Name, Namespace, Age, Status —
  problems first — or Restarts) applies to every resource table, and the
  native column headers sort a list for the session.
- **Resource order and list sort** (desktop, #496): Preferences → Navigation
  reorders the sidebar types within their sections, reorders the sections
  and hides types (Overview stays first; hidden types stay in the command
  palette). A default list sort (API order, Name, Namespace, Age, Status —
  problems first — or Restarts) applies to every resource table, and
  clicking a column header sorts that list for the session.
- **ECS log view** (macOS, #493): the `{}` JSON toggle in the log panel and
  the aggregated Logs view becomes a Raw · JSON · ECS segmented control
  (an enabled JSON toggle carries over). ECS mode shows every line as its
  Elastic Common Schema document, with the same rules as the desktop app:
  aliases renamed, Kubernetes metadata added, a `service.name` chip, a sorted
  field table with Copy ECS, and NDJSON export. Log lines now keep the full
  kubelet timestamp for `@timestamp`.
- **ECS log view** (desktop, #492): the log toolbar's `{}` toggle becomes a
  Raw · JSON · ECS mode control (log panel, pop-out and aggregated Logs view;
  an enabled JSON toggle carries over). ECS mode shows every line as the
  Elastic Common Schema document it would be in Kibana: common aliases
  (`msg`, `level`, `trace_id`, `service`…) renamed, Kubernetes metadata
  added, `service.name` chip on the row, a sorted field table on expand with
  Copy ECS, and NDJSON export.
- **Pod shell** (desktop, #488): a Shell button in the pod drawer opens a
  line-based `/bin/sh` session (no TTY) in the pod's first container, like
  the native app; stdout, stderr and exit status stream into a scrollback.
- **Edit & apply manifests** (desktop, #487): the YAML modal gets an Edit
  mode; Apply replaces the resource (`kubectl replace` semantics, like the
  native app), with conflicts and validation errors shown inline.

- **JSON view for structured logs** (desktop, #454): a `{}` toggle in the log
  toolbar (off by default, remembered) renders JSON log lines as
  `LEVEL  message  key=value …`, taking the level from the line itself, and a
  click expands the line into a formatted tree with Copy JSON / Copy raw.
  Plain-text lines, search, export and the pop-out window are unchanged.
- **JSON view in the aggregated Logs view** (desktop, #461): the same `{}`
  toggle and expandable tree as the log panel, with its own remembered
  preference; rows now share the log panel's row component and show the
  full pod name on hover.

- **Overview stat cards open their view** (desktop, #463): Nodes, Pods
  running, Deploys healthy and Warnings are now buttons with an arrow that
  jump to Nodes, Pods, Deployments and Events.
- **Kubeconfigs without `kind` are accepted** (desktop + macOS, #481): like
  kubectl, a file with no `kind` loads when it has at least one cluster,
  context or user; a `kind` other than `Config` is still rejected.
- **JSON view for structured logs** (macOS, #477): native parity of the
  desktop JSON view in the log panel (`{}` toggle, remembered) and in the
  aggregated Logs view (own toggle; rows now share the panel's row and show
  the full pod name). Key order and large integers are kept exact.
- **Overview stat cards open their view** (macOS, #464): same as the desktop;
  the four tiles are buttons that raise on hover and select Nodes, Pods,
  Deployments and Events.

### Fixed

- **Client-certificate clusters: intermittent TLS failure on the first
  call** (macOS, #521): every new connection re-imported the client
  identity under one key tag shared by all clusters, deleting the private
  key another session had paired — its TLS handshake then failed with
  "Certificate validation failed", or a concurrent import with OSStatus
  -25299. A stored identity that can sign is now reused, each cluster's key
  has its own tag (a rotated certificate replaces only that cluster's key,
  so keys never pile up, and Reset stored credentials removes them), and
  imports are serialised across the process. The TLS error now names the
  URLError code and the stream error.

- **Exact Elasticsearch history paging** (desktop and macOS, #531): Load
  older could repeat or skip lines whose timestamps were equal across shards.
  A history search now opens a point in time (`keep_alive` 5m) and pages on it
  with `_shard_doc` as tiebreaker; the opaque cursor carries the PIT id (the
  latest one Elasticsearch returns). An expired PIT resumes on a new one at the
  boundary millisecond, and the panel drops the lines repeated there by
  `_index` + `_id`. The PIT is closed, best effort, after the last page or
  when the search is replaced or its log tab closed. Servers without PIT,
  users without the privilege (400/403/404/405 on open) and Elasticsearch
  7.10–7.11 (no `_shard_doc`) keep plain `search_after`, remembered per
  connection; any other failure to open a PIT (a full PIT table, a 5xx) pages
  without one for that request only.
- **Desktop skipped kubectl-written kubeconfigs in ~/.kube** (#479): discovery
  read only the first 512 bytes, where kubectl's sorted keys rarely put
  `kind: Config`; it now parses the whole file (16 MiB cap), like macOS (#473).

- **JSON view rounded large integers** (desktop, #455): ids and nanosecond
  timestamps beyond 2^53 are now kept exact in the row tail, the tree and
  Copy JSON (engines without `JSON.parse` source access keep the old
  rounding).

- **Log pop-out showed 404 in dev** (desktop, #459): the detached log window
  opened `index.html?logWindow=…`, which the SvelteKit dev server does not
  route; it now opens `/?logWindow=…`, valid in dev and in the static build.

- **`~/.kube` discovery missed kubectl-written files** (macOS, #473): the
  native app only read the first 512 bytes of each file, and kubectl writes
  `kind: Config` after the inline certificates, so most generated
  kubeconfigs were skipped. Discovery now uses the same whole-file check as
  Add File… and as the desktop app. That check also follows symlinks now, so
  a symlinked kubeconfig is discovered and can be added again.

- **Add File… rejects non-kubeconfig files** (macOS, #450): same rule as
  the desktop fix for #448. A file picked in Preferences must parse as a
  kubeconfig with `kind: Config` (YAML or JSON, checked on the whole file);
  otherwise an alert names it and the list is unchanged. Valid files picked
  together with a rejected one are still added.

- **Dependency audit** (#470): `minimatch` is pinned to `>=11.0.1` through a
  root `pnpm.overrides` entry so `pnpm audit` passes GHSA-g3hv-75wg-m249. The
  package reaches the tree only through dev tooling (`eslint`,
  `@eslint/config-array`, `@typescript-eslint/typescript-estree`), which
  still declare `^10` while their own bumps are in flight; the override goes
  once they ship minimatch 11. On the Rust side `tauri-plugin-updater` moves
  to 2.14.1, which extracts bundles with `zip` 9: this closes
  RUSTSEC-2026-0429 and lets the zip 4 allow-list from #445 go from
  `.cargo/audit.toml`.

## [0.6.0] - 2026-10-21

### Added

- **Manage kubeconfig files from Preferences** (desktop, #428): Add file…
  opens a file picker, each file has Remove, and "Use defaults" returns to
  `KUBECONFIG` / `~/.kube`. The custom list replaces the environment, as in
  the macOS app. A caption shows where the list comes from, and when a listed
  file changes on disk the contexts reload with a "Kubeconfig updated" toast.

- **Kubeconfig discovery** (desktop, core): without `KUBECONFIG`, CubeLite now
  merges `~/.kube/config` with every other kubeconfig found in `~/.kube/`
  (files whose head says `kind: Config`; hidden files and `cache/` ignored),
  matching the macOS app. The backend also exposes an origin-aware
  `kubeconfig_sources`, spec-aware context commands and a debounced
  `kubeconfig-changed` watcher, ready for file management in Preferences.

### Fixed

- **Add file… rejects non-kubeconfig files** (desktop, #448): a file picked
  in Preferences must be a kubeconfig document (`kind: Config`), like the
  files discovered in `~/.kube`. Before, any YAML or JSON file was added with
  0 contexts; now the error toast shows and the list is unchanged.

- **Dependency audit** (#445): `rustls-webpki` 0.103.16 and
  `webpki-root-certs` 1.0.10 pick up the RUSTSEC-2026-0382/0383 fixes. The
  three `zip` 4.x advisories (RUSTSEC-2026-0367/0368/0369) are allow-listed in
  `.cargo/audit.toml`: the crate comes only from `tauri-plugin-updater`, which
  extracts a bundle only after verifying its signature, and no published
  plugin release uses zip 9 yet.

### Changed

- **SonarCloud scope** — the analysis exclusions (Swift test targets,
  `tests/` directories, `target/`, `design/`) move to `.sonarcloud.properties`.
  SonarCloud Automatic Analysis reads only that file, so the old
  `sonar-project.properties` was never applied and is removed. Its Swift
  test-naming rule exceptions are covered by excluding the test targets.

- **SvelteKit 3** — the desktop moves to SvelteKit 3 and
  `@sveltejs/adapter-static` 4, with TypeScript 6, which Kit 3 requires.
  The Kit config moves from the removed `svelte.config.js` into
  `sveltekit({...})` in `vite.config.ts`, and `tsconfig.json` extends the
  generated `$app/tsconfig`. Library imports use the `#lib` subpath import
  declared in `package.json` `imports`, with explicit file extensions
  (`#lib/tauri.ts`), replacing the removed `$lib` alias. Vitest therefore needs
  no alias of its own. Node.js 22.17+ is now required.
  SonarCloud now leaves desktop unit tests out of its duplication metric
  (`.sonarcloud.properties`), because their shared `vi.mock` headers repeat
  by design.

## [0.5.0] - 2026-10-02

### Added

- **macOS Overview parity** (#359): the native Overview counts through
  `OverviewSummary`, which mirrors the desktop `overview-summary.ts` and is
  tested against the same fixture. It now matches the desktop. Cards use
  design-token surfaces with sidebar-section tints, metric values are mono
  `data` and coloured only when non-zero, and denied kinds show a "forbidden"
  badge. The capacity and recent-warnings cards sit side by side, and the
  warnings card gains an "All events →" link to the Events view. The meters
  share the desktop thresholds (accent, warn from 60%, err from 75%). The
  extra "Cluster" card is gone, since the header shows connection state.

- **Desktop Overview parity** (#359, part 1): the Overview gains the resource
  grid of the macOS app. It has eight cards (Pods, Deployments, Services,
  Namespaces, Secrets, ConfigMaps, Ingresses, Helm Releases), and a card shows
  a "forbidden" badge when RBAC denies its kind. The stat row reads
  `running/total` pods and `healthy/total` deployments, with tinted icons, and
  the capacity meters add absolute `used / allocatable` sub-labels. Counts come
  from a pure `overview-summary.ts`, and the macOS app will mirror it. The
  Overview now loads its extra kinds in one batch, also on auto-refresh. Meter
  thresholds are unified at warn from 60% and err from 75%.

- **macOS Events view** (#358, part 1): a new Events item in the sidebar's
  Observe section lists every event (Normal and Warning), most recent first,
  in the desktop's grid: Type pill, Reason with `×count`, Object, Message and
  Age. Warning rows get a faint warn tint, and an RBAC denial reads as such
  instead of an empty list.
- **macOS header, status bar and commands** (#358): the header matches the
  desktop titlebar — identity dot, name, provider chip (AKS, EKS, GKE, K3S,
  KIND, LOCAL, K8S) and connection state, a "Search & switch…" button that
  opens the ⌘K palette, and a namespace dropdown with per-namespace pod counts.
  The status bar shows the API server, the Kubernetes version and the refresh
  interval, plus warning (opens Events) and error (opens Diagnostics) counts.
  Refresh moves to ⌘R in the View menu and the palette ("Refresh cluster
  data"); the "Logs & Errors" sheet is now "Diagnostics…" (⇧⌘D) in the
  Window menu.

- **Multiple kubeconfig files** (desktop, #392): the app follows `KUBECONFIG`
  like kubectl. It reads every listed file, first file wins on name clashes,
  and missing files are skipped. Before, contexts from extra files showed up
  in the rail, but connecting to them failed because commands only read
  `~/.kube/config`. The list is imported from the login shell when the app
  is launched from the Dock or Finder, and it is split with the platform
  separator (`;` on Windows). Preferences list each file with its context
  count and note merged or missing files. The rail tooltip names the file
  that defines a context.

- **Design lint** (#360): `scripts/design-lint.sh` runs in CI (job "Design
  Lint", with its own self-test). It blocks `text-[Npx]` classes and raw hex
  colours in desktop Svelte components (held at 0), and system fonts and colours
  in native views (capped per file by `scripts/design-lint-allow.txt`; the
  residue is tracked in #395). Audit report: `docs/design-audit-2026-09.md`.
- **Handoff v1.1 amendments** (#360): the handoff README and `tokens-v2.json`
  now record the contrast-fixed tokens (`text/tertiary` `#7d7d86`, `err/solid`
  `#d72929`), the v1.1 type scale and the parity decisions. The contrast audit
  confirms every v1.1 type size meets AA and non-text contrast reaches 3:1, and records a light-theme accent gap (#396).
- **All Clusters dashboard** (desktop, #362): stat cards now show clusters
  online, total pods, warnings and contexts watched aggregated across every
  context; each online cluster card shows its pods, warnings and CPU/MEM
  bars (or "metrics unavailable"). The background health probe now also
  returns pod, issue-pod and capacity totals per cluster.

### Changed

- **ESLint 10 + eslint-plugin-svelte 3** (#414): the desktop lint stack moves
  to ESLint 10, with `@eslint/js` as a direct dev dependency, and
  eslint-plugin-svelte 3. The config now uses the v3 `recommended` preset and
  parses `.svelte.ts`/`.svelte.js` runes modules with the TypeScript parser
  and the Svelte config. The stores satisfy the new
  `svelte/prefer-svelte-reactivity` rule: copy-on-write sets and maps are
  built without in-place mutation, the log-search match set is a `SvelteSet`,
  and the unused `podCountByNamespace` getter is removed. Dependabot no longer
  proposes TypeScript major updates until typescript-eslint supports
  TypeScript 7.

- **Vite 8** — the desktop builds with Vite 8 (Rolldown), the version
  vite-plugin-svelte 7 requires, which clears its unmet-peer warning.
  SvelteKit 2.70 and Vitest 5 already support it. Node.js 20.19+ or 22.12+
  is now required (root `engines` and README updated), and the Vitest config
  uses `import.meta.dirname` instead of `__dirname`.

- **Vitest config** — dropped the obsolete `hot` option of
  vite-plugin-svelte (an svelte-hmr option, gone since Svelte 5 builds HMR
  into the compiler), which made every test run print "invalid plugin option
  `hot`". Behaviour is unchanged.

- **macOS design tokens, batch 5** (#395): Overview and the cross-cluster
  dashboard use cluster-identity tints per resource (the same ones as the type
  tags) and status tokens for health metrics, with `stat`, `subtitle` and
  `dataSm` text. The design-lint allow-list is now empty, so the macOS app,
  like the desktop, is held at zero system fonts and raw colors.
- **macOS design tokens, batch 4** (#395): onboarding, Preferences, the error
  banner, the menu-bar extra, the toolbar, aggregated logs and exec drop their
  last system fonts and colors (`title`, `subtitle`, `body`, `caption`,
  `micro`, `dataSm`; `statusOk`/`statusWarn`/`statusErr`). Only Overview and
  the cross-cluster dashboard remain: 71 matches in 2 files, down from 104 in 11.
- **macOS design tokens, batch 3** (#395): the deployment and resource detail
  views, Logs and the sidebar use the drawer mapping from the desktop (`title`,
  `section`, `caption`, `dataSm`, mono `micro` for log timestamps) and status
  tokens for replica, reachability and severity colors. The `icon` tokens gain
  `lg`/`xl`/`2xl` (14/28/40px). The allow-list shrinks from 164 matches in 15
  files to 104 in 11.
- **macOS design tokens, batch 2** (#395): the 12 list views (`*ListView.swift`)
  use `Typography.data` for the Name column and `dataSm` for every other cell,
  as the desktop tables do, and status and type-tag colors come from the
  status and cluster-identity tokens. The design-lint allow-list shrinks from
  222 matches in 27 files to 164 in 15.
- **macOS design tokens, batch 1** (#395): the log panel (`LogPanel/*`) and
  shell (`Shell/*`) views drop their last 16 system fonts for
  `DesignTokens.Typography` (`log`, and `micro` in mono for timestamps, source
  and level chips, as on the desktop). A new `icon` token group (`2xs`/`xs`/
  `sm`/`md`: 7/8/10/11px) sizes SF Symbol glyphs and badge digits through
  `View.iconSize(_:)`, which also makes them follow Dynamic Type. The
  design-lint allow-list shrinks from 238 matches in 33 files to 222 in 27.
- **kube 4.2 / k8s-openapi 0.28** (#399): the workspace moves from kube 0.97 and
  k8s-openapi 0.23 to kube 4.2 and k8s-openapi 0.28, on Kubernetes API level
  `v1_32` (the oldest that 0.28 supports). k8s-openapi now uses `jiff` instead
  of `chrono`, so timestamps sent to the UI read `…Z` instead of `…+00:00`
  (same instant; the UI parses both). TLS verification now goes through
  `rustls-platform-verifier`, which uses the OS trust store. `client.rs` gains
  tests against a mock API server: list scoping, delete, scale and restart
  patches, version and node count, events, and error mapping.
- **Core dependencies** (#366): `cubelite-core` and the desktop app now take
  `kube`, `k8s-openapi` and `dirs` from `[workspace.dependencies]`. The whole
  workspace targets one Kubernetes API level (`k8s-openapi` `v1_31`, was
  `v1_30` in core), and `dirs` 5 is gone from the lockfile. `error.rs` and
  `resources.rs` gain unit tests. The kube 4.x upgrade is tracked in #399.

- **Desktop design parity, part 1** (#363):
  - pod and deployment drawers stay pinned to the right edge while the view
    scrolls;
  - the pod drawer shows label chips;
  - a pod row shows an inline spinner while the pod is being terminated;
  - Succeeded pods are green (ok);
  - compact controls (replica stepper, Restart, Reveal, Stop) are 28px and
    the "logs" chip has a 28×28 hit area;
  - the sidebar shows one count per item, red with a tooltip when pods or
    events need attention, including on-demand kinds once loaded;
  - the namespace menu shows per-namespace pod counts.
- **Desktop design parity, part 2** (#363):
  - the deployment replica stepper batches clicks for 800 ms before scaling
    and shows ready/target replica segments;
  - Preferences add row density (default/compact), accent color
    (blue/violet/teal) and a per-cluster identity color override.

- **Tauri 2.12** (desktop): `tauri` 2.12.0 with `@tauri-apps/api` and
  `@tauri-apps/plugin-updater` 2.12, kept in lockstep; plus the Rust
  minor/patch updates from Dependabot (tokio 1.53, serde, thiserror, …).
  Tauri packages are now excluded from Dependabot and updated manually.

- **Type scale v1.1** (both apps): body 13px, caption 11.5px, section 10px,
  column headers 11px, data 12.5px; new `stat` and `micro` styles. The scale is
  generated from `design/tokens.json` into Tailwind `type-*` utilities and
  `DesignTokens.Typography` for SwiftUI; no size falls below the 10pt HIG floor.
- **macOS**: Geist and Geist Mono (OFL 1.1) are bundled and used by every
  `scaledFont` call and the new `typeStyle` modifier — same families as the
  desktop app.

### Fixed

- **Desktop log pop-out follow-ups** (#351):
  - ⌘F / Ctrl+F focuses log search in a popped-out log window;
  - re-attaching or detaching an all-containers session resumes each
    container from its own last line, so a slower container no longer loses
    lines;
  - a re-attach that races a cluster switch is dropped with a toast instead of
    opening a tab against the new cluster.
- **Light-theme accent contrast** (#396): the violet and teal alternate accents
  in the light theme now pass WCAG AA as text and as primary-button fills
  (violet `#7c5ce8` → `#7756e7`, teal `#0f9e8e` → `#0c7e72`; only lightness
  changes). The contrast suite now audits every accent token.
- **Desktop cluster identity colors** (#391): the pink identity color (and
  any color not referenced literally) no longer renders transparent; dynamic
  colors now use the always-emitted `--cl-color-cluster-*` variables.
- **Desktop design cleanup** (#364): log toolbar popovers use the overlay
  elevation tokens instead of Tailwind `shadow-lg`; Unicode glyphs (✕ ⏎ ↺ ✓)
  replaced with Lucide icons; the Timestamps/Wrap toggles expose their state
  as `menuitemcheckbox`.

- **Desktop**: Esc closes the topmost overlay first — the Delete Pod and YAML
  dialogs now close before the drawer underneath them, and Esc cancels an
  in-flight cluster switch (#361). Table rows, log level chips and the Follow
  toggle show the accent focus ring.

### Security

- Bumped vulnerable transitive dependencies: js-yaml 4.3.2, nanoid 3.3.19,
  devalue 5.9.4, @humanfs/node, postcss-selector-parser 6.1.4, tsx 4.23 /
  esbuild 0.28 (npm); rustls 0.23.45 and plist 1.10 / quick-xml 0.42 (Rust).
  `pnpm audit` and `cargo audit` now run in CI (#365).

## [0.4.2] - 2026-08-19

### Added

- **Pop out log session to a separate OS window** (#298, both apps): the `⧉`
  button in the log panel toolbar detaches the active session into its own
  window with full toolbar parity (container picker, search, follow/pause,
  tail, previous, export); closing the window — or `⏷` — returns the tab to
  the panel with history and stream intact. One window per session, unlimited
  windows; on desktop the handoff is gapless (the stream resumes from the
  last transferred line)

## [0.4.1] - 2026-08-09

### Fixed

- Pod drawer "Logs" button now opens the pod log panel instead of the empty
  aggregated Logs view (#346)

## [0.4.0] - 2026-08-09

### Added

- **Pod log viewer** on both apps (#294 macOS, #295 desktop): persistent bottom
  panel with session tabs, live follow with reconnect/backoff, search with
  n/N navigation and filter mode, previous-instance logs, tail control,
  export to Downloads (visible or full buffer)
- **Merged "all containers" stream** (#297, both apps): one interleaved,
  identity-color-tagged stream of every container in the pod, per-container
  reconnect, `<pod>_all.log` export
- **Desktop auto-update** (#250): signed update channel (minisign), silent
  startup check, in-app update banner and Preferences section, `latest.json`
  manifest published with every release
- **Accessibility pass** (#120, macOS): WCAG AA contrast across both themes
  (permanent audit in CI), VoiceOver labels/traits/state on every interactive
  element, full keyboard operability, Dynamic Type up to AX5 for primary text
- Desktop pod port-forward with kube-rs relay and auto-assigned local ports
  (#318); aggregated log viewer with label filtering on macOS (#316);
  Overview parity — capacity metrics, warnings, All Clusters cards (#315)

### Fixed

- ATS exception for user-supplied cluster API hosts (macOS, #329)
- Client-identity signing verification and stale keychain pairing cleanup (#313)
- TLS-skip propagation from Preferences to the API service at init (#311)
- Cancellable, fail-fast cluster switch on desktop (#312); window drag
  fallback (#317); log flood freeze (#316)

## [0.3.0] - 2026-07-12

### Added

- macOS native app: `KubeconfigService`, `KubeAPIService`, `KeychainService` actors
  - `KubeconfigService`: resolves `KUBECONFIG` env paths, merges multiple configs, sandbox-safe home directory resolution via `getpwuid`
  - `KubeAPIService`: typed access to Kubernetes REST API via `URLSession` (namespaces, pods, deployments); bearer token and custom CA trust
  - `KeychainService`: generic password items tagged by service + account; store, retrieve, delete, and update via Security framework
- macOS GUI: `NavigationSplitView` Lens-like layout with sidebar context list and detail pane
  - Toolbar with reload action and error indicator
  - Graceful no-config state with user-facing guidance
- macOS menu bar: `MenuBarExtra` quick context-switch with active context header, context rows, and "Show Details…" shortcut
- macOS models: `ClusterState` (`@Observable`) with contexts, currentContext, pods, namespaces, deployments, isLoading, noConfig, errorMessage
- macOS tests: XCTest suite for `KubeconfigService` (merge, current-context priority, path resolution) and `KeychainService` (store/retrieve/delete round-trip)
- Rust core (`cubelite-core`): kubeconfig parsing, multi-path merge, `list_contexts`, `set_active_context` with disk persistence
- Rust core: `KubeClient` — async kube-rs wrapper; `list_pods`, `list_namespaces`, `list_deployments`
- Rust core: `PodInfo`, `NamespaceInfo`, `DeploymentInfo` resource models with serde
- Rust core: `ConfigError` enum via `thiserror` (FileNotFound, ParseError, ContextNotFound, MergeError, ClientError, Io)
- Desktop: Tauri v2 + Svelte 5 scaffold with shadcn-svelte and Tailwind CSS v4
- Desktop: Tauri command bridges — `list_pods`, `list_namespaces`, `list_deployments`
- Design system: `design/tokens.json` and `design/export-tokens.ts` CSS codegen pipeline
- CI: GitHub Actions workflows for Rust (lint + test), Desktop (lint + test), and macOS (build + test)
- Agent roster: coordinator, core, desktop, macos, design, devops, qa, docs, pages, security
- Repository governance: `CONTRIBUTING.md`, `CODEOWNERS`, branch protection rules, PR template
- GitHub Pages: CubeLite landing page (#32)
- macOS M2: namespace browser, pod/deployment list views, and resource detail panel (#33)
- Agent: PR reviewer agent definition added to `.github/agents/` (#45)
- Config: Penpot MCP server integrated, replacing Figma (#46)
- Rust core + Desktop: Kubernetes watch stream with Tauri event bridge for live resource updates (#50)
- Desktop M4: functional Svelte UI with context sidebar, resource tables, and watch integration (#57)
- macOS: Namespace View enhanced with CPU/Memory/IP columns and pod count badges (#68)
- macOS: Deployment Detail view with spec grid and conditions table (#69)
- macOS: First Launch onboarding flow with kubeconfig guidance (#71)
- macOS: auto-discovery of kubeconfig files across `~/.kube/` directory (#90)
- macOS: RBAC-resilient resource loading with per-resource 403 tolerance (#91)
- Tests: comprehensive e2e and integration test suites across all stacks (#84)
- Tests: TLS temporal validity fallback tests for macOS (#83)

### Changed

- macOS + core: M3 QA pass — fixed test race conditions and stabilised CI (#51)
- Docs: added Bug Discovery Workflow and Pre-Commit Rule to `AGENTS.md` (#95)

### Fixed

- macOS: addressed review findings from initial macOS PR (#44)
- Docs: corrected documentation issues from PR #32 review (#43)
- macOS: show 'Cluster not reachable' with grey dot for unreachable clusters (#59)
- macOS: apply dark mode toggle from Preferences to app chrome (#79)
- macOS: add toolbar with title and close button to LogsView sheet (#80)
- macOS: make 'All Namespaces' visually distinct in the sidebar (#81)
- macOS: handle `errSecCertificateValidityPeriodTooLong` in TLS trust evaluation (#82)
- macOS: persist Skip TLS verification setting and invalidate session on toggle (#94)
- macOS: handle `secureConnectionFailed` error and add task-level TLS delegate (#96)
- macOS: replace invalid `cloud.slash` SF Symbol and fix sidebar collapse layout constraints (#98)

### Security

- CI: upgrade CodeQL Action from v3 to v4 to resolve deprecation (#92)

[Unreleased]: https://github.com/massimilianolapuma/cubelite/compare/main...HEAD
