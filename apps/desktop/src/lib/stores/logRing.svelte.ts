/**
 * Bounded reactive ring buffer for one log session (spec cap: 5000), in
 * lines and in bytes: the oldest lines leave first.
 * `totalAppended` is monotonic so the "↓ N new lines" pill can count
 * arrivals even after eviction.
 */
import { LOG_SESSION_BYTES, newest } from "#lib/log-budget.ts";
import type { LogLine } from "#lib/tauri.ts";
import type { KeyedLogLine } from "./logs.svelte";

export class LogRing {
  lines = $state<KeyedLogLine[]>([]);
  totalAppended = $state(0);
  readonly cap: number;
  readonly maxBytes: number;
  #nextId = 0;

  constructor(cap: number, maxBytes = LOG_SESSION_BYTES) {
    this.cap = cap;
    this.maxBytes = maxBytes;
  }

  append(batch: LogLine[]): void {
    if (batch.length === 0) return;
    const keyed = batch.map((l) => ({ ...l, id: this.#nextId++ }));
    this.lines = newest([...this.lines, ...keyed], this.cap, this.maxBytes);
    this.totalAppended += batch.length;
  }

  clear(): void {
    this.lines = [];
  }
}
