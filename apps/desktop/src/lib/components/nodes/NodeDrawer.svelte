<script lang="ts">
	import { untrack } from 'svelte';
	import { EMPTY } from '#lib/empty.ts';
	import CirclePause from '@lucide/svelte/icons/circle-pause';
	import CirclePlay from '@lucide/svelte/icons/circle-play';
	import { formatAge } from '#lib/age.ts';
	import NodeMetricsSection from '#lib/components/metrics/NodeMetricsSection.svelte';
	import DrainModal from '#lib/components/nodes/DrainModal.svelte';
	import ReadOnlyNotice from '#lib/components/ReadOnlyNotice.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Drawer from '#lib/components/ui/Drawer.svelte';
	import FactRows from '#lib/components/ui/FactRows.svelte';
	import StatCard from '#lib/components/ui/StatCard.svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import StatusHero from '#lib/components/ui/StatusHero.svelte';
	import {
		cordonAction,
		nodeHeroLabel,
		nodeHeroReason,
		nodeStatusTone,
		taintText
	} from '#lib/node-maintenance.ts';
	import { toneGlyph } from '#lib/status.ts';
	import { describe } from '#lib/namespace-scope.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusterSettings } from '#lib/stores/cluster-settings.svelte.ts';
	import { drains } from '#lib/stores/drains.svelte.ts';
	import { nodeMaintenance } from '#lib/stores/nodeMaintenance.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import type { NodeInfo } from '#lib/tauri.ts';
	import { PANEL_SECTION } from '#lib/ui-classes.ts';
	import { percentOf } from '#lib/units.ts';

	// Node detail (#530): the inventory facts, the taints (#664) and the node's
	// Metrics section; Cordon or Uncordon in its footer (#664 §4), then Drain…
	// (§5), with a line for a drain that runs or ended unseen.
	// `info` is null when the node is opened by name (an alert) before the
	// inventory has it.
	let { name, info, onClose }: { name: string; info: NodeInfo | null; onClose: () => void } = $props();

	const facts = $derived<[string, string | null][]>([
		['Roles', info?.roles.join(', ') || null],
		['Version', info?.version ?? null],
		['Age', info ? formatAge(info.creation_timestamp) : null]
	]);

	// Pods are loaded for the selected namespaces: the tile says so, rather than
	// passing a part for the whole. No number while one of them did not answer.
	const podsKnown = $derived(
		resources.mainLoaded && resources.listError('pods') === null && resources.listMissing('pods').length === 0
	);
	const podCount = $derived(resources.pods.filter((p) => p.node === name).length);
	const podLabel = $derived.by(() => {
		const { short, count } = describe(app.namespaces);
		if (count === 0) return 'Pods';
		return count === 1 ? `Pods in ${short}` : `Pods in ${count} namespaces`;
	});

	const capacity = $derived(resources.nodes.find((n) => n.name === name) ?? null);
	const cpu = $derived(capacity ? percentOf(capacity.cpu_used_millis, capacity.cpu_allocatable_millis) : null);
	// Same thresholds as the meters: attention from 60 %, failure from 75 %.
	const cpuTone = $derived(cpu === null ? undefined : Math.round(cpu) >= 75 ? 'err' : Math.round(cpu) >= 60 ? 'warn' : undefined);

	// Cordon and Uncordon are writes: off, with the reason, on a read-only cluster (#662).
	const lockReason = $derived(clusterSettings.lockReason(app.activeCluster));
	const writing = $derived(nodeMaintenance.isPending(name));

	// A drain of this node on the cluster on screen, once started: it runs in
	// the backend whether its modal is open or not (§5.4).
	const drain = $derived(drains.entry(name));
	const runLine = $derived(drains.runLine(name));
	// Drain… only shows a drain that runs: nothing is written, so never locked then.
	const running = $derived(drain?.id != null && drain.progress?.end == null);
	const drainBlocked = $derived(running ? null : lockReason);
	// While a cordon or an uncordon is being written, a review would start from a state about to change.
	const drainWaits = $derived(!running && writing);

	/** Cordon or uncordon: the end of an earlier drain no longer says how the node is. */
	async function setSchedulable(schedulable: boolean) {
		if (await nodeMaintenance.setSchedulable(name, schedulable)) drains.forgetEnded(name);
	}

	// The modal belongs to the node shown: another node, or the panel closing
	// (a cluster switch closes it too), closes it. A drain that runs goes on.
	// Matched by node only: a switch may have made another cluster active first.
	$effect(() => {
		const shownNode = name;
		return () => {
			if (untrack(() => drains.current?.node) === shownNode) drains.close();
		};
	});
