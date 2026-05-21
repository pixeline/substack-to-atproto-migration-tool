// Main runner loop — orchestrates publication + per-post writes, manages
// checkpointing, and applies the circuit-breaker policy.
//
// State machine (phase transitions):
//   idle → running   (entered from runMigration())
//   running → completed  (all posts processed, no breaker trip)
//   running → paused     (breaker tripped — user can call runMigration again
//                         to resume from checkpoint)
//   running → failed     (publication write fails — unrecoverable for the
//                         current run)
//
// Resume contract:
//   - Publication URI is cached in checkpoint; reused on resume (no double-write)
//   - completedPostIds in checkpoint are skipped without calling migratePost
//   - Failed posts in checkpoint.reports are NOT in completedPostIds; they get
//     retried on resume (the user might be resuming AFTER fixing whatever
//     made them fail — e.g., reconnecting flaky wifi, refreshing an expired
//     OAuth token)

import type { SubstackPost } from '$lib/substack';
import type { PublicationInput } from '$lib/atproto';
import {
	migratePost,
	type MigratePostDeps,
	type PipelineDeps,
	type PostReport
} from './migrate-post';
import { shouldTripCircuitBreaker } from './utils';

export type RunnerPhase = 'idle' | 'running' | 'paused' | 'completed' | 'failed';

export type RunnerState = {
	phase: RunnerPhase;
	total: number;
	/** success + skipped */
	done: number;
	skipped: number;
	failed: number;
	currentPostId: string | null;
	currentPostTitle: string | null;
	reports: PostReport[];
	startedAt: string | null;
	finishedAt: string | null;
	pauseReason: string | null;
};

export type Checkpoint = {
	publicationUri: string | null;
	completedPostIds: string[];
	reports: PostReport[];
	startedAt: string;
};

/**
 * How the runner should source the publication URI that every document
 * record's `site` field will reference.
 *
 *   - `{ kind: 'existing', uri }` — user picked an already-existing
 *     publication record (typically: the one offprint.app or another app
 *     auto-created on signup). Runner skips writePublication entirely.
 *
 *   - `{ kind: 'create', input }` — no suitable existing publication;
 *     runner calls `writePublication(input)` once to mint a new one and
 *     caches the resulting URI in the checkpoint.
 */
export type PublicationTarget =
	| { kind: 'existing'; uri: string }
	| { kind: 'create'; input: PublicationInput };

export type RunnerDeps = PipelineDeps & {
	publicationTarget: PublicationTarget;

	writePublication: (
		session: PipelineDeps['session'],
		input: PublicationInput
	) => Promise<{ uri: string; cid: string; rkey: string }>;

	/**
	 * One-time pre-flight call: returns a Map<rkey, currentSite> of every
	 * document already in the user's PDS. Enables `writeDocument`'s
	 * three-state fast path:
	 *   - rkey absent       → write fresh
	 *   - rkey at same site → skip
	 *   - rkey at different site → overwrite (re-target)
	 *
	 * Side benefit: eliminates `400 RecordNotFound` console noise from
	 * per-post `getRecord` calls.
	 */
	listExistingDocuments: (
		session: PipelineDeps['session']
	) => Promise<Map<string, import('$lib/atproto').ExistingDocumentInfo>>;

	/**
	 * One-time pre-flight: list every existing app.offprint.document.article
	 * pointer record and the CID it points at. Powers the fast path inside
	 * writeOffprintArticlePointer — skips pointer writes when the document
	 * CID is unchanged (truly idempotent), overwrites when the document was
	 * retargeted/updated.
	 */
	listExistingArticlePointers: (
		session: PipelineDeps['session']
	) => Promise<Map<string, string>>;

	/**
	 * Writes the per-user `app.offprint.actor.profile` presence marker once
	 * at runner start. Offprint's indexer requires this record's existence
	 * to surface a DID's articles. Idempotent (uses rkey `self`).
	 */
	writeOffprintActorProfile: (
		session: PipelineDeps['session']
	) => Promise<{ uri: string; cid: string }>;

	loadCheckpoint: () => Checkpoint | null;
	saveCheckpoint: (cp: Checkpoint) => void;

	onUpdate?: (state: RunnerState) => void;
};

