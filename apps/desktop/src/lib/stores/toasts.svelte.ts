/**
 * Toast queue: bottom-right, auto-dismiss 3.2s (but the ones that stay, `keep`), dot colored by outcome.
 */

export type ToastTone = "ok" | "warn" | "err";

/** A way out offered by a toast; pressing it runs it and dismisses the toast. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
  action?: ToastAction;
  /** Stays until it is dismissed or replaced. */
  stays?: true;
}

const DISMISS_MS = 3200;
/** A toast with an action stays longer: there is something to reach and press. */
const DISMISS_WITH_ACTION_MS = 8000;
const MAX_TOASTS = 4;

let nextId = 1;

class ToastStore {
  items = $state<Toast[]>([]);

  push(message: string, tone: ToastTone = "ok", action?: ToastAction): number {
    const id = nextId++;
    const toast: Toast = action ? { id, message, tone, action } : { id, message, tone };
    this.#add(toast);
    setTimeout(() => this.dismiss(id), action ? DISMISS_WITH_ACTION_MS : DISMISS_MS);
    return id;
  }

  /** A toast that stays until it is dismissed, or replaced: what it says is still so. */
  keep(message: string, tone: ToastTone): number {
    const id = nextId++;
    this.#add({ id, message, tone, stays: true });
    return id;
  }

  /** Put a toast that goes by itself in the place of `id`; nothing when that one is gone. */
  replace(id: number, message: string, tone: ToastTone): void {
    if (!this.items.some((t) => t.id === id)) return;
    const next = nextId++;
    this.items = this.items.map((t) => (t.id === id ? { id: next, message, tone } : t));
    setTimeout(() => this.dismiss(next), DISMISS_MS);
  }

  /** Past the most shown at once the oldest goes, one that stays last. */
  #add(toast: Toast): void {
    const items = [...this.items, toast];
    while (items.length > MAX_TOASTS) {
      const oldest = items.findIndex((t) => !t.stays);
      items.splice(Math.max(oldest, 0), 1);
    }
    this.items = items;
  }

  dismiss(id: number): void {
    this.items = this.items.filter((t) => t.id !== id);
  }
}

export const toasts = new ToastStore();
