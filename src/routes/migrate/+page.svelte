<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { restoreSession, agentFor, signOut, type OAuthSession } from '$lib/auth';
	import { parseSubstackExport, type ParseSummary } from '$lib/substack';
	import {
		listExistingPublications,
		countDocumentsByPublication,
		type ExistingPublication
	} from '$lib/atproto';
	import { clearAllMigrationState } from '$lib/runner/run-migration';

	let session = $state<OAuthSession | null>(null);
	let sessionLoading = $state(true);

	let parseSummary = $state<ParseSummary | null>(null);
	let parseError = $state<string | null>(null);
	let parsing = $state(false);

	// Publication target state
	let publicationsLoading = $state(true);
	let existingPublications = $state<ExistingPublication[]>([]);
	let documentCounts = $state<Map<string, number>>(new Map());
	let targetMode = $state<'existing' | 'create'>('create');
	let selectedExistingUri = $state<string | null>(null);
	let newPubName = $state('');
	let newPubUrl = $state('');
	let newPubDescription = $state('Migrated from Substack');

	const canStart = $derived(
		!!parseSummary &&
			parseSummary.willMigrate > 0 &&
			((targetMode === 'existing' && selectedExistingUri) ||
				(targetMode === 'create' && newPubName.trim() && newPubUrl.trim()))
	);

	onMount(async () => {
		const s = await restoreSession();
		if (!s) {
			await goto('/', { replaceState: true });
			return;
		}
		session = s;
		sessionLoading = false;

		// Pre-fill the "create new" form with handle-derived defaults
		const handle = localStorage.getItem('migration:handle') ?? s.did;
		newPubName = handle;
		newPubUrl = handle.startsWith('http') ? handle : `https://${handle}/`;

		// Fetch existing publications + per-publication document counts in parallel
		publicationsLoading = true;
		try {
			const agent = agentFor(s);
			const sessionTyped = agent as unknown as Parameters<typeof listExistingPublications>[0];
			const [pubs, counts] = await Promise.all([
				listExistingPublications(sessionTyped),
				countDocumentsByPublication(sessionTyped)
			]);
			existingPublications = pubs;
			documentCounts = counts;
			// If user already has publications, default to picking the one with
			// the most documents (likely their primary destination)
			if (pubs.length > 0) {
				targetMode = 'existing';
				selectedExistingUri = [...pubs].sort(
					(a, b) => (counts.get(b.uri) ?? 0) - (counts.get(a.uri) ?? 0)
				)[0].uri;
			}
		} catch {
			// Non-fatal — just don't show the picker; fall back to "create new"
			existingPublications = [];
			documentCounts = new Map();
		} finally {
			publicationsLoading = false;
		}
	});

	async function onZipDrop(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		parsing = true;
		parseError = null;
		try {
			parseSummary = await parseSubstackExport(file);
		} catch (err) {
			parseError = err instanceof Error ? err.message : String(err);
		} finally {
			parsing = false;
		}
	}

	async function startMigration() {
		if (!parseSummary || !session || !canStart) return;
		const target =
			targetMode === 'existing' && selectedExistingUri
				? { kind: 'existing' as const, uri: selectedExistingUri }
				: {
						kind: 'create' as const,
						input: {
							name: newPubName.trim(),
							url: newPubUrl.trim(),
							description: newPubDescription.trim() || undefined
						}
					};

		sessionStorage.setItem(
			'migration:queue',
			JSON.stringify({ posts: parseSummary.posts, publicationTarget: target })
		);
		await goto('/migrate/progress');
	}

	async function onSignOut() {
		if (!session) return;
		await signOut(session.did);
		clearAllMigrationState();
		sessionStorage.removeItem('migration:queue');
		await goto('/', { replaceState: true });
	}

	function rkeyOf(uri: string): string {
		return uri.split('/').pop() ?? uri;
	}
</script>

<svelte:head>
	<title>Migrate · Substack → atproto</title>
