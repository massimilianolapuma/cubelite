<script lang="ts">
	import { onDestroy } from 'svelte';
	import ReadOnlyNotice from '#lib/components/ReadOnlyNotice.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import StatusGlyph, { type GlyphState } from '#lib/components/ui/StatusGlyph.svelte';
	import {
		GROUP_ROWS,
		budgetSentence,
		budgetWait,
		confirmSentence,
		drainEndSentence,
		drainHappens,
		drainTitle,
		emptyDirMark,
		evictTargets,
		gapSentence,
		leftOnNode,
		notCordoned,
		planContext,
		planGroups,
		podDetail,
		podStateGlyph,
		podStateText,
		progressContext,
		reviewWarnings,
		roomSentence,
		unlockWarning
	} from '#lib/node-maintenance.ts';
	import { clock } from '#lib/stores/clock.svelte.ts';
	import { clusterName, isRepointed } from '#lib/stores/cluster-ref.ts';
	import { clusterSettings } from '#lib/stores/cluster-settings.svelte.ts';
	import { drains } from '#lib/stores/drains.svelte.ts';
	import { nodeMaintenance } from '#lib/stores/nodeMaintenance.svelte.ts';
	import type { DrainGroup, DrainProgress, PodProgress, PodRef } from '#lib/tauri.ts';
	import { CHECKBOX, PANEL_CARD, PANEL_SECTION } from '#lib/ui-classes.ts';

	// The drain of the node the panel shows (#664 §5): the review, the
	// progress pod by pod, and the end. The drain runs in the backend: closing
	// this hides it, and the panel's progress line or Drain… shows it again.
	// Built on RevisionModal's patterns: one persistent status region in the
	// pinned part beside the actions, the title taking the focus at each step,
	// and a primary that keeps the focus while it is off.

	const entry = $derived(drains.current);
	const node = $derived(entry?.node ?? '');
	const cluster = $derived(entry === null ? '' : clusterName(entry.on));
	// Its context means another cluster by now: what that one allows is not said of this one.
	const apart = $derived(entry !== null && isRepointed(entry.on));
	const context = $derived(apart ? null : (entry?.on.cluster ?? null));
	const plan = $derived(entry?.plan ?? null);
	// Between Drain and its first event, the pods as the run starts them.
	const progress = $derived.by<DrainProgress | null>(() => {
		if (entry === null || entry.id === null) return null;
		if (entry.progress !== null) return entry.progress;
		return {
			node,
			cordon: { state: plan?.cordoned ? 'already' : 'pending' },
			pods: plan ? evictTargets(plan).map((t) => ({ namespace: t.namespace, name: t.name, state: 'waiting' })) : [],
			arrived: [],
			end: null
		};
	});
	const ended = $derived(progress?.end != null);
	const step = $derived(progress === null ? 'review' : ended ? 'end' : 'progress');
	const title = $derived(drainTitle(node, progress));

	const lockReason = $derived(clusterSettings.lockReason(context));
	const groups = $derived(plan === null ? [] : planGroups(plan));
	const confirm = $derived(plan === null ? null : confirmSentence(plan));
	const room = $derived(plan?.room ? roomSentence(plan.room) : null);
	const budgetGap = $derived(plan?.missing.find((g) => g.part === 'budgets') ?? null);
	const roomGap = $derived(plan?.missing.find((g) => g.part === 'room') ?? null);
	const evicting = $derived(plan === null ? 0 : evictTargets(plan).length);

	// The colour beside each shape; in flight and not asked yet stay neutral.
	const GLYPH_TONE: Record<GlyphState, string> = {
		ok: 'text-success',
		warn: 'text-warning',
		err: 'text-error',
		done: 'text-text-muted',
		unknown: 'text-text-muted',
		busy: 'text-text-muted'
	};

	const ids = $props.id();
	const statusId = `${ids}-status`;
	const confirmId = `${ids}-confirm`;
	// Groups whose rows are all shown: the evicted ones past GROUP_ROWS, and the
	// ones left in place, which show only their count until asked.
	let expanded = $state<Partial<Record<DrainGroup, boolean>>>({});

	// The time since Drain, ticking while it runs.
	let now = $state(Date.now());
	$effect(() => {
		if (step !== 'progress') return;
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 1_000);
		return () => clearInterval(timer);
	});
	// Unknown for a drain found again after a reload: its start is not known.
	const elapsed = $derived(
		entry?.startedAt == null ? null : Math.max(0, (entry.endedAt ?? now) - entry.startedAt)
	);
	// A timed unlock with less left than a drain may take: a warning, not a block.
	const unlockShort = $derived.by(() => {
		const until = context === null ? null : clusterSettings.writableUntil(context);
		return plan === null ? null : unlockWarning(plan, cluster, until === null ? null : until - clock.now);
	});
	const warnings = $derived(plan === null ? null : reviewWarnings(plan, unlockShort !== null));
	// A cordon or an uncordon of the node being written: Drain waits for it.
	const writing = $derived(entry === null ? null : nodeMaintenance.writing(node, entry.on));

	// The focus goes to the title when the modal opens and at each step (the
	// review, the progress, the end), so the keyboard is in the dialog and a
	// screen reader reads the new title. A change within a step that removes
	// the focused control (a plan read again, a Retry) gives it to the title
	// too: the focus never drops to the page.
	let heading = $state<HTMLElement | null>(null);
	let shownStep: string | null = null;
	$effect(() => {
		const s = step;
		const h = heading;
		if (h === null || s === shownStep) return;
		shownStep = s;
		expanded = {};
		const scroller = h.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-drain-body]')?.parentElement;
		if (scroller) scroller.scrollTop = 0;
		queueMicrotask(() => h.focus());
	});
	$effect(() => {
		void entry?.loading;
		void entry?.planError;
		void entry?.plan;
		void entry?.starting;
		void entry?.stopping;
		const h = heading;
		if (h === null) return;
		queueMicrotask(() => {
			const dialog = h.closest('[role="dialog"]');
			if (dialog !== null && !dialog.contains(document.activeElement)) h.focus();
		});
	});
	// Closed: the focus goes back to the panel's Drain… button.
	onDestroy(() => {
		queueMicrotask(() => document.querySelector<HTMLElement>('[data-drain-action]')?.focus());
	});

	/**
	 * Show or hide a group's rows. Showing fewer shrinks the group under the
	 * button: it is brought back into view, so the reader stays where they were.
	 */
	function toggle(group: DrainGroup, open: boolean, button: HTMLElement) {
		expanded = { ...expanded, [group]: !open };
		if (open) queueMicrotask(() => button.scrollIntoView({ block: 'nearest' }));
	}

	/** A sentence with `quoted` parts: those are names, in the data face. */
	function parts(text: string): { text: string; code: boolean }[] {
		return text.split('`').map((t, i) => ({ text: t, code: i % 2 === 1 }));
	}

	async function uncordon() {
		if (entry === null) return;
		const on = entry.on;
		if (await nodeMaintenance.setSchedulable(node, true, on)) drains.close();
	}

	const uncordonPending = $derived(entry !== null && nodeMaintenance.isPending(node, entry.on));
	const cordonRefused = $derived(progress?.cordon.state === 'not_allowed' || progress?.cordon.state === 'failed');
	// Nothing to undo: no Uncordon.
	const untouched = $derived(progress !== null && notCordoned(progress));
	const left = $derived(progress === null ? [] : leftOnNode(progress));
	const arrived = $derived(progress?.arrived ?? []);
	const gone = $derived(progress === null ? [] : progress.pods.filter((p) => p.state === 'gone'));
