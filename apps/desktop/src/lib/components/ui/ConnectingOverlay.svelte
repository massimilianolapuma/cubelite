<script lang="ts">
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Button from './Button.svelte';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
</script>

{#if app.connecting !== null}
	<!-- Backdrop: black at 50 %, as under a modal (Tonal §7). -->
	<div class="animate-fadein fixed inset-0 z-50 flex items-center justify-center bg-black/50" role="status">
		<div
			class="card animate-popin flex items-center gap-3 rounded-xl bg-surface-overlay py-3 pr-3 pl-6 shadow-overlay"
		>
			<LoaderCircle class="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
			<span class="type-body text-text">Connecting to {app.connecting}…</span>
			<Button variant="text" onclick={() => void clusters.cancelSwitch()}>Cancel</Button>
		</div>
	</div>
{/if}
