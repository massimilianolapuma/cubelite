import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const components = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".svelte"));

/** The `{const x = …}` tags of a template that are not `$derived`. */
const readOnce = (text: string) =>
  [...text.matchAll(/\{const\s[^=]+=(?!\s*\$derived\b)[^\n]*/g)].map(([tag]) => tag);

// Svelte reads a bare `{const x = y}` once, when its fragment is made: `x` then
// goes stale. The compiler warns when `y` is an item of the template, and says
// nothing when it comes from a store (#795).
describe("template constants", () => {
  it("tells one that is read once", () => {
    expect(readOnce("{const a = $derived(store.open)} {const b = store.open}")).toEqual(["{const b = store.open}"]);
  });

  it("follow what they read, in every component", () => {
    expect(components.length).toBeGreaterThan(50);
    const found = components.flatMap((file) => readOnce(readFileSync(join(SRC, file), "utf8")).map((tag) => `${file}: ${tag}`));
    expect(found).toEqual([]);
  });
});
