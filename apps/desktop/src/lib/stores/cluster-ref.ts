/**
 * Where an action goes (#685): the kubeconfig and the context it was started
 * on, taken when its dialog, editor or button was used. A cluster switch does
 * not move it: it goes on to the cluster it was started on, and what it shows
 * while it runs stays on that cluster.
 */

import type { ExpectedCluster } from "#lib/tauri.ts";
import { app } from "./app.svelte";

export interface ClusterRef {
  /** Where the request is sent from; not part of the cluster's identity. */
  kubeconfig: string;
  /** The context: with `repoint`, what identifies the cluster on screen and in what is in flight. */
  cluster: string;
  /**
   * `app.repointsOf(cluster)` when it was taken: a kubeconfig reload can make
   * the same context another server. Absent while it never did.
   */
  repoint?: number;
  /**
   * What the context meant when this was taken, as the lists showed it (#808).
   * It goes with every change, and the backend refuses one whose context means
   * something else by then. Null for a context the kubeconfig does not have.
   */
  expected: ExpectedCluster | null;
}

/** The context `cluster` of the active kubeconfig, as it is now. */
export function clusterRef(cluster: string): ClusterRef {
  const repoint = app.repointsOf(cluster);
  const ref: ClusterRef = { kubeconfig: app.kubeconfigPath, cluster, expected: app.expectedOf(cluster) };
  return repoint === undefined ? ref : { ...ref, repoint };
}

/** The active kubeconfig and context; null when there is none. */
export function activeClusterRef(): ClusterRef | null {
  const cluster = app.activeCluster;
  return app.kubeconfigPath && cluster ? clusterRef(cluster) : null;
}

/** The context `cluster` as a key: another one once a reload made it another server. Null for none. */
export function contextKey(cluster: string | null): string | null {
  const repoint = cluster === null ? undefined : app.repointsOf(cluster);
  return repoint === undefined ? cluster : JSON.stringify([cluster, repoint]);
}

/** A kubeconfig reload has made `ref`'s context another server since it was taken. */
export function isRepointed(ref: ClusterRef): boolean {
  return ref.repoint !== app.repointsOf(ref.cluster);
}

/** The cluster of `ref` in words: a context that has changed names another server now. */
export function clusterName(ref: ClusterRef): string {
  return isRepointed(ref) ? `the previous server of ${ref.cluster}` : ref.cluster;
}

/**
 * `ref` is the cluster on screen: the active context, still the same server,
 * with no switch to another one running. A switch keeps the old cluster active
 * until its context is set, but its lists are being cleared and the user has
 * moved on. The kubeconfig list is not compared: adding a file in Preferences
 * leaves the same cluster on screen, unless the context changes with it. The
 * Secret and ConfigMap views still drop the values they show on a new list (#695).
 */
export function onScreen(ref: ClusterRef): boolean {
  return (
    app.activeCluster === ref.cluster && !isRepointed(ref) && (app.connecting === null || app.connecting === ref.cluster)
  );
}

/** A key for `namespace/name` on `ref`'s cluster: the same name on another cluster is another key. */
export function refKey(ref: ClusterRef, namespace: string, name: string): string {
  return JSON.stringify([ref.cluster, namespace, name, ...(ref.repoint === undefined ? [] : [ref.repoint])]);
}

/**
 * " on <cluster>" when `ref` is not on screen; empty when it is. The name of a
 * context that has changed would say the wrong server: it says the previous one.
 */
export function elsewhere(ref: ClusterRef): string {
  if (isRepointed(ref)) return ` on ${clusterName(ref)}`;
  return onScreen(ref) ? "" : ` on ${ref.cluster}`;
}
