import { describe, it, expect, vi } from 'vitest';
import {
	rkeyForPost,
	buildPublicationRecord,
	buildDocumentRecord,
	buildArticlePointerRecord,
	buildActorProfileRecord,
	writePublication,
	writeDocument,
	writeOffprintArticlePointer,
	writeOffprintActorProfile,
	listExistingDocumentRkeys,
	listExistingArticlePointers,
	countDocumentsByPublication,
	DOCUMENT_COLLECTION,
	PUBLICATION_COLLECTION,
	MARKDOWN_CONTENT_TYPE,
	type RecordWriterSession,
	type DocumentInput
} from './index';
import type { SubstackPost } from '$lib/substack';

function fakePost(overrides: Partial<SubstackPost> = {}): SubstackPost {
	return {
		postId: '12345',
		slug: 'my-essay-abc123',
		title: 'My essay',
		subtitle: 'A short subtitle',
		postDate: '2024-01-15T10:00:00.000Z',
		audience: 'everyone',
		bodyHtml: '<p>body</p>',
		...overrides
	};
}

function fakeDocInput(overrides: Partial<DocumentInput> = {}): DocumentInput {
	return {
		post: fakePost(),
		items: [
			{ $type: 'app.offprint.block.heading', level: 2, plaintext: 'heading' },
			{ $type: 'app.offprint.block.text', plaintext: 'body.' }
		],
		plaintext: 'heading body.',
		coverBlob: null,
		publicationUri: 'at://did:plc:abc/site.standard.publication/3kabc',
		...overrides
	};
}

function fakeBlob() {
	return {
		$type: 'blob' as const,
		ref: { $link: 'bafkreigh2akiscaildc3' },
		mimeType: 'image/jpeg',
		size: 12345
	};
}

/**
 * Minimal mock matching RecordWriterSession structurally. Each repo method is
 * a vi.fn() so tests can assert calls and control return values.
 */
function makeMockSession(did = 'did:plc:phillipsobrien'): RecordWriterSession & {
	mocks: {
		createRecord: ReturnType<typeof vi.fn>;
		putRecord: ReturnType<typeof vi.fn>;
		getRecord: ReturnType<typeof vi.fn>;
		listRecords: ReturnType<typeof vi.fn>;
	};
} {
	const createRecord = vi.fn();
	const putRecord = vi.fn();
	const getRecord = vi.fn();
	const listRecords = vi.fn();
	return {
		did,
		com: {
			atproto: { repo: { createRecord, putRecord, getRecord, listRecords } }
		},
		mocks: { createRecord, putRecord, getRecord, listRecords }
	};
}

describe('rkeyForPost', () => {
	it('produces a deterministic subst-prefixed rkey from a Substack post id', () => {
		expect(rkeyForPost('12345')).toBe('subst-12345');
	});

	it('is idempotent — same input always returns same output', () => {
		expect(rkeyForPost('abc')).toBe(rkeyForPost('abc'));
	});
});

describe('buildPublicationRecord', () => {
	it('includes required fields ($type, name, url)', () => {
		const r = buildPublicationRecord({ name: 'Phillips Writes', url: 'https://phillips.example/' });
		expect(r).toEqual({
			$type: 'site.standard.publication',
			name: 'Phillips Writes',
			url: 'https://phillips.example/'
		});
	});

	it('includes description when provided', () => {
		const r = buildPublicationRecord({
			name: 'P',
			url: 'https://p.example/',
			description: 'About history'
		});
		expect(r.description).toBe('About history');
	});

	it('omits description when not provided', () => {
		const r = buildPublicationRecord({ name: 'P', url: 'https://p.example/' });
		expect(r).not.toHaveProperty('description');
	});
});

