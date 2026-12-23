<script lang="ts">
	import { DropdownMenu, Popover } from 'bits-ui';
	import { tick, untrack } from 'svelte';
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import NamespaceTypedMenu from './NamespaceTypedMenu.svelte';
	import { ALL_NAMESPACES_KEY, describe, type NamespaceSelection } from '#lib/namespace-scope.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { namespaceAccess } from '#lib/stores/namespace-access.svelte.ts';
	import { resources } from '#lib/stores/resources.svelte.ts';
	import { MENU_CONTENT, MENU_ITEM } from '#lib/ui-classes.ts';

	const podCounts = $derived(resources.podCountsByNamespace);
	const allRefused = $derived(app.activeCluster !== null && namespaceAccess.allRefused(app.activeCluster));

	// Without the namespace list (#764) the menu has a field to type one in: a
	// popover, as a menu takes the letters and the arrows for itself. Not
	// changed under the user: a menu that is open stays the one it is.
	let typed = $state(false);
	$effect.pre(() => {
		const next = resources.namespacesForbidden;
		if (app.namespaceMenuOpen || next === untrack(() => typed)) return;
		// The other menu has a chip of its own: the focus on this one, or in the
		// menu it is closing, goes to the new one instead of being lost.
		const focused = document.activeElement?.closest('[data-namespace-chip], [data-namespace-menu]');
		typed = next;
		if (focused) void tick().then(() => document.querySelector<HTMLElement>('[data-namespace-chip]')?.focus());
	});

	// What the menu lists is the cluster's it was opened on: a switch closes it.
	let openedOn: string | null = null;
	$effect.pre(() => {
		const cluster = app.activeCluster;
		if (!app.namespaceMenuOpen) openedOn = cluster;
		else if (app.connecting !== null || cluster !== openedOn) app.namespaceMenuOpen = false;
	});

	async function select(namespaces: NamespaceSelection) {
		if (!app.selectNamespaces(namespaces)) return;
		resources.dismissFallbackToast();
		await resources.load();
		await resources.startWatching();
	}

	// The value wins (#683): the "Namespace" label gives way (still read out,
	// sr-only) before the value is cut. Whether the value fits depends on its
	// length, which no width query can see, so it is measured: label shown first,
	// dropped if the value is then cut. The top bar calls this whenever the room
	// changes, before it fits the cluster chip, which takes what this one leaves.
	let valueEl = $state<HTMLElement | null>(null);

	export function fit() {
		const value = valueEl;
		const trigger = value?.parentElement;
		if (!value || !trigger) return;
		trigger.removeAttribute('data-drop-label');
		trigger.toggleAttribute('data-drop-label', value.clientWidth + 1 < value.scrollWidth);
	}
	// The other kind of menu has a trigger of its own, not measured yet.
	$effect(() => {
		void typed;
		fit();
	});

	const TRIGGER =
		'group/ns focus-ring forced-edge flex h-(--chip-h) max-w-[26%] min-w-0 shrink-0 @max-[44rem]:max-w-[34%] items-center gap-2 rounded-full bg-surface-container-high px-4 hover:brightness-110';
</script>

{#snippet chip()}
	<span class="type-body-sm shrink-0 text-text-subtle @max-[44rem]:sr-only group-data-[drop-label]/ns:sr-only"
		>Namespace</span
	>
	<span bind:this={valueEl} class="type-data truncate text-text">{describe(app.namespaces).short}</span>
	<ChevronDown class="h-3.5 w-3.5 shrink-0 text-text-subtle" aria-hidden="true" />
{/snippet}

{#if typed}
	<Popover.Root bind:open={app.namespaceMenuOpen}>
		<Popover.Trigger class={TRIGGER} data-namespace-chip>
			{@render chip()}
		</Popover.Trigger>
		<NamespaceTypedMenu onSelect={(ns) => void select(ns === null ? null : [ns])} />
	</Popover.Root>
{:else}
	<DropdownMenu.Root bind:open={app.namespaceMenuOpen}>
		<DropdownMenu.Trigger class={TRIGGER} data-namespace-chip>
			{@render chip()}
		</DropdownMenu.Trigger>
		<DropdownMenu.Portal>
			<!-- A radio group, like the profile menu: the current namespace is checked and
			     carries a check mark; the highlight is only where the pointer or keyboard is. -->
			<DropdownMenu.Content
				align="start"
				sideOffset={6}
				class="{MENU_CONTENT} max-h-80 min-w-60 overflow-y-auto"
				data-namespace-menu
			>
				<!-- A row's value is the key of the selection it makes. -->
				<DropdownMenu.RadioGroup
					value={app.namespaceKey}
					onValueChange={(value) => void select(value === ALL_NAMESPACES_KEY ? null : [value])}
				>
					<DropdownMenu.RadioItem value={ALL_NAMESPACES_KEY} class={MENU_ITEM}>
						{#snippet children({ checked })}
							<span class="flex-1 {checked ? 'font-semibold text-text' : ''}">all namespaces</span>
							{#if allRefused}
								<span class="type-body-sm text-text-subtle">not allowed</span>
							{:else if checked && !resources.listUncounted('pods')}
								<span class="type-data-sm text-text-subtle">{resources.pods.length}</span>
							{/if}
							<Check class="h-4 w-4 shrink-0 text-primary {checked ? '' : 'invisible'}" aria-hidden="true" />
						{/snippet}
					</DropdownMenu.RadioItem>
					{#each resources.namespaces as ns (ns.name)}
						<DropdownMenu.RadioItem value={ns.name} class={MENU_ITEM}>
							{#snippet children({ checked })}
								<span class="type-data min-w-0 flex-1 truncate {checked ? 'font-semibold text-text' : ''}">{ns.name}</span>
								{#if podCounts[ns.name] !== undefined}
									<span class="type-data-sm text-text-subtle">{podCounts[ns.name]}</span>
								{/if}
								<Check class="h-4 w-4 shrink-0 text-primary {checked ? '' : 'invisible'}" aria-hidden="true" />
							{/snippet}
						</DropdownMenu.RadioItem>
					{/each}
				</DropdownMenu.RadioGroup>
			</DropdownMenu.Content>
		</DropdownMenu.Portal>
	</DropdownMenu.Root>
{/if}
