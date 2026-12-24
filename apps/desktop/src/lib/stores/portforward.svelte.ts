/**
 * Active port-forward sessions. The backend owns the listeners; this
 * store is the UI's source of truth for what is forwarding where.
 */

import { startPortForward, stopPortForward } from "#lib/tauri.ts";
import { errorMessage } from "#lib/errors.ts";
import { activeClusterRef, elsewhere } from "./cluster-ref";
import { toasts } from "./toasts.svelte";

export interface ForwardSession {
  id: string;
  namespace: string;
  pod: string;
  localPort: number;
  remotePort: number;
}

class PortForwardStore {
  sessions = $state<ForwardSession[]>([]);
  /** Bumped by stopAll(): a start that answers after it is stopped too. */
  #stops = 0;

  sessionsFor(namespace: string, pod: string): ForwardSession[] {
    return this.sessions.filter((s) => s.namespace === namespace && s.pod === pod);
  }

  /**
   * Starts a forward; `localPort === 0` auto-assigns. Toasts on failure, and
   * when `stopAll()` ran before the backend answered: the listener would lead
   * to a cluster that was left, with no row to stop it from.
   */
  async start(
    namespace: string,
    pod: string,
    localPort: number,
    remotePort: number,
  ): Promise<boolean> {
    const on = activeClusterRef();
    if (on === null) return false;
    const stops = this.#stops;
    try {
      const result = await startPortForward(on.kubeconfig, namespace, pod, localPort, remotePort, on.cluster);
      if (stops !== this.#stops) {
        await this.stop(result.id);
        toasts.push(`Port forward to ${pod}${elsewhere(on)} stopped: the cluster changed`, "warn");
        return false;
      }
      this.sessions = [
        ...this.sessions,
        { id: result.id, namespace, pod, localPort: result.localPort, remotePort },
      ];
      return true;
    } catch (e) {
      toasts.push(`Port forward${elsewhere(on)} failed: ${errorMessage(e)}`, "err");
      return false;
    }
  }

  async stop(id: string): Promise<void> {
    this.sessions = this.sessions.filter((s) => s.id !== id);
    try {
      await stopPortForward(id);
    } catch {
      // Backend may already have dropped the session.
    }
  }

  /** Stops every session (cluster switch). */
  async stopAll(): Promise<void> {
    this.#stops++;
    const ids = this.sessions.map((s) => s.id);
    this.sessions = [];
    await Promise.allSettled(ids.map((id) => stopPortForward(id)));
  }
}

export const portforward = new PortForwardStore();
