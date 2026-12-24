<script lang="ts">
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import X from '@lucide/svelte/icons/x';
	import { revealLeft, scrollHints } from '#lib/list-scroll.ts';
	import { logPanel } from '#lib/stores/logPanel.svelte.ts';
	import { TOOLBAR_ICON } from '#lib/ui-classes.ts';
	import StreamState from './StreamState.svelte';

	// The tabs scroll sideways beside the panel's own controls, which stay at the
	// strip's end (#768). The open tab is brought whole into view on each request
	// of the store (a log opened, a tab focused or clicked, also the open one; not
	// another tab closed, which would slide the strip away under the pointer),
	// and while tabs are out of sight on a side the strip shows it with the edges
	// of a list's sideways scroll (#679, app.css `.list-fade-*`). The scroll
	// padding keeps a tab clear of those edges, for this and for the browser's own
	// scroll to a focused control; the scroll is smooth unless the system asks
	// for reduced motion.
	//
	// A tab whose control takes keyboard focus is brought into view the same way,
	// at once: the browser scrolls to a focused control that is out of sight, but
	// leaves one partly in view where it is, and its scroll would cut short a
	// smooth one still running. In a tab wider than the strip, the control itself
	// is shown (the tab's start would leave its close button out of sight). Focus
	// from a pointer moves nothing: the tab would slide away under a press; the
	// click that follows makes it the open tab, which then comes into view.
	let hiddenStart = $state(false);
	let hiddenEnd = $state(false);
	let scroller = $state<HTMLElement | null>(null);
	let resizes: ResizeObserver | null = null;
	/** The tabs whose size is watched. */
	let observed: Element[] = [];

	function measure(el: HTMLElement) {
		const hints = scrollHints({ scrollLeft: el.scrollLeft, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth });
		hiddenStart = hints.start;
		hiddenEnd = hints.end;
	}

	const activeTab = (el: HTMLElement) => el.querySelector<HTMLElement>('[data-log-tab][data-active="true"]');

	function insets(el: HTMLElement) {
		const style = getComputedStyle(el);
		return { insetStart: parseFloat(style.scrollPaddingLeft) || 0, insetEnd: parseFloat(style.scrollPaddingRight) || 0 };
	}

	/** The control in the strip that has keyboard focus, if any. */
	function keyboardFocus(el: HTMLElement): HTMLElement | null {
		const focused = document.activeElement;
		return focused instanceof HTMLElement && el.contains(focused) && focused.matches(':focus-visible') ? focused : null;
	}

	/** What a focused control shows: its tab, or itself in a tab wider than the strip. */
	function focusTarget(el: HTMLElement, control: HTMLElement): HTMLElement | null {
		const tab = control.closest<HTMLElement>('[data-log-tab]');
		if (!tab) return null;
		const { insetStart, insetEnd } = insets(el);
		return tab.getBoundingClientRect().width + insetStart + insetEnd > el.clientWidth ? control : tab;
	}

	/** Scrolls the strip until `target` (a tab, or a control in one) lies whole in view. */
	function show(el: HTMLElement, target: HTMLElement | null, behavior: ScrollBehavior = 'auto') {
		if (target) {
			const box = el.getBoundingClientRect();
			const r = target.getBoundingClientRect();
			const start = r.left - box.left - el.clientLeft + el.scrollLeft;
			const left = revealLeft({
				scrollLeft: el.scrollLeft,
				clientWidth: el.clientWidth,
				scrollWidth: el.scrollWidth,
				start,
				end: start + r.width,
				...insets(el)
			});
			if (left !== el.scrollLeft) el.scrollTo({ left, behavior });
		}
		measure(el);
	}

	// Scrolling, and any change of size. The strip, or the tab it follows,
	// changing size (the window, a stream state's word) brings that tab back into
	// view: the one with keyboard focus, else the open one. Another tab changing
	// size only updates the edges.
	function watch(el: HTMLElement) {
		scroller = el;
		const update = () => measure(el);
		const focused = (e: FocusEvent) => {
			const control = e.target instanceof HTMLElement ? e.target : null;
			if (control?.matches(':focus-visible')) show(el, focusTarget(el, control), 'instant');
		};
		el.addEventListener('scroll', update, { passive: true });
		el.addEventListener('focusin', focused);
		resizes =
			typeof ResizeObserver === 'undefined'
				? null
				: new ResizeObserver((entries) => {
						const control = keyboardFocus(el);
						const target = control ? focusTarget(el, control) : activeTab(el);
						const tab = target?.closest('[data-log-tab]');
						if (entries.some((e) => e.target === el || e.target === tab)) show(el, target, control ? 'instant' : 'auto');
						else measure(el);
					});
		resizes?.observe(el);
		return () => {
			el.removeEventListener('scroll', update);
			el.removeEventListener('focusin', focused);
			resizes?.disconnect();
			resizes = null;
			observed = [];
			scroller = null;
		};
	}

	// A log opened or closed: watch the size of the tabs there are, and update
	// the edges.
	$effect(() => {
		void logPanel.sessions;
		const el = scroller;
		if (!el) return;
		const tabs = [...el.children];
		for (const tab of observed) if (!tabs.includes(tab)) resizes?.unobserve(tab);
		for (const tab of tabs) if (!observed.includes(tab)) resizes?.observe(tab);
		observed = tabs;
		measure(el);
	});

	// A request to show the open tab.
	$effect(() => {
		void logPanel.revealRequests;
		const el = scroller;
		if (el) show(el, activeTab(el));
	});