describe('buildDocumentRecord — required fields', () => {
	it('sets $type, site, title, publishedAt, textContent, content (single object with offprint NSID)', () => {
		const r = buildDocumentRecord(fakeDocInput());
		expect(r.$type).toBe('site.standard.document');
		expect(r.site).toBe('at://did:plc:abc/site.standard.publication/3kabc');
		expect(r.title).toBe('My essay');
		expect(r.publishedAt).toBe('2024-01-15T10:00:00.000Z');
		expect(r.textContent).toBe('heading body.');
		// content is a SINGLE object, not an array — see project memory entry
		// "project-standard-site-record-shape" for why.
		expect(r.content).toEqual({
			$type: 'app.offprint.content',
			items: [
				{ $type: 'app.offprint.block.heading', level: 2, plaintext: 'heading' },
				{ $type: 'app.offprint.block.text', plaintext: 'body.' }
			]
		});
	});

	it('uses the app.offprint.content NSID for the content union member', () => {
		const r = buildDocumentRecord(fakeDocInput());
		expect(r.content.$type).toBe('app.offprint.content');
	});

	it('passes items array through unchanged', () => {
		const items = [{ $type: 'app.offprint.block.text', plaintext: 'one' }];
		const r = buildDocumentRecord(fakeDocInput({ items }));
		expect(r.content.items).toBe(items);
	});
});

describe('buildDocumentRecord — optional fields', () => {
	it('sets description from post.subtitle when present', () => {
		const r = buildDocumentRecord(fakeDocInput({ post: fakePost({ subtitle: 'A subtitle' }) }));
		expect(r.description).toBe('A subtitle');
	});

	it('omits description when subtitle is empty string', () => {
		const r = buildDocumentRecord(fakeDocInput({ post: fakePost({ subtitle: '' }) }));
		expect(r).not.toHaveProperty('description');
	});

	it('sets path to offprint-style /a/<rkey>-<slug> when slug present', () => {
		const r = buildDocumentRecord(
			fakeDocInput({ post: fakePost({ postId: '12345', slug: 'my-essay-abc123' }) })
		);
		expect(r.path).toBe('/a/subst-12345-my-essay-abc123');
	});

	it('uses /a/<rkey> when slug is empty (rkey alone is still a valid path)', () => {
		const r = buildDocumentRecord(
			fakeDocInput({ post: fakePost({ postId: '99', slug: '' }) })
		);
		expect(r.path).toBe('/a/subst-99');
	});

	it('attaches coverImage when coverBlob provided', () => {
		const r = buildDocumentRecord(fakeDocInput({ coverBlob: fakeBlob() }));
		expect(r.coverImage).toEqual(fakeBlob());
	});

	it('omits coverImage when coverBlob is null', () => {
		const r = buildDocumentRecord(fakeDocInput({ coverBlob: null }));
		expect(r).not.toHaveProperty('coverImage');
	});
});

describe('buildDocumentRecord — textContent contract', () => {
	it('puts plaintext in textContent (never markdown)', () => {
		const r = buildDocumentRecord(fakeDocInput({ plaintext: 'bold heading' }));
		expect(r.textContent).toBe('bold heading');
		expect(r.textContent).not.toContain('#');
		expect(r.textContent).not.toContain('*');
	});
});

describe('writePublication', () => {
	it('calls createRecord on the publication collection and returns uri/cid/rkey', async () => {
		const session = makeMockSession();
		session.mocks.createRecord.mockResolvedValue({
			data: {
				uri: 'at://did:plc:phillipsobrien/site.standard.publication/3kxyz',
				cid: 'bafyrec...'
			}
		});

		const result = await writePublication(session, {
			name: 'Phillips Writes',
			url: 'https://phillips.example/'
		});

		expect(session.mocks.createRecord).toHaveBeenCalledOnce();
		const call = session.mocks.createRecord.mock.calls[0][0];
		expect(call.repo).toBe('did:plc:phillipsobrien');
		expect(call.collection).toBe(PUBLICATION_COLLECTION);
		expect(call.record).toMatchObject({
			$type: 'site.standard.publication',
			name: 'Phillips Writes',
			url: 'https://phillips.example/'
		});

		expect(result.uri).toBe('at://did:plc:phillipsobrien/site.standard.publication/3kxyz');
		expect(result.rkey).toBe('3kxyz');
	});
});

