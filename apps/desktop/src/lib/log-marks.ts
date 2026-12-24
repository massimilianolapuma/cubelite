/** A stretch of a row's text; a hit is a match of the search. */
export type Segment = { text: string; hit: boolean };

/** Most matches marked on one row: each is an element. */
export const MAX_MARKS = 1000;

/**
 * `src` in lower case, with where in `src` each of its characters begins, or
 * null when the places are the same. They differ only where a character grows
 * in lower case, as "İ" does.
 */
function lowered(src: string): { low: string; starts: number[] | null } {
  const low = src.toLowerCase();
  if (low.length === src.length) return { low, starts: null };
  const starts: number[] = [];
  let text = "";
  let at = 0;
  for (const char of src) {
    const small = char.toLowerCase();
    for (let i = 0; i < small.length; i++) starts.push(small.length === char.length ? at + i : at);
    text += small;
    at += char.length;
  }
  starts.push(at);
  return { low: text, starts };
}

/**
 * Longest text node of a row: WebKit does not wrap a word of 256 KiB in one
 * node. It hangs on one in several, unless the row puts a `<wbr>` between them.
 */
const MAX_PIECE = 32 * 1024;

/** `text`, not marked, as one segment or as many as {@link MAX_PIECE} asks for. */
function plain(text: string): Segment[] {
  const out: Segment[] = [];
  let from = 0;
  while (text.length - from > MAX_PIECE) {
    let to = from + MAX_PIECE;
    // Not between the two halves of one character.
    if (/[\uD800-\uDBFF]/.test(text[to - 1])) to--;
    out.push({ text: text.slice(from, to), hit: false });
    from = to;
  }
  out.push({ text: text.slice(from), hit: false });
  return out;
}

/**
 * The texts of one row, each split at the matches of `query`, whatever the
 * case. After `max` matches the rest of the row is left unmarked.
 */
export function markRow(texts: string[], query: string, max = MAX_MARKS): Segment[][] {
  const q = query.toLowerCase();
  let left = q === "" ? 0 : max;
  return texts.map((src) => {
    if (left === 0) return plain(src);
    const { low, starts } = lowered(src);
    const out: Segment[] = [];
    let done = 0;
    for (let from = 0; left > 0; left--) {
      const at = low.indexOf(q, from);
      if (at === -1) break;
      from = at + q.length;
      let start = at;
      let end = from;
      if (starts) {
        start = Math.max(done, starts[at]);
        // A match that ends inside a character takes all of it.
        let next = from;
        while (next < low.length && starts[next] === starts[from - 1]) next++;
        end = starts[next];
        if (end <= done) continue;
      }
      if (start > done) out.push(...plain(src.slice(done, start)));
      out.push({ text: src.slice(start, end), hit: true });
      done = end;
    }
    out.push(...plain(src.slice(done)));
    return out;
  });
}

/** Punctuation a browser does not break a line in, even with `break-all`. */
const UNBROKEN = /[!"#$%&'()*,./:;?@[\\\]{}\p{Ps}\p{Pe}\p{Pi}\p{Pf}…\u2013\u2014、。！？¡¿：；´々※§\u00a0·•]{20,}/u;

/** Whether `text` has a run that would not wrap and would push the row past the edge. */
export function hasUnbrokenRun(text: string): boolean {
  return UNBROKEN.test(text);
}
