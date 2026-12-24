<script lang="ts">
	import { EMPTY } from '#lib/empty.ts';
	import type { Snippet } from 'svelte';
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import NamespaceNotice from '#lib/components/ui/NamespaceNotice.svelte';
	import ResourceList from '#lib/components/ui/ResourceList.svelte';
	import SortHeader from '#lib/components/ui/SortHeader.svelte';
	import StatusBadge from '#lib/components/ui/StatusBadge.svelte';
	import Sparkline from '#lib/components/metrics/Sparkline.svelte';
	import { formatAge } from '#lib/age.ts';
	import { single } from '#lib/namespace-scope.ts';
	import type { ListFailure } from '#lib/scoped-list.ts';
	import type { PodInfo, NamespaceFailure } from '#lib/tauri.ts';
	import { podChip, podGlyph, podStatusLabel, podTone, STATUS_CHIPS } from '#lib/status.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { layout } from '#lib/stores/layout.svelte.ts';
	import { lists } from '#lib/stores/lists.svelte.ts';
	import { mutations } from '#lib/stores/mutations.svelte.ts';
	import { prometheus } from '#lib/stores/prometheus.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import { formatBytes, formatCpu } from '#lib/units.ts';

	let {
		pods,
		total,
		filter = '',
		selected = null,
		onRowClick,
		onLogs,
		loaded = true,
		error = null,
		missing = [],
		busy = false,
		onRetry,
		onClearFilter,
		tools
	}: {
		/** Pods after the text filter. */
		pods: PodInfo[];
		/** Pods before it. */
		total?: number;
		/** Filter text behind `pods`; a non-empty one expands every namespace group. */
		filter?: string;
		selected?: PodInfo | null;
		onRowClick?: (pod: PodInfo) => void;
		/** Enter on the selected row. */
		onLogs?: (pod: PodInfo) => void;
		loaded?: boolean;
		error?: ListFailure | string | null;
		/** The namespaces the list lacks: they did not answer (#704). */
		missing?: readonly NamespaceFailure[];
		busy?: boolean;
		onRetry?: () => void;
		onClearFilter?: () => void;
		tools?: Snippet;
	} = $props();

	// NAME / NAMESPACE / STATUS / READY / AGE / CPU / MEMORY / RESTARTS
	const TRACKS = ['2.4fr', '1fr', '1.5fr', '0.6fr', '0.6fr', '0.8fr', '0.8fr', '0.6fr'];

	// Beside the docked panel the list is 628 px wide: it keeps the name, the
	// status and three more columns, and the rest is in the panel (Tonal §3 #2).
	// The namespace is one of them only when it tells rows apart.
	const narrow = $derived(layout.docked && selected !== null);
	const namespaceColumn = $derived(!narrow || single(app.namespaces) === null);
	const namespaceShown = $derived(namespaceColumn && !app.groupedLists);
	// A list sorted by Age keeps Age in view, in Ready's place: the panel has Ready.
	const sortedByAge = $derived(lists.specFor('pods').field === 'age');
	const withAge = $derived(!narrow || !namespaceShown || sortedByAge);
	const withReady = $derived(!narrow || !(namespaceShown && sortedByAge));
	const tracks = $derived(
		narrow
			? ['2.4fr', '1fr', '1.5fr', ...(withReady ? ['0.6fr'] : []), ...(withAge ? ['0.6fr'] : []), '0.7fr']
			: TRACKS
	);

	// Last hour of CPU and memory from Prometheus, after the rows (#510).
	$effect(() => {
		void pods;
		void prometheus.loadSparklines(app.namespaces);
	});
	const sparkTitle = $derived(
		prometheus.sparklineError ? `sparklines unavailable: ${prometheus.sparklineError}` : 'sparkline: last hour, from Prometheus'
	);
	// Only over rows: an empty or failed list has no CPU column to explain.
	const noMetrics = $derived(loaded && pods.length > 0 && resources.metricsKnown && !resources.podMetricsAvailable);
</script>

<ResourceList
	list="pods"
	title="Pods"
	nouns={['pod', 'pods']}
	rows={pods}
	{total}
	{filter}
	{tracks}
	{namespaceColumn}
	accessors={{
		name: (x) => x.name,
		namespace: (x) => x.namespace,
		created: (x) => x.creation_timestamp,
		status: (x) => podTone(x),
		restarts: (x) => x.restarts
	}}
	chipDefs={STATUS_CHIPS.pods}
	chipOf={podChip}
	{loaded}
	{error}
	{missing}
	{busy}
	{onRetry}
	{onClearFilter}
	selected={(pod) => selected?.name === pod.name && selected?.namespace === pod.namespace}
	onSelect={(pod) => onRowClick?.(pod)}
	onEnterSelected={(pod) => onLogs?.(pod)}
	{tools}
>
	{#snippet notice()}
		<NamespaceNotice />
		{#if noMetrics}
			<p class="type-body-sm text-text-muted" data-testid="metrics-notice">
				CPU and memory are unavailable: the cluster's metrics-server did not answer.
			</p>
		{/if}
	{/snippet}

	{#snippet head()}
		<SortHeader list="pods" field="status" label="Status" />
		{#if withReady}<span class="truncate">Ready</span>{/if}
		{#if withAge}<SortHeader list="pods" field="age" label="Age" />{/if}
		{#if !narrow}
			<span class="truncate" title={prometheus.active ? sparkTitle : undefined}>CPU</span>
			<span class="truncate" title={prometheus.active ? sparkTitle : undefined}>Memory</span>
		{/if}
		<SortHeader list="pods" field="restarts" label="Restarts" align="end" />
	{/snippet}

	{#snippet cells(pod)}
		{const usage = $derived(resources.metricsFor(pod.namespace, pod.name))}
		<span class="flex min-w-0 items-center gap-1.5">
			{#if mutations.isDeleting(pod.namespace, pod.name)}
				<LoaderCircle size={10} class="shrink-0 animate-spin text-text-subtle" aria-hidden="true" />
				<span class="type-body-sm truncate text-text-subtle">Terminating…</span>
			{:else}
				<StatusBadge state={podGlyph(pod)} label={podStatusLabel(pod)} />
			{/if}
		</span>
		{#if withReady}<span class="type-data-sm text-text-muted">{pod.ready_containers}/{pod.total_containers}</span>{/if}
		{#if withAge}<span class="type-data-sm text-text-muted">{formatAge(pod.creation_timestamp)}</span>{/if}
		{#if !narrow}
			<span class="flex min-w-0 items-center gap-1.5">
				<span class="type-data-sm {usage ? 'text-text-muted' : 'text-text-subtle'}">
					{usage ? formatCpu(usage.cpu_millis) : EMPTY}
				</span>
				{#if prometheus.active}
					<Sparkline points={prometheus.cpuFor(pod.namespace, pod.name)} label="CPU, last hour" />
				{/if}
			</span>
			<span class="flex min-w-0 items-center gap-1.5">
				<span class="type-data-sm {usage ? 'text-text-muted' : 'text-text-subtle'}">
					{usage ? formatBytes(usage.memory_bytes) : EMPTY}
				</span>
				{#if prometheus.active}
					<Sparkline points={prometheus.memoryFor(pod.namespace, pod.name)} label="Memory, last hour" />
				{/if}
			</span>
		{/if}
		<!-- A restart count that needs attention is bold, not coloured (Tonal §7). -->
		<span
			class="type-data-sm text-right {pod.restarts > 3 ? 'font-semibold text-text' : 'text-text-muted'}"
			data-attention={pod.restarts > 3}
		>
			{pod.restarts}
		</span>
	{/snippet}
</ResourceList>
