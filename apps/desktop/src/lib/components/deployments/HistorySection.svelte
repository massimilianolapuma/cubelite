<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Loading from '#lib/components/ui/Loading.svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import {
		ONLY_CURRENT,
		VISIBLE_REVISIONS,
		exactTime,
		historyNote,
		isNotAllowed,
		podsRunning,
		relativeTime,
		revisionCount,
		summaryLine,
		wasText
	} from '#lib/rollout-history.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { rolloutHistory } from '#lib/stores/rolloutHistory.svelte.ts';
	import type { DeploymentInfo, RevisionInfo } from '#lib/tauri.ts';
	import { PANEL_CARD, PANEL_SECTION } from '#lib/ui-classes.ts';

	// The History section of the deployment panel (#663 §3.1): the revisions,
	// newest first, each with what it changed from the one before. A row opens
	// the comparison (§3.2), which the panel renders after itself, as it does the
	// YAML window, so the modal's backdrop covers the panel too. A thin view of
	// `rolloutHistory`.
	let { deployment }: { deployment: DeploymentInfo } = $props();

	const store = rolloutHistory;
	// Between a container's name and what changed in it.
	const SPACE = ' ';
	// Between the parts of a summary line.
	const SEPARATOR = ' · ';

	// By value: a list reload hands the panel a new object with the same names
	// and revision, and that is no reason to read again (#659).
	const namespace = $derived(deployment.namespace);
	const name = $derived(deployment.name);
	const revision = $derived(deployment.revision);

	$effect(() => {
		const subject = { namespace, name, revision };
		// The cluster and the namespace filter: another one is another history.
		void app.activeCluster;
		void app.kubeconfigPath;
		void app.namespace;
		untrack(() => void store.show(subject));
	});
	onDestroy(() => store.close());

	const history = $derived(store.history);
	let expanded = $state(false);
	// Another deployment starts folded.
	$effect(() => {
		void namespace;
		void name;
		expanded = false;
	});

	const revisions = $derived(history?.revisions ?? []);
	const shown = $derived(expanded ? revisions : revisions.slice(0, VISIBLE_REVISIONS));
	const hidden = $derived(revisions.length - shown.length);
	const single = $derived(revisions.length === 1);
	// Read once per answer: the relative times are as of when the history arrived.
	const now = $derived.by(() => {
		void history;
		return Date.now();
	});
	const forbidden = $derived(store.error !== null && isNotAllowed(store.error));
</script>

{#snippet rowBody(r: RevisionInfo)}
	{@const was = wasText(r)}
	{@const pods = podsRunning(r)}
	<span class="flex items-center gap-2">
		<!-- The glyph's room is kept on every row, so the numbers line up. -->
		<span class="flex w-2.5 shrink-0 justify-center">
			{#if r.current}<StatusGlyph state="ok" class="text-success" />{/if}
		</span>
		<span class="type-data text-text">{r.revision}</span>
		{#if r.current}<span class="type-body-sm font-semibold text-text">current</span>{/if}
		{#if was}<span class="type-body-sm text-text-muted">{was}</span>{/if}
		<span class="flex-1"></span>
		<span class="type-body-sm shrink-0 text-text-muted" title={exactTime(r.created)}>{relativeTime(r.created, now)}</span>
		{#if pods}<span class="type-body-sm shrink-0 font-semibold text-text">{pods}</span>{/if}
	</span>
	<span class="type-data-sm block min-w-0 pl-4.5 break-words text-text-muted" data-summary>
		{#each summaryLine(r) as part, i (i)}
			{#if i > 0}{SEPARATOR}{/if}
			{#if part.container}<span class="type-data-sm text-text">{part.container}</span>{SPACE}{/if}<span
				class="type-data-sm">{part.text}</span
			>
		{/each}
	</span>
	{#if r.change_cause}
		<span class="type-body-sm block min-w-0 pl-4.5 break-words text-text-muted" data-cause>"{r.change_cause}"</span>
	{/if}
{/snippet}

<section aria-label="History" data-section="history">
	<div class="mb-2 flex items-center justify-between gap-2">
		<div class="{PANEL_SECTION} mb-0!">History</div>
		<span class="flex items-center gap-2">
			<!-- A reload after a new revision: the list stays, the circle turns. -->
			<Loading label="Loading the history" active={store.loading && history !== null} />
			{#if history !== null}
				<span class="type-body-sm text-text-muted">{revisionCount(revisions.length)}</span>
			{/if}
		</span>
	</div>

	{#if history !== null}
		{#if revisions.length === 0}
			<p class="type-body-sm text-text-muted">No revision is recorded for this deployment yet.</p>
		{:else}
			<div class="flex flex-col gap-0.5">
				{#each shown as r (r.revision)}
					{#if single}
						<div class="{PANEL_CARD} flex flex-col gap-0.5 px-3 py-2" data-revision={r.revision}>
							{@render rowBody(r)}
						</div>
					{:else}
						<button
							type="button"
							class="focus-ring-inset {PANEL_CARD} flex w-full flex-col gap-0.5 px-3 py-2 text-left hover:brightness-110"
							data-revision={r.revision}
							data-current={r.current ? 'true' : undefined}
							onclick={() => void store.openRevision(r.revision)}
						>
							{@render rowBody(r)}
						</button>
					{/if}
				{/each}
			</div>
			{#if hidden > 0}
				<Button variant="text" size="inline" class="mt-1" onclick={() => (expanded = true)}>Show {hidden} older</Button>
			{/if}
			<p class="type-body-sm mt-2 text-text-muted" data-history-note>
				{single ? ONLY_CURRENT : historyNote(history)}
			</p>
		{/if}
	{:else if store.error !== null}
		{#if forbidden}
			<p class="type-body-sm text-text-muted">{store.error}</p>
		{:else}
			<div class="flex flex-col items-start gap-2">
				<p class="type-body-sm flex items-start gap-2 text-text" role="alert">
					<StatusGlyph state="err" class="mt-1 shrink-0 text-error" />
					<span class="min-w-0 break-words">{store.error}</span>
				</p>
				<Button variant="tonal" size="inline" onclick={() => void store.retry()}>Retry</Button>
			</div>
		{/if}
	{:else}
		<!-- First load: rows of the list's size, so the section does not jump when it arrives. -->
		<p class="sr-only" role="status">Loading the history…</p>
		<div class="flex flex-col gap-0.5" aria-hidden="true">
			{#each [0, 1, 2] as i (i)}
				<div class="{PANEL_CARD} flex h-14 flex-col justify-center gap-2 px-3" data-skeleton>
					<span class="h-2 w-1/3 rounded-full bg-surface-container-high"></span>
					<span class="h-2 w-2/3 rounded-full bg-surface-container-high"></span>
				</div>
			{/each}
		</div>
	{/if}
</section>