</script>

<!-- Without the inventory's entry the node's cordon is not known: no actions then. -->
{#snippet actions()}
	{#if info}
		{const node = $derived(info)}
		<!-- Says once why the write actions below are off, and the way out. -->
		{#if app.activeCluster}
			<ReadOnlyNotice name={app.activeCluster} />
		{/if}
		<!-- The secondary action; Drain…, the primary, comes after it (#664 §5). -->
		<Button
			variant="tonal"
			pending={writing}
			blockedReason={lockReason}
			onclick={() => void setSchedulable(node.unschedulable)}
		>
			{#snippet icon()}
				{#if node.unschedulable}
					<CirclePlay class="h-4 w-4" aria-hidden="true" />
				{:else}
					<CirclePause class="h-4 w-4" aria-hidden="true" />
				{/if}
			{/snippet}
			{cordonAction(node)}
		</Button>
		<!-- The primary: a review first, or the progress of the drain that runs (§5.1, §5.4). -->
		<Button
			variant="primary"
			data-drain-action
			blockedReason={drainBlocked}
			unavailable={drainWaits}
			onclick={() => drains.open(name)}
		>
			Drain…
		</Button>
	{/if}
{/snippet}

<!-- A node's name is unique in its cluster: it is the identity. -->
<Drawer kind="Node" title={name} identity={name} {onClose} footer={info ? actions : undefined}>
	<div class="flex flex-col gap-4">
		{#if info}
			<!-- A cordoned Ready node is an attention hero: it takes no new pods (#664). -->
			<StatusHero state={toneGlyph(nodeStatusTone(info))} label={nodeHeroLabel(info)} reason={nodeHeroReason(info)} />
		{/if}
		{#if runLine !== null}
			<!-- The drain goes on while its modal is closed: its state, and the way back to it. -->
			<div class="flex items-center gap-2" data-testid="drain-line">
				<StatusGlyph
					state={runLine.glyph}
					class="shrink-0 {runLine.glyph === 'ok'
						? 'text-success'
						: runLine.glyph === 'err'
							? 'text-error'
							: runLine.glyph === 'warn'
								? 'text-warning'
								: 'text-text-muted'}"
				/>
				<p class="type-body-sm min-w-0 flex-1 text-text">{runLine.text}</p>
				<Button variant="text" size="inline" aria-label="Show the drain of {name}" onclick={() => drains.open(name)}>Show</Button>
			</div>
		{/if}
		<div class="grid grid-cols-2 gap-2">
			<!-- A count only once the pods answered: a zero would read as "no pods". -->
			<StatCard surface="top" label={podLabel} value={podsKnown ? podCount : EMPTY} />
			<StatCard surface="top" label="CPU" value={cpu === null ? EMPTY : `${Math.round(cpu)}%`} tone={cpuTone} />
		</div>
		<FactRows {facts} />
		{#if info && info.taints.length > 0}
			<!-- Shown, not written; the cordon's own taint is listed like the others. -->
			<div>
				<div id="node-taints" class={PANEL_SECTION}>Taints</div>
				<ul class="flex flex-col gap-2" aria-labelledby="node-taints">
					<!-- Keyed by position: one key may carry two effects. -->
					{#each info.taints as taint, i (i)}
						{const text = $derived(taintText(taint))}
						<li class="flex items-baseline gap-4">
							<!-- A long key breaks after its prefix's slash, never inside a word when it can help it. -->
							<span class="type-data min-w-0 flex-1 [overflow-wrap:anywhere] text-text" title={text}
								>{#each text.split('/') as part, j (j)}{#if j > 0}/<wbr />{/if}{part}{/each}</span
							>
							<span class="type-data-sm shrink-0 text-text-muted">{taint.effect}</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
		<NodeMetricsSection node={name} />
	</div>
</Drawer>

{#if drains.isShown(name)}
	<DrainModal />
{/if}
