import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	runMigration,
	createLocalStorageCheckpointStore,
	clearAllMigrationState,
	type RunnerDeps,
	type Checkpoint
} from './run-migration';
import type { SubstackPost } from '$lib/substack';
import type { BlobRef } from '$lib/atproto';
import type { TransformResult } from '$lib/transform';

function fakePost(id: string, title = `Post ${id}`): SubstackPost {
	return {
		postId: id,
		slug: `slug-${id}`,
		title,
		subtitle: '',
		postDate: '2024-01-15T10:00:00.000Z',
		audience: 'everyone',
		bodyHtml: `<p>body of ${id}</p>`
	};
}

function fakeTransform(): TransformResult {
	return {
		markdown: 'body',
		plaintext: 'body',
		coverImageUrl: null,
		embedsConverted: 0,
		warnings: []
	};
}

function fakeBlobRef(cid: string): BlobRef {
	return { $type: 'blob', ref: { $link: cid }, mimeType: 'image/jpeg', size: 100 };
}

function makeStore(initial: Checkpoint | null = null) {
	let stored = initial;
	return {
		loadCheckpoint: () => stored,
		saveCheckpoint: vi.fn((cp: Checkpoint) => {
			stored = cp;
		}),
		get current() {
			return stored;
		}
	};
}

function makeDeps(overrides: Partial<RunnerDeps> = {}): RunnerDeps {
	const store = makeStore();
	return {
		session: {} as RunnerDeps['session'],
		did: 'did:plc:test',
		pdsEndpoint: 'https://pds.example.com',
		publicationTarget: {
			kind: 'create',
			input: { name: 'Test pub', url: 'https://test.example/' }
		},
		transform: vi.fn(() => fakeTransform()),
		rehostInlineImage: vi.fn(async () => ({ ref: fakeBlobRef('inline'), width: 800, height: 600 })),
		rehostCoverImage: vi.fn(async () => ({ ref: fakeBlobRef('cover'), width: 1600, height: 1000 })),
		writeOffprintArticlePointer: vi.fn(async () => ({ uri: 'at://x/pointer/y', cid: 'pCid', skipped: false })),
		listExistingArticlePointers: vi.fn(async () => new Map<string, string>()),
		writeOffprintActorProfile: vi.fn(async () => ({ uri: 'at://x/profile/self', cid: 'profCid' })),
		writeDocument: vi.fn(async () => ({
			uri: 'at://x/doc/1',
			cid: 'c',
			skipped: false,
			retargeted: false
		})),
		writePublication: vi.fn(async () => ({
			uri: 'at://did:plc:test/site.standard.publication/3kPUB',
			cid: 'pubCid',
			rkey: '3kPUB'
		})),
		listExistingDocuments: vi.fn(
			async () => new Map<string, { site: string; cid: string; path: string }>()
		),
		loadCheckpoint: store.loadCheckpoint,
		saveCheckpoint: store.saveCheckpoint,
		...overrides
	};
}

// ─────────────────────────────── happy paths ──────────────────────────────────

describe('runMigration — happy path', () => {
	it('writes publication once and processes all posts to completion', async () => {
		const deps = makeDeps();
		const posts = [fakePost('1'), fakePost('2'), fakePost('3')];

		const finalState = await runMigration(deps, posts);

		expect(deps.writePublication).toHaveBeenCalledOnce();
		expect(deps.writeDocument).toHaveBeenCalledTimes(3);
		expect(finalState.phase).toBe('completed');
		expect(finalState.total).toBe(3);
		expect(finalState.done).toBe(3);
		expect(finalState.failed).toBe(0);
		expect(finalState.reports).toHaveLength(3);
	});

	it('fires onUpdate after every post (including the publication-write step)', async () => {
		const onUpdate = vi.fn();
		const deps = makeDeps({ onUpdate });
		const posts = [fakePost('1'), fakePost('2')];

		await runMigration(deps, posts);

		// At minimum: start, publication-done, post-1-done, post-2-done, completed
		expect(onUpdate.mock.calls.length).toBeGreaterThanOrEqual(4);
		const finalCall = onUpdate.mock.calls.at(-1)![0];
		expect(finalCall.phase).toBe('completed');
	});

	it('persists checkpoint after every post', async () => {
		const store = makeStore();
		const deps = makeDeps({
			loadCheckpoint: store.loadCheckpoint,
			saveCheckpoint: store.saveCheckpoint
		});
		const posts = [fakePost('1'), fakePost('2')];

		await runMigration(deps, posts);

		// Saved at least: after publication write + after each post
		expect(store.saveCheckpoint.mock.calls.length).toBeGreaterThanOrEqual(3);
		const finalCheckpoint = store.current!;
		expect(finalCheckpoint.publicationUri).toBe(
			'at://did:plc:test/site.standard.publication/3kPUB'
		);
		expect(finalCheckpoint.completedPostIds).toEqual(['1', '2']);
	});
});

