<script lang="ts">
	import { onMount } from 'svelte';
	import Check from '@lucide/svelte/icons/check';
	import Button from '#lib/components/ui/Button.svelte';
	import IdentityAvatar from '#lib/components/ui/IdentityAvatar.svelte';
	import Kbd from '#lib/components/ui/Kbd.svelte';
	import StatusGlyph from '#lib/components/ui/StatusGlyph.svelte';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
	import { settings } from '#lib/stores/settings.svelte.ts';
	import { modLabel } from '#lib/platform.ts';
	import { focusOrigin } from '#lib/focus-origin.ts';
	import { holdFocus } from '#lib/modal-focus.ts';
	import { isKubeconfigMissing } from '#lib/kubeconfig-list.ts';

	const STEPS = 3;
	/** The clusters step lists this many, the ones Mod+1–5 reach; the rest are counted (#630). */
	const LISTED = 5;
	let step = $state(0);

	const count = $derived(clusters.contexts.length);
	// No context because the kubeconfig could not be read (invalid YAML, no access):
	// an error to show, not an empty kubeconfig. No file at all is "none found".
	const readError = $derived(count === 0 && !isKubeconfigMissing(clusters.error) ? clusters.error : null);
	// The files read. A custom list that failed to load leaves no resolved spec:
	// show the list itself, never ~/.kube/config beside "the files listed in Preferences".
	const files = $derived(
		app.kubeconfigPath ||
			(app.kubeconfigOrigin === 'custom' ? settings.kubeconfigPaths.value.join(', ') : '') ||
			'~/.kube/config'
	);
	// Where the contexts were looked for, by the level that chose the files
	// (custom list → KUBECONFIG → ~/.kube, as the backend resolves them).
	const source = $derived(
		app.kubeconfigOrigin === 'custom'
			? 'CubeLite reads the files listed in Preferences, in place of KUBECONFIG and ~/.kube.'
			: app.kubeconfigOrigin === 'env'
				? 'CubeLite reads the files listed in KUBECONFIG.'
				: 'CubeLite reads the files in KUBECONFIG when it is set, otherwise ~/.kube/config and the other kubeconfig files in ~/.kube.'
	);

	function finish() {
		settings.onboardingSeen.value = true;
		app.onboardingOpen = false;
	}

	// Focus (#628), as in ui/Modal: in on open (the step's heading), kept in while
	// open with the page behind inert, back on close to what had it before.
	const opener = focusOrigin();
	let card = $state<HTMLElement | null>(null);
	let backdrop = $state<HTMLElement | null>(null);
	let heading = $state<HTMLElement | null>(null);
	onMount(() => {
		if (card === null) return;
		return holdFocus(card, { opener, initial: () => heading, keep: backdrop ? [backdrop] : [] });
	});
	// The last step swaps Continue for its own action, and contexts arriving swap
	// the empty clusters step's Open Preferences for the list: focus that went with
	// the old button goes to the step's heading, not to the page.
	$effect(() => {
		void step;
		void (count === 0);
		const h = heading;
		if (h === null) return;
		queueMicrotask(() => {
			const active = document.activeElement;
			if (active === null || active === document.body || !active.isConnected) h.focus({ preventScroll: true });
		});
	});

	const shortcuts: [string, string][] = [
		[`${modLabel}K`, 'Search & switch anything'],
		[`${modLabel}1–5`, 'Switch cluster instantly'],
		['esc', 'Close the topmost overlay']
	];
</script>