</script>

{#snippet sentence(text: string)}
	{#each parts(text) as part, i (i)}{#if part.code}<span class="type-data-sm [overflow-wrap:anywhere]">{part.text}</span
			>{:else}{part.text}{/if}{/each}
{/snippet}

<!-- A line with its state's shape and words: never the colour alone. With `names`,
     the parts in backticks are names, in the data face (never for the cluster's words). -->
{#snippet line(glyph: GlyphState, text: string, names = false)}
	<p class="type-body-sm flex items-start gap-2 text-text">
		<StatusGlyph state={glyph} class="mt-1 shrink-0 {GLYPH_TONE[glyph]}" />
		<span class="min-w-0 [overflow-wrap:anywhere]"
			>{#if names}{@render sentence(text)}{:else}{text}{/if}</span
		>
	</p>
{/snippet}

<!-- One pod: its namespace and its name in the data face; long names wrap, never cut. -->
{#snippet podName(namespace: string, name: string)}
	<span class="type-data-sm min-w-0 text-text-muted [overflow-wrap:anywhere]">{namespace}</span>
	<span class="type-data-sm min-w-0 text-text [overflow-wrap:anywhere]">{name}</span>
{/snippet}

<!-- A pod the review did not show, found on the node once cordoned: never evicted. -->
{#snippet arrivedRow(pod: PodRef)}
	<li class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,1.4fr)] items-baseline gap-x-4 py-1" data-arrived={pod.name}>
		{@render podName(pod.namespace, pod.name)}
		<span class="type-body-sm flex min-w-0 items-start gap-2 text-text">
			<StatusGlyph state="warn" class="mt-1 shrink-0 text-warning" />
			<span class="min-w-0">still on the node (arrived after the review)</span>
		</span>
	</li>
{/snippet}

{#snippet progressRow(pod: PodProgress)}
	<li class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,1.4fr)] items-baseline gap-x-4 py-1" data-pod={pod.name}>
		{@render podName(pod.namespace, pod.name)}
		<span class="type-body-sm flex min-w-0 items-start gap-2 text-text" data-pod-state={pod.state}>
			<StatusGlyph state={podStateGlyph(pod)} class="mt-1 shrink-0 {GLYPH_TONE[podStateGlyph(pod)]}" />
			<span class="min-w-0 [overflow-wrap:anywhere]">{podStateText(pod, plan?.budgets ?? [], ended)}</span>
		</span>
	</li>
{/snippet}

<!-- The pinned part: the confirmation, beside Drain, and the one status region whose
     contents change, so each answer is read out without moving focus. -->
{#snippet pinned()}
	<div class="flex flex-col gap-2">
		{#if step === 'review' && confirm !== null}
			<label class="type-body-sm flex items-start gap-2 text-text" data-testid="drain-confirm">
				<input
					id={confirmId}
					type="checkbox"
					class="{CHECKBOX} mt-0.5"
					checked={entry?.confirmed ?? false}
					onchange={(e) => drains.setConfirmed(e.currentTarget.checked)}
				/>
				<span class="font-semibold">{confirm}</span>
			</label>
		{/if}
		<div class="min-h-5" role="status" id={statusId} data-testid="drain-status">
			{#if step === 'review'}
				{#if entry?.loading}
					<p class="type-body-sm text-text-muted">Reading the pods on {node}…</p>
				{:else if entry?.planError}
					{@render line('err', entry.planError)}
				{:else}
					{#if warnings !== null}
						{@render line('warn', warnings)}
					{/if}
					{#if entry?.startError}
						{@render line('err', entry.startError)}
					{:else if writing !== null}
						<p class="type-body-sm text-text-muted">Waiting for the {writing} of {node} to be written.</p>
					{:else if confirm !== null && !entry?.confirmed}
						<p class="type-body-sm text-text-muted">Tick the box above to drain: it names what is lost.</p>
					{/if}
				{/if}
			{:else if step === 'progress'}
				{#if entry?.stopping}
					<p class="type-body-sm text-text-muted">Stopping: no new eviction is asked.</p>
				{:else}
					<p class="type-body-sm text-text-muted">
						Closing this keeps the drain running: {apart ? 'a message tells its end' : "the node's panel shows its progress"}.
					</p>
				{/if}
			{:else if progress !== null}
				{@render line(
					progress.end === 'drained' ? 'ok' : cordonRefused ? 'err' : 'warn',
					drainEndSentence(plan, progress, cluster)
				)}{#if apart && !untouched}
					<p class="type-body-sm text-text-muted">Uncordon it from a context that means that server.</p>
				{/if}
			{/if}
		</div>
		{#if step !== 'progress' && lockReason !== null && context !== null}
			<ReadOnlyNotice name={context} />
		{/if}
	</div>
{/snippet}

{#if entry !== null}
	<Modal
		{title}
		width={720}
		placement="top"
		wrapTitle
		bind:heading
		onClose={() => drains.close()}
		scrollLabel={step === 'review' ? 'The pods and what happens' : 'The pods'}
		{pinned}
		pinnedLabel="Status"
	>
		<div class="flex flex-col gap-4" data-drain-body data-drain-step={step}>
			{#if step === 'review'}
				<p class="type-body-sm text-text-muted [overflow-wrap:anywhere]" data-testid="drain-context">
					{plan === null ? cluster : planContext(cluster, plan)}
				</p>
				{#if entry.loading}
					<!-- The shape of the review while it is read; the status says so in words. -->
					<div class="flex flex-col gap-2" aria-hidden="true" data-testid="drain-skeleton">
						<div class="h-4 w-1/2 rounded-xs bg-surface-container-high"></div>
						<div class="h-12 rounded-lg bg-surface-container-high"></div>
						<div class="h-4 w-1/3 rounded-xs bg-surface-container-high"></div>
						<div class="h-8 rounded-lg bg-surface-container-high"></div>
					</div>
				{:else if entry.planError !== null}
					<div class="flex flex-col items-start gap-3">
						<p class="type-body-sm text-text">There is no review, so there is no drain.</p>
						<Button variant="tonal" size="inline" onclick={() => drains.retry()}>Try again</Button>
					</div>
				{:else if plan !== null}
					{#each groups as group (group.group)}
						{const open = $derived(expanded[group.group] ?? false)}
						{const shown = $derived(group.evicted ? (open ? group.pods : group.pods.slice(0, GROUP_ROWS)) : open ? group.pods : [])}
						{const more = $derived(group.pods.length - shown.length)}
						<section aria-labelledby="{ids}-{group.group}" data-group={group.group}>
							<h3 id="{ids}-{group.group}" class="{PANEL_SECTION} flex items-baseline justify-between gap-4">
								<span>{group.title}</span>
								<!-- The number in view, the words for a screen reader: "1 pod", "9 pods". -->
								<span class="type-data-sm text-text" aria-hidden="true">{group.pods.length}</span>
								<span class="sr-only">{group.pods.length === 1 ? '1 pod' : `${group.pods.length} pods`}</span>
							</h3>
							{#if shown.length > 0}
								<ul class="{PANEL_CARD} flex flex-col px-3 py-1.5" aria-labelledby="{ids}-{group.group}">
									{#each shown as pod (pod.uid)}
										{const detail = $derived(podDetail(pod))}
										{const mark = $derived(emptyDirMark(pod))}
										<li class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_minmax(0,1.2fr)] items-baseline gap-x-4 py-1">
											{@render podName(pod.namespace, pod.name)}
											<span class="type-body-sm flex min-w-0 flex-col text-text-muted">
												{#if detail}<span class="[overflow-wrap:anywhere]">{detail}</span>{/if}
												{#if pod.group === 'deleted'}
													<span class="flex items-start gap-1.5 text-text" data-testid="not-recreated">
														<StatusGlyph state="warn" class="mt-1 shrink-0 text-warning" />
														<span>not recreated</span>
													</span>
												{/if}
												{#if mark}
													<span class="flex items-start gap-1.5 text-text" data-testid="empty-dir">
														<StatusGlyph state="warn" class="mt-1 shrink-0 text-warning" />
														<span class="min-w-0 [overflow-wrap:anywhere]">{mark}</span>
													</span>
												{/if}
											</span>
										</li>
									{/each}
								</ul>
							{/if}
							{#if more > 0 || (open && group.pods.length > GROUP_ROWS) || (!group.evicted && open)}
								<p class="type-body-sm mt-1 flex items-center gap-2 text-text-muted">
									{#if more > 0 && group.evicted}<span>… {more} more</span>{/if}
									<Button
										variant="text"
										size="inline"
										aria-expanded={open}
										aria-label="{open ? 'Show fewer' : group.evicted ? 'Show all' : 'Show'} {group.title}"
										onclick={(event) => toggle(group.group, open, event.currentTarget as HTMLElement)}
										>{open ? 'Show fewer' : group.evicted ? 'Show all' : 'Show'}</Button
									>
								</p>
							{/if}
						</section>
					{/each}

					{#if evicting > 0}
						<section aria-labelledby="{ids}-budgets">
							<h3 id="{ids}-budgets" class={PANEL_SECTION}>Disruption budgets</h3>
							{#if budgetGap !== null}
								{@render line('unknown', gapSentence(budgetGap))}
							{:else if plan.budgets.length === 0}
								<p class="type-body-sm text-text-muted">No disruption budget covers the evicted pods.</p>
							{:else}
								<ul class="flex flex-col gap-2">
									{#each plan.budgets as b (`${b.namespace}/${b.name}`)}
										{const wait = $derived(budgetWait(b))}
										<li class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-4" data-budget={b.name}>
											<span class="type-data-sm min-w-0 text-text-muted [overflow-wrap:anywhere]">{b.namespace}</span>
											<span class="flex min-w-0 flex-col gap-1">
												<span class="type-body-sm text-text"
													><span class="type-data-sm [overflow-wrap:anywhere]">{b.name}</span> {budgetSentence(b)}</span
												>
												{#if wait}
													{@render line('warn', wait, true)}
												{/if}
											</span>
										</li>
									{/each}
								</ul>
							{/if}
						</section>
					{/if}

					<section aria-labelledby="{ids}-room">
						<h3 id="{ids}-room" class={PANEL_SECTION}>Room on the other nodes</h3>
						{#if roomGap !== null}
							{@render line('unknown', gapSentence(roomGap))}
						{:else if room !== null}
							{@render line(room.tone, room.text)}
						{/if}
					</section>

					<section aria-labelledby="{ids}-happens">
						<h3 id="{ids}-happens" class={PANEL_SECTION}>What happens</h3>
						<ul role="list" aria-label="What happens" class="type-body-sm flex flex-col gap-1.5 text-text">
							{#each drainHappens(plan) as text, i (i)}
								<li class="flex items-start gap-2">
									<!-- A character, not a filled dot: forced colours keep it. -->
									<span class="shrink-0 text-text-muted" aria-hidden="true">•</span>
									<span class="min-w-0">{@render sentence(text)}</span>
								</li>
							{/each}
						</ul>
						{#if unlockShort !== null}
							<div class="mt-1.5" data-testid="drain-unlock">{@render line('warn', unlockShort)}</div>
						{/if}
					</section>
				{/if}
			{:else if progress !== null}
				<p class="type-body-sm text-text-muted [overflow-wrap:anywhere]" data-testid="drain-context">
					{progressContext(apart ? cluster.replace(/^the/, 'The') : cluster, progress, elapsed)}
				</p>
				{#if step === 'end' && left.length + arrived.length > 0 && !cordonRefused}
					<section aria-labelledby="{ids}-left">
						<h3 id="{ids}-left" class={PANEL_SECTION}>Still on {node}</h3>
						<ul class="{PANEL_CARD} flex flex-col px-3 py-1.5" aria-labelledby="{ids}-left">
							{#each left as pod (`${pod.namespace}/${pod.name}`)}
								{@render progressRow(pod)}
							{/each}
							{#each arrived as pod (`${pod.namespace}/${pod.name}`)}
								{@render arrivedRow(pod)}
							{/each}
						</ul>
					</section>
					{#if gone.length > 0}
						<section aria-labelledby="{ids}-gone">
							<h3 id="{ids}-gone" class={PANEL_SECTION}>Evicted</h3>
							<ul class="{PANEL_CARD} flex flex-col px-3 py-1.5" aria-labelledby="{ids}-gone">
								{#each gone as pod (`${pod.namespace}/${pod.name}`)}
									{@render progressRow(pod)}
								{/each}
							</ul>
						</section>
					{/if}
				{:else if progress.pods.length > 0 && !cordonRefused}
					<ul class="{PANEL_CARD} flex flex-col px-3 py-1.5" aria-label="The pods">
						{#each progress.pods as pod (`${pod.namespace}/${pod.name}`)}
							{@render progressRow(pod)}
						{/each}
					</ul>
					{#if arrived.length > 0}
						<section aria-labelledby="{ids}-arrived">
							<h3 id="{ids}-arrived" class={PANEL_SECTION}>Arrived after the review</h3>
							<ul class="{PANEL_CARD} flex flex-col px-3 py-1.5" aria-labelledby="{ids}-arrived">
								{#each arrived as pod (`${pod.namespace}/${pod.name}`)}
									{@render arrivedRow(pod)}
								{/each}
							</ul>
						</section>
					{/if}
				{:else if !cordonRefused}
					<p class="type-body-sm text-text-muted">Nothing to evict: the drain only cordons the node.</p>
				{/if}
			{/if}
		</div>

		{#snippet footer()}
			{#if step === 'review'}
				<Button variant="text" size="inline" onclick={() => drains.close()}>Cancel</Button>
				<!-- Never natively disabled: it keeps the focus while the plan is read, and says
				     why it cannot be pressed through the status beside it. -->
				<Button
					variant="primary"
					size="primary"
					pending={entry.starting}
					unavailable={!drains.canStart}
					aria-describedby={drains.canStart ? undefined : statusId}
					blockedReason={lockReason}
					onclick={() => void drains.start()}
				>
					Drain
				</Button>
			{:else if step === 'progress'}
				<!-- Stopping writes nothing: never locked on a read-only cluster. -->
				<Button variant="tonal" pending={entry.stopping} onclick={() => void drains.stop()}>Stop</Button>
				<Button variant="text" onclick={() => drains.close()}>Close</Button>
			{:else}
				{#if progress?.end !== 'drained' && !apart}
					<!-- A new review of what is still there. -->
					<Button variant="tonal" onclick={() => drains.retry()}>Retry</Button>
				{/if}
				<!-- Not on a previous server: nothing the context means now reaches it. -->
				{#if !untouched && !apart}
					<Button variant="tonal" pending={uncordonPending} blockedReason={lockReason} onclick={() => void uncordon()}>
						Uncordon
					</Button>
				{/if}
				<Button variant="text" onclick={() => drains.close()}>Close</Button>
			{/if}
		{/snippet}
	</Modal>
{/if}