// ───────────────────────────────── resume ──────────────────────────────────────

describe('runMigration — publicationTarget', () => {
	it('uses an existing publication URI without calling writePublication', async () => {
		const deps = makeDeps({
			publicationTarget: {
				kind: 'existing',
				uri: 'at://did:plc:test/site.standard.publication/OFFPRINT-EXISTING'
			}
		});

		await runMigration(deps, [fakePost('1')]);

		expect(deps.writePublication).not.toHaveBeenCalled();
		const writeCall = (deps.writeDocument as ReturnType<typeof vi.fn>).mock.calls[0][1];
		expect(writeCall.publicationUri).toBe(
			'at://did:plc:test/site.standard.publication/OFFPRINT-EXISTING'
		);
	});

	it('user-picked existing target overrides a different URI cached in checkpoint', async () => {
		// User previously auto-created publication X, ran a partial migration,
		// then re-runs and explicitly picks an existing publication Y. The
		// caller's choice MUST win — new posts go to Y, not X.
		const store = makeStore({
			publicationUri: 'at://did:plc:test/site.standard.publication/OLD-AUTO',
			completedPostIds: [],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});
		const deps = makeDeps({
			publicationTarget: {
				kind: 'existing',
				uri: 'at://did:plc:test/site.standard.publication/USER-CHOSE'
			},
			loadCheckpoint: store.loadCheckpoint,
			saveCheckpoint: store.saveCheckpoint
		});

		await runMigration(deps, [fakePost('99')]);

		const writeCall = (deps.writeDocument as ReturnType<typeof vi.fn>).mock.calls[0][1];
		expect(writeCall.publicationUri).toBe(
			'at://did:plc:test/site.standard.publication/USER-CHOSE'
		);
		expect(deps.writePublication).not.toHaveBeenCalled();
	});

	it('"create" target calls writePublication when no checkpoint exists', async () => {
		const deps = makeDeps();
		await runMigration(deps, [fakePost('1')]);
		expect(deps.writePublication).toHaveBeenCalledOnce();
	});
});

describe('runMigration — resume from checkpoint', () => {
	it('reuses an existing publication URI without re-writing', async () => {
		const store = makeStore({
			publicationUri: 'at://did:plc:test/site.standard.publication/EXISTING',
			completedPostIds: [],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});
		const deps = makeDeps({
			loadCheckpoint: store.loadCheckpoint,
			saveCheckpoint: store.saveCheckpoint
		});

		await runMigration(deps, [fakePost('1')]);

		expect(deps.writePublication).not.toHaveBeenCalled();
		const writeCall = (deps.writeDocument as ReturnType<typeof vi.fn>).mock.calls[0][1];
		expect(writeCall.publicationUri).toBe(
			'at://did:plc:test/site.standard.publication/EXISTING'
		);
	});

	it('skips posts whose id is already in completedPostIds', async () => {
		const store = makeStore({
			publicationUri: 'at://x/pub/Y',
			completedPostIds: ['1', '2'],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});
		const deps = makeDeps({
			loadCheckpoint: store.loadCheckpoint,
			saveCheckpoint: store.saveCheckpoint
		});

		const finalState = await runMigration(deps, [fakePost('1'), fakePost('2'), fakePost('3')]);

		expect(deps.writeDocument).toHaveBeenCalledOnce(); // only post 3
		expect(finalState.done).toBe(3);
		expect(finalState.phase).toBe('completed');
	});
});

// ───────────────────────── failure + circuit breaker ──────────────────────────

describe('runMigration — failure handling', () => {
	it('records a failed report when migratePost reports failure and continues', async () => {
		const deps = makeDeps({
			writeDocument: vi.fn(async (_s, input) => {
				const postId = (input.post as SubstackPost).postId;
				if (postId === '2') throw new Error('PDS rejected');
				return { uri: 'at://x/doc/y', cid: 'z', skipped: false, retargeted: false };
			})
		});

		const finalState = await runMigration(deps, [fakePost('1'), fakePost('2'), fakePost('3')]);

		expect(finalState.failed).toBe(1);
		expect(finalState.done).toBe(2);
		expect(finalState.reports).toHaveLength(3);
		expect(finalState.reports.find((r) => r.postId === '2')?.status).toBe('failed');
	});

	it('trips the circuit breaker after 5 consecutive failures and pauses', async () => {
		const deps = makeDeps({
			writeDocument: vi.fn(async () => {
				throw new Error('always fails');
			})
		});
		const posts = Array.from({ length: 10 }, (_, i) => fakePost(String(i + 1)));

		const finalState = await runMigration(deps, posts);

		expect(finalState.phase).toBe('paused');
		expect(finalState.pauseReason).toMatch(/circuit|consecutive/i);
		// Stopped after 5 consecutive failures — not all 10
		expect(deps.writeDocument).toHaveBeenCalledTimes(5);
		expect(finalState.failed).toBe(5);
	});

	it('only counts truly-failed posts in failed; success+skipped count as done', async () => {
		let n = 0;
		const deps = makeDeps({
			writeDocument: vi.fn(async () => {
				n++;
				if (n === 2) return { uri: 'at://x/doc/2', cid: '', skipped: true, retargeted: false };
				if (n === 3) throw new Error('fail');
				return { uri: 'at://x/doc/n', cid: '', skipped: false, retargeted: false };
			})
		});

		const finalState = await runMigration(deps, [
			fakePost('1'),
			fakePost('2'),
			fakePost('3'),
			fakePost('4')
		]);

		expect(finalState.done).toBe(3); // 1 success, 2 skipped, 4 success
		expect(finalState.failed).toBe(1); // 3 failed
		expect(finalState.skipped).toBe(1);
	});
});

