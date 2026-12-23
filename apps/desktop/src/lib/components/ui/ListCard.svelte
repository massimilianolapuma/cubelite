<script lang="ts">
	import type { Snippet } from 'svelte';
	import Rows3 from '@lucide/svelte/icons/rows-3';
	import Chip from './Chip.svelte';
	import ListStateBlock from './ListStateBlock.svelte';
	import NotShownLine from './NotShownLine.svelte';
	import PinToggle from './PinToggle.svelte';
	import type { ListState } from '#lib/list-state.ts';
	import { single } from '#lib/namespace-scope.ts';
	import { notShown } from '#lib/not-shown.ts';
	import { scrollHints } from '#lib/list-scroll.ts';
	import type { ChipView } from '#lib/status-chips.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { lists } from '#lib/stores/lists.svelte.ts';
	import type { NamespaceFailure } from '#lib/tauri.ts';
	import { iconToggle, LIST_HEAD } from '#lib/ui-classes.ts';

	// The one shell of every resource list (Tonal §8.1): title with its count,
	// pin and group toggles, the list's own tools, status chips, then either the
	// rows under a sticky column header or the list's state (§8.2). The header
	// stays put; only the rows scroll, sideways too when the columns need more
	// room than the card has (the name column then stays in view, and the edges
	// show that the list scrolls: #679).
	let {
		title,
		list,
		nouns,
		columns,
		// Not `state` here: that would shadow the `$state` rune.
		state: shows,
		shown,
		total,
		missing = [],
		groupable = true,
		chips = [],
		minWidth,
		busy = false,
		onRetry,
		onClear,
		tools,
		notice,
		head,
		children
	}: {
		title: string;
		/** List id: sort, status chips. */
		list: string;
		nouns: readonly [singular: string, plural: string];
		/** Grid tracks of the shown columns; the first is the name. */
		columns: readonly string[];
		state: ListState;
		/** Rows after the list's filters, and before them. */
		shown: number;
		total: number;
		/** The namespaces the rows lack (#704 §8): said above the column headers. */
		missing?: readonly NamespaceFailure[];
		/** false for cluster-scoped kinds: never offers Group by namespace. */
		groupable?: boolean;
		chips?: readonly ChipView[];
		/** Width in px below which the rows scroll sideways; by default from the column count. */
		minWidth?: number;
		/** A retry is in flight. */
		busy?: boolean;
		onRetry?: () => void;
		onClear?: () => void;
		/** The list's own controls in the title row (filter field, notes). */
		tools?: Snippet;
		/** One line under the header, e.g. "metrics unavailable". */
		notice?: Snippet;
		/** Column header cells. */
		head: Snippet;
		/** Rows. */
		children: Snippet;
	} = $props();

	const grouping = $derived(lists.groupByNamespace);
	const counted = $derived(shows.kind === 'ready' || shows.kind === 'filtered');
	// Over an empty list too: nothing in the others says nothing of these. The
	// other states are not about rows, and say themselves what went wrong.
	const said = $derived(counted || shows.kind === 'empty' ? notShown(nouns[1], missing) : []);
	const count = $derived(shown === total ? `${total}` : `${shown} of ${total}`);
	const width = $derived(minWidth ?? 220 + 92 * (columns.length - 1));

	// The scroller's own bar can sit below the window (the content card scrolls
	// the whole list), so a column cut at its edge would read as clipped (#679).
	// While columns are hidden on the right, the list's right edge fades into the
	// card; once it has scrolled, a line marks the edge the columns pass under:
	// the right edge of the column that stays (`.list-sticky`), or the
	// scroller's left edge in a list with none (app.css, `.list-fade-*`).
	let hiddenStart = $state(false);
	let hiddenEnd = $state(false);
	// Where the edges lie in the frame: the start edge's left, the scroller's
	// vertical bar (left uncovered), the column header's height (the edges'
	// part above it is drawn above the header) and the rows' height (not the
	// empty card below them, nor the scroller's horizontal bar).
	let startX = $state(0);
	let barY = $state(0);
	let headHeight = $state(0);
	let fadeHeight = $state(0);
	let scroller = $state<HTMLElement | null>(null);

	function measure(el: HTMLElement) {
		const rows = el.firstElementChild;
		const head = el.querySelector<HTMLElement>('.list-head');
		const trailing = head ? parseFloat(getComputedStyle(head).paddingRight) || 0 : 0;
		const hints = scrollHints({ scrollLeft: el.scrollLeft, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, trailing });
		hiddenStart = hints.start;
		hiddenEnd = hints.end;
		const box = el.getBoundingClientRect();
		const sticky = head?.querySelector('.list-sticky');
		startX = sticky ? sticky.getBoundingClientRect().right - box.left : 0;
		barY = Math.max(0, el.offsetWidth - el.clientWidth);
		headHeight = head?.offsetHeight ?? 0;
		fadeHeight = Math.min(el.clientHeight, rows instanceof HTMLElement ? rows.offsetHeight : el.clientHeight);
	}

	// Scrolling, and any change of size: the window, the docked panel, the
	// sidebar, rows arriving.
	function watch(el: HTMLElement) {
		scroller = el;
		const update = () => measure(el);
		update();
		el.addEventListener('scroll', update, { passive: true });
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(el);
		if (el.firstElementChild) observer?.observe(el.firstElementChild);
		return () => {
			el.removeEventListener('scroll', update);
			observer?.disconnect();
			scroller = null;
		};
	}

	// Columns shown or hidden change what the rows need without resizing the box
	// the observer watches.
	$effect(() => {
		void columns;
		void width;
		if (scroller) measure(scroller);
	});
