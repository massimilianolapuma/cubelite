<script lang="ts">
	import LoaderCircle from '@lucide/svelte/icons/loader-circle';
	import Button from './Button.svelte';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
	import type { Attachment } from 'svelte/attachments';
	import { focusOrigin } from '#lib/focus-origin.ts';
	import { holdFocus } from '#lib/modal-focus.ts';

	// Esc cancels the switch before it closes any overlay (escape-key.ts), so this
	// is the topmost layer whatever is open (#629): drawn above every overlay, it
	// holds the keyboard while the switch runs, its Cancel live, the rest inert.
	// The focus stays where it was until Tab brings it to Cancel, and goes back
	// there once the switch has ended, if that is still in the page.
	const holdKeyboard: Attachment<HTMLElement> = (layer) =>
		holdFocus(layer, { opener: focusOrigin(), initial: () => null });
</script>

{#if app.connecting !== null}
	<!-- Backdrop: black at 50 %, as under a modal (Tonal §7). -->
	<!-- z-100: TOP_Z, above every overlay. -->
	<div
		class="animate-fadein fixed inset-0 z-100 flex items-center justify-center bg-black/50"
		role="status"
		{@attach holdKeyboard}
	>
		<div
			class="card animate-popin flex items-center gap-3 rounded-xl bg-surface-overlay py-3 pr-3 pl-6 shadow-overlay"
		>
			<LoaderCircle class="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
			<span class="type-body text-text">Connecting to {app.connecting}…</span>
			<Button variant="text" onclick={() => void clusters.cancelSwitch()}>Cancel</Button>
		</div>
	</div>
{/if}
