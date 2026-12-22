<script lang="ts">
	import { onDestroy, type Snippet } from 'svelte';
	import { Portal } from 'bits-ui';
	import X from '@lucide/svelte/icons/x';
	import Button from './Button.svelte';
	import { keepInPlace } from '#lib/keep-in-place.ts';
	import { keepRingWhole } from '#lib/keep-ring-whole.ts';
	import { layout } from '#lib/stores/layout.svelte.ts';

	// The detail panel of a selected object (Tonal §8.3). It is a card beside
	// the list when the content column has room for both, and lies over the
	// list otherwise. Never modal: the list stays operable in both modes.
	let {
		kind,
		title,
		identity,
		onClose,
		onPrimary,
		children,
		footer
	}: {
		/** What the object is, e.g. "Pod"; shown above its name. */
		kind?: string;
		title: string;
		/**
		 * Which object the panel shows, when the title alone does not say it
		 * (a name is unique only within its namespace). Defaults to the title.
		 */
		identity?: string;
		onClose: () => void;
		/**
		 * The panel's primary action. Enter on the heading runs it: opening the
		 * panel moves focus there, so Enter on a row and Enter again still reach it.
		 */
		onPrimary?: () => void;
		children: Snippet;
		footer?: Snippet;
	} = $props();

	// The app shell provides the host beside the content card. Without it
	// (isolated component tests) the panel renders in place.
	const host =
		typeof document === 'undefined'
			? null
			: document.querySelector<HTMLElement>('[data-drawer-host]');

	const mode = $derived(layout.docked ? 'docked' : 'overlay');

	let heading = $state<HTMLElement | null>(null);

	let body = $state<HTMLElement | null>(null);
	// Too short for a pinned footer (a small window with the log panel open):
	// the actions then scroll with the content instead of leaving it a sliver.
	let height = $state(0);
	const pinned = $derived(height === 0 || height >= 400);

	// Where the pinned actions start, for the toasts to stand above them, not
	// over their buttons (#636). The row moves with the panel's height (the
	// window, the log panel) and its own (its buttons wrap), and the window's
	// bottom edge it is measured from moves with the window.
	let actions = $state<HTMLElement | null>(null);
	let actionsHeight = $state(0);
	let windowHeight = $state(0);
	$effect(() => {
		void height;
		void actionsHeight;
		void windowHeight;
		layout.panelActionsInset = actions
			? Math.max(0, Math.round(window.innerHeight - actions.getBoundingClientRect().top))
			: 0;
		return () => (layout.panelActionsInset = 0);
	});

	// Opening moves focus to the heading; closing gives it back to the row of
	// the object shown, unless the user has meanwhile moved on to something
	// else. The heading exists only once the portal has rendered, which is
	// after mount: hence an effect that runs when it appears, once.
	let opener: HTMLElement | null = null;
	let opened = false;

	// A list reload hands the panel a new object with the same name; a prop is
	// a getter that reads the caller's object, so the effect below depends on
	// the value, compared as a string, not on that object (#659).
	const shown = $derived(identity ?? title);

	// Another object in the same panel: start at its top, and its row is now
	// the one focus goes back to.
	$effect(() => {
		void shown;
		if (body) body.scrollTop = 0;
		opener = document.querySelector<HTMLElement>('main [aria-current="true"]') ?? opener;
	});
	$effect(() => {
		if (!heading || opened) return;
		opened = true;
		opener ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
		heading.focus({ preventScroll: true });
	});
	onDestroy(() => {
		// Once the teardown is over, and only if the focus was lost with it (it was
		// in the panel, or in a dialog opened from it that goes with it): not where
		// the user has meanwhile moved on to. Such a dialog (YAML, Shell, a revision)
		// is torn down after the panel and holds the page inert until then.
		queueMicrotask(() => {
			const active = document.activeElement;
			if (active !== null && active !== document.body && active.isConnected) return;
			// The row may be gone with its object: the list is the next best place.
			const target = opener?.isConnected ? opener : document.querySelector<HTMLElement>('main .list-row');
			target?.focus({ preventScroll: true });
		});
	});

	function headingKey(event: KeyboardEvent) {
		// Not a held key (the Enter that opened the panel repeats onto the
		// heading), and not under a modal, which does not take focus away.
		if (event.key !== 'Enter' || event.repeat || !onPrimary) return;
		if (document.querySelector('[aria-modal="true"]')) return;
		event.preventDefault();
		onPrimary();
	}
</script>

<Portal to={host ?? undefined} disabled={!host}>
	<div
		bind:clientHeight={height}
		class="card flex w-[360px] max-w-full shrink-0 flex-col rounded-xl {mode === 'docked'
			? 'ml-3 bg-surface-container'
			: 'animate-drawer-in absolute inset-y-0 right-0 z-30 bg-surface-overlay shadow-overlay'}"
		role="dialog"
		aria-label={title}
		data-mode={mode}
	>
		<header class="flex items-start gap-3 px-4 pt-4 pb-3">
			<div class="min-w-0 flex-1">
				{#if kind}
					<div class="type-label mb-1 text-text-muted">{kind}</div>
				{/if}
				<!-- Focusable from script only: it is where focus lands when the panel opens,
				     and Enter there is the panel's primary action. -->
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<h2
					bind:this={heading}
					tabindex="-1"
					class="focus-ring type-data rounded-xs break-words text-text"
					onkeydown={headingKey}
				>
					{title}
				</h2>
			</div>
			<Button variant="text" size="inline" iconOnly label="Close" class="-mt-1 -mr-1" onclick={onClose}>
				{#snippet icon()}<X class="h-4 w-4" aria-hidden="true" />{/snippet}
			</Button>
		</header>

		<!-- Scroll padding: a control the focus scrolls into view stays clear of the
		     edge, so its 4 px ring is not cut. keepRingWhole does it for a text field in
		     WebKit, which scrolls to one without the padding (#784). -->
		<div
			bind:this={body}
			class="min-h-0 flex-1 scroll-py-2 overflow-y-auto px-4 pb-4"
			data-panel-body
			{@attach keepRingWhole}
		>
			<!-- One element around it all, for keepInPlace: a section that grows when its
			     answer arrives does not push what is in view away (#788). -->
			<div {@attach keepInPlace}>
				{@render children()}
				{#if footer && !pinned}
					<footer class="mt-4 flex flex-wrap items-center gap-2" data-pinned="false">
						{@render footer()}
					</footer>
				{/if}
			</div>
		</div>

		{#if footer && pinned}
			<footer
				bind:this={actions}
				bind:clientHeight={actionsHeight}
				class="flex flex-wrap items-center gap-2 px-4 py-3"
				data-pinned="true"
			>
				{@render footer()}
			</footer>
		{/if}
	</div>
</Portal>

<svelte:window bind:innerHeight={windowHeight} />
