<script lang="ts">
	import Button from '#lib/components/ui/Button.svelte';
	import Modal from '#lib/components/ui/Modal.svelte';
	import type { UnsavedEdit } from '#lib/stores/app.svelte.ts';

	// Asked when Preferences closes with edits not saved (#747). Warn, don't block:
	// it names what would be lost and the user decides. Keep editing is the safe
	// answer: it has the focus, and Esc, the backdrop and ✕ give it too.
	let {
		edits,
		switchTo = null,
		onKeep,
		onDiscard
	}: {
		edits: UnsavedEdit[];
		/** The cluster a switch goes to; null when Preferences is closing. */
		switchTo?: string | null;
		onKeep: () => void;
		onDiscard: () => void;
	} = $props();

	function focusOnOpen(button: HTMLElement) {
		button.focus();
	}
</script>

<Modal title="Discard unsaved changes?" width={440} onClose={onKeep}>
	<div class="type-body-sm flex flex-col gap-3 text-text-muted">
		<p>These changes are not saved:</p>
		<ul class="flex flex-col gap-1" aria-label="Unsaved changes">
			{#each edits as edit, i (i)}
				<li class="[overflow-wrap:anywhere]">
					<span class="font-semibold text-text">{edit.name}</span>
					{#if edit.scope}{edit.scope}{/if}
					{#if edit.reason}<span class="block">{edit.reason}</span>{/if}
				</li>
			{/each}
		</ul>
		<p>
			Keep editing to save them, or discard them and {switchTo === null
				? 'close Preferences'
				: `switch to ${switchTo}`}.
		</p>
	</div>
	{#snippet footer()}
		<Button variant="danger" onclick={onDiscard}>Discard changes</Button>
		<Button variant="tonal" onclick={onKeep} {@attach focusOnOpen}>Keep editing</Button>
	{/snippet}
</Modal>
