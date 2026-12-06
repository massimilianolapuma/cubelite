<script lang="ts">
	import { EMPTY } from '#lib/empty.ts';
	import CirclePause from '@lucide/svelte/icons/circle-pause';
	import CirclePlay from '@lucide/svelte/icons/circle-play';
	import { formatAge } from '#lib/age.ts';
	import NodeMetricsSection from '#lib/components/metrics/NodeMetricsSection.svelte';
	import ReadOnlyNotice from '#lib/components/ReadOnlyNotice.svelte';
	import Button from '#lib/components/ui/Button.svelte';
	import Drawer from '#lib/components/ui/Drawer.svelte';
	import FactRows from '#lib/components/ui/FactRows.svelte';
	import StatCard from '#lib/components/ui/StatCard.svelte';
	import StatusHero from '#lib/components/ui/StatusHero.svelte';
	import { cordonAction, nodeHeroLabel, nodeHeroReason, nodeStatusTone, taintText } from '#lib/node-maintenance.ts';
	import { toneGlyph } from '#lib/status.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusterSettings } from '#lib/stores/cluster-settings.svelte.ts';
	import { nodeMaintenance } from '#lib/stores/nodeMaintenance.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import type { NodeInfo } from '#lib/tauri.ts';
	import { PANEL_SECTION } from '#lib/ui-classes.ts';
	import { percentOf } from '#lib/units.ts';

	// Node detail (#530): the inventory facts, the taints (#664) and the node's
	// Metrics section; Cordon or Uncordon in its footer (#664 §4).
	// `info` is null when the node is opened by name (an alert) before the
	// inventory has it.
	let { name, info, onClose }: { name: string; info: NodeInfo | null; onClose: () => void } = $props();

	const facts = $derived<[string, string | null][]>([
		['Roles', info?.roles.join(', ') || null],
		['Version', info?.version ?? null],
		['Age', info ? formatAge(info.creation_timestamp) : null]
	]);

	// Pods are loaded for the selected namespace: the tile says so, rather than
	// passing a part for the whole.
	const podsKnown = $derived(resources.mainLoaded && resources.listError('pods') === null);
	const podCount = $derived(resources.pods.filter((p) => p.node === name).length);
	const podLabel = $derived(app.namespace === null ? 'Pods' : `Pods in ${app.namespace}`);

	const capacity = $derived(resources.nodes.find((n) => n.name === name) ?? null);
	const cpu = $derived(capacity ? percentOf(capacity.cpu_used_millis, capacity.cpu_allocatable_millis) : null);
	// Same thresholds as the meters: attention from 60 %, failure from 75 %.
	const cpuTone = $derived(cpu === null ? undefined : Math.round(cpu) >= 75 ? 'err' : Math.round(cpu) >= 60 ? 'warn' : undefined);

	// Cordon and Uncordon are writes: off, with the reason, on a read-only cluster (#662).
	const lockReason = $derived(clusterSettings.lockReason(app.activeCluster));
	const writing = $derived(nodeMaintenance.isPending(name));
</script>

<!-- Without the inventory's entry the node's cordon is not known: no actions then. -->
{#snippet actions()}
	{#if info}
		{@const node = info}
		<!-- Says once why the write actions below are off, and the way out. -->
		{#if app.activeCluster}
			<ReadOnlyNotice name={app.activeCluster} />
		{/if}
		<!-- The secondary action; Drain…, the primary, comes after it (#664 §5). -->
		<Button
			variant="tonal"
			pending={writing}
			blockedReason={lockReason}
			onclick={() => void nodeMaintenance.setSchedulable(name, node.unschedulable)}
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
	{/if}
{/snippet}

<!-- A node's name is unique in its cluster: it is the identity. -->
<Drawer kind="Node" title={name} identity={name} {onClose} footer={info ? actions : undefined}>
	<div class="flex flex-col gap-4">
		{#if info}
			<!-- A cordoned Ready node is an attention hero: it takes no new pods (#664). -->
			<StatusHero state={toneGlyph(nodeStatusTone(info))} label={nodeHeroLabel(info)} reason={nodeHeroReason(info)} />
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
						{@const text = taintText(taint)}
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
