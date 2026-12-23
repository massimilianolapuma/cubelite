<script lang="ts">
	import { Popover } from 'bits-ui';
	import Check from '@lucide/svelte/icons/check';
	import Plus from '@lucide/svelte/icons/plus';
	import StatusGlyph from './StatusGlyph.svelte';
	import { matchNamespaces, NAMESPACE_NAME_RULE, offeredNamespaces } from '#lib/namespaces.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
	import { namespaceAccess } from '#lib/stores/namespace-access.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import { FIELD, MENU_CONTENT, MENU_ITEM } from '#lib/ui-classes.ts';

	// The namespace menu of a user who may not list the namespaces (#764): a
	// field to type one in, over the ones known without the list. A combobox: the
	// focus stays in the field, the arrows move the highlighted row.
	let { onSelect }: { onSelect: (namespace: string | null) => void } = $props();

	type Row = { kind: 'all' } | { kind: 'add' | 'namespace'; name: string };

	const uid = $props.id();
	const listId = `${uid}-list`;
	const noteId = `${uid}-note`;
	const ruleId = `${uid}-rule`;
	const rowId = (i: number) => `${uid}-row-${i}`;

	let field = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLElement | null>(null);
	let text = $state('');
	let active = $state(0);

	const cluster = $derived(app.activeCluster ?? '');
	const own = $derived(clusters.contextNamespace(cluster));
	const names = $derived(
		offeredNamespaces({ context: own, selected: app.namespaces, typed: namespaceAccess.typedOn(cluster) })
	);
	const match = $derived(matchNamespaces(names, text));
	const rows = $derived<Row[]>([
		...(match.text === '' ? [{ kind: 'all' } as const] : []),
		// What is typed comes first: Enter on "team" is "team", not the "team-a" it finds.
		...(match.add === null ? [] : [{ kind: 'add', name: match.add } as const]),
		...match.shown.map((name) => ({ kind: 'namespace', name }) as const)
	]);
	const counts = $derived(resources.podCountsByNamespace);
	const found = $derived(match.shown.length === 1 ? '1 namespace matches' : `${match.shown.length} namespaces match`);
	const said = $derived(
		match.text === ''
			? ''
			: match.invalid
				? NAMESPACE_NAME_RULE
				: match.add === null
					? found
					: `Add ${match.add}. ${found}`
	);

	const isCurrent = (row: Row) =>
		row.kind === 'all' ? app.namespaces === null : row.kind === 'namespace' && (app.namespaces?.includes(row.name) ?? false);

	/** The highlight starts on the row that is the text, else on the current namespace, else at the top. */
	function start() {
		const typed = match.text.toLowerCase();
		const at = rows.findIndex((row) => (typed === '' ? isCurrent(row) : row.kind === 'namespace' && row.name === typed));
		highlight(Math.max(0, at));
	}

	function highlight(i: number) {
		active = Math.max(0, Math.min(i, rows.length - 1));
	}

	function showActive() {
		list?.querySelector(`#${CSS.escape(rowId(active))}`)?.scrollIntoView?.({ block: 'nearest' });
	}

	// The highlighted row is in view. Not for the pointer: it is on it already.
	$effect(showActive);

	// And again when the list changes height: on opening it can be at its full
	// height, with nothing to scroll, until the menu is placed and limited (#799).
	$effect(() => {
		if (list === null) return;
		const resized = new ResizeObserver(showActive);
		resized.observe(list);
		return () => resized.disconnect();
	});

	function close() {
		app.namespaceMenuOpen = false;
	}

	function choose(row: Row | undefined) {
		if (row === undefined) return;
		if (row.kind === 'add') namespaceAccess.remember(cluster, row.name);
		close();
		onSelect(row.kind === 'all' ? null : row.name);
	}

	const PAGE = 5;
	function keydown(e: KeyboardEvent) {
		if (e.isComposing || e.metaKey || e.ctrlKey) return;
		// Tab closes and goes on from the chip, in either direction: the menu is
		// drawn at the end of the page, where the next control would be none.
		// With Option too: on macOS that is the Tab that stops at buttons.
		if (e.key === 'Tab') {
			document.querySelector<HTMLElement>('[data-namespace-chip]')?.focus();
			close();
			return;
		}
		if (e.shiftKey || e.altKey) return;
		const to: Record<string, () => void> = {
			ArrowDown: () => highlight(active + 1),
			ArrowUp: () => highlight(active - 1),
			PageDown: () => highlight(active + PAGE),
			PageUp: () => highlight(active - PAGE),
			Home: () => highlight(0),
			End: () => highlight(rows.length - 1),
			Enter: () => choose(rows[active]),
			// A namespace name never has a space.
			' ': () => choose(rows[active])
		};
		const act = to[e.key];
		if (!act) return;
		e.preventDefault();
		act();
	}

