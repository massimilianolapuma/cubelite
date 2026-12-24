<script lang="ts">
  import { tick } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { FIELDS_SHOWN, jsonText, prettyJson, type JsonValue, type JsonObject } from "#lib/log-json.ts";
  import JsonTree from "./JsonTree.svelte";
  import { INLINE_ACTION as COPY } from "#lib/ui-classes.ts";

  interface Props {
    value: JsonValue;
    raw: string;
    depth?: number;
  }

  let { value, raw, depth = 0 }: Props = $props();

  // Children at depth >= 2 start collapsed, and so do those that together hold
  // too much for one click: 500 objects of 500 fields. A key in `flipped`
  // inverts that default.
  const flipped = new SvelteSet<string>();

  function isComposite(v: JsonValue): v is JsonObject | JsonValue[] {
    return typeof v === "object" && v !== null;
  }

  const entries = $derived<[string, JsonValue][]>(
    Array.isArray(value)
      ? value.map((v, i) => [String(i), v])
      : isComposite(value)
        ? Object.entries(value)
        : [],
  );

  const defaultOpen = $derived(
    depth + 1 < 2 &&
      entries.reduce((held, [, child]) => held + (isComposite(child) ? Object.keys(child).length : 0), 0) <= FIELDS_SHOWN,
  );

  // A line can have tens of thousands of fields, each a few elements.
  let shown = $state(FIELDS_SHOWN);

  // The button goes away or moves down, and the focus with it: the first new row takes it.
  let rowsEl = $state<HTMLElement>();
  async function showMore() {
    const first = shown;
    shown += FIELDS_SHOWN;
    await tick();
    const row = rowsEl?.children[first];
    if (row instanceof HTMLElement) row.focus();
  }
  const isFirstNew = (i: number) => i > 0 && i % FIELDS_SHOWN === 0;

  function isOpen(key: string): boolean {
    return defaultOpen !== flipped.has(key);
  }

  function toggle(key: string): void {
    if (flipped.has(key)) flipped.delete(key);
    else flipped.add(key);
  }

  function placeholder(v: JsonObject | JsonValue[]): string {
    return Array.isArray(v) ? `[${v.length} items]` : `{${Object.keys(v).length} keys}`;
  }

  function scalarType(v: JsonValue): "string" | "number" | "boolean" | "null" {
    if (v === null) return "null";
    if (typeof v === "string") return "string";
    if (typeof v === "number" || typeof v === "bigint") return "number";
    return "boolean";
  }

  // Tonal §8.5: keys muted, strings in the text colour, numbers data-2,
  // booleans and null data-3. Written in full so Tailwind emits them.
  const SCALAR_TONE = {
    string: "text-text",
    number: "text-data-2",
    boolean: "text-data-3",
    null: "text-data-3",
  } as const;

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be unavailable */
    }
  }
</script>

{#snippet label(key: string)}
  {#if Array.isArray(value)}
    <span class="text-text-muted">[{key}]</span>
  {:else}
    <span class="text-text-muted">{key}</span>
    <span class="text-text-muted">:</span>
  {/if}
{/snippet}

<div data-testid={depth === 0 ? "json-tree" : undefined} class="type-log">
  {#if depth === 0}
    <div class="flex gap-1 pb-1">
      <button
        type="button"
        class={COPY}
        aria-label="Copy JSON"
        onclick={() => copy(isComposite(value) && !Array.isArray(value) ? prettyJson(value) : jsonText(value, 2))}
      >Copy JSON</button>
      <button
        type="button"
        class={COPY}
        aria-label="Copy raw"
        onclick={() => copy(raw)}
      >Copy raw</button>
    </div>
  {/if}
  {#if !isComposite(value)}
    <span class="break-words {SCALAR_TONE[scalarType(value)]}" data-json={scalarType(value)}>{jsonText(value)}</span>
  {:else}
    <div bind:this={rowsEl}>
      {#each entries.slice(0, shown) as [key, child], i (key)}
        <!-- Relative indent: nested trees sit inside the parent row, so 12px per level compounds to depth * 12. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (only -1: the focus is sent here by "Show more") -->
        <div
          style="padding-left: {depth > 0 ? 12 : 0}px"
          tabindex={isFirstNew(i) ? -1 : undefined}
          class={isFirstNew(i) ? "focus-ring-inset rounded-xs" : undefined}
        >
          {#if isComposite(child) && Object.keys(child).length === 0}
            {@render label(key)}
            <span class="text-text-muted" data-json="empty">{Array.isArray(child) ? "[]" : "{}"}</span>
          {:else if isComposite(child)}
            {const open = $derived(isOpen(key))}
            <button
              type="button"
              class="focus-ring-inset inline-flex items-center rounded-xs text-text-muted"
              aria-expanded={open}
              aria-label="Toggle {key}"
              onclick={() => toggle(key)}
            >
              <ChevronRight size={10} class={open ? "rotate-90" : ""} />
            </button>
            {@render label(key)}
            {#if open}
              <JsonTree value={child} {raw} depth={depth + 1} />
            {:else}
              <span class="text-text-muted">{placeholder(child)}</span>
            {/if}
          {:else}
            {@render label(key)}
            <span class="break-words {SCALAR_TONE[scalarType(child)]}" data-json={scalarType(child)}>{jsonText(child)}</span>
          {/if}
        </div>
      {/each}
    </div>
    {#if entries.length > shown}
      <button type="button" class={COPY} onclick={showMore}
        >Show more ({(entries.length - shown).toLocaleString("en-US")} left)</button
      >
    {/if}
  {/if}
</div>