<!-- Dimmed 88 % backdrop: heavier than a modal's, nothing behind it is in use yet. -->
<div bind:this={backdrop} class="animate-fadein fixed inset-0 z-40 bg-black/88" role="presentation"></div>
<!-- A dialog in the Modal look (Tonal §7, §8.6). Only the step's content scrolls,
     so the progress and the actions stay in a short window. One height for every
     step, the tallest one's (five clusters and "and N more"): the dialog does not
     move from step to step, nor do its actions under a still pointer (#630). -->
<div
	bind:this={card}
	class="card animate-popin fixed top-1/2 left-1/2 z-50 flex h-108 max-h-[calc(100vh-2rem)] w-[480px] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl bg-surface-overlay shadow-overlay"
	role="dialog"
	aria-modal="true"
	aria-label="Welcome to CubeLite"
	data-testid="onboarding"
>
	<!-- Each step's title takes focus from script only (on open, on a lost focus), never from Tab. -->
	<div class="min-h-0 flex-1 overflow-y-auto px-6 pt-6 pb-2">
		{#if step === 0}
			<h2 bind:this={heading} tabindex="-1" class="focus-ring type-headline mb-2 rounded-xs">Welcome to CubeLite</h2>
			<p class="type-body mb-4 text-text-muted">
				A fast, keyboard-first Kubernetes client with one identity per cluster, so you always know
				where you are acting.
			</p>
			<div class="flex items-center gap-3 rounded-md bg-surface-sunken px-4 py-3">
				<span class="type-data-sm min-w-0 truncate text-text-muted" title={files}>
					{files}
				</span>
				<span class="flex-1"></span>
				{#if count > 0}
					<span class="type-body-sm flex shrink-0 items-center gap-1.5 font-semibold text-text">
						<Check class="h-3.5 w-3.5 text-success" aria-hidden="true" />
						{count} context{count === 1 ? '' : 's'} found
					</span>
				{:else if readError !== null}
					<span class="type-body-sm flex shrink-0 items-center gap-1.5 font-semibold text-text">
						<StatusGlyph state="err" class="text-error" />
						Could not read the kubeconfig
					</span>
				{:else}
					<!-- Nothing found is a warning, by its shape and its words (Tonal §6). -->
					<span class="type-body-sm flex shrink-0 items-center gap-1.5 font-semibold text-text">
						<StatusGlyph state="warn" class="text-warning" />
						No kubeconfig context found
					</span>
				{/if}
			</div>
			{#if readError !== null}
				<p class="type-data-sm mt-3 [overflow-wrap:anywhere] text-text">{readError}</p>
			{:else if count === 0}
				<p class="type-body-sm mt-3 text-text-muted">{source}</p>
			{/if}
		{:else if step === 1}
			<h2 bind:this={heading} tabindex="-1" class="focus-ring type-headline mb-1 rounded-xs">Your clusters</h2>
			{#if count === 0}
				<!-- No list to show: what to do instead (Tonal §8.4), for an unreadable file or an empty one. -->
				<div class="mt-3 flex flex-col items-start gap-3 rounded-md bg-surface-sunken px-4 py-3">
					<p class="type-body-sm text-text">
						{readError !== null
							? 'The kubeconfig could not be read. Fix the file, or pick other kubeconfig files in Preferences.'
							: 'No clusters yet. Add a context to your kubeconfig, or pick another kubeconfig file in Preferences.'}
					</p>
					<Button variant="tonal" onclick={() => app.openPreferences('kubeconfig')}>Open Preferences</Button>
				</div>
			{:else}
				<p class="type-body-sm mb-4 text-text-muted">
					Each context gets a stable identity color, everywhere it appears.
				</p>
				<ul class="flex flex-col gap-1" aria-label="Clusters">
					{#each clusters.contexts.slice(0, LISTED) as ctx, i (ctx.name)}
						<!-- The avatar carries its own cluster's tint (Tonal §4.1). -->
						<li class="flex items-center gap-3 py-1">
							<IdentityAvatar name={ctx.name} color={clusters.identityFor(ctx.name)} size={32} surface="container" />
							<span class="type-body min-w-0 flex-1 truncate text-text" title={ctx.name}>{ctx.name}</span>
							<Kbd label="{modLabel}{i + 1}" />
						</li>
					{/each}
				</ul>
				{#if count > LISTED}
					<!-- The count of step 1 and this list agree: the rest are counted, not dropped. -->
					<p class="type-body-sm mt-1 pl-11 text-text-muted">and {count - LISTED} more</p>
				{/if}
			{/if}
		{:else}
			<h2 bind:this={heading} tabindex="-1" class="focus-ring type-headline mb-1 rounded-xs">Keyboard first</h2>
			<p class="type-body-sm mb-4 text-text-muted">Everything is a few keys away.</p>
			<ul class="flex flex-col gap-2" aria-label="Shortcuts">
				{#each shortcuts as [combo, label] (combo)}
					<li class="flex items-center gap-3 py-1">
						<span class="flex w-16 shrink-0"><Kbd label={combo} /></span>
						<span class="type-body text-text">{label}</span>
					</li>
				{/each}
			</ul>
		{/if}
	</div>

	<!-- The one primary action is 48 px (Tonal §7), as in the pod panel. -->
	<div class="flex shrink-0 flex-wrap items-center gap-2 px-6 pt-3 pb-5">
		<!-- Progress is a sentence; the dots repeat it, the current one longer (Tonal §9.3). -->
		<div class="flex items-center gap-1.5" aria-hidden="true">
			{#each Array.from({ length: STEPS }, (_, i) => i) as dot (dot)}
				<span
					data-step-dot
					data-current={dot === step}
					class="h-2 rounded-full {dot === step ? 'w-5 bg-primary' : 'w-2 bg-outline-strong'}"
				></span>
			{/each}
		</div>
		<span class="type-label ml-1 text-text-muted" data-testid="onboarding-progress">Step {step + 1} of {STEPS}</span>
		<span class="flex-1"></span>
		{#if step < STEPS - 1}
			<Button variant="text" onclick={finish}>Skip</Button>
			<Button variant="primary" size="primary" onclick={() => (step += 1)}>Continue</Button>
		{:else}
			<Button variant="primary" size="primary" onclick={finish}>Start using CubeLite</Button>
		{/if}
	</div>
</div>