describe('writeDocument — idempotency', () => {
	it('skips writing when getRecord finds an existing record', async () => {
		const session = makeMockSession();
		session.mocks.getRecord.mockResolvedValue({
			data: {
				uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-12345',
				cid: 'bafyrec...',
				value: { $type: 'site.standard.document' }
			}
		});

		const result = await writeDocument(session, fakeDocInput());

		expect(session.mocks.getRecord).toHaveBeenCalledOnce();
		expect(session.mocks.putRecord).not.toHaveBeenCalled();
		expect(result.skipped).toBe(true);
		expect(result.uri).toBe('at://did:plc:phillipsobrien/site.standard.document/subst-12345');
	});

	it('writes via putRecord with deterministic rkey when getRecord throws (not found)', async () => {
		const session = makeMockSession();
		session.mocks.getRecord.mockRejectedValue(new Error('RecordNotFound'));
		session.mocks.putRecord.mockResolvedValue({
			data: {
				uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-12345',
				cid: 'bafyrec-new'
			}
		});

		const result = await writeDocument(session, fakeDocInput());

		expect(session.mocks.getRecord).toHaveBeenCalledOnce();
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		const putCall = session.mocks.putRecord.mock.calls[0][0];
		expect(putCall.repo).toBe('did:plc:phillipsobrien');
		expect(putCall.collection).toBe(DOCUMENT_COLLECTION);
		expect(putCall.rkey).toBe('subst-12345');
		expect(putCall.record.$type).toBe('site.standard.document');

		expect(result.skipped).toBe(false);
		expect(result.uri).toBe('at://did:plc:phillipsobrien/site.standard.document/subst-12345');
	});

	it('uses the same rkey for the same post_id across runs', async () => {
		const session = makeMockSession();
		session.mocks.getRecord.mockRejectedValue(new Error('RecordNotFound'));
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: '', cid: '' }
		});

		await writeDocument(session, fakeDocInput({ post: fakePost({ postId: 'abc' }) }));
		await writeDocument(session, fakeDocInput({ post: fakePost({ postId: 'abc' }) }));

		expect(session.mocks.putRecord.mock.calls[0][0].rkey).toBe('subst-abc');
		expect(session.mocks.putRecord.mock.calls[1][0].rkey).toBe('subst-abc');
	});
});

describe('listExistingDocumentRkeys', () => {
	it('returns an empty set when collection has no records', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({ data: { records: [] } });

		const rkeys = await listExistingDocumentRkeys(session);
		expect(rkeys.size).toBe(0);
		expect(session.mocks.listRecords).toHaveBeenCalledOnce();
	});

	it('extracts the rkey segment from each at:// URI', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({
			data: {
				records: [
					{ uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-1', value: {} },
					{ uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-2', value: {} },
					{ uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-3', value: {} }
				]
			}
		});

		const rkeys = await listExistingDocumentRkeys(session);
		expect(rkeys).toEqual(new Set(['subst-1', 'subst-2', 'subst-3']));
	});

	it('paginates through multiple cursors and dedupes', async () => {
		const session = makeMockSession();
		session.mocks.listRecords
			.mockResolvedValueOnce({
				data: {
					cursor: 'cursor1',
					records: [
						{ uri: 'at://did:plc:x/coll/a', value: {} },
						{ uri: 'at://did:plc:x/coll/b', value: {} }
					]
				}
			})
			.mockResolvedValueOnce({
				data: {
					records: [
						{ uri: 'at://did:plc:x/coll/c', value: {} },
						{ uri: 'at://did:plc:x/coll/b', value: {} } // duplicate
					]
				}
			});

		const rkeys = await listExistingDocumentRkeys(session);
		expect(rkeys).toEqual(new Set(['a', 'b', 'c']));
		expect(session.mocks.listRecords).toHaveBeenCalledTimes(2);
	});

	it('queries the correct collection (site.standard.document)', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({ data: { records: [] } });

		await listExistingDocumentRkeys(session);
		const call = session.mocks.listRecords.mock.calls[0][0];
		expect(call.collection).toBe('site.standard.document');
		expect(call.repo).toBe('did:plc:phillipsobrien');
	});
});