</svelte:head>

{#if sessionLoading}
	<div class="mx-auto max-w-md px-6 py-16 text-center text-sm text-[var(--color-muted)]">
		Checking session…
	</div>
{:else if session}
	<section class="mx-auto max-w-2xl px-6 pt-10 pb-6">
		<div class="flex items-center justify-between text-sm">
			<div class="text-[var(--color-muted)]">
				Signed in as
				<span class="font-mono text-ink">{session.did}</span>
			</div>
			<button
				type="button"
				onclick={onSignOut}
				class="text-[var(--color-muted)] hover:text-ink underline-offset-4 hover:underline transition"
			>
				Sign out
			</button>
		</div>
	</section>

	<section class="mx-auto max-w-2xl px-6 pb-16 space-y-8">
		<header>
			<h1 class="text-3xl font-semibold tracking-tight text-ink mb-2">
				Drop your Substack export
			</h1>
			<p class="text-[var(--color-muted)] leading-relaxed">
				Get it at <span class="font-mono text-ink">Substack → Settings → Exports → Export your data</span>.
				We read <code>posts.csv</code> and <code>posts/*.html</code>. Subscribers and analytics
				files are ignored.
			</p>
		</header>

		<!-- ZIP drop -->
		<label
			class="block rounded-2xl border-2 border-dashed border-[var(--color-rule)] bg-white p-10 text-center cursor-pointer hover:border-ink transition"
		>
			<input type="file" accept=".zip" onchange={onZipDrop} class="sr-only" />
			<div class="text-sm text-ink font-medium">Choose a .zip file</div>
			<div class="text-xs text-[var(--color-muted)] mt-1">
				…or drop it on this box (Substack export ZIP only)
			</div>
		</label>

		{#if parsing}
			<p class="text-sm text-[var(--color-muted)]">Parsing ZIP…</p>
		{:else if parseError}
			<div
				class="rounded-md border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
				role="alert"
			>
				Couldn't read the ZIP: {parseError}
			</div>
		{:else if parseSummary}
			<!-- Parse summary -->
			<div
				class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm space-y-4"
			>
				<h2 class="text-lg font-semibold text-ink">Ready to migrate</h2>
				<dl class="grid grid-cols-3 gap-4 text-sm">
					<div>
						<dt class="text-[var(--color-muted)]">Total</dt>
						<dd class="text-2xl font-semibold text-ink">{parseSummary.total}</dd>
					</div>
					<div>
						<dt class="text-[var(--color-muted)]">Will migrate</dt>
						<dd class="text-2xl font-semibold text-[var(--color-accent)]">
							{parseSummary.willMigrate}
						</dd>
					</div>
					<div>
						<dt class="text-[var(--color-muted)]">Skipped</dt>
						<dd class="text-2xl font-semibold text-ink/60">{parseSummary.skipped}</dd>
					</div>
				</dl>

				{#if parseSummary.privacyRefused.length}
					<p class="text-xs text-[var(--color-muted)]">
						Refused for privacy:
						<code class="font-mono text-ink">{parseSummary.privacyRefused.join(', ')}</code>
					</p>
				{/if}
			</div>

			<!-- Publication target picker -->
			<div
				class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm space-y-4"
			>
				<div>
					<h2 class="text-lg font-semibold text-ink">Where should these go?</h2>
					<p class="text-sm text-[var(--color-muted)] mt-1">
						Migrated posts attach to a <code>site.standard.publication</code> record in your PDS.
						Pick an existing one (e.g. the one offprint.app created at signup) or create a new
						one.
					</p>
				</div>

				{#if publicationsLoading}
					<p class="text-sm text-[var(--color-muted)]">
						Looking for existing publications in your PDS…
					</p>
				{:else}
					<div class="space-y-2">
						{#each existingPublications as pub}
							{@const count = documentCounts.get(pub.uri) ?? 0}
							<label
								class="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:border-ink transition {targetMode ===
									'existing' && selectedExistingUri === pub.uri
									? 'border-ink bg-[var(--color-paper)]'
									: 'border-[var(--color-rule)]'}"
							>
								<input
									type="radio"
									name="target"
									checked={targetMode === 'existing' && selectedExistingUri === pub.uri}
									onchange={() => {
										targetMode = 'existing';
										selectedExistingUri = pub.uri;
									}}
									class="mt-0.5 accent-[var(--color-accent)]"
								/>
								<div class="min-w-0 flex-1">
									<div class="flex items-baseline justify-between gap-3">
										<div class="text-sm font-medium text-ink truncate">{pub.name}</div>
										<span
											class="shrink-0 inline-flex items-baseline gap-1 text-xs {count > 0
												? 'text-ink'
												: 'text-[var(--color-muted)]'}"
										>
											<span class="font-semibold tabular-nums">{count}</span>
											<span>{count === 1 ? 'document' : 'documents'}</span>
										</span>
									</div>
									{#if pub.url}
										<div class="text-xs text-[var(--color-muted)] truncate">{pub.url}</div>
									{/if}
									<div class="text-xs text-[var(--color-muted)] font-mono mt-1 truncate">
										{rkeyOf(pub.uri)}
									</div>
								</div>
							</label>
						{/each}

						<label
							class="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:border-ink transition {targetMode ===
							'create'
								? 'border-ink bg-[var(--color-paper)]'
								: 'border-[var(--color-rule)]'}"
						>
							<input
								type="radio"
								name="target"
								checked={targetMode === 'create'}
								onchange={() => {
									targetMode = 'create';
									selectedExistingUri = null;
								}}
								class="mt-0.5 accent-[var(--color-accent)]"
							/>
							<div class="min-w-0 flex-1">
								<div class="text-sm font-medium text-ink">
									{existingPublications.length > 0 ? 'Create a new publication' : 'Create your publication'}
								</div>
								<div class="text-xs text-[var(--color-muted)]">
									Spawns a fresh <code>site.standard.publication</code> record
								</div>
							</div>
						</label>
					</div>

					{#if targetMode === 'create'}
						<div class="space-y-3 pl-3 border-l-2 border-[var(--color-rule)]">
							<div>
								<label for="pub-name" class="block text-xs font-medium text-ink mb-1">
									Publication name
								</label>
								<input
									id="pub-name"
									type="text"
									bind:value={newPubName}
									required
									class="w-full rounded-md border border-[var(--color-rule)] px-3 py-2 text-sm focus:border-ink focus:ring-2 focus:ring-ink/10 focus:outline-none transition"
								/>
							</div>
							<div>
								<label for="pub-url" class="block text-xs font-medium text-ink mb-1">
									Canonical URL
								</label>
								<input
									id="pub-url"
									type="url"
									bind:value={newPubUrl}
									required
									class="w-full rounded-md border border-[var(--color-rule)] px-3 py-2 text-sm focus:border-ink focus:ring-2 focus:ring-ink/10 focus:outline-none transition"
								/>
							</div>
							<div>
								<label for="pub-desc" class="block text-xs font-medium text-ink mb-1">
									Description (optional)
								</label>
								<input
									id="pub-desc"
									type="text"
									bind:value={newPubDescription}
									class="w-full rounded-md border border-[var(--color-rule)] px-3 py-2 text-sm focus:border-ink focus:ring-2 focus:ring-ink/10 focus:outline-none transition"
								/>
							</div>
						</div>
					{/if}
				{/if}
			</div>

			<button
				type="button"
				onclick={startMigration}
				disabled={!canStart}
				class="w-full rounded-lg bg-ink px-5 py-3 text-base font-medium text-white hover:bg-black/90 disabled:opacity-50 disabled:cursor-not-allowed transition"
			>
				Start migration ({parseSummary.willMigrate} posts)
			</button>
		{/if}
	</section>
{/if}
