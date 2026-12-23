<script lang="ts">
	import Button from './Button.svelte';
	import StatusGlyph from './StatusGlyph.svelte';
	import { ACCENT_LINK_CLASS } from '#lib/integration.ts';
	import { saidNames, spoken, type NotShown } from '#lib/not-shown.ts';

	// The namespaces that did not answer (#704 §8), one sentence per reason. It
	// stays while they do not, so a reload moves nothing. Of many, the first
	// names; "N more" opens them all in place, for the keyboard as for the
	// pointer, and they stay open over the reloads. Always rendered, with nothing
	// to say too: a live region is heard only if it was there before its words.
	let {
		said,
		busy = false,
		onRetry
	}: {
		said: readonly NotShown[];
		/** A retry is in flight. */
		busy?: boolean;
		/** Offered only beside a failure that asking again may clear. */
		onRetry?: () => void;
	} = $props();

	const id = $props.id();
	let open = $state<Record<string, boolean>>({});
	const isOpen = (s: NotShown) => open[s.key] === true && s.details !== null;

	// Said to a screen reader when the words change, not at each reload, nor for
	// the names opened. After a pause: the region is known by then, and lists
	// that arrive one after the other are one message.
	const ANNOUNCE_AFTER_MS = 500;
	const words = $derived(said.map(spoken).join(' '));
	let announced = $state('');
	$effect(() => {
		const next = words;
		const timer = setTimeout(() => (announced = next), ANNOUNCE_AFTER_MS);
		return () => clearTimeout(timer);
	});

	// A control that goes away with its sentence leaves the focus here, in its
	// place, not at the top of the page.
	let root = $state<HTMLElement | null>(null);
	let focused = false;
	$effect.pre(() => {
		void said;
		focused = root?.contains(document.activeElement) ?? false;
	});
	$effect(() => {
		void said;
		if (focused && (document.activeElement ?? document.body) === document.body) root?.focus({ preventScroll: true });
	});
</script>

<div bind:this={root} tabindex="-1" class={said.length > 0 ? 'focus-ring rounded-md' : 'sr-only'}>
	<div class="sr-only" role="status" data-testid="not-shown-status">{announced}</div>
	{#if said.length > 0}
		<div class="flex flex-col gap-2" data-testid="not-shown">
			{#each said as s (s.key)}
				<div class="flex flex-wrap items-center gap-x-3 gap-y-2" data-reason={s.key}>
					<p class="type-body-sm flex min-w-0 items-baseline gap-2 text-text-muted">
						<StatusGlyph state="warn" class="text-warning" />
						<span class="min-w-0 break-words">
							{#if s.more > 0}
								{s.before}{s.names.join(', ')} and <button
									type="button"
									class={ACCENT_LINK_CLASS}
									aria-label="{s.more} more {s.more === 1 ? 'namespace' : 'namespaces'}"
									aria-expanded={isOpen(s)}
									aria-controls={isOpen(s) ? `${id}-${s.key}` : undefined}
									onclick={() => (open[s.key] = !isOpen(s))}>{s.more} more</button
								>{s.after}
							{:else}
								{s.before}{saidNames(s)}{s.after}
								{#if s.details}
									<button
										type="button"
										class={ACCENT_LINK_CLASS}
										aria-expanded={isOpen(s)}
										aria-controls={isOpen(s) ? `${id}-${s.key}` : undefined}
										onclick={() => (open[s.key] = !isOpen(s))}>Details</button
									>
								{/if}
							{/if}
						</span>
					</p>
					{#if s.retry && onRetry}
						<Button variant="tonal" size="inline" pending={busy} onclick={onRetry}>Retry</Button>
					{/if}
				</div>
				{#if isOpen(s) && s.details}
					<!-- Focusable: a long list scrolls with the keyboard too. -->
					<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
					<div
						id="{id}-{s.key}"
						role="region"
						aria-label="Namespaces left out"
						tabindex="0"
						class="card focus-ring-inset max-h-40 overflow-y-auto rounded-md bg-surface-container-high px-4 py-3"
					>
						<ul class={s.details.some((d) => d.message !== null) ? 'flex flex-col gap-2' : 'flex flex-wrap gap-x-4 gap-y-1'}>
							{#each s.details as { namespace, message } (namespace)}
								<li class="type-data-sm min-w-0 break-words text-text">
									{namespace}{#if message !== null}<span class="text-text-muted">: {message}</span>{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/if}
			{/each}
		</div>
	{/if}
</div>
