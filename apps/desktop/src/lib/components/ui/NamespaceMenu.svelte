<script lang="ts" module>
	/** What the menu was opened on, for as long as it is open. */
	export interface MenuVisit {
		cluster: string | null;
		/** The namespaces selected then: listed first. */
		opened: readonly string[];
		/** The cluster does not let this user list its namespaces: the menu takes typed names. */
		typed: boolean;
	}
</script>

<script lang="ts">
	import { Popover } from 'bits-ui';
	import Plus from '@lucide/svelte/icons/plus';
	import Search from '@lucide/svelte/icons/search';
	import X from '@lucide/svelte/icons/x';
	import StatusGlyph from './StatusGlyph.svelte';
	import {
		allChecked,
		keyWords,
		limitText,
		MANY_NAMESPACES,
		manyText,
		menuRows,
		selectedAloud,
		selectedWords,
		separated,
		sortedNames,
		withNames,
		type NamespaceRow
	} from '#lib/namespace-menu.ts';
	import { leftOutText } from '#lib/namespace-memory.ts';
	import { fits, joined, type NamespaceSelection } from '#lib/namespace-scope.ts';
	import { matchNamespaces, NAMESPACE_NAME_RULE, offeredNamespaces } from '#lib/namespaces.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
	import { namespaceAccess } from '#lib/stores/namespace-access.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import { FIELD, MENU_CONTENT, MENU_ITEM } from '#lib/ui-classes.ts';

	// The namespace menu (#704): a field that filters, over a list where several
	// namespaces can be checked. Without the namespace list (#764) the field also
	// adds the names typed in it. A combobox: the focus stays in the field, the
	// keys move the highlighted row. It changes nothing by itself: `onCheck` tells
	// what is checked and `onPick` a row asked for alone, which closes it.
	let {
		visit,
		pending,
		onCheck,
		onPick
	}: {
		visit: MenuVisit;
		pending: NamespaceSelection;
		onCheck: (namespaces: NamespaceSelection) => void;
		onPick: (namespaces: NamespaceSelection) => void;
	} = $props();

	const uid = $props.id();
	const id = (part: string) => `${uid}-${part}`;

	let field = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLElement | null>(null);
	let text = $state('');
	/** The key of the highlighted row, not its place: rows come and go while the menu is open. */
	let active = $state('');
	/**
	 * Whether the list scrolls to the highlighted row: not to one the pointer is
	 * on, which would move it from under the pointer. Not state: read when `active` changes.
	 */
	let follow = true;
	/** Checked in this visit: kept in the list if they leave the cluster, or if only typed. */
	let ticked = $state.raw<readonly string[]>([]);
	/** How many namespaces a change that was not made would have selected; null when the last one was. */
	let over = $state<number | null>(null);
	/** What the screen reader hears about: what the text finds, or what is checked. */
	let said = $state<'nothing' | 'filter' | 'checked'>('nothing');

	const cluster = $derived(visit.cluster ?? '');
	const own = $derived(clusters.contextNamespace(cluster));
	const allRefused = $derived(namespaceAccess.allRefused(cluster));

	// The last list that could be read: one refused while the menu is open empties
	// the store's, and the rows would go from under the user.
	let listed = $state.raw<readonly string[]>([]);
	$effect.pre(() => {
		if (!resources.namespacesForbidden) listed = resources.namespaces.map((ns) => ns.name);
	});
	const onCluster = $derived(new Set(listed));
	/** Known to be gone: there is a list, and it is not in it. */
	const gone = (name: string) => !visit.typed && listed.length > 0 && !onCluster.has(name);

	/**
	 * Remembered for this cluster and left out when it opened (#704 §5.6): said for
	 * the rest of the session, but not of one that is back or checked again.
	 */
	const leftOut = $derived(namespaceAccess.leftOutOn(cluster).filter((name) => !onCluster.has(name) && !pending?.includes(name)));

	const names = $derived(
		visit.typed
			? offeredNamespaces({ context: own, selected: [...visit.opened, ...ticked, ...(pending ?? [])], typed: namespaceAccess.typedOn(cluster) })
			: sortedNames(listed, visit.opened, ticked, pending ?? [])
	);
	const match = $derived(matchNamespaces(names, text));
	const filtering = $derived(match.text !== '');
	const invalid = $derived(visit.typed && match.invalid);
	const rows = $derived(
		menuRows({ shown: match.shown, opened: visit.opened, filtering, add: visit.typed ? match.add : null })
	);
	const at = $derived(rows.findIndex((row) => row.key === active));
	const counts = $derived(resources.podCountsByNamespace);
	const checked = $derived(new Set(pending ?? []));
	/** The font is monospaced: the longest name is the one with the most characters. */
	const longest = $derived(names.reduce((most, name) => Math.max(most, name.length), 0));

	const found = $derived(match.shown.length === 1 ? '1 namespace matches' : `${match.shown.length} namespaces match`);
	const noMatch = $derived(`No namespace matches "${match.text}"`);
	const aloud = $derived.by(() => {
		if (over !== null) return limitText(over, filtering, allRefused);
		if (said === 'checked') return selectedAloud(pending);
		if (said === 'nothing' || !filtering) return '';
		if (invalid) return NAMESPACE_NAME_RULE;
		if (visit.typed && match.add !== null) return `Add ${match.add}. ${found}`;
		return match.shown.length === 0 ? noMatch : found;
	});

	function isOn(row: NamespaceRow): boolean {
		if (row.kind === 'all') return pending === null;
		if (row.kind === 'shown') return allChecked(pending, row.names);
		return row.kind === 'namespace' && checked.has(row.name);
	}

	// The highlighted row went away: the one now in its place takes the highlight.
	let lastAt = 0;
	$effect.pre(() => {
		if (at !== -1) lastAt = at;
		else if (rows.length > 0) highlight(lastAt);
	});

	function highlight(i: number) {
		follow = true;
		active = rows[Math.max(0, Math.min(i, rows.length - 1))]?.key ?? '';
	}

	/** The highlight by the pointer, or by a scroll: on a row that is in view. */
	function point(key: string) {
		follow = false;
		active = key;
	}

	/** The highlight starts on the row that is the text, else on the first checked one, else at the top. */
	function start() {
		const typed = match.text.toLowerCase();
		highlight(rows.findIndex((row) => (typed === '' ? isOn(row) : row.kind === 'namespace' && row.name === typed)));
	}

	const rowOf = (key: string) => list?.querySelector<HTMLElement>(`#${CSS.escape(id(`row-${key}`))}`) ?? null;

	function showActive() {
		if (at === -1) return;
		wheeled = false;
		rowOf(active)?.scrollIntoView?.({ block: 'nearest' });
	}

	// The highlighted row is in view when a key put it there, and when rows that
	// come or go above it move it.
	let was = '';
	$effect(() => {
		const moved = active === was;
		was = active;
		if (at !== -1 && (follow || moved)) showActive();
	});

	// And again when the list changes height: on opening it can be at its full
	// height, with nothing to scroll, until the menu is placed and limited (#799).
	$effect(() => {
		if (list === null) return;
		const resized = new ResizeObserver(showActive);
		resized.observe(list);
		return () => resized.disconnect();
	});

	// Where the pointer is, and whether the last pointermove moved it: when the
	// list scrolls under a pointer that is still, WebKit sends one to the row that
	// comes under it, and the highlight must stay where the keys put it.
	let pointer = { x: -1, y: -1 };
	let moved = false;
	function track({ clientX: x, clientY: y }: MouseEvent) {
		moved = x !== pointer.x || y !== pointer.y;
		pointer = { x, y };
	}

	/** The list is being scrolled by the wheel, not by a key. */
	let wheeled = false;

	/**
	 * Enter and Space act on the highlighted row: a scroll by hand must not leave
	 * it out of view. The wheel takes it to the row under the pointer; any other
	 * scroll (the scrollbar) to the nearest row in view. A scroll made for the
	 * highlighted row ends with it in view, and changes nothing here.
	 */
	function scrolled() {
		if (list === null) return;
		const under = wheeled ? document.elementFromPoint(pointer.x, pointer.y)?.closest('[role="option"]') : null;
		const area = list.getBoundingClientRect();
		const away = (key: string) => {
			const row = rowOf(key)?.getBoundingClientRect();
			// A scroll position is rounded: a pixel is not out of view.
			return row === undefined ? Infinity : row.top < area.top - 1 ? -1 : row.bottom > area.bottom + 1 ? 1 : 0;
		};
		const pointed = under && list.contains(under) ? rows.find((row) => rowOf(row.key) === under) : undefined;
		if (pointed) return point(pointed.key);
		const side = away(active);
		if (side === 0) return;
		const inView = rows.filter((row) => away(row.key) === 0);
		const nearest = side < 0 ? inView[0] : inView.at(-1);
		if (nearest) point(nearest.key);
	}

	/** Check or uncheck `of`; false, and why is said, if the set would be longer than the cluster can be asked for. */
	function check(of: readonly string[], on: boolean): boolean {
		const next = withNames(pending, of, on);
		if (!fits(next)) {
			over = next?.length ?? 0;
			return false;
		}
		over = null;
		said = 'checked';
		if (on) ticked = [...new Set([...ticked, ...of])];
		onCheck(next);
		return true;
	}

	/** Space, or a click on the box: the row's own change, and the menu stays. */
	function toggle(row: NamespaceRow) {
		if (row.kind === 'all') {
			// Exclusive: it is left by checking a namespace, not by unchecking it.
			over = null;
			said = 'checked';
			if (pending !== null) onCheck(null);
		} else if (row.kind === 'shown') {
			check(row.names, !isOn(row));
		} else if (row.kind === 'namespace') {
			check([row.name], !isOn(row));
		} else if (check([row.name], true)) {
			// Listed from now on; the field is free for the next name.
			namespaceAccess.remember(cluster, row.name);
			text = '';
			active = `ns/${row.name}`;
		}
	}

	/** Enter, or a click on the name: only this one. A row that is an action (check the shown, add) is carried out. */
	function choose(row: NamespaceRow) {
		if (row.kind === 'all') onPick(null);
		else if (row.kind === 'namespace') onPick([row.name]);
		else toggle(row);
	}

	function clear() {
		text = '';
		over = null;
		said = 'nothing';
		start();
	}

	const PAGE = 5;
	/** The last key was an input method's: its Esc is not the menu's either. */
	let composing = false;
	function keydown(e: KeyboardEvent) {
		// An input method's keys are its own. In WebKit the Enter that commits its
		// text comes after the composition has ended, told only by its code.
		composing = e.isComposing || e.keyCode === 229;
		if (composing) return;
		wheeled = false;
		// A namespace name never has a space: none is typed, with any other key held too.
		if (e.code === 'Space' || e.key === ' ') e.preventDefault();
		if (e.metaKey || e.ctrlKey) return;
		// Tab closes and goes on from the chip, in either direction: the menu is
		// drawn at the end of the page, where the next control would be none.
		// With Option too: on macOS that is the Tab that stops at buttons.
		if (e.key === 'Tab') {
			document.querySelector<HTMLElement>('[data-namespace-chip]')?.focus();
			app.namespaceMenuOpen = false;
			return;
		}
		if (e.shiftKey || e.altKey) return;
		// A key held down acts once: the Enter that opened the menu must not choose in it.
		const once = (act: (row: NamespaceRow) => void) => () => {
			if (!e.repeat && at !== -1) act(rows[at]);
		};
		const to: Record<string, () => void> = {
			ArrowDown: () => highlight(at + 1),
			ArrowUp: () => highlight(at - 1),
			PageDown: () => highlight(at + PAGE),
			PageUp: () => highlight(at - PAGE),
			Home: () => highlight(0),
			End: () => highlight(rows.length - 1),
			Enter: once(choose),
			' ': once(toggle)
		};
		const act = to[e.key];
		if (!act) return;
		e.preventDefault();
		act();
	}

	/** What the field is described by: the lines above the list, read as the menu opens, then the keys. */
	const about = $derived(
		[visit.typed ? id('note') : '', leftOut.length > 0 ? id('left-out') : '', id('keys')].filter((part) => part !== '').join(' ')
	);
	const highlighted = $derived(at === -1 ? undefined : id(`row-${active}`));
	// Texts take the menu's width instead of giving it theirs.
	const WIDE = 'w-0 min-w-full shrink-0';
	const NOTE = `type-body-sm flex items-baseline gap-2 px-3 py-1 text-text-muted ${WIDE}`;
