// Per-post orchestration: turn one SubstackPost into one site.standard.document
// record in the user's PDS, with images rehosted as PDS blobs and markdown
// references rewritten to point at the new blobs.
//
// Pipeline:
//   1. Transform HTML → markdown + plaintext + coverImageUrl
//   2. Rehost cover image if present → coverBlob (or null on failure)
//   3. Extract substack-origin image URLs from markdown
//   4. Rehost each inline image → urlMap (original Substack URL → PDS blob URL)
//   5. Rewrite markdown to substitute the URLs
//   6. writeDocument with rewritten markdown + cover blob → at:// URI
//
// Per-image failures do NOT fail the post — they get counted in the report
// with broken-image markers staying in the markdown. Whole-post failures
// (transform throws, writeDocument throws) DO fail the post and surface for
// the runner's circuit-breaker logic.

import type { SubstackPost } from '$lib/substack';
import type { TransformResult } from '$lib/transform';
import type {
	BlobRef,
	DocumentInput,
	ExistingDocumentInfo,
	RecordWriterSession
} from '$lib/atproto';
import type { BlobUploaderSession, RehostResult } from '$lib/images';
import { isSubstackOriginUrl } from '$lib/images';
import {
	markdownToOffprintBlocks,
	type ImageMap
} from '$lib/transform/offprint-blocks';
import { extractInlineImageUrls } from './utils';

export type PostReport = {
	postId: string;
	title: string;
	status: 'success' | 'skipped' | 'failed';
	documentUri?: string;
	coverImageUploaded: boolean;
	inlineImagesUploaded: number;
	inlineImagesFailed: number;
	warnings: string[];
	error?: string;
	durationMs: number;
	finishedAt: string;
};

/**
 * Shared dependencies between migratePost (per-post) and runMigration
 * (top-level). Everything here is needed for one post's pipeline; publication
 * URI lives only on MigratePostDeps since the runner provides it after the
 * one-time publication write.
 */
export type PipelineDeps = {
	session: RecordWriterSession & BlobUploaderSession;
	did: string;
	pdsEndpoint: string;

	// Injected for testability — all default to the real $lib functions in the
	// runner factory; tests inject mocks here.
	transform: (html: string) => TransformResult;
	rehostInlineImage: (
		session: BlobUploaderSession,
		url: string
	) => Promise<RehostResult>;
	rehostCoverImage: (
		session: BlobUploaderSession,
		url: string
	) => Promise<RehostResult | null>;
	writeDocument: (
		session: RecordWriterSession,
		input: DocumentInput,
		options?: { existingDocuments?: Map<string, ExistingDocumentInfo> }
	) => Promise<{
		uri: string;
		cid: string;
		skipped: boolean;
		retargeted: boolean;
		previousSite?: string;
	}>;
	/**
	 * Writes the app.offprint.document.article pointer record that offprint's
	 * indexer follows to discover articles. Called after writeDocument when
	 * the document was actually written (not when it was a same-site idempotent
	 * skip — in that case the pointer is presumed already in place).
	 */
	writeOffprintArticlePointer: (
		session: RecordWriterSession,
		args: { postId: string; documentUri: string; documentCid: string },
		options?: { existingPointers?: Map<string, string> }
	) => Promise<{ uri: string; cid: string; skipped: boolean }>;
};

export type MigratePostDeps = PipelineDeps & {
	publicationUri: string;
	/**
	 * Optional map of rkey → current `site` field for documents already in
	 * the user's PDS. Enables `writeDocument`'s three-state fast path:
	 *   - rkey absent → write fresh
	 *   - rkey at same site as `publicationUri` → skip
	 *   - rkey at DIFFERENT site → overwrite (re-target)
	 * Populated once at runner start via `listExistingDocuments`.
	 */
	existingDocuments?: Map<string, ExistingDocumentInfo>;
	/**
	 * Optional map of rkey → current pointer-doc-CID for app.offprint.document.article
	 * records already in the PDS. Used by writeOffprintArticlePointer to skip
	 * unchanged pointers.
	 */
	existingPointers?: Map<string, string>;
};