describe('writeDocument — existingDocuments fast path', () => {
	const docInput = (publicationUri: string, postId = '12345') => ({
		post: {
			postId,
			slug: 'x',
			title: 't',
			subtitle: '',
			postDate: '2024-01-01T00:00:00.000Z',
			audience: 'everyone',
			bodyHtml: '<p>x</p>'
		},
		items: [{ $type: 'app.offprint.block.text', plaintext: 'x' }],
		plaintext: 'x',
		coverBlob: null,
		publicationUri
	});

	// What buildDocumentRecord produces for the slug='x', postId='12345' input above.
	const expectedPath = '/a/subst-12345-x';

	it('absent rkey → writes fresh', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://x/y/z', cid: 'c' }
		});
		const existingDocuments = new Map<string, { site: string; cid: string; path: string }>();

		const result = await writeDocument(session, docInput('at://x/pub/A'), {
			existingDocuments
		});

		expect(result.skipped).toBe(false);
		expect(result.retargeted).toBe(false);
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		expect(session.mocks.getRecord).not.toHaveBeenCalled();
	});

	it('rkey present at SAME publication AND SAME path → skips (true idempotent)', async () => {
		const session = makeMockSession();
		const existingDocuments = new Map([
			['subst-12345', { site: 'at://x/pub/A', cid: 'existingCid', path: expectedPath }]
		]);

		const result = await writeDocument(session, docInput('at://x/pub/A'), {
			existingDocuments
		});

		expect(result.skipped).toBe(true);
		expect(result.retargeted).toBe(false);
		// CID is now propagated from existingDocuments so callers can use it
		// for related operations (e.g. writing an offprint pointer record).
		expect(result.cid).toBe('existingCid');
		expect(session.mocks.putRecord).not.toHaveBeenCalled();
		expect(session.mocks.getRecord).not.toHaveBeenCalled();
	});

	it('rkey present at SAME publication but DIFFERENT path → overwrites (not retargeted)', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://x/y/z', cid: 'newCid' }
		});
		// Existing record has a stale /p/<slug> path; new write should overwrite
		// with /a/<rkey>-<slug>. Site unchanged.
		const existingDocuments = new Map([
			['subst-12345', { site: 'at://x/pub/A', cid: 'oldCid', path: '/p/x' }]
		]);

		const result = await writeDocument(session, docInput('at://x/pub/A'), {
			existingDocuments
		});

		expect(result.skipped).toBe(false);
		expect(result.retargeted).toBe(false); // same site — retargeted is for site changes only
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
	});

	it('rkey present at DIFFERENT publication → overwrites and flags retargeted', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: {
				uri: 'at://did:plc:phillipsobrien/site.standard.document/subst-12345',
				cid: 'newCid'
			}
		});
		// rkey exists at /pub/OLD but user picked /pub/NEW
		const existingDocuments = new Map([
			['subst-12345', { site: 'at://x/pub/OLD', cid: 'oldCid', path: expectedPath }]
		]);

		const result = await writeDocument(session, docInput('at://x/pub/NEW'), {
			existingDocuments
		});

		expect(result.skipped).toBe(false);
		expect(result.retargeted).toBe(true);
		expect(result.previousSite).toBe('at://x/pub/OLD');
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		// The written record's site field should be the new target
		const putCall = session.mocks.putRecord.mock.calls[0][0];
		expect((putCall.record as { site: string }).site).toBe('at://x/pub/NEW');
	});
});