</script>

{#snippet line(note: string, noteId: string | undefined = undefined)}
	<p id={noteId} class={NOTE}>
		<StatusGlyph state="warn" class="text-warning" />
		<span class="min-w-0 break-words">{note}</span>
	</p>
{/snippet}

{#snippet pods(count: number | null | undefined)}
	{#if count != null}
		<span class="type-data-sm shrink-0 text-text-subtle">{count}<span class="sr-only">{count === 1 ? ' pod' : ' pods'}</span></span>
	{/if}
{/snippet}

<svelte:window onpointermovecapture={track} />

<Popover.Portal>
	<!-- As wide as its longest name, from 18 rem up, whatever the filter shows; as tall as the window leaves it. -->
	<Popover.Content
		align="start"
		sideOffset={6}
		collisionPadding={8}
		trapFocus={false}
		aria-label="Namespace"
		data-namespace-menu
		class="{MENU_CONTENT} flex max-h-(--bits-popover-content-available-height) w-max max-w-[min(40rem,90vw)] min-w-72 flex-col gap-1.5"
		onmousedown={(e) => {
			// The focus stays in the field, wherever else in the menu the press is.
			if (e.target !== field) e.preventDefault();
		}}
		onOpenAutoFocus={(e) => {
			e.preventDefault();
			ticked = [];
			clear();
			field?.focus();
		}}
		onCloseAutoFocus={(e) => {
			// Back to the chip, unless the focus has already gone on (Tab, a click elsewhere, the palette).
			const now = document.activeElement;
			if (now !== null && now !== document.body && !now.closest('[data-popover-content]')) e.preventDefault();
		}}
		onEscapeKeydown={(e) => {
			// Esc clears the field first, then closes.
			if (text === '' && !composing) return;
			e.preventDefault();
			if (!composing) clear();
		}}
	>
		<div class="type-data h-0 shrink-0" style:width="calc({longest}ch + 8rem)" aria-hidden="true"></div>
		<div class="relative {WIDE}">
			<Search class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-text-subtle" aria-hidden="true" />
			<input
				bind:this={field}
				type="text"
				role="combobox"
				class="{FIELD} pr-9 pl-9"
				placeholder={visit.typed ? 'Type a namespace' : 'Filter namespaces'}
				aria-label={visit.typed ? 'Type a namespace' : 'Filter namespaces'}
				aria-expanded="true"
				aria-controls={id('list')}
				aria-autocomplete="list"
				aria-activedescendant={highlighted}
				aria-invalid={invalid ? 'true' : undefined}
				aria-describedby={invalid ? id('rule') : about}
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				bind:value={text}
				oninput={() => {
					over = null;
					said = 'filter';
					start();
				}}
				onkeydown={keydown}
			/>
			{#if text !== ''}
				<!-- For the pointer; from the keyboard it is Esc. -->
				<button
					type="button"
					tabindex="-1"
					aria-label="Clear filter"
					class="hover-layer absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-text-muted"
					onclick={clear}
				>
					<X class="h-3.5 w-3.5" aria-hidden="true" />
				</button>
			{/if}
		</div>
		{#if visit.typed}
			{@render line(`You are not allowed to list namespaces on ${cluster}. Type the ones you can use.`, id('note'))}
		{/if}
		{#if leftOut.length > 0}
			<!-- Of many, the line says three: the tooltip has every name, and so does what a
			     screen reader hears with the field. Not names to open, as in NotShownLine:
			     Tab leaves the menu, so no key would reach the button. -->
			<div class="relative {WIDE}" title={joined(leftOut, 'and')} data-left-out>
				<div aria-hidden="true" data-seen>{@render line(leftOutText(leftOut))}</div>
				<p id={id('left-out')} class="sr-only">{leftOutText(leftOut, undefined, true)}</p>
			</div>
		{/if}
		{#if invalid}
			<p id={id('rule')} class="type-body-sm px-3 py-1 text-text {WIDE}">{NAMESPACE_NAME_RULE}</p>
		{:else if rows.length === 0}
			<p class="type-body-sm px-3 py-1 break-words text-text-muted {WIDE}">{noMatch}</p>
		{/if}
		<!-- svelte-ignore a11y_interactive_supports_focus -->
		<div
			bind:this={list}
			id={id('list')}
			role="listbox"
			aria-multiselectable="true"
			aria-label="Namespaces on {cluster}"
			onscroll={scrolled}
			onwheel={(e) => {
				track(e);
				wheeled = true;
			}}
			class="min-h-9 w-0 min-w-full overflow-y-auto overscroll-contain {rows.length === 0 ? 'hidden' : ''}"
		>
			{#each rows as row, i (row.key)}
				{const on = $derived(isOn(row))}
				{#if separated(row, rows[i - 1])}
					<!-- A border: forced colours drop a background. -->
					<div class="mx-3 my-1.5 border-t border-outline" role="presentation"></div>
				{/if}
				<!-- The keys are the field's: it is where the focus is. -->
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<!-- svelte-ignore a11y_interactive_supports_focus -->
				<div
					id={id(`row-${row.key}`)}
					role="option"
					aria-selected={on}
					aria-describedby={row.kind === 'all' ? id('all') : undefined}
					class="{MENU_ITEM} relative min-h-9"
					data-highlighted={row.key === active ? '' : undefined}
					onpointermove={() => moved && point(row.key)}
					onclick={(e) => {
						point(row.key);
						if ((e.target as Element).closest('[data-box]')) toggle(row);
						else choose(row);
					}}
				>
					<!-- The box and the room around it, 36 px from the row's edges, are one target. -->
					<span
						class="-my-2 -mr-2 -ml-3 flex h-9 w-9 shrink-0 items-center justify-center self-center"
						data-box={row.kind === 'all' ? undefined : ''}
						aria-hidden="true"
					>
						{#if row.kind === 'add'}
							<Plus class="h-4 w-4" />
						{:else}
							<span class="{row.kind === 'all' ? 'round-mark' : 'checkbox'} h-4 w-4" data-checked={on ? '' : undefined}></span>
						{/if}
					</span>
					{#if row.kind === 'all'}
						<span class="flex-1 {on ? 'font-semibold text-text' : ''}">All namespaces</span>
						{#if allRefused}
							<span class="type-body-sm shrink-0 text-text-subtle">not allowed</span>
						{:else}
							{@render pods(resources.allPodCount)}
						{/if}
					{:else if row.kind === 'shown'}
						<span class="min-w-0 flex-1 truncate">{on ? 'Uncheck' : 'Check'} the {row.names.length} shown</span>
					{:else if row.kind === 'add'}
						<span class="min-w-0 flex-1 truncate" title={row.name}>Add <span class="type-data">{row.name}</span></span>
					{:else}
						<span class="type-data min-w-0 flex-1 truncate {on ? 'font-semibold text-text' : ''}" title={row.name}>{row.name}</span>
						{#if visit.typed && row.name === own}
							<span class="type-body-sm shrink-0 text-text-subtle">kubeconfig</span>
						{/if}
						{#if gone(row.name)}
							<span class="type-body-sm flex shrink-0 items-baseline gap-1.5 text-text-subtle">
								<StatusGlyph state="warn" class="text-warning" />not on this cluster
							</span>
						{:else}
							{@render pods(counts[row.name])}
						{/if}
					{/if}
				</div>
			{/each}
		</div>
		{#if over !== null}
			{@render line(limitText(over, filtering, allRefused))}
		{:else if checked.size >= MANY_NAMESPACES}
			{@render line(manyText(checked.size, allRefused))}
		{/if}
		<!-- Of the highlighted row, so not the field's description: that would be read again on each row. -->
		<p class="type-micro truncate px-3 pt-0.5 pb-1 text-text-subtle {WIDE}" data-namespace-keys>
			{[selectedWords(pending), ...keyWords(rows[at], at !== -1 && isOn(rows[at]))].join(' · ')}
		</p>
		<span id={id('keys')} class="hidden">Enter shows only the highlighted namespace, Space adds or removes it.</span>
		<span id={id('all')} class="hidden">Clears the others</span>
		<div class="sr-only" role="status">{aloud}</div>
	</Popover.Content>
</Popover.Portal>
