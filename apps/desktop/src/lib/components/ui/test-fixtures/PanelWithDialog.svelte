<script lang="ts">
	// Test fixture: a detail panel and a dialog opened from it, rendered as the
	// pod and deployment panels render theirs: the dialog after the panel, so the
	// panel is torn down first when both go together.
	import Drawer from '../Drawer.svelte';
	import Modal from '../Modal.svelte';

	let open = $state(false);
</script>

<Drawer kind="Pod" title="api-0" onClose={() => {}}>
	<button type="button" onclick={() => (open = true)}>YAML</button>
</Drawer>

{#if open}
	<Modal title="api-0.yaml" onClose={() => (open = false)}><p>yaml</p></Modal>
{/if}
