<script lang="ts">
	import Button from './Button.svelte';
	import StatusGlyph from './StatusGlyph.svelte';
	import { CHOOSE_NAMESPACE, forbiddenTitle } from '#lib/list-state.ts';
	import { fallbackText } from '#lib/namespaces.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';

	// Why the app shows the context's namespace and not all of them (#764). It
	// stays while that namespace is shown: the toast that says it is gone in
	// seconds. Over a pod list only that; `choose`, where nothing else says that
	// the pods are refused (the Overview), says it and offers the menu too.
	let { choose = false }: { choose?: boolean } = $props();

	const refused = $derived(resources.listRefused('pods'));
	const text = $derived(
		app.activeCluster !== null && app.fellBackTo !== null
			? fallbackText(app.activeCluster, app.fellBackTo, refused)
			: choose && refused
				? forbiddenTitle('pods', app.namespaces)
				: null
	);
</script>

{#if text !== null}
	<div class="flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="namespace-notice">
		<p class="type-body-sm flex min-w-0 items-baseline gap-2 text-text-muted">
			<StatusGlyph state="warn" class="text-warning" />
			<span class="min-w-0 break-words">{text}{choose && refused ? ` ${CHOOSE_NAMESPACE}` : ''}</span>
		</p>
		{#if choose && refused}
			<Button variant="tonal" size="inline" onclick={() => (app.namespaceMenuOpen = true)}>Choose namespace</Button>
		{/if}
	</div>
{/if}
