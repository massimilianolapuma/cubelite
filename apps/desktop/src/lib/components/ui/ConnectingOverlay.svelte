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
	// The focus goes to the overlay itself: left on a control under it (inert,
	// but Chromium keeps the focus there) Enter or Space would still press it.
	// Not on Cancel, whose ring would flash on every switch; Tab reaches it. Once
	// the switch has ended the focus goes back where it was, if that is still in
	// the page. The namespace button may be another by then (one opens a menu, one
	// a field, #764): the one that is there takes it.
	const holdKeyboard: Attachment<HTMLElement> = (layer) => {
		const origin = focusOrigin();
		const atNamespace = origin?.closest('[data-namespace-chip], [data-namespace-menu]') != null;
		return holdFocus(layer, {
			opener: () => (atNamespace ? document.querySelector<HTMLElement>('[data-namespace-chip]') : origin),
			initial: () => layer
		});
	};
</script>

{#if app.connecting !== null}
	<!-- Backdrop: black at 50 %, as under a modal (Tonal §7). -->
	<!-- z-100: TOP_Z, above every overlay. -->
	<!-- -1: it takes the focus from script only, and shows no ring for it. -->
	<div
		class="animate-fadein fixed inset-0 z-100 flex items-center justify-center bg-black/50 outline-none"
		role="status"
		tabindex="-1"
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
