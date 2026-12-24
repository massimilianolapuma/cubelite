<script lang="ts">
	import type { Snippet } from 'svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import { INPUT_CLASS, type SecretFields } from '#lib/integration-form.svelte.ts';
	import { FIELD_SELECT } from '#lib/ui-classes.ts';

	// Authentication method and the secret fields it needs. `secretMethods`
	// maps single-secret methods (API key, bearer) to their label and hint;
	// `extra` renders method-specific controls (ECK, Azure CLI).
	let {
		fields,
		options,
		secretMethods,
		result = null,
		extra
	}: {
		fields: SecretFields<string>;
		options: { value: string; label: string }[];
		secretMethods: Record<string, { label: string; placeholder: string }>;
		/** The form's last result: a problem it already tells is not repeated. */
		result?: string | null;
		extra?: Snippet;
	} = $props();

	const single = $derived(secretMethods[fields.method]);
</script>

<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
	<!-- As wide as its longest option ("Azure CLI (Azure Monitor)"), never wider than the form. -->
	<select class="{FIELD_SELECT} w-auto max-w-full" aria-label="Authentication" bind:value={() => fields.method, (method) => fields.choose(method)}>
		{#if fields.method === ''}
			<option value="" disabled>{fields.asking ? 'Checking…' : 'Not known'}</option>
		{/if}
		{#each options as option (option.value)}
			<option value={option.value}>{option.label}</option>
		{/each}
	</select>
	{#if fields.stored && fields.stored !== 'none'}
		<span class="type-body-sm text-text-muted">saved in the keychain: {fields.stored}</span>
	{/if}
</div>
{#if fields.problem && fields.problem !== result}
	<p class="type-body-sm flex items-baseline gap-2 text-error [overflow-wrap:anywhere]" role="alert">
		<StatusGlyph state="err" class="relative top-px" />
		<span>{fields.problem}</span>
	</p>
{/if}
{#if fields.method === 'basic'}
	<div class="grid grid-cols-2 gap-2">
		<input class={INPUT_CLASS} aria-label="Username" placeholder="username" autocomplete="off" bind:value={fields.username} />
		<input
			class={INPUT_CLASS}
			aria-label="Password"
			type="password"
			placeholder={fields.stored === 'basic' ? '•••••• (saved)' : 'password'}
			autocomplete="off"
			bind:value={fields.password}
		/>
	</div>
{:else if single}
	<input
		class={INPUT_CLASS}
		aria-label={single.label}
		type="password"
		autocomplete="off"
		placeholder={fields.stored === fields.method ? '•••••• (saved)' : single.placeholder}
		bind:value={fields.secret}
	/>
{/if}
{@render extra?.()}