function initialState(total: number): RunnerState {
	return {
		phase: 'idle',
		total,
		done: 0,
		skipped: 0,
		failed: 0,
		currentPostId: null,
		currentPostTitle: null,
		reports: [],
		startedAt: null,
		finishedAt: null,
		pauseReason: null
	};
}

export async function runMigration(
	deps: RunnerDeps,
	posts: SubstackPost[]
): Promise<RunnerState> {
	const state = initialState(posts.length);
	state.phase = 'running';
	state.startedAt = new Date().toISOString();

	const emit = () => deps.onUpdate?.(structuredClone(state));

	// ── Restore from checkpoint, if any ───────────────────────────────────────
	const existing = deps.loadCheckpoint();
	let publicationUri: string;
	const completedIds = new Set<string>(existing?.completedPostIds ?? []);

	// Initialize counters. `done` tracks "posts whose migration is finalized"
	// — derived from completedPostIds because that's the only reliable source
	// across resume (reports might be lost or partial; completedIds is the
	// commit log). skipped/failed come from reports if present.
	state.done = completedIds.size;
	if (existing?.reports) {
		state.reports = [...existing.reports];
		state.failed = existing.reports.filter((r) => r.status === 'failed').length;
		state.skipped = existing.reports.filter((r) => r.status === 'skipped').length;
	}

	emit();

	// ── Resolve publication URI ──────────────────────────────────────────────
	// Priority order:
	//   1. user-picked "existing" target — always wins, even over checkpoint,
	//      because the user has just explicitly chosen this publication
	//      (possibly DIFFERENT from a prior run's auto-created one)
	//   2. checkpoint's cached publicationUri — for resume scenarios under
	//      the `kind: 'create'` flow, avoids re-creating a publication
	//   3. `writePublication(input)` for first-run create flow
	if (deps.publicationTarget.kind === 'existing') {
		publicationUri = deps.publicationTarget.uri;
	} else if (existing?.publicationUri) {
		publicationUri = existing.publicationUri;
	} else {
		try {
			const pub = await deps.writePublication(
				deps.session,
				deps.publicationTarget.input
			);
			publicationUri = pub.uri;
		} catch (err) {
			state.phase = 'failed';
			state.pauseReason =
				err instanceof Error ? `Publication write failed: ${err.message}` : String(err);
			state.finishedAt = new Date().toISOString();
			emit();
			return state;
		}
	}

	const saveNow = () => {
		deps.saveCheckpoint({
			publicationUri,
			completedPostIds: state.reports
				.filter((r) => r.status === 'success' || r.status === 'skipped')
				.map((r) => r.postId),
			reports: state.reports,
			startedAt: state.startedAt!
		});
	};
	saveNow();
	emit();

	// ── Pre-flight: fetch the Map<rkey, currentSite> of already-migrated docs ─
	// This is a one-time `listRecords` walk that powers writeDocument's
	// three-state fast path (write/skip/retarget) AND eliminates per-post
	// `400 RecordNotFound` console noise.
	// Best-effort: if the listRecords call throws (PDS down, missing scope,
	// etc.), we proceed without the map and writeDocument falls back to its
	// per-call getRecord legacy path (no re-targeting in that mode).
	let existingDocuments: Map<string, import('$lib/atproto').ExistingDocumentInfo> | undefined;
	try {
		existingDocuments = await deps.listExistingDocuments(deps.session);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn(
			'listExistingDocuments pre-flight failed; falling back to per-call getRecord:',
			msg
		);
	}

	// Parallel pre-flight for app.offprint.document.article pointers.
	let existingPointers: Map<string, string> | undefined;
	try {
		existingPointers = await deps.listExistingArticlePointers(deps.session);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn(
			'listExistingArticlePointers pre-flight failed; falling back to per-call getRecord:',
			msg
		);
	}

	// Ensure the user has an `app.offprint.actor.profile` presence record.
	// Offprint's indexer requires this to surface articles — without it, even
	// correctly-shaped documents + pointers are ignored. Idempotent (rkey=self),
	// so calling on every run is fine. Non-fatal on failure: log + continue.
	try {
		await deps.writeOffprintActorProfile(deps.session);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn(
			'writeOffprintActorProfile failed; offprint may still not surface articles:',
			msg
		);
	}

	// ── Walk posts ────────────────────────────────────────────────────────────
	const recentOutcomes: Array<'ok' | 'fail'> = [];
	let consecutiveFailures = 0;

	// Build dep object for migratePost
	const perPostDeps: MigratePostDeps = {
		session: deps.session,
		did: deps.did,
		pdsEndpoint: deps.pdsEndpoint,
		publicationUri,
		transform: deps.transform,
		rehostInlineImage: deps.rehostInlineImage,
		rehostCoverImage: deps.rehostCoverImage,
		writeDocument: deps.writeDocument,
		writeOffprintArticlePointer: deps.writeOffprintArticlePointer,
		existingDocuments,
		existingPointers
	};

	for (const post of posts) {
		if (completedIds.has(post.postId)) {
			// Already migrated in a prior run — keep as-is.
			continue;
		}

		state.currentPostId = post.postId;
		state.currentPostTitle = post.title;
		emit();

		const report = await migratePost(perPostDeps, post);

		// Update state based on outcome
		state.reports.push(report);
		if (report.status === 'success') {
			state.done += 1;
			recentOutcomes.push('ok');
			consecutiveFailures = 0;
			completedIds.add(post.postId);
		} else if (report.status === 'skipped') {
			state.done += 1;
			state.skipped += 1;
			recentOutcomes.push('ok');
			consecutiveFailures = 0;
			completedIds.add(post.postId);
		} else {
			state.failed += 1;
			recentOutcomes.push('fail');
			consecutiveFailures += 1;
		}

		saveNow();
		emit();

		// Circuit breaker
		if (shouldTripCircuitBreaker({ consecutiveFailures, recentOutcomes })) {
			state.phase = 'paused';
			state.pauseReason = `Circuit breaker tripped — ${consecutiveFailures} consecutive failures (or >30% over last 20). Click resume to retry.`;
			state.currentPostId = null;
			state.currentPostTitle = null;
			state.finishedAt = new Date().toISOString();
			emit();
			return state;
		}
	}

	state.phase = 'completed';
	state.currentPostId = null;
	state.currentPostTitle = null;
	state.finishedAt = new Date().toISOString();
	emit();

	return state;
}

