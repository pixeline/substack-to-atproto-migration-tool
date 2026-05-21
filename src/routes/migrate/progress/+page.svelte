<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import {
		restoreSession,
		agentFor,
		resolvePdsEndpoint,
		type OAuthSession
	} from '$lib/auth';
	import { htmlToMarkdown } from '$lib/transform';
	import { rehostInlineImage, rehostCoverImage } from '$lib/images';
	import {
		writePublication,
		writeDocument,
		listExistingDocuments,
		writeOffprintArticlePointer,
		listExistingArticlePointers,
		writeOffprintActorProfile
	} from '$lib/atproto';
	import {
		runMigration,
		createLocalStorageCheckpointStore,
		type RunnerState,
		type RunnerDeps,
		type PublicationTarget
	} from '$lib/runner/run-migration';
	import type { SubstackPost } from '$lib/substack';

	type Queue = { posts: SubstackPost[]; publicationTarget: PublicationTarget };

	let session = $state<OAuthSession | null>(null);
	let bootError = $state<string | null>(null);
	let runnerState = $state<RunnerState | null>(null);

	const pct = $derived(
		runnerState && runnerState.total
			? Math.round(((runnerState.done + runnerState.failed) / runnerState.total) * 100)
			: 0
	);

	const recentReports = $derived(
		runnerState ? runnerState.reports.slice(-6).reverse() : []
	);

	function loadQueue(): Queue | null {
		const raw = sessionStorage.getItem('migration:queue');
		if (!raw) return null;
		try {
			return JSON.parse(raw) as Queue;
		} catch {
			return null;
		}
	}

	onMount(async () => {
		// Auth gate
		const s = await restoreSession();
		if (!s) {
			await goto('/', { replaceState: true });
			return;
		}
		session = s;

		// Resume scenario: if checkpoint exists and queue is gone, we still want
		// to surface what was previously migrated so the user can navigate to
		// the report. For now, queue must exist to start.
		const queue = loadQueue();
		if (!queue) {
			bootError = 'No migration queued. Start from /migrate.';
			return;
		}

		try {
			const pdsEndpoint = await resolvePdsEndpoint(s);
			const agent = agentFor(s);
			const session_typed = agent as unknown as RunnerDeps['session'];
			// Checkpoint is per-DID so signing out and back in as a different
			// user can never inherit a previous user's "completed" set.
			const store = createLocalStorageCheckpointStore(s.did);

			const deps: RunnerDeps = {
				session: session_typed,
				did: s.did,
				pdsEndpoint,
				publicationTarget: queue.publicationTarget,
				transform: htmlToMarkdown,
				rehostInlineImage,
				rehostCoverImage,
				writeDocument,
				writeOffprintArticlePointer,
				writeOffprintActorProfile,
				writePublication,
				listExistingDocuments,
				listExistingArticlePointers,
				loadCheckpoint: store.loadCheckpoint,
				saveCheckpoint: store.saveCheckpoint,
				onUpdate: (state) => {
					runnerState = state;
				}
			};

			const final = await runMigration(deps, queue.posts);
			runnerState = final;

			if (final.phase === 'completed') {
				// Tiny pause so user sees the "completed" status flash, then redirect
				await new Promise((resolve) => setTimeout(resolve, 600));
				await goto('/migrate/report');
			}
		} catch (e) {
			bootError = e instanceof Error ? e.message : String(e);
		}
	});
</script>

<svelte:head>
	<title>Migrating… · Substack → atproto</title>
</svelte:head>

<section class="mx-auto max-w-2xl px-6 pt-10 pb-16 space-y-6">
	<header>
		<h1 class="text-3xl font-semibold tracking-tight text-ink mb-2">Migrating your archive</h1>
		<p class="text-[var(--color-muted)] leading-relaxed">
			Keep this tab open. You can leave it on a second monitor — we'll resume from your PDS if
			you close and come back.
		</p>
	</header>

	{#if bootError}
		<div class="rounded-md border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800" role="alert">
			<div class="font-semibold mb-1">Couldn't start migration</div>
			<pre class="whitespace-pre-wrap break-all font-mono text-xs">{bootError}</pre>
			<a href="/migrate" class="mt-2 inline-block text-rose-700 underline">Back to start</a>
		</div>
	{:else if runnerState}
		<div class="rounded-2xl border border-[var(--color-rule)] bg-white p-6 shadow-sm space-y-5">
			<div>
				<div class="flex items-baseline justify-between text-sm mb-2">
					<span class="text-ink font-medium"
						>{runnerState.done + runnerState.failed} of {runnerState.total} posts</span
					>
					<span class="text-[var(--color-muted)] font-mono tabular-nums">{pct}%</span>
				</div>
				<div class="h-2 w-full rounded-full bg-[var(--color-rule)] overflow-hidden">
					<div
						class="h-full bg-[var(--color-accent)] transition-[width] duration-500"
						style="width: {pct}%"
					></div>
				</div>
				<div class="mt-3 flex gap-4 text-xs text-[var(--color-muted)]">
					<span><span class="text-green-700 font-medium">{runnerState.done}</span> done</span>
					{#if runnerState.skipped > 0}
						<span>· <span class="text-ink font-medium">{runnerState.skipped}</span> already in your PDS</span>
					{/if}
					{#if runnerState.failed > 0}
						<span>· <span class="text-rose-700 font-medium">{runnerState.failed}</span> failed</span>
					{/if}
					<span class="ml-auto font-mono">{runnerState.phase}</span>
				</div>
			</div>

			{#if runnerState.currentPostTitle}
				<div class="text-sm text-[var(--color-muted)]">
					<span class="text-ink">Now:</span> {runnerState.currentPostTitle}
				</div>
			{/if}

			{#if runnerState.phase === 'paused'}
				<div class="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
					<div class="font-semibold mb-1">Paused</div>
					<p>{runnerState.pauseReason ?? 'Migration paused.'}</p>
					<button
						type="button"
						onclick={() => location.reload()}
						class="mt-2 rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-800 transition"
					>
						Retry from checkpoint
					</button>
				</div>
			{/if}
		</div>

		{#if recentReports.length > 0}
			<div class="space-y-1.5">
				<h2 class="text-xs uppercase tracking-[0.18em] text-[var(--color-muted)]">
					Recent posts
				</h2>
				<ul class="space-y-1.5">
					{#each recentReports as report (report.postId + report.finishedAt)}
						<li
							class="flex items-baseline gap-3 rounded-md border px-3 py-2 text-sm {report.status ===
							'success'
								? 'border-green-200 bg-green-50'
								: report.status === 'skipped'
									? 'border-[var(--color-rule)] bg-white'
									: 'border-rose-200 bg-rose-50'}"
						>
							<span class="font-mono text-xs"
								>{report.status === 'success'
									? '✓'
									: report.status === 'skipped'
										? '·'
										: '✗'}</span
							>
							<span class="flex-1 truncate text-ink">{report.title}</span>
							<span class="text-xs text-[var(--color-muted)] font-mono tabular-nums">
								{report.durationMs}ms
							</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	{:else}
		<div class="text-sm text-[var(--color-muted)]">Starting up…</div>
	{/if}
</section>