export async function migratePost(
	deps: MigratePostDeps,
	post: SubstackPost
): Promise<PostReport> {
	const t0 = performance.now();
	const report: PostReport = {
		postId: post.postId,
		title: post.title,
		status: 'success',
		coverImageUploaded: false,
		inlineImagesUploaded: 0,
		inlineImagesFailed: 0,
		warnings: [],
		durationMs: 0,
		finishedAt: ''
	};

	try {
		// 1. Transform
		const transform = deps.transform(post.bodyHtml);
		report.warnings.push(...transform.warnings);

		// 2. Cover image (optional)
		let coverBlob: BlobRef | null = null;
		if (transform.coverImageUrl) {
			if (!isSubstackOriginUrl(transform.coverImageUrl)) {
				let host = 'external host';
				try {
					host = new URL(transform.coverImageUrl).hostname;
				} catch {
					/* ignore */
				}
				report.warnings.push(
					`Cover image hosted at ${host} not migrated (only Substack-hosted images are rehosted)`
				);
			} else {
				try {
					const coverResult = await deps.rehostCoverImage(deps.session, transform.coverImageUrl);
					if (coverResult) {
						coverBlob = coverResult.ref;
						report.coverImageUploaded = true;
					} else {
						report.warnings.push(
							`Cover image dropped: exceeded 1MB cap after all shrink attempts (${transform.coverImageUrl})`
						);
					}
				} catch (err) {
					report.warnings.push(
						`Cover image rehost failed: ${err instanceof Error ? err.message : String(err)}`
					);
				}
			}
		}

		// 3. Inline images: extract substack-origin URLs from markdown, rehost
		//    each, build the ImageMap the transformer consumes.
		const inlineUrls = extractInlineImageUrls(transform.markdown);
		const imageMap: ImageMap = new Map();

		for (const url of inlineUrls) {
			try {
				const r = await deps.rehostInlineImage(deps.session, url);
				imageMap.set(url, { ref: r.ref, width: r.width, height: r.height });
				report.inlineImagesUploaded++;
			} catch (err) {
				report.inlineImagesFailed++;
				report.warnings.push(
					`Inline image failed (${url}): ${err instanceof Error ? err.message : String(err)}`
				);
			}
		}

		// 4. Markdown → offprint blocks (pure transform, consumes ImageMap)
		const { blocks: items, missingImageUrls, warnings: blockWarnings } =
			markdownToOffprintBlocks(transform.markdown, imageMap);
		report.warnings.push(...blockWarnings);
		if (missingImageUrls.length > 0) {
			report.warnings.push(
				`${missingImageUrls.length} inline image URL(s) had no rehosted blob — skipped in offprint blocks`
			);
		}

		// 5. Write document — pass existingDocuments hint for fast-path
		//    idempotency + retargeting detection.
		const result = await deps.writeDocument(
			deps.session,
			{
				post,
				items,
				plaintext: transform.plaintext,
				coverBlob,
				publicationUri: deps.publicationUri
			},
			deps.existingDocuments ? { existingDocuments: deps.existingDocuments } : undefined
		);

		report.documentUri = result.uri;
		report.status = result.skipped ? 'skipped' : 'success';
		if (result.retargeted) {
			report.warnings.push(
				`Re-targeted to new publication (was at ${result.previousSite ?? '(unknown)'})`
			);
		}

		// 7. Write the app.offprint.document.article pointer so offprint's
		//    indexer can find this document. ALWAYS call — the pointer helper's
		//    internal three-state logic (existingPointers Map lookup) handles
		//    the idempotency: skip when pointer at same CID, overwrite when
		//    pointer at different CID, write when absent. This covers the case
		//    where the document was a same-site idempotent skip but no pointer
		//    record exists yet (e.g. earlier migrations that pre-date pointer
		//    support).
		//
		//    Need a CID though: when writeDocument returned skipped=true, it
		//    didn't fetch the existing CID. Look it up via existingDocuments
		//    map if we have one; otherwise skip the pointer write with a
		//    warning (PDS getRecord would resolve it but isn't worth a round
		//    trip per skipped post).
		// result.cid is now populated for both writes AND skips (listExistingDocuments
		// carries CIDs forward). We always attempt the pointer write — the
		// pointer helper's three-state logic handles idempotency.
		if (result.cid) {
			try {
				await deps.writeOffprintArticlePointer(
					deps.session,
					{
						postId: post.postId,
						documentUri: result.uri,
						documentCid: result.cid
					},
					deps.existingPointers ? { existingPointers: deps.existingPointers } : undefined
				);
			} catch (err) {
				report.warnings.push(
					`Offprint pointer write failed: ${
						err instanceof Error ? err.message : String(err)
					}`
				);
			}
		}
	} catch (err) {
		report.status = 'failed';
		report.error = err instanceof Error ? err.message : String(err);
	}

	report.durationMs = Math.round(performance.now() - t0);
	report.finishedAt = new Date().toISOString();
	return report;
}