describe('countDocumentsByPublication', () => {
	it('tallies documents by their site field', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({
			data: {
				records: [
					{ uri: 'at://x/coll/1', value: { site: 'at://x/pub/A' } },
					{ uri: 'at://x/coll/2', value: { site: 'at://x/pub/A' } },
					{ uri: 'at://x/coll/3', value: { site: 'at://x/pub/B' } }
				]
			}
		});

		const counts = await countDocumentsByPublication(session);
		expect(counts.get('at://x/pub/A')).toBe(2);
		expect(counts.get('at://x/pub/B')).toBe(1);
		expect(counts.size).toBe(2);
	});

	it('ignores records whose site field is missing or non-string', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({
			data: {
				records: [
					{ uri: 'at://x/coll/1', value: { site: 'at://x/pub/A' } },
					{ uri: 'at://x/coll/2', value: {} }, // no site
					{ uri: 'at://x/coll/3', value: { site: 42 } } // wrong type
				]
			}
		});

		const counts = await countDocumentsByPublication(session);
		expect(counts.get('at://x/pub/A')).toBe(1);
		expect(counts.size).toBe(1);
	});

	it('returns an empty map for an empty collection', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({ data: { records: [] } });

		const counts = await countDocumentsByPublication(session);
		expect(counts.size).toBe(0);
	});

	it('paginates through cursors and merges counts', async () => {
		const session = makeMockSession();
		session.mocks.listRecords
			.mockResolvedValueOnce({
				data: {
					cursor: 'c1',
					records: [{ uri: 'at://x/coll/a', value: { site: 'at://x/pub/A' } }]
				}
			})
			.mockResolvedValueOnce({
				data: {
					records: [
						{ uri: 'at://x/coll/b', value: { site: 'at://x/pub/A' } },
						{ uri: 'at://x/coll/c', value: { site: 'at://x/pub/B' } }
					]
				}
			});

		const counts = await countDocumentsByPublication(session);
		expect(counts.get('at://x/pub/A')).toBe(2);
		expect(counts.get('at://x/pub/B')).toBe(1);
	});
});

// ─────────────────── app.offprint.document.article pointer ───────────────────

describe('buildArticlePointerRecord', () => {
	it('produces a strongRef-shaped pointer with the right $types', () => {
		const r = buildArticlePointerRecord(
			'at://did:plc:x/site.standard.document/subst-1',
			'bafyrec123'
		);
		expect(r).toEqual({
			$type: 'app.offprint.document.article',
			document: {
				$type: 'com.atproto.repo.strongRef',
				uri: 'at://did:plc:x/site.standard.document/subst-1',
				cid: 'bafyrec123'
			}
		});
	});
});

describe('listExistingArticlePointers', () => {
	it('returns a Map<rkey, document-cid> from each pointer record', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({
			data: {
				records: [
					{
						uri: 'at://x/app.offprint.document.article/subst-1',
						value: {
							$type: 'app.offprint.document.article',
							document: { $type: 'com.atproto.repo.strongRef', uri: 'at://x/site.standard.document/subst-1', cid: 'cidA' }
						}
					},
					{
						uri: 'at://x/app.offprint.document.article/subst-2',
						value: {
							document: { uri: 'at://x/site.standard.document/subst-2', cid: 'cidB' }
						}
					}
				]
			}
		});

		const pointers = await listExistingArticlePointers(session);
		expect(pointers.get('subst-1')).toBe('cidA');
		expect(pointers.get('subst-2')).toBe('cidB');
		expect(pointers.size).toBe(2);
	});

	it('queries the right collection', async () => {
		const session = makeMockSession();
		session.mocks.listRecords.mockResolvedValue({ data: { records: [] } });
		await listExistingArticlePointers(session);
		expect(session.mocks.listRecords.mock.calls[0][0].collection).toBe(
			'app.offprint.document.article'
		);
	});
});

