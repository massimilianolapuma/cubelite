<script lang="ts">
	import { Popover } from 'bits-ui';
	import { untrack } from 'svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import NamespaceMenu, { type MenuVisit } from './NamespaceMenu.svelte';
	import { tooltip } from '#lib/namespace-menu.ts';
	import { describe, normalize, selectionKey, type NamespaceSelection } from '#lib/namespace-scope.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { contextKey } from '#lib/stores/cluster-ref.ts';
	import { namespaceAccess } from '#lib/stores/namespace-access.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';

	// The namespace chip and its menu (#704). What is checked in the menu is
	// pending while it is open, shown by the chip, and applies once, when the menu
	// closes, whatever closes it: every way to close it ends in
	// `app.namespaceMenuOpen`, and the effect below is the only one that applies.

	/** What the menu was opened on: its cluster, its order and its kind do not change under the user. */
	let visit = $state.raw<MenuVisit>({ cluster: null, opened: [], typed: false });
	/**
	 * The user's change in this visit. `picked`: a row alone was asked for
	 * (Enter, or a click on its name), which is a choice also when it is what is
	 * shown already; ticks that end where they began are not. `ticked`: the
	 * names the user checked themselves.
	 */
	interface Change {
		namespaces: NamespaceSelection;
		picked: boolean;
		ticked: readonly string[];
	}
	let made = $state.raw<Change | null>(null);
	/**
	 * The same as it stands now; null when they made none. A remembered namespace
	 * found gone while the menu is open (§5.6) leaves it as it left what is shown,
	 * unless the user ticked it. With nothing else in it, there is no change left:
	 * not all namespaces, which nobody asked for.
	 */
	const change = $derived.by<Change | null>(() => {
		if (made === null || made.namespaces === null) return made;
		const { namespaces, ticked } = made;
		const left = namespaceAccess.leftOutOn(visit.cluster ?? '');
		const gone = visit.opened.filter((name) => left.includes(name) && !app.namespaces?.includes(name) && !ticked.includes(name));
		if (gone.length === 0) return made;
		const kept = normalize(namespaces.filter((name) => !gone.includes(name)));
		return kept === null ? null : { ...made, namespaces: kept };
	});
	const pending = $derived(change === null ? app.namespaces : change.namespaces);

	function check(namespaces: NamespaceSelection) {
		const added = (namespaces ?? []).filter((name) => !pending?.includes(name));
		made = { namespaces, picked: false, ticked: [...(made?.ticked ?? []), ...added] };
	}

	let wasOpen = false;
	/** The cluster the menu was opened on, as a key: a reload can make its context another server. */
	let openedOn: string | null = null;
	$effect.pre(() => {
		const open = app.namespaceMenuOpen;
		const cluster = app.activeCluster;
		const on = contextKey(cluster);
		const switching = app.connecting !== null;
		const covered = app.preferencesOpen || app.onboardingOpen;
		untrack(() => {
			if (open && !wasOpen) {
				visit = { cluster, opened: app.namespaces ?? [], typed: resources.namespacesForbidden };
				openedOn = on;
				made = null;
			}
			// What was changed belongs to the cluster the menu was opened on: a
			// switch, started or done, closes the menu and drops it; so does a
			// kubeconfig reload that makes the context another server.
			const left = switching || on !== openedOn;
			if (left) made = null;
			// A dialog opened over it: the menu would be left open under it.
			if (open && (left || covered)) app.namespaceMenuOpen = false;
			if (!open && wasOpen) {
				const last = change;
				made = null;
				if (last !== null) void apply(last, visit.cluster);
			}
			wasOpen = open;
		});
	});

	/** Counts the loads started here: only the last one goes on to the watches. */
	let applied = 0;
	/** `on`: the cluster the menu was opened on, where the change is made and remembered. */
	async function apply({ namespaces, picked }: Change, on: string | null) {
		const same = selectionKey(namespaces) === app.namespaceKey;
		if (same && !picked) return;
		// A choice, also when it is what the app fell back to (#764).
		if (!app.selectNamespaces(namespaces, on)) return;
		resources.dismissNamespaceToasts();
		if (same) return;
		const turn = ++applied;
		const [cluster, key] = [app.activeCluster, app.namespaceKey];
		await resources.load();
		// Changed again meanwhile, also back to these, or a switch: the watches are its own.
		if (turn !== applied || app.connecting !== null || app.activeCluster !== cluster || app.namespaceKey !== key) return;
		await resources.startWatching();
	}

	const words = $derived(describe(pending));
	const several = $derived(words.count > 1);

	// The value wins (#683): the "Namespace" label gives way before the value is
	// cut; the count beside it never does. Whether the value fits depends on its
	// length, which no width query can see, so it is measured: label shown first,
	// dropped if the value is then cut. The top bar calls this whenever the room
	// or the chip changes, before it fits the cluster chip, which takes what this
	// one leaves.
	let valueEl = $state<HTMLElement | null>(null);

	export function fit() {
		const value = valueEl;
		const trigger = value?.closest('[data-namespace-chip]');
		if (!value || !trigger) return;
		trigger.removeAttribute('data-drop-label');
		trigger.toggleAttribute('data-drop-label', value.clientWidth + 1 < value.scrollWidth);
	}

	/** What the chip shows, as a key: the top bar fits its chips again when it changes. */
	export function shown(): string {
		return selectionKey(pending);
	}

	$effect(() => {
		void shown();
		fit();
	});
</script>

<Popover.Root bind:open={app.namespaceMenuOpen}>
	<Popover.Trigger>
		{#snippet child({ props })}
			<button
				{...props}
				aria-haspopup="listbox"
				aria-label="{several ? 'Namespaces' : 'Namespace'}: {words.long}"
				data-namespace-chip
				class="group/ns focus-ring forced-edge h-(--chip-h) max-w-[26%] min-w-0 shrink-0 rounded-full bg-surface-container-high hover:brightness-110 @max-[44rem]:max-w-[34%]"
				onkeydown={(e) => {
					if (e.key === 'ArrowDown' && !app.namespaceMenuOpen) {
						e.preventDefault();
						app.namespaceMenuOpen = true;
						return;
					}
					(props.onkeydown as ((e: KeyboardEvent) => void) | undefined)?.(e);
				}}
			>
				<!-- The tooltip is not the button's: it would be read out after the name, every name again. -->
				<span class="flex h-full min-w-0 items-center gap-2 px-4" title={tooltip(pending)}>
					<span class="type-body-sm shrink-0 text-text-subtle @max-[44rem]:sr-only group-data-[drop-label]/ns:sr-only"
						>{several ? 'Namespaces' : 'Namespace'}</span
					>
					<span bind:this={valueEl} class="type-data min-w-0 truncate text-text" data-namespace-value
						>{pending === null ? 'all' : pending[0]}</span
					>
					{#if several}
						<span class="type-data-sm shrink-0 text-text-muted" data-namespace-more>+{words.count - 1}</span>
					{/if}
					<ChevronDown class="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
				</span>
			</button>
		{/snippet}
	</Popover.Trigger>
	<NamespaceMenu
		{visit}
		{pending}
		onCheck={check}
		onPick={(namespaces) => {
			made = { namespaces, picked: true, ticked: namespaces ?? [] };
			app.namespaceMenuOpen = false;
		}}
	/>
</Popover.Root>
