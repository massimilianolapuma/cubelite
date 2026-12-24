<script lang="ts">
	import { EMPTY } from '#lib/empty.ts';
	import type { KeyedLogLine } from '#lib/stores/logs.svelte.ts';
	import type { LogLevel } from '#lib/tauri.ts';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import { isTooDeep, MAX_JSON_DEPTH, parseJsonLine, type RestOfTail } from '#lib/log-json.ts';
	import { ecsRow, toEcs, type LogViewMode } from '#lib/log-ecs.ts';
	import { hasUnbrokenRun, markRow, type Segment } from '#lib/log-marks.ts';
	import JsonTree from './JsonTree.svelte';
	import EcsFieldTable from './EcsFieldTable.svelte';
	import { sourceClass } from '#lib/log-sources.ts';

	/** Characters from which a line is given places to break. */
	const LONG_LINE = 8 * 1024;
	const MORE_GAP = ' ';

	let {
		line,
		timestamps,
		wrap,
		search = null,
		source = null,
		mode = 'raw',
		container = null,
		expanded = false,
		ontoggle
	}: {
		line: KeyedLogLine;
		timestamps: boolean;
		wrap: boolean;
		search?: { query: string; active: boolean } | null;
		/**
		 * Where the line came from. `index` numbers the sources of a merged stream
		 * (their colour); `null` leaves it neutral. `wide` widens the column for
		 * pod names (aggregated Logs view).
		 */
		source?: { name: string; index: number | null; wide?: boolean } | null;
		/** Raw, JSON (#454) or ECS (#492) rendering. */
		mode?: LogViewMode;
		/** Container for the ECS `container.name` when the line carries no tag. */
		container?: string | null;
		expanded?: boolean;
		ontoggle?: () => void;
	} = $props();

	// History lines carry the stored Elasticsearch document: JSON and ECS
	// modes render it rather than the plain message (#501).
	const structured = $derived(line.document ?? line.message);
	// One entry in the console for each line that fails, without its text or the
	// error's message, which may quote it: a log line may hold a secret.
	let reported: number | null = null;
	function report(error: unknown) {
		if (reported === line.id) return;
		reported = line.id;
		console.error(`A log line could not be shown (${mode} view):`, error instanceof Error ? error.name : typeof error);
	}

	// Caught here, not by the boundary below: an error while a value is brought up
	// to date reaches past it, to the list.
	const read = $derived.by(() => {
		try {
			const view = mode === 'json' ? parseJsonLine(structured) : null;
			const ecs = mode === 'ecs' ? toEcs({ ...line, message: structured }, container) : null;
			// A line that is not shown as the mode says, for what its nesting would cost.
			const tooDeep = mode !== 'raw' && view === null && isTooDeep(structured);
			return { view, ecs, summary: ecs ? ecsRow(ecs) : null, tooDeep, failed: false };
		} catch (error) {
			report(error);
			return { view: null, ecs: null, summary: null, tooDeep: false, failed: true };
		}
	});
	const view = $derived(read.view);
	const ecs = $derived(read.ecs);
	const ecsSummary = $derived(read.summary);
	const summary = $derived(ecsSummary ?? view);
	// The message (or, without fields, the line) and then each field's value.
	const marked = $derived(
		markRow([summary?.message ?? line.message, ...(summary?.tail ?? []).map((f) => f.value)], search?.query ?? '')
	);
	// A match in a field that is not drawn is named, or the search would point at nothing.
	const restMatch = $derived.by(() => {
		const keys = search?.query && summary?.rest.count ? summary.rest.matching(search.query) : [];
		if (keys.length === 0) return null;
		const first = keys[0].length > 60 ? `${keys[0].slice(0, 60)}…` : keys[0];
		const others = keys.length - 1;
		return `match in ${first}${others === 0 ? '' : ` and ${count(others, 'other')}`}`;
	});
	const count = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;

	// `break-all` alone leaves a run of brackets on one line, past the edge; the
	// property that breaks it moves the breaks of any text, so it is for those lines.
	const drawn = $derived(
		[summary?.message ?? line.message, ...(summary?.tail ?? []).flatMap((f) => [f.key, f.value]), restMatch ?? ''].join(' ')
	);
	const wrapping = $derived(
		!wrap
			? 'whitespace-pre'
			: hasUnbrokenRun(drawn)
				? 'break-all [line-break:anywhere] whitespace-pre-wrap'
				: 'break-all whitespace-pre-wrap'
	);
	// WebKit hangs, or leaves the text past the edge, on a word of 256 KiB cut by
	// marks: a place to break between the pieces spares it. Short lines need none.
	const breaks = $derived(wrap && structured.length > LONG_LINE);
	const shownLevel = $derived(ecs?.level ?? view?.level ?? line.level);

	// A row that could not be drawn tries again with another line (the log panel's
	// rows are places in the list, which lines pass through) or in another mode.
	let broken: { reset: () => void; id: number; mode: LogViewMode } | null = null;
	$effect(() => {
		const [id, current] = [line.id, mode];
		if (broken === null || (id === broken.id && current === broken.mode)) return;
		const { reset } = broken;
		broken = null;
		reset();
	});

	// Tonal §8.5: the level is a word in its own column; INFO is neutral, WARN
	// and ERROR rows get a faint wash of their container. Written in full so
	// Tailwind emits every class.
	const LEVEL_TONE: Record<LogLevel, string> = {
		debug: 'text-text-muted',
		info: 'text-text-muted',
		warn: 'text-warning',
		error: 'text-error'
	};
	const ROW_WASH: Record<LogLevel, string> = {
		debug: '',
		info: '',
		warn: 'bg-warning-container/35',
		error: 'bg-error-container/35'
	};

	// A match is marked by more than its fill, which barely differs from a washed
	// WARN or ERROR row in the light theme: an underline in the warning colour. The
	// match the cursor is on is boxed by a ring and set in a heavier weight.
	const MARK_FILL = 'bg-warning-container text-on-warning-container';
	const MARK = `${MARK_FILL} underline decoration-warning decoration-2 underline-offset-2`;
	const MARK_ACTIVE = `${MARK_FILL} font-semibold outline-2 outline-warning`;

	const tone = $derived(source ? (source.index === null ? 'text-text-muted' : sourceClass(source.index)) : '');

	function clock(iso: string | null): string {
		if (!iso) return EMPTY;
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? EMPTY : d.toLocaleTimeString([], { hour12: false });
	}