describe('writeOffprintArticlePointer — three states (fast path)', () => {
	const baseArgs = {
		postId: '12345',
		documentUri: 'at://did:plc:phillipsobrien/site.standard.document/subst-12345',
		documentCid: 'docCidV1'
	};

	it('absent rkey → writes fresh', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://x/coll/subst-12345', cid: 'pointerCid' }
		});
		const existingPointers = new Map<string, string>();

		const result = await writeOffprintArticlePointer(session, baseArgs, { existingPointers });

		expect(result.skipped).toBe(false);
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		const call = session.mocks.putRecord.mock.calls[0][0];
		expect(call.collection).toBe('app.offprint.document.article');
		expect(call.rkey).toBe('subst-12345');
		expect((call.record as { document: { cid: string; uri: string } }).document).toEqual({
			$type: 'com.atproto.repo.strongRef',
			uri: baseArgs.documentUri,
			cid: 'docCidV1'
		});
	});

	it('rkey at same CID → skips (truly idempotent)', async () => {
		const session = makeMockSession();
		const existingPointers = new Map([['subst-12345', 'docCidV1']]);

		const result = await writeOffprintArticlePointer(session, baseArgs, { existingPointers });

		expect(result.skipped).toBe(true);
		expect(session.mocks.putRecord).not.toHaveBeenCalled();
	});

	it('rkey at different CID → overwrites with new CID', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://x/coll/subst-12345', cid: 'newPointerCid' }
		});
		// Pointer exists but pointing at an OLD doc CID (document was retargeted/updated)
		const existingPointers = new Map([['subst-12345', 'docCidV0_old']]);

		const result = await writeOffprintArticlePointer(session, baseArgs, { existingPointers });

		expect(result.skipped).toBe(false);
		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		const written = session.mocks.putRecord.mock.calls[0][0].record as {
			document: { cid: string };
		};
		expect(written.document.cid).toBe('docCidV1');
	});

	it('uses the same rkey as the target document (subst-{postId})', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({ data: { uri: '', cid: '' } });
		await writeOffprintArticlePointer(session, baseArgs, { existingPointers: new Map() });
		expect(session.mocks.putRecord.mock.calls[0][0].rkey).toBe('subst-12345');
	});
});

// ─────────────────────── app.offprint.actor.profile ──────────────────────────

describe('buildActorProfileRecord', () => {
	it('produces a minimal $type + createdAt record', () => {
		const fixed = new Date('2026-05-21T12:00:00.000Z');
		const r = buildActorProfileRecord(fixed);
		expect(r).toEqual({
			$type: 'app.offprint.actor.profile',
			createdAt: '2026-05-21T12:00:00.000Z'
		});
	});

	it('defaults createdAt to now', () => {
		const r = buildActorProfileRecord();
		const parsed = new Date(r.createdAt);
		expect(Number.isFinite(parsed.getTime())).toBe(true);
		expect(Math.abs(Date.now() - parsed.getTime())).toBeLessThan(5000);
	});
});

describe('writeOffprintActorProfile', () => {
	it('uses putRecord with deterministic rkey `self`', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://did:plc:phillipsobrien/app.offprint.actor.profile/self', cid: 'profileCid' }
		});

		await writeOffprintActorProfile(session);

		expect(session.mocks.putRecord).toHaveBeenCalledOnce();
		const call = session.mocks.putRecord.mock.calls[0][0];
		expect(call.collection).toBe('app.offprint.actor.profile');
		expect(call.rkey).toBe('self');
	});

	it('idempotent: re-calling overwrites the same record', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({
			data: { uri: 'at://x/y/self', cid: 'c' }
		});

		await writeOffprintActorProfile(session);
		await writeOffprintActorProfile(session);

		expect(session.mocks.putRecord).toHaveBeenCalledTimes(2);
		// Both calls target the same rkey
		const calls = session.mocks.putRecord.mock.calls.map((c) => c[0].rkey);
		expect(calls).toEqual(['self', 'self']);
	});

	it('writes a record whose $type is app.offprint.actor.profile', async () => {
		const session = makeMockSession();
		session.mocks.putRecord.mockResolvedValue({ data: { uri: '', cid: '' } });

		await writeOffprintActorProfile(session);

		const written = session.mocks.putRecord.mock.calls[0][0].record;
		expect((written as { $type: string }).$type).toBe('app.offprint.actor.profile');
		expect(written).toHaveProperty('createdAt');
	});
});
