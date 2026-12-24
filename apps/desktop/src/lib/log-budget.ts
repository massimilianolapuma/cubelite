/**
 * How much text the log buffers hold. A line is up to 256 KiB, so counting
 * lines alone lets a few pods fill the memory.
 */
import type { LogLine } from "#lib/tauri.ts";

/** Most one log session holds, waiting lines included. */
export const LOG_SESSION_BYTES = 32 * 1024 * 1024;

/** What a line costs besides its message: an object and a few short strings. */
const LINE_OVERHEAD = 256;

/** Upper bound of a line's memory: an engine stores a character in one or two bytes. */
export function lineBytes(line: Pick<LogLine, "message">): number {
  return line.message.length * 2 + LINE_OVERHEAD;
}

/** The newest of `lines` within both limits, in order; never without the last one. */
export function newest<T extends Pick<LogLine, "message">>(lines: T[], maxLines: number, maxBytes: number): T[] {
  const first = Math.max(0, lines.length - maxLines);
  let start = lines.length;
  let bytes = 0;
  while (start > first) {
    bytes += lineBytes(lines[start - 1]);
    if (bytes > maxBytes && start < lines.length) break;
    start--;
  }
  return lines.slice(start);
}
