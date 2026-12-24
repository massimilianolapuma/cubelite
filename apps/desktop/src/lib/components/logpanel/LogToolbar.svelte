<script lang="ts">
	import { untrack } from 'svelte';
	import { DropdownMenu } from 'bits-ui';
	import ArrowUpToLine from '@lucide/svelte/icons/arrow-up-to-line';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ListFilter from '@lucide/svelte/icons/list-filter';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import SquareArrowOutUpRight from '@lucide/svelte/icons/square-arrow-out-up-right';
	import { ecsNdjson, type LogViewMode } from '#lib/log-ecs.ts';
	import { elastic } from '#lib/stores/elastic.svelte.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { canOpenKibana, kibanaBase, toastErrors } from '#lib/integration-links.ts';
	import { openKibanaDiscover } from '#lib/tauri.ts';
	import SegmentedControl from '#lib/components/ui/SegmentedControl.svelte';
	import FollowChip from './FollowChip.svelte';
	import {
		MENU_CONTENT,
		MENU_ITEM,
		MENU_SCROLL,
		TOOLBAR_CHIP_REST,
		TOOLBAR_FIELD_FLEX,
		TOOLBAR_ICON,
		TOOLBAR_SELECT,
		toolbarToggle
	} from '#lib/ui-classes.ts';
	import HistoryControls from './HistoryControls.svelte';
	import LogSourceSwitch from './LogSourceSwitch.svelte';
	import Check from '@lucide/svelte/icons/check';
	import { logPanel } from '#lib/stores/logPanel.svelte.ts';
	import { logWindows } from '#lib/stores/logWindows.svelte.ts';
	import { ALL_CONTAINERS, type LogSession } from '#lib/stores/logSession.svelte.ts';
	import { exportLog } from '#lib/tauri.ts';
	import { joinParts } from '#lib/log-export.ts';
	import { toasts } from '#lib/stores/toasts.svelte.ts';
	import { errorMessage } from '#lib/errors.ts';
	import type { KeyedLogLine } from '#lib/stores/logs.svelte.ts';
	import { closeMenus } from '#lib/escape-key.ts';

	let { session, detached = false }: { session: LogSession; detached?: boolean } = $props();

	// The two menus are bits-ui menus, as the app's others (#748): the menu
	// button pattern from the keyboard, Esc that closes the menu only and gives
	// the focus back to its toggle (#635), closeMenus (#629). They open above
	// their toggle in the panel, whose toolbar sits low in the window, and below
	// it in the pop-out, whose toolbar is at the top (#624); a menu taller than
	// its room scrolls inside itself.
	const menuSide = $derived(detached ? 'bottom' : 'top');
	/** How long ⌘F waits for a closing menu, in frames, before it focuses the search field anyway. */
	const MENU_CLOSE_FRAMES = 30;
	let searchInput = $state<HTMLInputElement | null>(null);

	const TAIL_PRESETS = [100, 500, 1000, 5000];
	// "Load 500 earlier" raises the tail past the presets: list the current
	// size too, so the select never shows a blank.
	const tailOptions = $derived(
		TAIL_PRESETS.includes(session.tailLines)
			? TAIL_PRESETS
			: [...TAIL_PRESETS, session.tailLines].sort((a, b) => a - b)
	);

	const selected = $derived(session.containers.find((c) => c.name === session.container) ?? null);
	const mains = $derived(session.containers.filter((c) => !c.init));
	const inits = $derived(session.containers.filter((c) => c.init));

	function pick(name: string) {
		logPanel.rememberContainer(session.key, name);
		const changed = session.container !== name;
		void session.switchContainer(name).finally(() => {
			// History follows the container picker (#501), even if the live
			// stream fails to restart.
			if (changed && session.history.started) void session.history.reload();
		});
	}

	// Elasticsearch history is offered when the cluster has an endpoint (#501).
	const endpoint = $derived(elastic.endpointFor(app.activeCluster));
	$effect(() => {
		if (!endpoint && session.source === 'history') session.setSource('live');
	});

	const canOpen = $derived(canOpenKibana(endpoint));

	async function openKibana() {
		const ep = endpoint;
		if (!ep) return;
		await toastErrors(async () => {
			const kibanaUrl = await kibanaBase(ep);
			if (!kibanaUrl) return;
			await openKibanaDiscover({
				kibanaUrl,
				preset: ep.preset,
				namespace: session.namespace,
				pod: session.pod,
				container: session.merged ? null : session.container,
				from: session.source === 'history' ? session.history.range : 'now-1h',
				to: 'now',
				clusterFilter: ep.clusterFilter ?? null
			});
		});
	}

	// The panel keeps one `LogSearch` for its active session; re-run the
	// match scan whenever the buffer grows so results follow the live tail.
	// `recompute()` reads `search.query`/`search.cursor` internally, so the
	// call is wrapped `untrack`ed — otherwise this effect would also fire on
	// every keystroke/cursor move, defeating `setQuery`'s own debounce.
	$effect(() => {
		// Identity too: a history reload can return as many lines with new ids.
		void session.lines;
		void session.lines.length;
		untrack(() => logPanel.search.recompute(session.lines));
	});

	// ⌘F / Ctrl+F, from the main window or the pop-out. An open menu holds the
	// focus (a bits-ui menu traps it, #748): close it first, and focus the field
	// once it is gone, after it has given the focus back to its toggle.
	function focusSearch() {
		if (document.querySelector('[role="menu"]') === null) {
			// The namespace menu, which is none to bits-ui, closes at once.
			closeMenus();
			searchInput?.focus();
			return;
		}
		closeMenus();
		let frames = 0;
		const focusWhenClosed = () => {
			if (document.querySelector('[role="menu"]') !== null && ++frames < MENU_CLOSE_FRAMES) {
				requestAnimationFrame(focusWhenClosed);
				return;
			}
			searchInput?.focus();
		};
		requestAnimationFrame(focusWhenClosed);
	}

	$effect(() => {
		logPanel.registerSearchFocus(focusSearch);
		return () => logPanel.registerSearchFocus(null);
	});

	function exportFilename(full: boolean): string {
		const container = session.merged ? 'all' : (session.container ?? 'unknown');
		const ext = logPanel.viewMode === 'ecs' ? 'ndjson' : 'log';
		return `${session.pod}_${container}${full ? '_full' : ''}.${ext}`;
	}

	async function doExport(lines: KeyedLogLine[], full: boolean) {
		const filename = exportFilename(full);
		// ECS mode exports one ECS document per line (NDJSON, #492).
		const contents =
			logPanel.viewMode === 'ecs'
				? ecsNdjson(lines, session.merged ? null : session.container)
				: logPanel.serialize(lines);
		try {
			const path = await exportLog(filename, contents);
			toasts.push(`Exported to ${path}`, 'ok');
		} catch (e) {
			toasts.push(errorMessage(e), 'err');
		}
	}

	// Mirrors LogBody's rendered-set derivation: all lines, or only search
	// matches when filter mode is on (a match in one part of a long line exports the line).
	function exportVisible() {
		const { filterMode, matchSet } = logPanel.search;
		void doExport(joinParts(session.lines, (l) => !filterMode || matchSet.has(l.id)), false);
	}

	function exportFull() {
		void doExport(joinParts(session.lines), true);
	}

	function onSearchKeydown(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			if (event.shiftKey) logPanel.search.prev();
			else logPanel.search.next();
			event.preventDefault();
		} else if (event.key === 'Escape') {
			event.stopPropagation();
			if (logPanel.search.query) logPanel.search.clear();
			else (event.currentTarget as HTMLInputElement).blur();
		}
	}

	const VIEW_MODES: { value: LogViewMode; label: string }[] = [
		{ value: 'raw', label: 'Raw' },
		{ value: 'json', label: 'JSON' },
		{ value: 'ecs', label: 'ECS' }
	];