</script>

<Popover.Portal>
	<Popover.Content
		align="start"
		sideOffset={6}
		trapFocus={false}
		aria-label="Namespace"
		data-namespace-menu
		class="{MENU_CONTENT} flex max-h-[min(28rem,var(--bits-popover-content-available-height))] w-80 max-w-[90vw] flex-col gap-1.5"
		onmousedown={(e) => {
			// The focus stays in the field, wherever else in the menu the press is.
			if (e.target !== field) e.preventDefault();
		}}
		onOpenAutoFocus={(e) => {
			e.preventDefault();
			text = '';
			start();
			field?.focus();
		}}
		onCloseAutoFocus={(e) => {
			// Back to the chip, unless the focus has already gone on (Tab, a click elsewhere, the palette).
			const at = document.activeElement;
			if (at !== null && at !== document.body && !at.closest('[data-popover-content]')) e.preventDefault();
		}}
		onEscapeKeydown={(e) => {
			// Esc clears the field first, then closes.
			if (text === '') return;
			e.preventDefault();
			text = '';
			start();
		}}
	>
		<input
			bind:this={field}
			type="text"
			role="combobox"
			class="{FIELD} shrink-0"
			placeholder="Type a namespace"
			aria-label="Type a namespace"
			aria-expanded="true"
			aria-controls={listId}
			aria-autocomplete="list"
			aria-activedescendant={rows.length > 0 ? rowId(active) : undefined}
			aria-invalid={match.invalid ? 'true' : undefined}
			aria-describedby={match.invalid ? ruleId : noteId}
			autocomplete="off"
			autocapitalize="off"
			spellcheck="false"
			bind:value={text}
			oninput={start}
			onkeydown={keydown}
		/>
		<p id={noteId} class="type-body-sm flex shrink-0 items-baseline gap-2 px-3 py-1 text-text-muted">
			<StatusGlyph state="warn" class="text-warning" />
			<span class="min-w-0 break-words">You are not allowed to list namespaces on {cluster}. Type one you can use.</span>
		</p>
		{#if match.invalid}
			<p id={ruleId} class="type-body-sm shrink-0 px-3 py-1 text-text">{NAMESPACE_NAME_RULE}</p>
		{/if}
		<!-- svelte-ignore a11y_interactive_supports_focus -->
		<div
			bind:this={list}
			id={listId}
			role="listbox"
			aria-label="Namespaces on {cluster}"
			class="min-h-9 overflow-y-auto overscroll-contain {rows.length === 0 ? 'hidden' : ''}"
		>
			{#each rows as row, i (row.kind === 'all' ? '*' : `${row.kind}/${row.name}`)}
				<!-- The keys are the field's: it is where the focus is. -->
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<!-- svelte-ignore a11y_interactive_supports_focus -->
				<div
					id={rowId(i)}
					role="option"
					aria-selected={isCurrent(row)}
					class={MENU_ITEM}
					data-highlighted={i === active ? '' : undefined}
					onpointermove={() => highlight(i)}
					onclick={() => choose(row)}
				>
					{#if row.kind === 'all'}
						<span class="flex-1 {isCurrent(row) ? 'font-semibold text-text' : ''}">all namespaces</span>
						{#if namespaceAccess.allRefused(cluster)}
							<span class="type-body-sm shrink-0 text-text-subtle">not allowed</span>
						{/if}
					{:else if row.kind === 'add'}
						<Plus class="h-4 w-4 shrink-0" aria-hidden="true" />
						<span class="min-w-0 flex-1 truncate" title={row.name}>Add <span class="type-data">{row.name}</span></span>
					{:else}
						<span class="type-data min-w-0 flex-1 truncate {isCurrent(row) ? 'font-semibold text-text' : ''}" title={row.name}
							>{row.name}</span
						>
						{#if row.name === own}
							<span class="type-body-sm shrink-0 text-text-subtle">kubeconfig</span>
						{/if}
						{#if counts[row.name] !== undefined}
							<span class="type-data-sm shrink-0 text-text-subtle">{counts[row.name]}</span>
						{/if}
					{/if}
					{#if row.kind !== 'add'}
						<Check class="h-4 w-4 shrink-0 text-primary {isCurrent(row) ? '' : 'invisible'}" aria-hidden="true" />
					{/if}
				</div>
			{/each}
		</div>
		<div class="sr-only" role="status">{said}</div>
	</Popover.Content>
</Popover.Portal>
