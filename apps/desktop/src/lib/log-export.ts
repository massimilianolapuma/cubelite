import type { LogLine } from "#lib/tauri.ts";

/**
 * The lines an export writes: the parts of a line over the size limit are one
 * line again, at the place, time and level of the first. The parts of several
 * containers may come mixed, so each container has its own open line. A part
 * whose beginning is no longer in the buffer says so, as `[part 3]`.
 *
 * A line is written when `wanted` takes it, or any of its parts.
 */
export function joinParts<T extends LogLine>(lines: T[], wanted: (line: T) => boolean = () => true): T[] {
  type Joined = { line: T; texts: string[]; next: number; wanted: boolean };
  const out: Joined[] = [];
  const open = new Map<string, Joined>();
  for (const line of lines) {
    const from = JSON.stringify([line.namespace, line.pod, line.container ?? null]);
    let joined = open.get(from);
    if (joined !== undefined && line.part === joined.next) {
      joined.texts.push(line.message);
      joined.next++;
      joined.wanted ||= wanted(line);
    } else {
      const headless = line.part !== undefined && line.part > 1;
      joined = {
        line,
        texts: headless ? [`[part ${line.part}] `, line.message] : [line.message],
        next: (line.part ?? 0) + 1,
        wanted: wanted(line),
      };
      out.push(joined);
    }
    if (line.continues) open.set(from, joined);
    else open.delete(from);
  }
  return out
    .filter((j) => j.wanted)
    .map(({ line, texts }) => {
      if (line.part === undefined) return line;
      const whole = { ...line, message: texts.join("") };
      delete whole.part;
      delete whole.continues;
      return whole;
    });
}
