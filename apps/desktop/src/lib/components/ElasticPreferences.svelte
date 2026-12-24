<script lang="ts">
	import { tick, untrack } from 'svelte';
	import AuthFields from '#lib/components/integrations/AuthFields.svelte';
	import ClusterFilterFields from '#lib/components/integrations/ClusterFilterFields.svelte';
	import DetectedServices from '#lib/components/integrations/DetectedServices.svelte';
	import EndpointScopeBar from '#lib/components/integrations/EndpointScopeBar.svelte';
	import FormActions from '#lib/components/integrations/FormActions.svelte';
	import InClusterUi from '#lib/components/integrations/InClusterUi.svelte';
	import TargetFields from '#lib/components/integrations/TargetFields.svelte';
	import { DEFAULT_INDEX_PATTERN, clusterFieldHint, clusterFilterOf, clusterFilterProblem, newEndpoint } from '#lib/elastic.ts';
	import { DEFAULT_MODE_SEGMENTS } from '#lib/endpoint-scope.ts';
	import { errorMessage } from '#lib/errors.ts';
	import {
		BUTTON_CLASS,
		INPUT_CLASS,
		MODE_SEGMENTS,
		SecretFields,
		TargetForm,
		describeTarget,
		isRebound,
		saveCredentials,
		serviceRef,
		urlProblem,
		type FormResult
	} from '#lib/integration-form.svelte.ts';
	import { EndpointScope } from '#lib/integration-scope.svelte.ts';
	import { SUGGESTED_TEXT } from '#lib/integration-suggest.ts';
	import { app } from '#lib/stores/app.svelte.ts';
	import { contextKey } from '#lib/stores/cluster-ref.ts';
	import { clusters } from '#lib/stores/clusters.svelte.ts';
	import { elastic } from '#lib/stores/elastic.svelte.ts';
	import { integrations } from '#lib/stores/integrations.svelte.ts';
	import { toasts } from '#lib/stores/toasts.svelte.ts';
	import {
		elasticAuthMethod,
		elasticDetect,
		elasticDisconnect,
		elasticSaveAuth,
		elasticTest,
		elasticUseEckCredentials,
		type DetectedService,
		type EsAuth,
		type EsAuthMethod,
		type EsEndpoint,
		type FieldPreset,
		type KibanaService
	} from '#lib/tauri.ts';
	import { FIELD_SELECT } from '#lib/ui-classes.ts';

	// Preferences → Integrations → Elasticsearch for the active context
	// (#501, spec §5.2), or the default endpoint shared by every context
	// (#528). Secrets go straight to the OS keychain and are never read
	// back; the form only knows which method is stored.

	const NONE: EsAuth = { method: 'none' };

	const context = $derived(app.activeCluster);
	const scope = new EndpointScope({
		store: elastic,
		name: 'Elasticsearch',
		kind: 'elasticsearch',
		removeSecret: (ctx, own) => elasticSaveAuth(app.kubeconfigPath, ctx, own, NONE),
		disconnect: (ctx) => elasticDisconnect(ctx)
	});
	const view = $derived(scope.view(context));
	const saved = $derived(scope.saved(view, context));
	const fallback = $derived(elastic.defaultEndpoint);

	const form = new TargetForm(9200, true);
	const auth = new SecretFields<EsAuthMethod>();
	let indexPattern = $state(DEFAULT_INDEX_PATTERN);
	let preset = $state<FieldPreset>('ecs');
	let kibanaUrl = $state('');
	/** In-cluster Kibana picked from Detect (#505). */
	let kibanaService = $state<KibanaService | null>(null);
	/** Cluster filter (#528). */
	let clusterField = $state('');
	let clusterValue = $state('');

	let detected = $state<DetectedService[] | null>(null);
	let busy = $state<'detect' | 'test' | 'save' | 'eck' | 'scope' | null>(null);
	let result = $state<FormResult | null>(null);

	// Another context starts on its own endpoint, not an Override in progress.
	$effect(() => {
		void contextKey(context);
		scope.overriding = false;
		scope.pending = null;
		detected = null;
	});

	/** The form as loaded: what "unsaved edits" compare against (#528). */
	let loaded = $state('');
	/** The cluster filter typed on the default, kept by Override. */
	let carry: [string, string] | null = null;
	/** The form as loaded before a carry: what Override's unsaved edits compare against. */
	let baseline: string | null = null;

	/** Edited while its save was under way: what was saved must not be loaded over that. */
	let editedInSave = false;

	/** What the form holds, as text; `typed` are the credentials. */
	function snapshot(typed = [auth.username, auth.password, auth.secret]): string {
		const { mode, namespace, service, port, https, url, skipTlsVerify } = form;
		const fields = [indexPattern, preset, kibanaUrl, kibanaService, clusterField, clusterValue];
		return JSON.stringify([mode, namespace, service, port, https, url, skipTlsVerify, fields, typed]);
	}
	const dirty = $derived(snapshot() !== loaded);

	// Closing Preferences with this unsaved asks first, naming it as the heading does (#747).
	let root = $state<HTMLElement | null>(null);
	$effect(() =>
		app.trackUnsaved(() =>
			dirty && context
				? { name: 'Elasticsearch', scope: view === 'default' ? 'for every context' : `for ${context}`, element: root, followsContext: true }
				: null
		)
	);

	// Load the saved endpoint whenever the context or the edited scope changes.
	$effect(() => {
		const e = saved;
		const v = view;
		const ctx = context;
		if (editedInSave) {
			if (e) untrack(() => void refreshStoredMethod(scope.forBackend(v, e)));
			return;
		}
		loadForm(e, v, ctx);
		untrack(() => (loaded = baseline ?? snapshot()));
		baseline = null;
	});

	function override() {
		carry = dirty ? [clusterField, clusterValue] : null;
		scope.overriding = true;
	}

	function loadForm(e: EsEndpoint | null, v: typeof view, ctx: string | null) {
		result = null;
		detected = null;
		// Nothing typed for the previous context may leak into this one.
		auth.reset();
		if (v === 'inherited') {
			const own = untrack(() => (ctx ? elastic.contextSettings(ctx)?.clusterFilter : null));
			clusterField = own?.field ?? '';
			clusterValue = own?.value ?? '';
			return;
		}
		if (e) {
			loadFields(e);
			// Not "No authentication" until the keychain has answered.
			auth.method = '';
			void refreshStoredMethod(scope.forBackend(v, e));
			return;
		}
		form.reset();
		indexPattern = DEFAULT_INDEX_PATTERN;
		preset = 'ecs';
		kibanaUrl = '';
		kibanaService = null;
		clusterField = '';
		clusterValue = '';
		// Override starts from the default's values.
		const prefill = v === 'own' && untrack(() => scope.overriding) ? untrack(() => fallback) : null;
		if (prefill) {
			loadFields(prefill);
			// What was typed on the default is kept: an edit of the own endpoint, not saved (#747).
			if (carry) {
				baseline = untrack(snapshot);
				[clusterField, clusterValue] = carry;
			}
			carry = null;
			return;
		}
		// Review in the integrations banner (#527): pre-filled, not saved.
		const suggested = v === 'own' && ctx ? integrations.takeElastic(ctx) : null;
		if (suggested) {
			form.load(suggested.endpoint.target, false);
			kibanaService = suggested.endpoint.kibanaService ?? null;
			if (suggested.eck) auth.method = 'eck-user';
			// Every candidate, so another one can be picked.
			detected = suggested.candidates;
			result = { ok: true, text: SUGGESTED_TEXT };
		}
	}

	function loadFields(e: EsEndpoint) {
		form.load(e.target, e.skipTlsVerify);
		indexPattern = e.indexPattern;
		preset = e.preset;
		kibanaUrl = e.kibanaUrl ?? '';
		kibanaService = e.kibanaService ?? null;
		clusterField = e.clusterFilter?.field ?? '';
		clusterValue = e.clusterFilter?.value ?? '';
	}

	async function refreshStoredMethod(e: EsEndpoint) {
		const ctx = context;
		if (!ctx) return;
		// Untracked: this also runs in the effect that loads the form.
		await auth.load(() => elasticAuthMethod(untrack(() => app.kubeconfigPath), ctx, e));
	}

	const kibanaError = $derived(form.mode === 'off' ? null : urlProblem(kibanaUrl));
	const filterError = $derived.by(() => {
		if (view === 'inherited') {
			return clusterFilterProblem(fallback?.preset ?? 'ecs', clusterField, clusterValue, fallback?.clusterFilter?.field);
		}
		return form.mode === 'off' ? null : clusterFilterProblem(preset, clusterField, clusterValue, null);
	});
	const incomplete = $derived(form.incomplete || kibanaError !== null || filterError !== null);
	const usedBy = $derived(elastic.usersOfDefault(clusters.contexts.map((c) => c.name)));
	const fieldHint = $derived(
		view === 'inherited'
			? clusterFieldHint(fallback?.preset ?? 'ecs', fallback?.clusterFilter?.field)
			: clusterFieldHint(preset, null)
	);

	function draft(): EsEndpoint | null {
		const target = form.target();
		if (!target) return null;
		const clusterFilter = clusterFilterOf(clusterField, clusterValue);
		return {
			...newEndpoint(target),
			indexPattern: indexPattern.trim() || DEFAULT_INDEX_PATTERN,
			preset,
			kibanaUrl: kibanaUrl.trim() || null,
			kibanaService: form.mode === 'in-cluster' ? kibanaService : null,
			skipTlsVerify: form.skipTlsVerify,
			...(clusterFilter ? { clusterFilter } : {})
		};
	}

	/** Auth typed in the form, or null to use the stored one. */
	function typedAuth(): EsAuth | null {
		if (view === 'inherited') return null;
		switch (auth.method) {
			case '':
				return null;
			case 'none':
				return auth.removes(isRebound(saved, draft())) ? NONE : null;
			case 'basic':
				return auth.username && auth.password
					? { method: 'basic', username: auth.username, password: auth.password }
					: null;
			case 'api-key':
				return auth.secret ? { method: 'api-key', key: auth.secret } : null;
			case 'bearer':
				return auth.secret ? { method: 'bearer', token: auth.secret } : null;
			case 'eck-user':
				return null;
		}
	}

	async function run(kind: NonNullable<typeof busy>, task: () => Promise<void>) {
		busy = kind;
		result = null;
		try {
			await task();
		} catch (e) {
			result = { ok: false, text: errorMessage(e) };
		} finally {
			busy = null;
		}
	}

	function detect() {
		const ctx = context;
		if (!ctx) return;
		void run('detect', async () => {
			const on = contextKey(ctx);
			const list = await elasticDetect(app.kubeconfigPath, ctx);
			// Services of another cluster by now: not to be picked for this one.
			if (on === contextKey(app.activeCluster)) detected = list;
		});
	}

	function test() {
		const ctx = context;
		const draftEndpoint = view === 'inherited' ? null : draft();
		const endpoint =
			view === 'inherited'
				? elastic.defaultFor({ clusterFilter: clusterFilterOf(clusterField, clusterValue) })
				: draftEndpoint && scope.forBackend(view, draftEndpoint);
		if (!ctx || !endpoint) return;
		void run('test', async () => {
			const info = await elasticTest(app.kubeconfigPath, ctx, endpoint, typedAuth() ?? undefined);
			const parts = [`Elasticsearch ${info.version}`, info.clusterName];
			if (info.health) parts.push(`health ${info.health}`);
			if (info.indices !== null) parts.push(`${info.indices} matching indices or data streams`);
			result = { ok: true, text: parts.filter(Boolean).join(' · ') };
		});
	}

	function save() {
		const ctx = context;
		if (!ctx) return;
		if (view === 'inherited') {
			const clusterFilter = clusterFilterOf(clusterField, clusterValue);
			elastic.setContextSettings(ctx, clusterFilter ? { clusterFilter } : null);
			toasts.push(`Elasticsearch cluster filter saved for ${ctx}`, 'ok');
			loaded = snapshot();
			return;
		}
		const v = view;
		const endpoint = draft();
		// What is saved is the form as it is now; what is typed until it is done is not.
		const sent = snapshot();
		const sentAuth = auth.typed();
		const cleared = snapshot(['', '', '']);
		const typed = typedAuth();
		const storedMethod = auth.stored ?? 'unknown';
		const unasked = auth.unasked(isRebound(saved, endpoint));
		const before = saved && scope.forBackend(v, saved);
		const expected = app.expectedOf(ctx);
		void run('save', async () => {
			// "No authentication" on a new endpoint: what the keychain has for another one would be in its
			// way. When that cannot be read nothing is removed.
			const inTheWay =
				unasked && endpoint
					? await elasticAuthMethod(app.kubeconfigPath, ctx, scope.forBackend(v, endpoint)).then(
							(stored) => stored.otherEndpoint,
							() => false
						)
					: false;
			const refused = await saveCredentials({
				saved: before,
				endpoint: endpoint && scope.forBackend(v, endpoint),
				typed: typed ?? (inTheWay ? NONE : null),
				storedMethod,
				none: NONE,
				save: (e, a) => elasticSaveAuth(app.kubeconfigPath, ctx, e, a),
				special: async (e, moved) => {
					if (sentAuth.method !== 'eck-user' || (storedMethod === 'eck-user' && !moved)) return false;
					await elasticUseEckCredentials(app.kubeconfigPath, ctx, expected, e);
					return true;
				}
			});
			if (refused) {
				result = refused;
				return;
			}
			// Another context's form is there now: none of it was saved.
			const shown = ctx === context && v === view;
			if (shown) {
				editedInSave = snapshot() !== sent || auth.method !== sentAuth.method;
				auth.saved(sentAuth);
				loaded = cleared;
			}
			let notice: FormResult | null = null;
			if (v === 'default') {
				elastic.setDefault(endpoint);
				notice = scope.savedDefault(endpoint, clusters.contexts.map((c) => c.name));
			} else {
				elastic.setEndpoint(ctx, endpoint);
				scope.savedOwn(ctx, endpoint);
				// Turned off on purpose: the detection banner must not offer it again.
				if (!endpoint) integrations.dismissKind(ctx, 'elasticsearch');
				toasts.push(endpoint ? `Elasticsearch saved for ${ctx}` : `Elasticsearch off for ${ctx}`, 'ok');
			}
			// The saved endpoint is loaded again here, which reads the stored method: not waited for.
			await tick();
			editedInSave = false;
			if (notice && shown) result = notice;
			// A changed endpoint or Kibana service must not keep old forwards.
			await elasticDisconnect(ctx);
		});
	}

	function scoped(action: (ctx: string) => Promise<void>) {
		const ctx = context;
		if (ctx) void run('scope', () => action(ctx));
	}

	function useEck() {
		const endpoint = draft();
		const ctx = context;
		if (!ctx || !endpoint) return;
		const expected = app.expectedOf(ctx);
		void run('eck', async () => {
			auth.setStored(await elasticUseEckCredentials(app.kubeconfigPath, ctx, expected, endpoint));
			result = {
				ok: true,
				text: 'ECK elastic user found (read from the cluster on each connection). Save to use this endpoint.'
			};
		});
	}

	const authOptions = $derived([
		{ value: 'none', label: 'No authentication' },
		{ value: 'basic', label: 'User and password' },
		{ value: 'api-key', label: 'API key' },
		{ value: 'bearer', label: 'Bearer token' },
		...(form.mode === 'in-cluster' ? [{ value: 'eck-user', label: 'ECK elastic user' }] : [])
	]);
	const secretMethods = {
		'api-key': { label: 'API key', placeholder: 'encoded API key (id:key, base64)' },
		bearer: { label: 'Bearer token', placeholder: 'token' }
	};
