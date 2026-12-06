<script lang="ts">
	import { onDestroy } from 'svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import ChangeGrid from '#lib/components/ui/ChangeGrid.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import { rolloutSentence } from '#lib/resource-editor.ts';
	import {
		PAUSED_REASON,
		comparedWithLine,
		comparisonRows,
		exactTime,
		hunkGroups,
		newRevisionSentence,
		nextRevision,
		otherDifferences,
		overrideSentence,
		relativeTime,
		rollbackManagerSentence,
		rollbackReason,
		rollbackTitle,
		rolloutInProgressSentence,
		sameTemplateSentence
	} from '#lib/rollout-history.ts';
	import { clusterSettings } from '#lib/stores/cluster-settings.svelte.ts';
	import { rolloutHistory } from '#lib/stores/rolloutHistory.svelte.ts';
	import type { DeploymentInfo, DiffLine } from '#lib/tauri.ts';
	import { PANEL_CARD, PANEL_SECTION } from '#lib/ui-classes.ts';

	// The comparison a History row opens (#663 §3.2): the revision opened, left
	// of each arrow, against the current one; the current one against the
	// revision before it. Field rows first, every other difference of the pod
	// template as YAML. From an older revision, "Roll back to revision N" goes to
	// the second step, the review (§3.3), as the resources editor's: the change in
	// the rollback's direction, what happens, and the dry run pinned under it.
	// `deployment` is the panel's, live: its manager and its rollout's numbers.
	let { deployment }: { deployment: DeploymentInfo } = $props();

	const store = rolloutHistory;
	// Between the parts of the header line.
	const SEPARATOR = ' · ';

	const target = $derived(store.opened);
	const subject = $derived(store.subject);
	const reviewing = $derived(store.step === 'review');
	const opened = $derived(store.history?.revisions.find((r) => r.revision === target?.opened) ?? null);
	const title = $derived(
		reviewing
			? rollbackTitle(subject?.name ?? '', target?.opened ?? 0)
			: `Revision ${target?.opened ?? ''} · ${subject?.name ?? ''}`
	);
	// The time carries the exact one as its title. The review keeps the
	// namespace and the cluster, as the resources editor's does.
	const context = $derived(
		[
			{ text: subject?.namespace ?? '' },
			{ text: store.cluster ?? '' },
			reviewing || opened === null
				? { text: '' }
				: { text: relativeTime(opened.created, Date.now()), title: exactTime(opened.created) },
			{ text: !reviewing && opened?.change_cause ? `"${opened.change_cause}"` : '' }
		].filter((part) => part.text !== '')
	);

	const comparison = $derived(store.comparison);
	const rows = $derived(comparison === null ? [] : comparisonRows(comparison));
	const groups = $derived(comparison === null ? [] : hunkGroups(comparison.other));
	const same = $derived(comparison !== null && comparison.changes.length === 0 && comparison.other.length === 0);

	// The rollback is a write: off, with the reason, on a read-only cluster
	// (#662), and on a paused deployment; never on the current revision, and a
	// template already equal reads as a sentence instead (§3.2).
	const lockReason = $derived(clusterSettings.lockReason(store.cluster));
	const offer = $derived(
		store.history === null || target === null
			? { offered: false, blocked: null }
			: rollbackReason(store.history, target, lockReason)
	);
	// Shown while the comparison loads too (off), so the footer does not move when it arrives.
	const offered = $derived(offer.offered && !same && store.comparisonError === null);
	const paused = $derived(offer.offered && (store.history?.paused ?? false));

	// The review: what runs now (left of each arrow) to the revision opened.
	const review = $derived(store.review);
	const reviewRows = $derived(review === null ? [] : comparisonRows(review));
	const reviewGroups = $derived(review === null ? [] : hunkGroups(review.other));
	const others = $derived(otherDifferences(review?.other_fields ?? 0));
	let showOthers = $state(false);
	const ids = $props.id();
	const othersId = `${ids}-others`;
	const dryRunId = `${ids}-dry-run`;
	const happens = $derived.by(() => {
		const history = store.history;
		if (history === null || target === null) return [];
		return [
			// The live deployment's replicas; the strategy's counts as the history read them.
			rolloutSentence({ replicas: deployment.replicas, rollout: history.rollout }),
			newRevisionSentence(target.opened, nextRevision(history)),
			rollbackManagerSentence(deployment.manager ?? { kind: 'none', release: null }),
			rolloutInProgressSentence(deployment),
			overrideSentence(review?.override_change ?? null)
		].filter((line): line is string => line !== null);
	});
	const stepError = $derived(store.rollbackError ?? store.dryRunError);

	const SIGN = { context: ' ', removed: '−', added: '+' } as const;
	const TONE = { context: 'text-text-muted', removed: 'text-error', added: 'text-success' } as const;

	// The focus goes to the title when a comparison opens (another row opened
	// with the modal up included) and when the step changes, so the keyboard is
	// in the dialog, the body back at its top; closing gives the focus back to
	// the row of the comparison shown.
	let heading = $state<HTMLElement | null>(null);
	let body = $state<HTMLElement | null>(null);
	let shownRevision: number | null = null;
	$effect(() => {
		const opened = target?.opened ?? null;
		void store.step;
		const h = heading;
		if (opened === null) return;
		shownRevision = opened;
		showOthers = false;
		const scroller = body?.parentElement;
		if (scroller) scroller.scrollTop = 0;
		if (h !== null) queueMicrotask(() => h.focus());
	});
	// Built again after the user's Roll back found the deployment changed: the
	// title takes the focus and the body goes back to its top, so the new review
	// reads from its start (the notice is beside the button, in the pinned part).
	let wasChanged = false;
	$effect(() => {
		const changed = store.changed;
		const h = heading;
		if (changed && !wasChanged) {
			const scroller = body?.parentElement;
			if (scroller) scroller.scrollTop = 0;
			if (h !== null) queueMicrotask(() => h.focus());
		}
		wasChanged = changed;
	});
	onDestroy(() => {
		const revision = shownRevision;
		queueMicrotask(() => {
			// After a rollback the History moves the focus to the revision it became.
			if (revision === null || store.focusRevision !== null) return;
			document.querySelector<HTMLElement>(`[data-section="history"] [data-revision="${revision}"]`)?.focus();
		});
	});

	/** A sentence with `quoted` parts: those are names, in the data face. */
	function parts(text: string): { text: string; code: boolean }[] {
		return text.split('`').map((t, i) => ({ text: t, code: i % 2 === 1 }));
	}
