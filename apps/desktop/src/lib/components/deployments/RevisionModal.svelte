<script lang="ts">
	import { onDestroy } from 'svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import ChangeGrid from '#lib/components/ui/ChangeGrid.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import {
		comparedWithLine,
		comparisonRows,
		exactTime,
		hunkGroups,
		relativeTime,
		sameTemplateSentence
	} from '#lib/rollout-history.ts';
	import { rolloutHistory } from '#lib/stores/rolloutHistory.svelte.ts';
	import { PANEL_CARD, PANEL_SECTION } from '#lib/ui-classes.ts';

	// The comparison a History row opens (#663 §3.2): the revision opened, left
	// of each arrow, against the current one; the current one against the
	// revision before it. Field rows first, every other difference of the pod
	// template as YAML. Read only: the rollback comes with the review step.
	const store = rolloutHistory;
	// Between the parts of the header line.
	const SEPARATOR = ' · ';

	const target = $derived(store.opened);
	const subject = $derived(store.subject);
	const opened = $derived(store.history?.revisions.find((r) => r.revision === target?.opened) ?? null);
	const title = $derived(`Revision ${target?.opened ?? ''} · ${subject?.name ?? ''}`);
	// The time carries the exact one as its title.
	const context = $derived(
		[
			{ text: subject?.namespace ?? '' },
			{ text: store.cluster ?? '' },
			opened === null ? { text: '' } : { text: relativeTime(opened.created, Date.now()), title: exactTime(opened.created) },
			{ text: opened?.change_cause ? `"${opened.change_cause}"` : '' }
		].filter((part) => part.text !== '')
	);

	const comparison = $derived(store.comparison);
	const rows = $derived(comparison === null ? [] : comparisonRows(comparison));
	const groups = $derived(comparison === null ? [] : hunkGroups(comparison.other));
	const same = $derived(comparison !== null && comparison.changes.length === 0 && comparison.other.length === 0);

	const SIGN = { context: ' ', removed: '−', added: '+' } as const;
	const TONE = { context: 'text-text-muted', removed: 'text-error', added: 'text-success' } as const;

	// Closing gives the focus back to the row that opened the comparison.
	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	onDestroy(() => {
		queueMicrotask(() => {
			if (opener !== null && opener.isConnected) opener.focus();
		});
	});
</script>

{#if target !== null}
	<Modal {title} width={720} placement="top" onClose={() => store.closeRevision()} scrollLabel="The comparison">
		<div class="flex flex-col gap-4">
			<div class="flex flex-col gap-0.5">
				<p class="type-body-sm text-text-muted" data-testid="revision-context">
					{#each context as part, i (i)}{#if i > 0}{SEPARATOR}{/if}<span title={part.title}>{part.text}</span>{/each}
				</p>
				<p class="type-body-sm text-text">{comparedWithLine(target)}</p>
			</div>

			{#if store.comparisonError !== null}
				<div class="flex flex-col items-start gap-3">
					<p class="type-body-sm flex items-start gap-2 text-text" role="alert">
						<StatusGlyph state="err" class="mt-1 shrink-0 text-error" />
						<span class="min-w-0 break-words">{store.comparisonError}</span>
					</p>
					<Button variant="tonal" size="inline" onclick={() => void store.retryComparison()}>Try again</Button>
				</div>
			{:else if comparison === null}
				<p class="type-body-sm text-text-muted" role="status">Reading the revisions…</p>
			{:else if same}
				<p class="type-body-sm flex items-start gap-2 text-text" role="status">
					<StatusGlyph state="done" class="mt-1 shrink-0 text-text-muted" />
					<span>{sameTemplateSentence(target)}</span>
				</p>
			{:else}
				<section aria-labelledby="revision-changes">
					<h3 id="revision-changes" class={PANEL_SECTION}>Changes</h3>
					<div class="{PANEL_CARD} px-3 py-2.5">
						<ChangeGrid {rows} wrap />
					</div>
				</section>

				{#if groups.length > 0}
					<section aria-label="Other differences in the pod template">
						<h3 class={PANEL_SECTION}>Other differences in the pod template</h3>
						<div class="flex flex-col gap-3">
							{#each groups as group (group.path)}
								<div class="{PANEL_CARD} min-w-0 px-3 py-2.5" data-hunk-path={group.path}>
									<div class="type-data-sm mb-1.5 break-words text-text">{group.path}</div>
									{#each group.hunks as lines, h (h)}
										{#if h > 0}<div class="type-data-sm text-text-subtle" aria-hidden="true">…</div>{/if}
										<!-- The sign says what the colour says: never the colour alone. -->
										<pre class="type-data-sm overflow-x-auto">{#each lines as line, l (l)}<span
													class="block {TONE[line.op]}"
													data-op={line.op}>{SIGN[line.op]} {line.text}</span
												>{/each}</pre>
									{/each}
								</div>
							{/each}
						</div>
					</section>
				{/if}
			{/if}
		</div>

		{#snippet footer()}
			<Button variant="tonal" onclick={() => store.closeRevision()}>Close</Button>
		{/snippet}
	</Modal>
{/if}