</script>

<!-- No min-h-0: when the window is too short for the header and a few rows, the
     content card scrolls the whole list rather than squeezing the rows away. -->
<section class="flex flex-1 flex-col gap-3 p-4" aria-label={title}>
	<!-- The title never gives way to the tools: when both do not fit, the tools wrap under it. -->
	<header class="flex min-h-(--chip-h) flex-wrap items-center gap-x-3 gap-y-2">
		<div class="flex max-w-full min-w-0 items-baseline gap-3">
			<h1 class="type-display truncate" {title}>{title}</h1>
			{#if counted}
				<!-- The phrase is real text: a label on a plain span is not announced. -->
				<span class="type-title shrink-0 text-text-subtle" data-testid="list-count" aria-hidden="true">{count}</span>
				<span class="sr-only" data-testid="list-count-label">{count} {total === 1 ? nouns[0] : nouns[1]}</span>
			{/if}
		</div>
		<div class="min-w-0 flex-1"></div>
		<PinToggle />
		{#if groupable && single(app.namespaces) === null}
			<button
				type="button"
				class={iconToggle(grouping)}
				aria-label="Group by namespace"
				aria-pressed={grouping}
				title="Group by namespace"
				onclick={() => (lists.groupByNamespace = !grouping)}
			>
				<Rows3 size={14} strokeWidth={1.5} aria-hidden="true" />
			</button>
		{/if}
		{@render tools?.()}
	</header>

	<!-- Chips count the rows on screen: over placeholders or an error they would
	     be the previous answer's. -->
	{#if chips.length > 0 && counted}
		<div class="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
			{#each chips as chip (chip.key)}
				<Chip
					label={chip.label}
					count={chip.count}
					state={chip.state}
					pressed={chip.pressed}
					onToggle={() => lists.toggleStatus(list, chip.key)}
				/>
			{/each}
		</div>
	{/if}

	{@render notice?.()}

	{#if said.length > 0}
		<NotShownLine {said} {busy} {onRetry} />
	{/if}

	{#if shows.kind === 'ready'}
		<!-- At least three rows tall. The frame holds the scroller and its two edges,
		     which stay put while the columns scroll under them. -->
		<div
			class="relative isolate flex min-h-[calc(var(--row-h)*3+2rem)] flex-1 flex-col"
			style="--list-head-h: {headHeight}px;"
		>
			<!-- @container: what must stay in view while the columns scroll sideways (group
			     headers, a secret's keys) is sized to the scroller, 100cqw. -->
			<div
				class="@container flex-1 overflow-auto"
				data-testid="list-scroller"
				data-hidden-start={hiddenStart ? '' : undefined}
				data-hidden-end={hiddenEnd ? '' : undefined}
				style="--list-cols: {columns.join(' ')};"
				{@attach watch}
			>
				<div class="flex flex-col gap-0.5" style="min-width: {width}px;">
					<div class={LIST_HEAD}>
						{@render head()}
					</div>
					{@render children()}
				</div>
			</div>
			<div
				class="list-fade-start"
				data-testid="list-fade-start"
				data-shown={hiddenStart}
				aria-hidden="true"
				style="left: {startX}px; height: {fadeHeight}px;"
			></div>
			<div
				class="list-fade-end"
				data-testid="list-fade-end"
				data-shown={hiddenEnd}
				aria-hidden="true"
				style="right: {barY}px; height: {fadeHeight}px;"
			></div>
		</div>
	{:else}
		<ListStateBlock state={shows} plural={nouns[1]} {busy} {onRetry} {onClear} />
	{/if}
</section>