</script>

{#snippet sentence(text: string)}
	{#each parts(text) as part, i (i)}{#if part.code}<span class="type-data-sm">{part.text}</span>{:else}{part.text}{/if}{/each}
{/snippet}

<!-- A message from the cluster: a long token in it (a URL, a policy id) wraps. -->
{#snippet problem(text: string)}
	<p class="type-body-sm flex items-start gap-2 text-text" role="alert">
		<StatusGlyph state="err" class="mt-1 shrink-0 text-error" />
		<span class="min-w-0 break-words">{text}</span>
	</p>
{/snippet}

{#snippet yaml(groups: { path: string; hunks: DiffLine[][] }[], id: string | undefined = undefined, hidden = false)}
	<section aria-label="Other differences in the pod template" {id} {hidden}>
		<h3 class={PANEL_SECTION}>Other differences in the pod template</h3>
		<div class="flex flex-col gap-3">
			{#each groups as group (group.path)}
				<div class="{PANEL_CARD} min-w-0 px-3 py-2.5" data-hunk-path={group.path}>
					<div class="type-data-sm mb-1.5 break-words text-text">{group.path}</div>
					{#each group.hunks as lines, h (h)}
						{#if h > 0}<div class="type-data-sm text-text-subtle" aria-hidden="true">…</div>{/if}
						<!-- The sign says what the colour says: never the colour alone. -->
						<!-- A long line wraps; what wraps lines up after the sign (hanging indent). -->
						<pre class="type-data-sm break-words whitespace-pre-wrap">{#each lines as line, l (l)}<span
									class="block pl-[2ch] -indent-[2ch] {TONE[line.op]}"
									data-op={line.op}>{SIGN[line.op]} {line.text}</span
								>{/each}</pre>
					{/each}
				</div>
			{/each}
		</div>
	</section>
{/snippet}

<!-- The review's dry run, kept in view under the scrolling body beside Roll back: what
     decides it, and the notice of a review built again. One status whose contents
     change, so each answer is read out; one line is kept, so an answer moves nothing. -->
{#snippet dryRun()}
	<div class="flex flex-col gap-2">
		<div class="min-h-5" role="status" id={dryRunId}>
			{#if store.changed}
				<p class="type-body-sm mb-1.5 flex items-start gap-2 text-text" data-testid="review-changed">
					<StatusGlyph state="warn" class="mt-1 shrink-0 text-warning" />
					<span class="font-semibold">The deployment changed while you were reviewing. Check the changes again.</span>
				</p>
			{/if}
			{#if store.dryRun === 'running'}
				<p class="type-body-sm text-text-muted">Checking with the cluster…</p>
			{:else if stepError !== null}
				<p class="type-body-sm flex items-start gap-2 text-text">
					<StatusGlyph state="err" class="mt-1 shrink-0 text-error" />
					<span class="min-w-0 break-words">{stepError}</span>
				</p>
			{:else if store.dryRun === 'ok'}
				<p class="type-body-sm flex items-start gap-2 text-text-muted">
					<StatusGlyph state="ok" class="mt-1 shrink-0 text-success" />
					<span>The cluster accepts this change.</span>
				</p>
			{/if}
		</div>
		{#if store.retryable && store.dryRun === 'failed'}
			<div>
				<Button variant="tonal" size="inline" onclick={() => void store.retryReview()}>Try again</Button>
			</div>
		{/if}
	</div>
{/snippet}

{#if target !== null}
	<Modal
		{title}
		width={720}
		placement="top"
		focusableTitle
		bind:heading
		onClose={() => store.dismiss()}
		scrollLabel={reviewing ? 'The change and what happens' : 'The comparison'}
		pinned={reviewing ? dryRun : undefined}
		pinnedLabel={reviewing ? 'Dry run' : undefined}
	>
		<div class="flex flex-col gap-4" data-revision-step={store.step} bind:this={body}>
			{#if reviewing}
				<p class="type-body-sm text-text-muted" data-testid="revision-context">
					{#each context as part, i (i)}{#if i > 0}{SEPARATOR}{/if}{part.text}{/each}
				</p>

				{#if store.reviewError !== null}
					<div class="flex flex-col items-start gap-3">
						{@render problem(store.reviewError)}
						<Button variant="tonal" size="inline" onclick={() => void store.retryReview()}>Try again</Button>
					</div>
				{:else if review === null}
					<p class="type-body-sm text-text-muted" role="status">Reading the revisions…</p>
				{:else}
					<div class="{PANEL_CARD} flex flex-col gap-1.5 px-3 py-2.5">
						<ChangeGrid rows={reviewRows} wrap />
						{#if others !== null}
							<p class="type-body-sm flex flex-wrap items-center gap-x-2 text-text-muted">
								<span>{others}</span>
								<Button
									variant="text"
									size="inline"
									aria-expanded={showOthers}
									aria-controls={othersId}
									aria-label={`${showOthers ? 'Hide' : 'Show'} the other differences in the pod template`}
									onclick={() => (showOthers = !showOthers)}>{showOthers ? 'Hide' : 'Show'}</Button
								>
							</p>
						{/if}
					</div>
					{#if reviewGroups.length > 0}
						{@render yaml(reviewGroups, othersId, !showOthers)}
					{/if}
				{/if}

				<section aria-labelledby="rollback-happens">
					<h3 id="rollback-happens" class={PANEL_SECTION}>What happens</h3>
					<ul role="list" aria-label="What happens" class="type-body-sm flex flex-col gap-1.5 text-text">
						{#each happens as line, i (i)}
							<li class="flex items-start gap-2">
								<!-- A character, not a filled dot: forced colours keep it. -->
								<span class="shrink-0 text-text-muted" aria-hidden="true">•</span>
								<span>{@render sentence(line)}</span>
							</li>
						{/each}
					</ul>
				</section>
			{:else}
				<div class="flex flex-col gap-0.5">
					<p class="type-body-sm text-text-muted" data-testid="revision-context">
						{#each context as part, i (i)}{#if i > 0}{SEPARATOR}{/if}<span title={part.title}>{part.text}</span>{/each}
					</p>
					<p class="type-body-sm text-text">{comparedWithLine(target)}</p>
				</div>

				{#if paused}
					<!-- Why there is no rollback, in view and not only in the button's tooltip. -->
					<p class="type-body-sm flex items-start gap-2 text-text" data-testid="rollback-paused">
						<StatusGlyph state="warn" class="mt-1 shrink-0 text-warning" />
						<span>{PAUSED_REASON}</span>
					</p>
				{/if}

				{#if store.comparisonError !== null}
					<div class="flex flex-col items-start gap-3">
						{@render problem(store.comparisonError)}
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
						{@render yaml(groups)}
					{/if}
				{/if}
			{/if}
		</div>

		{#snippet footer()}
			{#if reviewing}
				<Button variant="text" size="inline" disabled={store.rollingBack} onclick={() => store.back()}>Back</Button>
				<!-- Never natively disabled: it keeps the focus while the review is built again,
				     and says why it cannot be pressed through the dry run's status. -->
				<Button
					variant="primary"
					size="primary"
					pending={store.rollingBack}
					unavailable={!store.canRollBack}
					aria-describedby={store.canRollBack ? undefined : dryRunId}
					blockedReason={lockReason}
					onclick={() => void store.rollBack()}
				>
					Roll back
				</Button>
			{:else if offered}
				<Button variant="text" size="inline" onclick={() => store.closeRevision()}>Close</Button>
				<Button
					variant="primary"
					size="primary"
					unavailable={comparison === null}
					blockedReason={offer.blocked}
					onclick={() => void store.startReview()}
				>
					Roll back to revision {target.opened}
				</Button>
			{:else}
				<Button variant="tonal" onclick={() => store.closeRevision()}>Close</Button>
			{/if}
		{/snippet}
	</Modal>
{/if}