// ────────────────────────── localStorage checkpoint store ─────────────────────

/**
 * Checkpoint keys are scoped by DID. Without this, signing out and back in as
 * a different user would inherit the previous user's "completed" set, and the
 * runner would silently skip the entire queue with stale report data —
 * making it look like a successful migration when in fact zero records were
 * written to the new user's PDS.
 */
function checkpointKeyFor(did: string): string {
	return `migration:v1:checkpoint:${did}`;
}

export function createLocalStorageCheckpointStore(did: string): {
	loadCheckpoint: () => Checkpoint | null;
	saveCheckpoint: (cp: Checkpoint) => void;
	clearCheckpoint: () => void;
} {
	const key = checkpointKeyFor(did);
	return {
		loadCheckpoint: () => {
			if (typeof localStorage === 'undefined') return null;
			const raw = localStorage.getItem(key);
			if (!raw) return null;
			try {
				return JSON.parse(raw) as Checkpoint;
			} catch {
				return null;
			}
		},
		saveCheckpoint: (cp) => {
			if (typeof localStorage === 'undefined') return;
			localStorage.setItem(key, JSON.stringify(cp));
		},
		clearCheckpoint: () => {
			if (typeof localStorage === 'undefined') return;
			localStorage.removeItem(key);
		}
	};
}

/**
 * Remove EVERY user's migration checkpoint from localStorage. Used on
 * sign-out as defensive belt-and-suspenders to ensure no cross-user state
 * leaks remain even if a future code path forgets to pass a DID.
 */
export function clearAllMigrationState(): void {
	if (typeof localStorage === 'undefined') return;
	const toRemove: string[] = [];
	for (let i = 0; i < localStorage.length; i++) {
		const k = localStorage.key(i);
		if (k && k.startsWith('migration:')) toRemove.push(k);
	}
	for (const k of toRemove) localStorage.removeItem(k);
}