// ─────────────────────────── checkpoint isolation ─────────────────────────────

describe('createLocalStorageCheckpointStore — DID isolation', () => {
	// Minimal localStorage polyfill for node test env
	const polyfill = {
		store: new Map<string, string>(),
		getItem(k: string) {
			return polyfill.store.get(k) ?? null;
		},
		setItem(k: string, v: string) {
			polyfill.store.set(k, v);
		},
		removeItem(k: string) {
			polyfill.store.delete(k);
		},
		key(i: number) {
			return Array.from(polyfill.store.keys())[i] ?? null;
		},
		get length() {
			return polyfill.store.size;
		},
		clear() {
			polyfill.store.clear();
		}
	};

	beforeEach(() => {
		polyfill.store.clear();
		(globalThis as unknown as { localStorage: typeof polyfill }).localStorage = polyfill;
	});

	it('writes to a DID-scoped key, not a shared global one', () => {
		const storeA = createLocalStorageCheckpointStore('did:plc:alice');
		storeA.saveCheckpoint({
			publicationUri: 'at://alice/pub',
			completedPostIds: ['1', '2'],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});

		// Alice's checkpoint exists under her DID-keyed slot
		expect(polyfill.getItem('migration:v1:checkpoint:did:plc:alice')).not.toBeNull();
		// No global / un-scoped key gets written
		expect(polyfill.getItem('migration:v1:checkpoint')).toBeNull();
	});

	it('returns null when a different DID asks for the checkpoint', () => {
		const storeA = createLocalStorageCheckpointStore('did:plc:alice');
		storeA.saveCheckpoint({
			publicationUri: 'at://alice/pub',
			completedPostIds: ['1'],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});

		// Bob signs in as a different account — must see no inherited state
		const storeB = createLocalStorageCheckpointStore('did:plc:bob');
		expect(storeB.loadCheckpoint()).toBeNull();
	});

	it('clearCheckpoint only removes the current DID, not other users', () => {
		const storeA = createLocalStorageCheckpointStore('did:plc:alice');
		const storeB = createLocalStorageCheckpointStore('did:plc:bob');
		storeA.saveCheckpoint({
			publicationUri: 'at://a/p',
			completedPostIds: [],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});
		storeB.saveCheckpoint({
			publicationUri: 'at://b/p',
			completedPostIds: [],
			reports: [],
			startedAt: '2024-01-01T00:00:00Z'
		});

		storeA.clearCheckpoint();

		expect(storeA.loadCheckpoint()).toBeNull();
		expect(storeB.loadCheckpoint()).not.toBeNull();
	});
});

describe('clearAllMigrationState', () => {
	const polyfill = {
		store: new Map<string, string>(),
		getItem(k: string) {
			return polyfill.store.get(k) ?? null;
		},
		setItem(k: string, v: string) {
			polyfill.store.set(k, v);
		},
		removeItem(k: string) {
			polyfill.store.delete(k);
		},
		key(i: number) {
			return Array.from(polyfill.store.keys())[i] ?? null;
		},
		get length() {
			return polyfill.store.size;
		},
		clear() {
			polyfill.store.clear();
		}
	};

	beforeEach(() => {
		polyfill.store.clear();
		(globalThis as unknown as { localStorage: typeof polyfill }).localStorage = polyfill;
	});

	it('wipes every migration:* key, sparing unrelated app state', () => {
		polyfill.setItem('migration:v1:checkpoint:did:plc:alice', '{}');
		polyfill.setItem('migration:v1:checkpoint:did:plc:bob', '{}');
		polyfill.setItem('migration:target', 'offprint');
		polyfill.setItem('migration:handle', 'alice.bsky.social');
		polyfill.setItem('some-other-app-state', 'untouched');

		clearAllMigrationState();

		expect(polyfill.getItem('migration:v1:checkpoint:did:plc:alice')).toBeNull();
		expect(polyfill.getItem('migration:v1:checkpoint:did:plc:bob')).toBeNull();
		expect(polyfill.getItem('migration:target')).toBeNull();
		expect(polyfill.getItem('migration:handle')).toBeNull();
		expect(polyfill.getItem('some-other-app-state')).toBe('untouched');
	});
});
