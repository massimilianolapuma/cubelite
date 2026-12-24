<script lang="ts">
	import type { Snippet } from 'svelte';

	// What stands in for a whole view that has nothing to show. With a title it is
	// the view's heading, and the message says what to do; `children` is the action.
	let { title, message, children }: { title?: string; message: string; children?: Snippet } = $props();
</script>

<div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
	{#if title}
		<h1 class="type-headline">{title}</h1>
	{/if}
	<p class="type-body-sm max-w-md text-text-muted">{message}</p>
	{@render children?.()}
</div>
