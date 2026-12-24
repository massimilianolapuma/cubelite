<script lang="ts">
	import { EMPTY } from '#lib/empty.ts';
	import NodeDrawer from '#lib/components/nodes/NodeDrawer.svelte';
	import ResourceList from '#lib/components/ui/ResourceList.svelte';
	import SortHeader from '#lib/components/ui/SortHeader.svelte';
	import StatusBadge from '#lib/components/ui/StatusBadge.svelte';
	import { nodeStatusText, nodeStatusTone } from '#lib/node-maintenance.ts';
	import { STATUS_CHIPS, toneGlyph } from '#lib/status.ts';
	import { formatAge } from '#lib/age.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';

	$effect(() => {
		void [app.namespaceKey, app.activeCluster];
		void resources.loadKind('nodes');
	});
</script>

<!-- Default sort from Preferences, header click overrides for the session (#496).
     Status keeps room for "Ready, SchedulingDisabled" whole beside a docked panel (#664). -->
<ResourceList
	list="nodes"
	title="Nodes"
	nouns={['node', 'nodes']}
	rows={resources.nodeInventory}
	tracks={['2fr', 'minmax(13.5rem,1.9fr)', '0.9fr', '0.8fr', '0.55fr']}
	accessors={{
		name: (x) => x.name,
		namespace: () => '',
		created: (x) => x.creation_timestamp,
		// A cordoned Ready node is warn: it sorts after Ready, before NotReady (#664).
		status: (x) => nodeStatusTone(x)
	}}
	namespaced={false}
	chipDefs={STATUS_CHIPS.nodes}
	chipOf={(x) => nodeStatusTone(x)}
	loaded={resources.kindLoaded('nodes')}
	error={resources.kindFailure('nodes')}
	busy={resources.extraLoading}
	onRetry={() => void resources.loadKind('nodes')}
	selected={(node) => app.selectedNode === node.name}
	onSelect={(node) => (app.selectedNode = node.name)}
>
	{#snippet head()}
		<SortHeader list="nodes" field="status" label="Status" />
		<span class="truncate">Roles</span>
		<span class="truncate">Version</span>
		<SortHeader list="nodes" field="age" label="Age" />
	{/snippet}

	{#snippet cells(item)}
		{const text = $derived(nodeStatusText(item))}
		<!-- The whole text on hover: "Ready, SchedulingDisabled" may not fit a narrow column. -->
		<span class="flex min-w-0 items-center" title={text}>
			<StatusBadge state={toneGlyph(nodeStatusTone(item))} label={text} />
		</span>
		<span class="type-data-sm truncate text-text-muted">{item.roles.join(', ') || EMPTY}</span>
		<span class="type-data-sm text-text-muted">{item.version ?? EMPTY}</span>
		<span class="type-data-sm text-text-muted">{formatAge(item.creation_timestamp)}</span>
	{/snippet}
</ResourceList>

{#if app.selectedNode}
	<NodeDrawer
		name={app.selectedNode}
		info={resources.nodeInventory.find((n) => n.name === app.selectedNode) ?? null}
		onClose={() => (app.selectedNode = null)}
	/>
{/if}
