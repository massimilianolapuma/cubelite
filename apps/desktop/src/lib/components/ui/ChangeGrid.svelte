<script lang="ts">
	import { EMPTY } from '#lib/empty.ts';
	import type { ChangeRow } from '#lib/rollout-history.ts';

	// The rows of what changes, as the resources editor's review (#650) and the
	// comparison of two revisions (#663) show them: container, label, before →
	// after. One grid for the list, each row a subgrid, so the container, the
	// label and the values each start on one line down the list.
	let {
		rows,
		label = 'Changes',
		wrap = false
	}: {
		rows: ChangeRow[];
		/** The list's accessible name. */
		label?: string;
		/**
		 * Values that can be long (image references, an environment variable's
		 * reference) wrap in the last column, and a label longer than 16rem wraps
		 * in its own; short ones (amounts) keep to one line.
		 */
		wrap?: boolean;
	} = $props();

	// Between a container's name and its tag: read out, not only seen.
	const SPACE = ' ';
</script>

<ul
	role="list"
	aria-label={label}
	class="grid gap-x-3 gap-y-1 {wrap
		? 'grid-cols-[minmax(0,max-content)_fit-content(16rem)_minmax(0,1fr)]'
		: 'grid-cols-[minmax(0,1fr)_max-content_max-content]'}"
>
	{#each rows as row (row.key)}
		<li class="col-span-3 grid grid-cols-subgrid items-baseline" data-change={row.key}>
			<span class="type-data-sm min-w-0 break-words text-text">
				{row.container}{#if row.tag}{SPACE}<span class="type-body-sm whitespace-nowrap text-text-muted">{row.tag}</span>{/if}
			</span>
			{#if row.unchanged}
				<span class="type-body-sm col-span-2 text-text-muted">(unchanged)</span>
			{:else}
				<!-- In wrap mode a long label (an environment variable's name) wraps at 16rem:
				     the values beside it keep their room. -->
				<span class="type-body-sm text-text-muted {wrap ? 'min-w-0 wrap-anywhere' : ''}">{row.label}</span>
				<span class="type-data-sm text-text {wrap ? 'min-w-0 break-words' : 'whitespace-nowrap'}">
					{row.before ?? EMPTY} → <span class="font-semibold">{row.after ?? EMPTY}</span>
				</span>
			{/if}
		</li>
	{/each}
</ul>