</script>

<!-- One pill per session; its stream state is a shape and a word (Tonal §9.3). -->
<div class="flex h-11 shrink-0 items-center gap-1 px-2 pt-1">
	<!-- The frame holds the scrolling tabs and their two edges, which stay put. -->
	<div class="relative isolate flex min-w-0 flex-1 self-stretch [--list-head-h:0px]">
		<div
			class="flex min-w-0 flex-1 scroll-pr-8 scroll-pl-2 items-center gap-1 overflow-x-auto motion-safe:scroll-smooth"
			data-testid="log-tabs"
			data-hidden-start={hiddenStart ? '' : undefined}
			data-hidden-end={hiddenEnd ? '' : undefined}
			{@attach watch}
		>
			{#each logPanel.sessions as session (session.key)}
				{const active = $derived(session.key === logPanel.activeKey)}
				<div
					data-log-tab
					data-active={active}
					class="group flex h-(--control-inline-h) shrink-0 items-center gap-1 rounded-full pr-1 pl-3 {active
						? 'bg-surface-container-high text-text'
						: 'text-text-muted hover-layer'}"
				>
					<button
						type="button"
						class="focus-ring flex items-center gap-2 rounded-full"
						aria-current={active ? 'true' : undefined}
						onclick={() => logPanel.focus(session.key)}
					>
						<StreamState status={session.status} />
						<span class="type-data-sm {active ? 'font-semibold' : ''}">{session.pod}</span>
						<span class="type-data-sm text-text-muted">{session.container ?? ''}</span>
					</button>
					<button
						type="button"
						class="focus-ring hover-layer flex h-6 w-6 items-center justify-center rounded-full text-text-muted opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
						aria-label={`Close ${session.pod} logs`}
						onclick={() => void logPanel.closeSession(session.key)}
					>
						<X class="h-3.5 w-3.5" aria-hidden="true" />
					</button>
				</div>
			{/each}
		</div>
		<div
			class="list-fade-start inset-y-0 left-0"
			data-testid="log-tabs-fade-start"
			data-shown={hiddenStart}
			aria-hidden="true"
		></div>
		<div
			class="list-fade-end inset-y-0 right-0"
			data-testid="log-tabs-fade-end"
			data-shown={hiddenEnd}
			aria-hidden="true"
		></div>
	</div>
	<button
		type="button"
		class={TOOLBAR_ICON}
		aria-label={logPanel.collapsed ? 'Expand log panel' : 'Collapse log panel'}
		onclick={() => logPanel.toggleCollapsed()}
	>
		{#if logPanel.collapsed}<ChevronUp class="h-4 w-4" aria-hidden="true" />{:else}<ChevronDown
				class="h-4 w-4"
				aria-hidden="true"
			/>{/if}
	</button>
	<button
		type="button"
		class={TOOLBAR_ICON}
		aria-label="Close active session"
		onclick={() => logPanel.active && void logPanel.closeSession(logPanel.active.key)}
	>
		<X class="h-4 w-4" aria-hidden="true" />
	</button>
</div>
