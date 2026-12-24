<script lang="ts">
	import X from '@lucide/svelte/icons/x';
	import Button from './Button.svelte';
	import KeepTogether from './KeepTogether.svelte';
	import StatusGlyph from './StatusGlyph.svelte';
	import { layout } from '#lib/stores/layout.svelte.ts';
	import { toasts } from '#lib/stores/toasts.svelte.ts';

	// The outcome is a shape as well as a colour: circle, triangle, square.
	const tone = { ok: 'text-success', warn: 'text-warning', err: 'text-error' } as const;

	// An open detail panel's actions share the bottom right corner: the toasts
	// stand above them (#636). The variable feeds the anchor in <style> below.
	$effect(() => {
		const root = document.documentElement.style;
		const inset = layout.panelActionsInset;
		if (inset > 0) root.setProperty('--panel-actions-inset', `${inset}px`);
		else root.removeProperty('--panel-actions-inset');
	});
</script>

{#if toasts.items.length > 0}
	<!-- bottom-14: above the collapsed log panel's bar, whose buttons a toast would cover.
	     data-modal-keep: a dialog does not make the toasts inert; they report what it did. -->
	<div class="fixed right-4 bottom-14 z-50 flex flex-col items-end gap-2" role="status" aria-live="polite" data-modal-keep>
		{#each toasts.items as toast (toast.id)}
			<div
				class="card animate-toast-in flex max-w-[min(480px,90vw)] items-center gap-2.5 rounded-lg bg-surface-overlay py-2.5 pr-2.5 pl-4 shadow-overlay"
				data-tone={toast.tone}
			>
				<StatusGlyph state={toast.tone} class={tone[toast.tone]} />
				<span class="type-body-sm min-w-0 break-words text-text"><KeepTogether text={toast.message} /></span>
				{#if toast.action}
					{const action = $derived(toast.action)}
					<Button
						variant="text"
						size="inline"
						onclick={() => {
							toasts.dismiss(toast.id);
							action.run();
						}}>{action.label}</Button
					>
				{/if}
				<button
					type="button"
					aria-label="Dismiss"
					class="focus-ring forced-edge hover-layer ml-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-text-muted"
					onclick={() => toasts.dismiss(toast.id)}
				>
					<X size={14} strokeWidth={2} aria-hidden="true" />
				</button>
			</div>
		{/each}
	</div>
{/if}

<style>
	/* The toasts' anchor: bottom-14, above the collapsed log panel's bar, or
	   above an open detail panel's action row when that reaches higher (#636). */
	div[aria-live] {
		bottom: max(3.5rem, var(--panel-actions-inset, 0px));
	}
</style>
