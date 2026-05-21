import { describe, it, expect, vi } from 'vitest';
import { migratePost, type MigratePostDeps, type PostReport } from './migrate-post';
import type { SubstackPost } from '$lib/substack';
import type { TransformResult } from '$lib/transform';
import type { BlobRef } from '$lib/atproto';

function fakePost(overrides: Partial<SubstackPost> = {}): SubstackPost {
	return {
		postId: '12345',
		slug: 'my-essay',
		title: 'My essay',
		subtitle: 'subtitle here',
		postDate: '2024-01-15T10:00:00.000Z',
		audience: 'everyone',
		bodyHtml: '<p>body</p>',
		...overrides
	};
}

function fakeBlobRef(cid = 'bafkreigh-test'): BlobRef {
	return { $type: 'blob', ref: { $link: cid }, mimeType: 'image/jpeg', size: 1000 };
}

function fakeTransformResult(overrides: Partial<TransformResult> = {}): TransformResult {
	return {
		markdown: '# Heading\n\nBody.',
		plaintext: 'Heading Body.',
		coverImageUrl: null,
		embedsConverted: 0,
		warnings: [],
		...overrides
	};
}

function makeDeps(overrides: Partial<MigratePostDeps> = {}): MigratePostDeps {
	return {
		session: {} as MigratePostDeps['session'],
		did: 'did:plc:test',
		pdsEndpoint: 'https://pds.example.com',
		publicationUri: 'at://did:plc:test/site.standard.publication/3kabc',
		transform: vi.fn(() => fakeTransformResult()),
		rehostInlineImage: vi.fn(async () => ({ ref: fakeBlobRef('inline-cid'), width: 800, height: 600 })),
		rehostCoverImage: vi.fn(async () => ({ ref: fakeBlobRef('cover-cid'), width: 1600, height: 1000 })),
		writeOffprintArticlePointer: vi.fn(async () => ({ uri: 'at://x/pointer/y', cid: 'pCid', skipped: false })),
		writeDocument: vi.fn(async () => ({
			uri: 'at://did:plc:test/site.standard.document/subst-12345',
			cid: 'docCid',
			skipped: false,
			retargeted: false
		})),
		...overrides
	};
}

describe('migratePost — happy path', () => {
	it('produces a success report with the document URI', async () => {
		const report = await migratePost(makeDeps(), fakePost());
		expect(report.status).toBe('success');
		expect(report.documentUri).toBe('at://did:plc:test/site.standard.document/subst-12345');
		expect(report.error).toBeUndefined();
	});

	it('reports skipped when writeDocument returns skipped=true (idempotent re-run)', async () => {
		const deps = makeDeps({
			writeDocument: vi.fn(async () => ({
				uri: 'at://did:plc:test/site.standard.document/subst-12345',
				cid: '',
				skipped: true,
			retargeted: false
			}))
		});
		const report = await migratePost(deps, fakePost());
		expect(report.status).toBe('skipped');
	});
});

describe('migratePost — cover image', () => {
	it('rehosts the cover when transform finds one and includes it in writeDocument input', async () => {
		const coverUrl = 'https://substack-post-media.s3.amazonaws.com/cover.jpg';
		const coverBlob = fakeBlobRef('cover-cid');
		const writeDocument = vi.fn<MigratePostDeps['writeDocument']>(async () => ({
			uri: 'X',
			cid: 'Y',
			skipped: false,
			retargeted: false
		}));
		const deps = makeDeps({
			transform: vi.fn(() => fakeTransformResult({ coverImageUrl: coverUrl })),
			rehostCoverImage: vi.fn(async () => ({ ref: coverBlob, width: 1600, height: 900 })),
			writeDocument
		});

		const report = await migratePost(deps, fakePost());

		expect(deps.rehostCoverImage).toHaveBeenCalledOnce();
		const writeCall = writeDocument.mock.calls[0][1];
		expect(writeCall.coverBlob).toEqual(coverBlob);
		expect(report.coverImageUploaded).toBe(true);
	});

	it('warns when cover rehost returns null and still writes the document', async () => {
		const deps = makeDeps({
			transform: vi.fn(() =>
				fakeTransformResult({
					coverImageUrl: 'https://substack-post-media.s3.amazonaws.com/cover.jpg'
				})
			),
			rehostCoverImage: vi.fn(async () => null)
		});

		const report = await migratePost(deps, fakePost());

		expect(report.coverImageUploaded).toBe(false);
		expect(report.warnings.some((w) => w.toLowerCase().includes('cover'))).toBe(true);
		expect(report.status).toBe('success');
	});
});