</script>

{#snippet gutter(level: LogLevel)}
	{#if timestamps}
		<span class="w-16 shrink-0 whitespace-nowrap text-text-muted">{clock(line.time)}</span>
	{/if}
	{#if source}
		<span
			class="{source.wide ? 'w-36' : 'w-20'} shrink-0 truncate font-semibold {tone}"
			data-source={source.index === null ? undefined : source.index + 1}
			title={source.name}>{source.name}</span
		>
	{/if}
	<span class="w-12 shrink-0 font-semibold uppercase {LEVEL_TONE[level]}" data-level-word>
		{level}
	</span>
{/snippet}

<!-- What the row says of its line, before the text. Not part of a copied selection. -->
{#snippet note(text: string, title?: string)}
	<span
		class="mr-1.5 rounded-full bg-surface-container-high box-decoration-clone px-1.5 break-normal [line-break:auto] text-text-muted select-none"
		data-note
		{title}>{text}</span
	>
{/snippet}

{#snippet failure()}
	{@render note(
		mode === 'raw'
			? 'could not be drawn as usual, shown as text'
			: `could not be read as ${mode.toUpperCase()}, shown as text`
	)}
{/snippet}

{#snippet notes()}
	{#if line.part}{@render note(
			`part ${line.part}, ${line.continues ? 'continues' : 'end'}`,
			'This line is over 256 KiB, so it is shown in parts.'
		)}{/if}{#if read.tooDeep}{@render note(`nested over ${MAX_JSON_DEPTH} levels, shown as text`)}{/if}{#if read.failed}{@render failure()}{/if}
{/snippet}

{#snippet hit(text: string)}
	<mark class={search?.active ? MARK_ACTIVE : MARK} data-active={search?.active ? 'true' : 'false'}>{text}</mark>
{/snippet}

{#snippet marks(segs: Segment[])}
	{#each segs as seg, i (i)}{#if breaks && i > 0}<wbr />{/if}{#if seg.hit}{@render hit(seg.text)}{:else}{seg.text}{/if}
	{/each}
{/snippet}

{#snippet tail(items: { key: string; value: string }[], rest: RestOfTail)}
	{#each items as item, n (item.key)}
		<span class="whitespace-pre">{n === 0 ? ' ' : '  '}</span><span
			><span class="text-text-muted">{item.key}</span>=<span class="text-text">{@render marks(marked[n + 1])}</span
			></span
		>
	{/each}{#if rest.count > 0}<span class="whitespace-pre">{MORE_GAP}{MORE_GAP}</span><span data-more class="text-text-muted"
			>… and {count(rest.count, 'more field')}{#if restMatch}{MORE_GAP}({@render hit(restMatch)}){/if}</span
		>{/if}
{/snippet}

<!-- A line that cannot be drawn costs its own row only: without the boundary the list
     would stop there, and newer lines of every pod with it. -->
<svelte:boundary
	onerror={(error, reset) => {
		report(error);
		broken = { reset, id: line.id, mode };
	}}
>
	<div class="type-log {ROW_WASH[shownLevel]}" data-level={shownLevel}>
		{#if ecs && ecsSummary}
			<div class="flex items-baseline gap-3 px-3 py-px">
				{@render gutter(shownLevel)}
				<button
					type="button"
					aria-expanded={expanded}
					data-testid="ecs-row"
					class="focus-ring-inset min-w-0 cursor-pointer rounded-xs text-left text-text {wrapping}"
					onclick={() => ontoggle?.()}
				>
					<ChevronRight size={10} class="inline-block align-baseline text-text-muted {expanded ? 'rotate-90' : ''}" />
					{@render notes()}{#if ecsSummary.service}<span
							data-testid="ecs-service"
							class="mr-1.5 rounded-full bg-surface-container-high px-1.5 text-text-muted"
							>{ecsSummary.service}</span
						>{/if}{@render marks(marked[0])}{@render tail(ecsSummary.tail, ecsSummary.rest)}
				</button>
			</div>
			{#if expanded}
				<div class="px-3 pt-1 pb-2">
					<div class="rounded-md bg-surface-container px-3 py-2">
						<EcsFieldTable doc={ecs} raw={structured} />
					</div>
				</div>
			{/if}
		{:else if view}
			<div class="flex items-baseline gap-3 px-3 py-px">
				{@render gutter(shownLevel)}
				<button
					type="button"
					aria-expanded={expanded}
					data-testid="json-row"
					class="focus-ring-inset min-w-0 cursor-pointer rounded-xs text-left text-text {wrapping}"
					onclick={() => ontoggle?.()}
				>
					<ChevronRight size={10} class="inline-block align-baseline text-text-muted {expanded ? 'rotate-90' : ''}" />
					{@render notes()}{@render marks(marked[0])}{@render tail(view.tail, view.rest)}
				</button>
			</div>
			{#if expanded}
				<div class="px-3 pt-1 pb-2">
					<div class="rounded-md bg-surface-container px-3 py-2">
						<JsonTree value={view.object} raw={structured} />
					</div>
				</div>
			{/if}
		{:else}
			<div class="flex items-baseline gap-3 px-3 py-px">
				{@render gutter(shownLevel)}
				<span class="text-text {wrapping}"
					>{@render notes()}{@render marks(marked[0])}</span
				>
			</div>
		{/if}
	</div>

	{#snippet failed()}
		<div class="type-log {ROW_WASH[line.level]}" data-level={line.level}>
			<div class="flex items-baseline gap-3 px-3 py-px">
				{@render gutter(line.level)}
				<span class="text-text {wrapping}"
					>{@render failure()}{line.message}</span
				>
			</div>
		</div>
	{/snippet}
</svelte:boundary>
