<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { restoreSession, agentFor, type OAuthSession } from '$lib/auth';
	import {
		listExistingPublications,
		countDocumentsByPublication,
		type ExistingPublication
	} from '$lib/atproto';
	import {
		createLocalStorageCheckpointStore,
		type Checkpoint
	} from '$lib/runner/run-migration';

	let session = $state<OAuthSession | null>(null);
	let checkpoint = $state<Checkpoint | null>(null);
	let target = $state<string>('offprint');
	let publications = $state<ExistingPublication[]>([]);
	let documentCounts = $state<Map<string, number>>(new Map());
	let publicationsLoading = $state(true);

	const successCount = $derived(
		checkpoint?.reports.filter((r) => r.status === 'success').length ?? 0
	);
	const skippedCount = $derived(
		checkpoint?.reports.filter((r) => r.status === 'skipped').length ?? 0
	);
	const failedReports = $derived(
		checkpoint?.reports.filter((r) => r.status === 'failed') ?? []
	);

	function pdslsRecordUrl(uri: string): string {
		return `https://pdsls.dev/${uri.replace(/^at:\/\//, 'at/')}`;
	}

	function pdslsRepoUrl(did: string): string {
		return `https://pdsls.dev/at/${did}`;
	}

	function downloadJson() {
		if (!checkpoint) return;
		const blob = new Blob([JSON.stringify(checkpoint, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `migration-report-${new Date().toISOString().slice(0, 10)}.json`;
		a.click();
		URL.revokeObjectURL(url);
	}

	function downloadMarkdown() {
		if (!checkpoint) return;
		const lines = [
			'# Migration report',
			'',
			`Started: ${checkpoint.startedAt}`,
			`Publication: ${checkpoint.publicationUri}`,
			`Total: ${checkpoint.reports.length}`,
			'',
			'| Status | Title | URI | Inline images | Warnings |',
			'|---|---|---|---|---|'
		];
		for (const r of checkpoint.reports) {
			lines.push(
				`| ${r.status} | ${r.title.replace(/\|/g, '\\|')} | ${r.documentUri ?? '—'} | ${r.inlineImagesUploaded}/${r.inlineImagesUploaded + r.inlineImagesFailed} | ${r.warnings.length} |`
			);
		}
		const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `migration-report-${new Date().toISOString().slice(0, 10)}.md`;
		a.click();
		URL.revokeObjectURL(url);
	}

	function startFresh() {
		if (!session) return;
		const store = createLocalStorageCheckpointStore(session.did);
		store.clearCheckpoint();
		sessionStorage.removeItem('migration:queue');
		goto('/migrate', { replaceState: true });
	}

	function rkeyOf(uri: string): string {
		return uri.split('/').pop() ?? uri;
	}

	onMount(async () => {
		const s = await restoreSession();
		if (!s) {
			await goto('/', { replaceState: true });
			return;
		}
		session = s;
		target = localStorage.getItem('migration:target') ?? 'offprint';
		// Per-DID checkpoint — see run-migration.ts for the rationale.
		const store = createLocalStorageCheckpointStore(s.did);
		checkpoint = store.loadCheckpoint();

		// Fetch updated publications + per-publication counts so the user sees
		// where their documents actually ended up after this migration run.
		publicationsLoading = true;
		try {
			const agent = agentFor(s);
			const sessionTyped = agent as unknown as Parameters<typeof listExistingPublications>[0];
			const [pubs, counts] = await Promise.all([
				listExistingPublications(sessionTyped),
				countDocumentsByPublication(sessionTyped)
			]);
			publications = pubs;
			documentCounts = counts;
		} catch {
			publications = [];
			documentCounts = new Map();
		} finally {
			publicationsLoading = false;
		}
	});
</script>

<svelte:head>
	<title>Migration report · Substack → atproto</title>
</svelte:head>

<section class="mx-auto max-w-2xl px-6 pt-10 pb-16 space-y-6">
	<header>
		<h1 class="text-3xl font-semibold tracking-tight text-ink mb-2">
			{#if checkpoint && failedReports.length === 0}
				Migration complete.
			{:else if checkpoint}
				Migration finished — with notes.
			{:else}
				No migration report.
			{/if}
		</h1>
		{#if checkpoint}
			<p class="text-[var(--color-muted)] leading-relaxed">
				{successCount + skippedCount} records in your PDS{#if failedReports.length > 0}, {failedReports.length}
					skipped due to errors{/if}. Records may take a moment to surface in reader apps while their
				indexers catch up.
			</p>
		{/if}
	</header>

	{#if !checkpoint}
		<div class="rounded-md border border-[var(--color-rule)] bg-white p-4 text-sm">
			<p class="text-[var(--color-muted)]">No checkpoint found.</p>
			<a href="/migrate" class="mt-2 inline-block text-ink underline">Start a migration</a>
		</div>
	{:else}
		<!-- Summary stats -->
		<div class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm">
			<dl class="grid grid-cols-3 gap-4">
				<div>
					<dt class="text-xs text-[var(--color-muted)] uppercase tracking-wider">Migrated</dt>
					<dd class="text-3xl font-semibold text-[var(--color-accent)]">{successCount}</dd>
				</div>
				<div>
					<dt class="text-xs text-[var(--color-muted)] uppercase tracking-wider">Already there</dt>
					<dd class="text-3xl font-semibold text-ink/70">{skippedCount}</dd>
				</div>
				<div>
					<dt class="text-xs text-[var(--color-muted)] uppercase tracking-wider">Failed</dt>
					<dd class="text-3xl font-semibold {failedReports.length ? 'text-rose-700' : 'text-ink/70'}">
						{failedReports.length}
					</dd>
				</div>
			</dl>
		</div>

		<!-- Publications in your PDS, with updated counts -->
		<div class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm space-y-4">
			<h2 class="text-lg font-semibold text-ink">Publications in your PDS</h2>
			{#if publicationsLoading}
				<p class="text-sm text-[var(--color-muted)]">Loading…</p>
			{:else if publications.length === 0}
				<p class="text-sm text-[var(--color-muted)]">
					No <code>site.standard.publication</code> records found.
				</p>
			{:else}
				<ul class="space-y-2">
					{#each publications as pub (pub.uri)}
						{@const count = documentCounts.get(pub.uri) ?? 0}
						{@const isTarget = checkpoint?.publicationUri === pub.uri}
						<li
							class="flex items-start gap-3 rounded-lg border p-3 {isTarget
								? 'border-ink bg-[var(--color-paper)]'
								: 'border-[var(--color-rule)]'}"
						>
							<div class="min-w-0 flex-1">
								<div class="flex items-baseline justify-between gap-3">
									<div class="text-sm font-medium text-ink truncate">
										{pub.name}
										{#if isTarget}
											<span
												class="ml-2 inline-block rounded-full bg-[var(--color-accent)]/10 px-2 py-0.5 text-xs font-medium text-[var(--color-accent)]"
												>this run</span
											>
										{/if}
									</div>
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
						</li>
					{/each}
				</ul>
			{/if}
		</div>

		<!-- Next-step destinations -->
		<div class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm space-y-4">
			<h2 class="text-lg font-semibold text-ink">Next steps</h2>
			<div class="grid sm:grid-cols-2 gap-3">
				<a
					href="https://offprint.app/"
					target="_blank"
					rel="noreferrer"
					class="group rounded-lg border border-[var(--color-rule)] p-4 hover:border-ink transition"
				>
					<div class="text-sm font-medium text-ink group-hover:underline">offprint.app →</div>
					<div class="text-xs text-[var(--color-muted)] mt-1">Primary destination</div>
				</a>
				<a
					href="https://pckt.blog/"
					target="_blank"
					rel="noreferrer"
					class="group rounded-lg border border-[var(--color-rule)] p-4 hover:border-ink transition"
				>
					<div class="text-sm font-medium text-ink group-hover:underline">pckt.blog →</div>
					<div class="text-xs text-[var(--color-muted)] mt-1">Compatible reader</div>
				</a>
			</div>
			{#if session}
				<p class="text-xs text-[var(--color-muted)]">
					Browse all your migrated records:
					<a
						href={pdslsRepoUrl(session.did)}
						target="_blank"
						rel="noreferrer"
						class="font-mono underline hover:text-ink break-all"
					>
						{pdslsRepoUrl(session.did)}
					</a>
				</p>
			{/if}
			<p class="text-xs text-[var(--color-muted)] leading-relaxed">
				Your archive may also surface as metadata in
				<a href="https://leaflet.pub/" target="_blank" rel="noreferrer" class="underline hover:text-ink">leaflet.pub</a>
				and other atproto readers indexing <code>site.standard.document</code>, but full body
				rendering requires the reader to parse <code>site.standard.content.markdown</code>.
			</p>
		</div>

		<!-- Failed posts (if any) -->
		{#if failedReports.length > 0}
			<div class="rounded-2xl border border-rose-200 bg-rose-50 p-6 space-y-3">
				<h2 class="text-lg font-semibold text-rose-900">Failed posts</h2>
				<ul class="space-y-2 text-sm">
					{#each failedReports as r}
						<li class="space-y-0.5">
							<div class="text-ink font-medium">{r.title}</div>
							<div class="text-xs text-rose-800 font-mono">{r.error}</div>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		<!-- Downloads + restart -->
		<div class="flex flex-wrap gap-2">
			<button
				type="button"
				onclick={downloadJson}
				class="rounded-lg border border-[var(--color-rule)] bg-white px-4 py-2 text-sm hover:border-ink transition"
			>
				Download JSON report
			</button>
			<button
				type="button"
				onclick={downloadMarkdown}
				class="rounded-lg border border-[var(--color-rule)] bg-white px-4 py-2 text-sm hover:border-ink transition"
			>
				Download Markdown report
			</button>
			<button
				type="button"
				onclick={startFresh}
				class="ml-auto rounded-lg bg-ink px-4 py-2 text-sm font-medium text-white hover:bg-black/90 transition"
			>
				Start a new migration
			</button>
		</div>
	{/if}
</section>