</script>

<section bind:this={root} data-testid="elastic-prefs">
	<div class="mb-2 flex items-baseline justify-between gap-3">
		<div class="type-body text-text">Elasticsearch</div>
		<div class="type-body-sm min-w-0 truncate text-text-muted">
			{view === 'default' ? 'for every context' : context ? `for ${context}` : 'no cluster selected'}
		</div>
	</div>
	{#if context}
		<!-- An outlined group on the dialog's surface: its fields, segmented controls and
		     checkboxes keep their 3:1 edge against the overlay itself. -->
		<div class="flex flex-col gap-3 rounded-lg border border-outline px-4 py-3">
			<EndpointScopeBar
				scope={scope.scope}
				pending={scope.pending}
				{view}
				defaultTarget={fallback ? describeTarget(fallback.target) : null}
				{usedBy}
				hasOwn={elastic.ownEndpoint(context) !== null || scope.overriding}
				disabled={busy !== null}
				onScope={(kind) => scope.request(kind, dirty)}
				onConfirm={() => scope.confirmPending()}
				onCancel={() => scope.cancelPending()}
				onOverride={override}
				onTurnOff={() => scoped((ctx) => scope.turnOff(ctx))}
				onUseDefault={() => scoped((ctx) => scope.useDefault(ctx))}
			/>

			{#if view === 'inherited'}
				<ClusterFilterFields bind:field={clusterField} bind:value={clusterValue} {fieldHint} problem={filterError} />
				<FormActions
					active={true}
					tls={false}
					{busy}
					incomplete={filterError !== null}
					skipTlsVerify={false}
					current={null}
					{result}
					onTest={test}
					onSave={save}
				/>
			{:else if view !== 'off'}
				<TargetFields
					{form}
					segments={view === 'default' ? DEFAULT_MODE_SEGMENTS : MODE_SEGMENTS}
					sourceLabel="Log history source"
					urlLabel="Elasticsearch URL"
					urlPlaceholder="https://my-deployment.es.example.com:9243"
					httpsLabel="HTTPS (ECK default)"
					detectHint="Finds Elasticsearch and Kibana services in the cluster."
					detecting={busy === 'detect'}
					disabled={busy !== null}
					onDetect={detect}
				>
					{#snippet detected()}
						{@render detectedList()}
					{/snippet}
				</TargetFields>

				{#if form.mode !== 'off'}
					<div class="grid grid-cols-[1fr_9rem] gap-2">
						<input class={INPUT_CLASS} aria-label="Index pattern" placeholder={DEFAULT_INDEX_PATTERN} bind:value={indexPattern} />
						<select class="{FIELD_SELECT} w-full" aria-label="Log shipper" bind:value={preset}>
							<option value="ecs" title="Elastic Agent, Filebeat: kubernetes.pod.name, message">ECS fields</option>
							<option value="fluent-bit" title="Fluent Bit, Fluentd: kubernetes.pod_name, log">Fluent Bit fields</option>
						</select>
					</div>
					<ClusterFilterFields bind:field={clusterField} bind:value={clusterValue} {fieldHint} problem={filterError} />
					<input class={INPUT_CLASS} aria-label="Kibana URL" placeholder="Kibana URL (optional), e.g. https://kibana.example.com" bind:value={kibanaUrl} />
					{#if kibanaError}<p class="type-body-sm text-error">{kibanaError}</p>{/if}
					{#if form.mode === 'in-cluster' && kibanaService}
						<InClusterUi
							name="Kibana"
							service={kibanaService}
							urlSet={kibanaUrl.trim() !== ''}
							testid="kibana-service"
							onClear={() => (kibanaService = null)}
						/>
					{/if}

					<AuthFields fields={auth} options={authOptions} {secretMethods} result={result?.text}>
						{#snippet extra()}
							{#if auth.method === 'eck-user'}
								<div class="flex flex-wrap items-center gap-2">
									<button type="button" class={BUTTON_CLASS} disabled={busy !== null || incomplete} onclick={useEck}>
										{busy === 'eck' ? 'Checking…' : 'Use ECK credentials'}
									</button>
									<span class="type-body-sm text-text-muted">Read from the cluster on each connection, never stored.</span>
								</div>
							{/if}
						{/snippet}
					</AuthFields>
				{/if}

				<FormActions
					active={form.mode !== 'off'}
					{busy}
					{incomplete}
					bind:skipTlsVerify={form.skipTlsVerify}
					current={saved ? describeTarget(saved.target) : null}
					{result}
					onTest={test}
					onSave={save}
				/>
			{/if}
		</div>
	{/if}
</section>

{#snippet detectedList()}
	<DetectedServices
		services={detected}
		empty="No Elasticsearch or Kibana service found."
		onUse={(svc) => (svc.kind === 'elasticsearch' ? form.pick(svc) : (kibanaService = serviceRef(svc)))}
	/>
{/snippet}
