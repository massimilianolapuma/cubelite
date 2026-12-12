<script lang="ts">
	import LogBody from './LogBody.svelte';
	import LogTabStrip from './LogTabStrip.svelte';
	import LogToolbar from './LogToolbar.svelte';
	import { logPanel, PANEL_COLLAPSED, PANEL_MAX, PANEL_MIN } from '#lib/stores/logPanel.svelte.ts';
	import { layout } from '#lib/stores/layout.svelte.ts';

	let dragging = $state(false);

	let card = $state<HTMLElement | null>(null);

	const session = $derived(logPanel.collapsed ? null : logPanel.active);

	/** The tab strip and the toolbar as laid out (wrapped, in this density). */
	let head = $state(0);
	/** History's strip at the top of the lines box, as laid out. */
	let strip = $state(0);
	/** The least the lines box takes in LogBody: four lines and the margin
	 * under them (min-h-18, mb-3), under History's strip if it shows. */
	const LINES_FLOOR = '5.25rem';
	const floor = $derived(
		session
			? `calc(${head + (session.source === 'history' ? strip : 0)}px + ${LINES_FLOOR})`
			: `${head}px`
	);

	function startDrag(event: PointerEvent) {
		dragging = true;
		const startY = event.clientY;
		// From the height shown, which a short window cuts below the saved one:
		// otherwise the edge would not move until the pointer made up the difference.
		const startHeight = card ? Math.round(card.getBoundingClientRect().height) : logPanel.height;
		const onMove = (e: PointerEvent) => {
			logPanel.height = Math.min(PANEL_MAX, Math.max(PANEL_MIN, startHeight + (startY - e.clientY)));
		};
		const onUp = () => {
			dragging = false;
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}
</script>

{#if logPanel.open}
	<!-- A card under the list and the detail panel (Tonal §5): tabs and toolbar on
	     surface-container, the lines on surface-sunken (§8.5). It never gets shorter
	     than its tab strip, its toolbar as wrapped and four lines (under History's
	     strip in History), so a saved height of 160 cannot squeeze the lines out of
	     the card. That floor is measured, not min-content: in the Playwright builds,
	     Chromium (WebView2's engine) counted every line held in the scroller there,
	     so the card grew with the lines, and WebKit (the engine of the macOS and
	     Linux apps) took the card's own height, so it never gave way (#770). A window too
	     short for the saved height shows less of it (it shrinks, down to that
	     minimum), so the list and the detail panel above keep their room (#637): its
	     shrink factor dwarfs the row's, so it gives way first and the row only once
	     this card is at its minimum. While
	     the detail panel lies over the list (overlay mode) the card is lifted above it
	     (z-30) so the toolbar's upward menus stay clickable, below modals (z-40).
	     Docked, nothing covers it. -->
	<section
		bind:this={card}
		class="card relative flex shrink-[1000] flex-col rounded-xl bg-surface-container data-[lifted=true]:z-[35]"
		style="height: {logPanel.collapsed ? PANEL_COLLAPSED : logPanel.height}px; min-height: {floor};"
		aria-label="Pod logs panel"
		data-lifted={layout.docked ? undefined : 'true'}
	>
		<!-- resize handle: the card's top edge -->
		{#if !logPanel.collapsed}
			<div
				role="separator"
				aria-orientation="horizontal"
				aria-label="Resize log panel"
				class="group absolute inset-x-0 top-0 z-10 flex h-2 cursor-row-resize justify-center"
				onpointerdown={startDrag}
			>
				<span
					class="mt-0.5 h-1 w-10 rounded-full {dragging
						? 'bg-outline-strong'
						: 'bg-transparent group-hover:bg-outline-strong'}"
				></span>
			</div>
		{/if}

		<div class="flex shrink-0 flex-col" bind:offsetHeight={head}>
			<!-- tab strip: one tab per session + collapse/close -->
			<LogTabStrip />
			{#if session}
				<LogToolbar {session} />
			{/if}
		</div>

		{#if session}
			<LogBody {session} bind:strip />
		{/if}
	</section>
{/if}
