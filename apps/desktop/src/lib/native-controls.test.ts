import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// A native control keeps the drawing of its engine unless it takes the shared
// class that replaces it (ui-classes.ts), and WebKit's own drawing drops a
// select's edge or shape (#782) and, on Linux, gives a checkbox too faint an edge (#785).

const SRC = resolve(__dirname, "..");

const components = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".svelte"))
  .map((file) => ({ file, text: readFileSync(join(SRC, file), "utf8") }));

/** The class attribute of each opening tag that `opens` matches, as `file: class`. */
function classes(opens: RegExp): string[] {
  return components.flatMap(({ file, text }) =>
    [...text.matchAll(opens)].map((m) => {
      // To the next tag: a neighbour's class is not this one's.
      const tag = text.slice(m.index).split("<", 2)[1];
      return `${file}: ${/\bclass=("[^"]*"|\{[^}]*\})/.exec(tag)?.[1] ?? "none"}`;
    }),
  );
}

describe("native controls take their shared class", () => {
  it("every select: FIELD_SELECT or TOOLBAR_SELECT", () => {
    const found = classes(/<select\b/g);
    expect(found.length).toBeGreaterThanOrEqual(9);
    expect(found.filter((c) => !/\{(FIELD|TOOLBAR)_SELECT\}/.test(c))).toEqual([]);
  });

  it("every checkbox: CHECKBOX", () => {
    const found = classes(/<input\b(?=[^<]*?type=["'{]+checkbox)/g);
    expect(found.length).toBeGreaterThanOrEqual(5);
    expect(found.filter((c) => !/\{CHECKBOX(_CLASS)?\}/.test(c))).toEqual([]);
  });

  // `.checkbox` draws no mixed state: one would read as unchecked.
  it("no checkbox is indeterminate", () => {
    expect(components.filter(({ text }) => /\bindeterminate\b/.test(text)).map((c) => c.file)).toEqual([]);
  });
});