describe('migratePost — inline images', () => {
	it('rehosts each substack-origin inline image and emits block.image entries with resolved blob refs', async () => {
		const url1 = 'https://substack-post-media.s3.amazonaws.com/a.jpg';
		const url2 = 'https://substack-post-media.s3.amazonaws.com/b.jpg';
		const md = `Hello.

![](${url1})

Middle.

![](${url2})`;

		const writeDocument = vi.fn<MigratePostDeps['writeDocument']>(async () => ({
			uri: 'X',
			cid: 'Y',
			skipped: false,
			retargeted: false
		}));
		const deps = makeDeps({
			transform: vi.fn(() => fakeTransformResult({ markdown: md })),
			rehostInlineImage: vi.fn(async (_s, url) => ({
				ref: fakeBlobRef(url.includes('a.jpg') ? 'cidA' : 'cidB'),
				width: 1200,
				height: 800
			})),
			writeDocument
		});

		await migratePost(deps, fakePost());

		const items = writeDocument.mock.calls[0][1].items as Array<{ $type: string; image?: { ref: { $link: string } } }>;
		const imageBlocks = items.filter((b) => b.$type === 'app.offprint.block.image');
		expect(imageBlocks).toHaveLength(2);
		const cids = imageBlocks.map((b) => b.image!.ref.$link).sort();
		expect(cids).toEqual(['cidA', 'cidB']);
	});

	it('rehosts a duplicate image URL only once', async () => {
		const url = 'https://substack-post-media.s3.amazonaws.com/x.jpg';
		const deps = makeDeps({
			transform: vi.fn(() =>
				fakeTransformResult({ markdown: `![](${url})\n\n![](${url})` })
			)
		});

		await migratePost(deps, fakePost());

		expect(deps.rehostInlineImage).toHaveBeenCalledOnce();
	});

	it('continues on per-image failures and records the count in the report', async () => {
		const md = `![](https://substack-post-media.s3.amazonaws.com/a.jpg)

![](https://substack-post-media.s3.amazonaws.com/b.jpg)`;
		const deps = makeDeps({
			transform: vi.fn(() => fakeTransformResult({ markdown: md })),
			rehostInlineImage: vi.fn(async (_s, url) => {
				if (url.includes('b.jpg')) throw new Error('proxy 502');
				return { ref: fakeBlobRef('cidA'), width: 100, height: 100 };
			})
		});

		const report = await migratePost(deps, fakePost());

		expect(report.inlineImagesUploaded).toBe(1);
		expect(report.inlineImagesFailed).toBe(1);
		expect(report.status).toBe('success'); // post itself still succeeds
	});

	it('does not attempt to rehost non-Substack image URLs', async () => {
		const md = `![](https://example.com/x.jpg)`;
		const deps = makeDeps({
			transform: vi.fn(() => fakeTransformResult({ markdown: md }))
		});

		await migratePost(deps, fakePost());

		expect(deps.rehostInlineImage).not.toHaveBeenCalled();
	});
});

describe('migratePost — failure path', () => {
	it('returns status=failed with the error message when writeDocument throws', async () => {
		const deps = makeDeps({
			writeDocument: vi.fn(async () => {
				throw new Error('PDS 500 internal');
			})
		});

		const report = await migratePost(deps, fakePost());

		expect(report.status).toBe('failed');
		expect(report.error).toContain('PDS 500');
	});

	it('returns status=failed when transform throws', async () => {
		const deps = makeDeps({
			transform: vi.fn(() => {
				throw new Error('bad HTML');
			})
		});

		const report = await migratePost(deps, fakePost());

		expect(report.status).toBe('failed');
		expect(report.error).toContain('bad HTML');
	});
});

describe('migratePost — report shape', () => {
	it('includes durationMs as a non-negative number', async () => {
		const report = await migratePost(makeDeps(), fakePost());
		expect(report.durationMs).toBeGreaterThanOrEqual(0);
		expect(report.durationMs).toBeLessThan(60_000);
	});

	it('carries postId, title, and timestamp', async () => {
		const post = fakePost({ postId: '999', title: 'X' });
		const report = await migratePost(makeDeps(), post);
		expect(report.postId).toBe('999');
		expect(report.title).toBe('X');
		expect(typeof report.finishedAt).toBe('string'); // ISO8601
	});
});