</script>

<!-- Toolbar of chips and pill fields on the card (Tonal §8.5). One row from the
     default window down to 1280 px: words of chips give way to their icons as the
     row narrows (they stay in the accessible names), the search field takes what is
     left. Below that it wraps, at most in two rows at 800 px; a horizontal scroller
     would clip the menus (upwards in the panel, downwards in the pop-out, #624).
     Nothing moves into a menu. -->
<div class="@container shrink-0 px-3 py-1.5">
<div class="flex flex-wrap items-center gap-1" data-testid="log-toolbar">
	<!-- container picker -->
	<DropdownMenu.Root>
		<DropdownMenu.Trigger class="{TOOLBAR_CHIP_REST} type-data-sm max-w-40 min-w-0">
			<span class="truncate">{session.merged ? 'all containers' : (session.container ?? '…')}</span>
			<ChevronDown class="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
		</DropdownMenu.Trigger>
		<DropdownMenu.Portal>
			<DropdownMenu.Content
				side={menuSide}
				align="start"
				sideOffset={4}
				collisionPadding={8}
				aria-label="Container"
				class="{MENU_CONTENT} {MENU_SCROLL} w-max max-w-[80vw] min-w-64"
			>
				{#each mains as c (c.name)}
					<DropdownMenu.Item class={MENU_ITEM} onSelect={() => pick(c.name)}>
						<span class="type-data-sm min-w-0 flex-1 truncate text-text">{c.name}</span>
						<span class="type-body-sm flex shrink-0 items-center gap-1 text-text-muted">
							{c.state}
							{#if c.restarts > 0}
								<span aria-hidden="true">·</span>
								<RotateCcw class="h-3 w-3" aria-label="restarts" />{c.restarts}
							{/if}
						</span>
					</DropdownMenu.Item>
				{/each}
				{#if inits.length > 0}
					<DropdownMenu.Separator class="mx-3 my-1.5 h-px bg-outline" />
					{#each inits as c (c.name)}
						<DropdownMenu.Item class={MENU_ITEM} onSelect={() => pick(c.name)}>
							<span class="type-data-sm min-w-0 flex-1 truncate text-text-muted">{c.name}</span>
							<span class="type-body-sm shrink-0 text-text-muted">init</span>
						</DropdownMenu.Item>
					{/each}
				{/if}
				<DropdownMenu.Separator class="mx-3 my-1.5 h-px bg-outline" />
				<DropdownMenu.Item class={MENU_ITEM} onSelect={() => pick(ALL_CONTAINERS)}>
					<span class="type-data-sm min-w-0 flex-1 whitespace-nowrap text-text">all containers</span>
					<span class="type-body-sm shrink-0 text-text-muted">merged stream, color-tagged</span>
				</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu.Portal>
	</DropdownMenu.Root>

	<!-- previous-instance chip: only when not merged and the selected container has restarts -->
	{#if session.source === 'live' && !session.merged && (selected?.restarts ?? 0) > 0}
		<button
			type="button"
			class={toolbarToggle(session.previous)}
			title="Previous instance"
			aria-pressed={session.previous}
			onclick={() => void session.setPrevious(!session.previous)}
		>
			<RotateCcw class="h-3.5 w-3.5" aria-hidden="true" /><span class="@max-[72rem]:sr-only">prev</span>
		</button>
	{/if}

	<!-- live stream or Elasticsearch history (#501) -->
	<LogSourceSwitch value={session.source} onChange={(v) => session.setSource(v)} setup={!detached} dense />

	<!-- search: takes the room the row has left -->
	<input
		bind:this={searchInput}
		type="text"
		placeholder="Search… (⌘F)"
		value={logPanel.search.query}
		oninput={(e) => logPanel.search.setQuery(e.currentTarget.value)}
		onkeydown={onSearchKeydown}
		class={TOOLBAR_FIELD_FLEX}
	/>
	{#if logPanel.search.query}
		<span class="type-data-sm shrink-0 text-text-muted">
			{logPanel.search.count === 0
				? '0 results'
				: `${logPanel.search.cursor + 1}/${logPanel.search.count}`}
		</span>
		<button
			type="button"
			aria-pressed={logPanel.search.filterMode}
			title="Show only matching lines"
			class={toolbarToggle(logPanel.search.filterMode)}
			onclick={() => (logPanel.search.filterMode = !logPanel.search.filterMode)}
		>
			<ListFilter class="h-3.5 w-3.5" aria-hidden="true" /><span class="@max-[72rem]:sr-only">filter</span>
		</button>
	{/if}

	{#if session.source === 'history'}
		<HistoryControls history={session.history} />
	{:else}
		<!-- tail size: a pill select keeps the toolbar on one row where it fits -->
		<select
			aria-label="Tail lines"
			class={TOOLBAR_SELECT}
			value={String(session.tailLines)}
			onchange={(e) => void session.setTail(Number(e.currentTarget.value))}
		>
			{#each tailOptions as n (n)}
				<option value={String(n)}>{n} lines</option>
			{/each}
		</select>
		<button
			type="button"
			class={TOOLBAR_ICON}
			aria-label="Load 500 earlier"
			title="Load 500 earlier"
			onclick={() => void session.loadEarlier()}
		>
			<ArrowUpToLine class="h-4 w-4" aria-hidden="true" />
		</button>

		<FollowChip following={session.following} onToggle={() => session.toggleFollow()} />
	{/if}

	<!-- view mode: raw / JSON / ECS (#492); a pill select where three segments do not fit -->
	<span
		class="hidden @min-[44rem]:inline-flex"
		data-testid="logpanel-view-mode"
		title="Log view: raw text, humanised JSON or Elastic Common Schema"
	>
		<SegmentedControl segments={VIEW_MODES} bind:value={logPanel.viewMode} label="Log view" dense />
	</span>
	<select
		aria-label="Log view"
		title="Log view: raw text, humanised JSON or Elastic Common Schema"
		class="{TOOLBAR_SELECT} @min-[44rem]:hidden"
		bind:value={logPanel.viewMode}
	>
		{#each VIEW_MODES as mode (mode.value)}
			<option value={mode.value}>{mode.label}</option>
		{/each}
	</select>

	<!-- pop out to separate window -->
	{#if !detached}
		<button
			type="button"
			class={TOOLBAR_ICON}
			title="Open this session in a separate window"
			aria-label="Pop out log session"
			data-testid="logpanel-detach"
			onclick={() => void logWindows.detach(session.key)}
		>
			<SquareArrowOutUpRight class="h-4 w-4" aria-hidden="true" />
		</button>
	{/if}

	<!-- overflow -->
	<DropdownMenu.Root>
		<DropdownMenu.Trigger class={TOOLBAR_ICON} aria-label="More log options">
			<Ellipsis class="h-4 w-4" aria-hidden="true" />
		</DropdownMenu.Trigger>
		<DropdownMenu.Portal>
			<DropdownMenu.Content
				side={menuSide}
				align="end"
				sideOffset={4}
				collisionPadding={8}
				aria-label="More log options"
				class="{MENU_CONTENT} {MENU_SCROLL} min-w-52"
			>
				<!-- A choice closes the menu, as in the app's other menus. -->
				<DropdownMenu.CheckboxItem
					class={MENU_ITEM}
					bind:checked={() => logPanel.timestamps, (v) => (logPanel.timestamps = v)}
				>
					{#snippet children({ checked })}
						<Check class="h-4 w-4 shrink-0 {checked ? '' : 'invisible'}" aria-hidden="true" />Timestamps
					{/snippet}
				</DropdownMenu.CheckboxItem>
				<DropdownMenu.CheckboxItem
					class={MENU_ITEM}
					bind:checked={() => logPanel.wrap, (v) => (logPanel.wrap = v)}
				>
					{#snippet children({ checked })}
						<Check class="h-4 w-4 shrink-0 {checked ? '' : 'invisible'}" aria-hidden="true" />Wrap lines
					{/snippet}
				</DropdownMenu.CheckboxItem>
				{#if canOpen}
					<DropdownMenu.Separator class="mx-3 my-1.5 h-px bg-outline" />
					<DropdownMenu.Item class={MENU_ITEM} onSelect={() => void openKibana()}>Open in Kibana</DropdownMenu.Item>
				{/if}
				<DropdownMenu.Separator class="mx-3 my-1.5 h-px bg-outline" />
				<DropdownMenu.Item class={MENU_ITEM} onSelect={exportVisible}>Export visible…</DropdownMenu.Item>
				<DropdownMenu.Item class={MENU_ITEM} onSelect={exportFull}>Export full buffer…</DropdownMenu.Item>
				<DropdownMenu.Separator class="mx-3 my-1.5 h-px bg-outline" />
				<DropdownMenu.Item class={MENU_ITEM} onSelect={() => session.clear()}>Clear buffer</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu.Portal>
	</DropdownMenu.Root>
</div>
</div>
