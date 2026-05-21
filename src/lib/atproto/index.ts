// Record writer for the site.standard.* long-form lexicons.
//
// Writes one of:
//   - site.standard.publication (once per migration; cached caller-side)
//   - site.standard.document (per post, dual-body: textContent plaintext +
//     content[0] markdown via site.standard.content.markdown)
//
// Idempotency: documents use deterministic `subst-{post_id}` rkeys, so
// re-running on the same archive is a no-op. The writer performs a getRecord
// pre-check before each putRecord to skip already-migrated posts even when
// the local checkpoint is missing (e.g. cleared cache, different device).
//
// Decoupling: writers take a structural `RecordWriterSession` rather than a
// concrete OAuthSession class. This keeps the unit tests session-free and
// makes the runtime substitution trivial — the real OAuthSession returned by
// $lib/auth has all three methods through its Agent inheritance.

import type { SubstackPost } from '$lib/substack';

export const PUBLICATION_COLLECTION = 'site.standard.publication';
export const DOCUMENT_COLLECTION = 'site.standard.document';
/**
 * Pointer record collection — offprint's indexer reads this to discover
 * articles. Each record carries a `com.atproto.repo.strongRef` to the actual
 * `site.standard.document` record holding the content.
 *
 * Without these pointers, offprint silently skips externally-written documents
 * even when the `content.$type` is `app.offprint.content`. Verified by
 * comparison between pixeline.be (has pointers, articles surface in offprint)
 * and h3hhckvxaa7hldrjqpcbfhru (no pointers, articles invisible in offprint).
 */
export const ARTICLE_POINTER_COLLECTION = 'app.offprint.document.article';
/**
 * NSID for the `content` union member offprint reads. Verified against the
 * offprint maintainer's reference document. See `project-offprint-content-blocks`
 * memory for the full block + facet schema that goes inside `content.items`.
 */
export const OFFPRINT_CONTENT_TYPE = 'app.offprint.content';

/** @deprecated Earlier wrong assumption — see project-standard-site-record-shape memory. */
export const MARKDOWN_CONTENT_TYPE = 'site.standard.content.markdown';
/** @deprecated */
export const MARKDOWN_VERSION = '1.0' as const;

/**
 * atproto blob reference shape as it lives inside a record. The runtime
 * value from session.com.atproto.repo.uploadBlob() returns this shape under
 * `data.blob` — pass it straight into the document builder.
 */
export type BlobRef = {
	$type: 'blob';
	ref: { $link: string };
	mimeType: string;
	size: number;
};

export type PublicationInput = {
	name: string;
	url: string;
	description?: string;
};

export type PublicationRecord = {
	$type: 'site.standard.publication';
	name: string;
	url: string;
	description?: string;
};

export type DocumentInput = {
	post: SubstackPost;
	/**
	 * Pre-built offprint content blocks. The runner converts markdown into
	 * these via `markdownToOffprintBlocks` so this module stays pure and
	 * agnostic of the source format. See `$lib/transform/offprint-blocks`.
	 */
	items: unknown[];
	/** Plaintext fallback for non-offprint readers (e.g. Pckt, Leaflet metadata). */
	plaintext: string;
	/** Cover image blob ref (from $lib/images) or null when no cover */
	coverBlob: BlobRef | null;
	/** at:// URI of the publication record this document belongs to */
	publicationUri: string;
};

export type DocumentRecord = {
	$type: 'site.standard.document';
	site: string;
	title: string;
	publishedAt: string;
	textContent: string;
	/**
	 * Single union-member object (NOT an array). The lexicon field is an
	 * open union; offprint reads `app.offprint.content`. See
	 * `project-standard-site-record-shape` memory for the shape correction.
	 */
	content: {
		$type: typeof OFFPRINT_CONTENT_TYPE;
		items: unknown[];
	};
	description?: string;
	path?: string;
	coverImage?: BlobRef;
};

/**
 * Structural interface for the atproto repo operations we need. OAuthSession
 * from `@atproto/oauth-client-browser` satisfies this through its Agent
 * inheritance — call sites just pass `session`.
 */
export type RecordWriterSession = {
	did: string;
	com: {
		atproto: {
			repo: {
				createRecord(input: {
					repo: string;
					collection: string;
					rkey?: string;
					record: Record<string, unknown>;
				}): Promise<{ data: { uri: string; cid: string } }>;
				putRecord(input: {
					repo: string;
					collection: string;
					rkey: string;
					record: Record<string, unknown>;
				}): Promise<{ data: { uri: string; cid: string } }>;
				getRecord(params: {
					repo: string;
					collection: string;
					rkey: string;
				}): Promise<{ data: { uri: string; cid?: string; value: Record<string, unknown> } }>;
				listRecords(params: {
					repo: string;
					collection: string;
					limit?: number;
					cursor?: string;
				}): Promise<{
					data: {
						cursor?: string;
						records: Array<{ uri: string; cid?: string; value: Record<string, unknown> }>;
					};
				}>;
			};
		};
	};
};

/** Deterministic rkey from Substack numeric post id. */
export function rkeyForPost(postId: string): string {
	return `subst-${postId}`;
}

export function buildPublicationRecord(input: PublicationInput): PublicationRecord {
	const record: PublicationRecord = {
		$type: 'site.standard.publication',
		name: input.name,
		url: input.url
	};
	if (input.description) record.description = input.description;
	return record;
}

export function buildDocumentRecord(input: DocumentInput): DocumentRecord {
	const { post, items, plaintext, coverBlob, publicationUri } = input;
	const record: DocumentRecord = {
		$type: 'site.standard.document',
		site: publicationUri,
		title: post.title,
		publishedAt: post.postDate,
		textContent: plaintext,
		content: {
			$type: OFFPRINT_CONTENT_TYPE,
			items
		}
	};
	if (post.subtitle) record.description = post.subtitle;
	// Path format is offprint's convention: /a/<document-rkey>-<slug>.
	// Verified against aka.dad, pixeline.be, and a fresh offprint-native
	// document on atproto.brussels. Empirically this format is required for
	// articles to render in offprint's UI (the earlier /p/<slug> shape
	// migrated correctly to the PDS but didn't surface in offprint).
	const rkey = rkeyForPost(post.postId);
	record.path = post.slug ? `/a/${rkey}-${post.slug}` : `/a/${rkey}`;
	if (coverBlob) record.coverImage = coverBlob;
	return record;
}

/** Rkey segment of an at:// URI: at://<did>/<collection>/<rkey> → <rkey>. */
function rkeyFromUri(uri: string): string {
	const parts = uri.split('/');
	return parts[parts.length - 1] ?? '';
}

/**
 * Write a fresh publication record. createRecord lets the PDS assign the rkey
 * (a TID — timestamp identifier). Caller is responsible for caching the
 * returned URI so subsequent document writes can reference it.
 */
export async function writePublication(
	session: RecordWriterSession,
	input: PublicationInput
): Promise<{ uri: string; cid: string; rkey: string }> {
	const record = buildPublicationRecord(input);
	const result = await session.com.atproto.repo.createRecord({
		repo: session.did,
		collection: PUBLICATION_COLLECTION,
		record: record as unknown as Record<string, unknown>
	});
	return {
		uri: result.data.uri,
		cid: result.data.cid,
		rkey: rkeyFromUri(result.data.uri)
	};
}

/**
 * A pre-existing site.standard.publication record in the user's PDS.
 * Surfaced to the user so they can target an existing publication (e.g. the
 * one offprint.app creates at signup) instead of auto-spawning a duplicate.
 */
export type ExistingPublication = {
	uri: string;
	name: string;
	url: string;
	description?: string;
};

/**
 * List every site.standard.publication record in the user's repo. Used by
 * the /migrate page to populate the publication picker: if the user has 1+
 * existing publications they choose one; if none, we offer to create one.
 *
 * Paginated walk like `listExistingDocumentRkeys`; cap at 100 pages.
 */
export async function listExistingPublications(
	session: RecordWriterSession
): Promise<ExistingPublication[]> {
	const publications: ExistingPublication[] = [];
	let cursor: string | undefined;
	const MAX_PAGES = 100;
	for (let page = 0; page < MAX_PAGES; page++) {
		const res = await session.com.atproto.repo.listRecords({
			repo: session.did,
			collection: PUBLICATION_COLLECTION,
			limit: 100,
			cursor
		});
		for (const r of res.data.records) {
			const v = r.value as { name?: unknown; url?: unknown; description?: unknown };
			publications.push({
				uri: r.uri,
				name: typeof v.name === 'string' ? v.name : '(unnamed)',
				url: typeof v.url === 'string' ? v.url : '',
				description: typeof v.description === 'string' ? v.description : undefined
			});
		}
		if (!res.data.cursor) break;
		cursor = res.data.cursor;
	}
	return publications;
}

/**
 * Walk the user's `site.standard.document` collection and tally how many
 * documents reference each publication (via the `site` field). Used by the
 * /migrate picker UI to show "N documents" beside each publication option,
 * so the user can tell at a glance which publication is empty vs. populated.
 *
 * Same pagination shape as listExistingDocumentRkeys; capped at 100 pages.
 */
export async function countDocumentsByPublication(
	session: RecordWriterSession
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	let cursor: string | undefined;
	const MAX_PAGES = 100;
	for (let page = 0; page < MAX_PAGES; page++) {
		const res = await session.com.atproto.repo.listRecords({
			repo: session.did,
			collection: DOCUMENT_COLLECTION,
			limit: 100,
			cursor
		});
		for (const r of res.data.records) {
			const site = (r.value as { site?: unknown }).site;
			if (typeof site === 'string' && site) {
				counts.set(site, (counts.get(site) ?? 0) + 1);
			}
		}
		if (!res.data.cursor) break;
		cursor = res.data.cursor;
	}
	return counts;
}

/**
 * Walk the user's `site.standard.document` collection via paginated
 * `listRecords` and return a `Map<rkey, currentSite>` — every existing
 * document keyed by its rkey, with the value being the document's current
 * `site` field.
 *
 * Three behaviors this enables in writeDocument's fast path:
 *   - rkey absent       → write fresh
 *   - rkey at same site → skip (truly idempotent)
 *   - rkey at DIFFERENT site → overwrite (re-target to user's new pick)
 *
 * The third case is what makes "user picks a different publication on
 * re-run" work as the user expects.
 *
 * Hard cap: 100 pages × 100 records = 10,000 documents.
 */
export type ExistingDocumentInfo = {
	/** Current `site` field — used for retargeting detection. */
	site: string;
	/** Current record CID — needed when writeDocument skips so we can still write the pointer. */
	cid: string;
	/**
	 * Current `path` field. Used to detect when a record's path format has
	 * changed in the migration tool (e.g., the /p/<slug> → /a/<rkey>-<slug>
	 * correction for offprint compatibility) and force re-write rather than
	 * skip.
	 */
	path: string;
};

export async function listExistingDocuments(
	session: RecordWriterSession
): Promise<Map<string, ExistingDocumentInfo>> {
	const docs = new Map<string, ExistingDocumentInfo>();
	let cursor: string | undefined;
	const MAX_PAGES = 100;
	for (let page = 0; page < MAX_PAGES; page++) {
		const res = await session.com.atproto.repo.listRecords({
			repo: session.did,
			collection: DOCUMENT_COLLECTION,
			limit: 100,
			cursor
		});
		for (const r of res.data.records) {
			const rkey = r.uri.split('/').pop();
			if (!rkey) continue;
			const v = r.value as { site?: unknown; path?: unknown };
			const cid = typeof r.cid === 'string' ? r.cid : '';
			docs.set(rkey, {
				site: typeof v.site === 'string' ? v.site : '',
				cid,
				path: typeof v.path === 'string' ? v.path : ''
			});
		}
		if (!res.data.cursor) break;
		cursor = res.data.cursor;
	}
	return docs;
}

/**
 * @deprecated Use {@link listExistingDocuments} instead.
 */
export async function listExistingDocumentRkeys(
	session: RecordWriterSession
): Promise<Set<string>> {
	return new Set((await listExistingDocuments(session)).keys());
}

export type WriteDocumentResult = {
	uri: string;
	cid: string;
	/** True when no write happened because the record already exists at the same publication. */
	skipped: boolean;
	/**
	 * True when the rkey existed but pointed at a DIFFERENT publication — we
	 * overwrote it to re-target. The previous publication URI is in
	 * `previousSite` so callers can surface this to users.
	 */
	retargeted: boolean;
	/** Previous site URI when retargeted, else undefined. */
	previousSite?: string;
};

/**
 * Write a document record with deterministic rkey. Three behaviors based on
 * what the PDS already holds at that rkey:
 *
 *   1. **Absent** → write fresh (`putRecord`). Returns `skipped: false`.
 *   2. **Present at the same publication** → skip (truly idempotent).
 *      Returns `skipped: true`.
 *   3. **Present at a DIFFERENT publication** → overwrite the record with
 *      the new `site` field. Returns `retargeted: true` + `previousSite`.
 *      This is what makes "user picks a different publication on re-run"
 *      do what the user expects.
 *
 * Fast vs legacy path:
 *   - Fast (when `options.existingDocuments` is provided): three-state
 *     check is a O(1) Map lookup; no per-post `getRecord`. Runner uses this.
 *   - Legacy (no map): per-call `getRecord`. Returns `skipped: true` for any
 *     pre-existing record without site comparison — used by ad-hoc callers
 *     like `/dev/smoke` that don't care about re-targeting.
 */
export async function writeDocument(
	session: RecordWriterSession,
	input: DocumentInput,
	options?: { existingDocuments?: Map<string, ExistingDocumentInfo> }
): Promise<WriteDocumentResult> {
	const rkey = rkeyForPost(input.post.postId);
	const uri = `at://${session.did}/${DOCUMENT_COLLECTION}/${rkey}`;

	if (options?.existingDocuments) {
		// Fast path: four-state Map check
		const existing = options.existingDocuments.get(rkey);
		if (existing !== undefined) {
			const newRecord = buildDocumentRecord(input);
			const sameSite = existing.site === input.publicationUri;
			const samePath = existing.path === (newRecord.path ?? '');

			if (sameSite && samePath) {
				// Fully idempotent skip
				return { uri, cid: existing.cid, skipped: true, retargeted: false };
			}

			// Either site changed (retargeted) or other content changed (just rewrite).
			// Both paths overwrite via putRecord; only site-change emits the
			// retargeted warning surface.
			const result = await session.com.atproto.repo.putRecord({
				repo: session.did,
				collection: DOCUMENT_COLLECTION,
				rkey,
				record: newRecord as unknown as Record<string, unknown>
			});
			return {
				uri: result.data.uri,
				cid: result.data.cid,
				skipped: false,
				retargeted: !sameSite,
				previousSite: !sameSite ? existing.site : undefined
			};
		}
		// Absent — fall through to fresh write
	} else {
		// Legacy per-call check.
		try {
			const existing = await session.com.atproto.repo.getRecord({
				repo: session.did,
				collection: DOCUMENT_COLLECTION,
				rkey
			});
			return {
				uri: existing.data.uri,
				cid: existing.data.cid ?? '',
				skipped: true,
				retargeted: false
			};
		} catch {
			// Not found (or transient) — proceed with the write.
		}
	}

	const record = buildDocumentRecord(input);
	const result = await session.com.atproto.repo.putRecord({
		repo: session.did,
		collection: DOCUMENT_COLLECTION,
		rkey,
		record: record as unknown as Record<string, unknown>
	});
	return {
		uri: result.data.uri,
		cid: result.data.cid,
		skipped: false,
		retargeted: false
	};
}

// ─────────────────── app.offprint.document.article pointers ──────────────────
//
// Offprint's indexer reads pointer records from this collection, follows the
// strongRef to a `site.standard.document` record, then renders its
// `content.$type === 'app.offprint.content'` blocks. Without the pointer, the
// document is invisible in offprint even if the content shape is correct.
//
// Strategy: deterministic rkey matching the target document's rkey
// (`subst-{post_id}`). Re-runs are idempotent; the pointer always reflects
// the latest document CID.

export type ArticlePointerRecord = {
	$type: 'app.offprint.document.article';
	document: {
		$type: 'com.atproto.repo.strongRef';
		uri: string;
		cid: string;
	};
};

export function buildArticlePointerRecord(
	documentUri: string,
	documentCid: string
): ArticlePointerRecord {
	return {
		$type: 'app.offprint.document.article',
		document: {
			$type: 'com.atproto.repo.strongRef',
			uri: documentUri,
			cid: documentCid
		}
	};
}

/**
 * Walk the user's app.offprint.document.article collection and return a
 * Map<rkey, currentDocCid> — the CID each pointer currently strong-refs.
 * Powers the three-state fast path inside writeOffprintArticlePointer:
 *   - rkey absent             → write fresh
 *   - rkey at same CID        → skip
 *   - rkey at different CID   → overwrite (document was retargeted/updated)
 */
export async function listExistingArticlePointers(
	session: RecordWriterSession
): Promise<Map<string, string>> {
	const pointers = new Map<string, string>();
	let cursor: string | undefined;
	const MAX_PAGES = 100;
	for (let page = 0; page < MAX_PAGES; page++) {
		const res = await session.com.atproto.repo.listRecords({
			repo: session.did,
			collection: ARTICLE_POINTER_COLLECTION,
			limit: 100,
			cursor
		});
		for (const r of res.data.records) {
			const rkey = r.uri.split('/').pop();
			const doc = (r.value as { document?: { cid?: unknown } }).document;
			const cid = doc && typeof doc.cid === 'string' ? doc.cid : '';
			if (rkey) pointers.set(rkey, cid);
		}
		if (!res.data.cursor) break;
		cursor = res.data.cursor;
	}
	return pointers;
}

export type WriteArticlePointerResult = {
	uri: string;
	cid: string;
	skipped: boolean;
};

/**
 * Write an offprint article pointer for a given document URI + CID. Uses the
 * SAME rkey as the target document (e.g. `subst-12345`) so the relationship
 * is grep-friendly and idempotent.
 *
 * Fast path (`existingPointers` supplied): skip if existing pointer's CID
 * matches the doc CID; overwrite otherwise. Legacy path falls back to a
 * per-call getRecord check.
 */
export async function writeOffprintArticlePointer(
	session: RecordWriterSession,
	args: { postId: string; documentUri: string; documentCid: string },
	options?: { existingPointers?: Map<string, string> }
): Promise<WriteArticlePointerResult> {
	const rkey = rkeyForPost(args.postId);
	const uri = `at://${session.did}/${ARTICLE_POINTER_COLLECTION}/${rkey}`;

	if (options?.existingPointers) {
		const currentCid = options.existingPointers.get(rkey);
		if (currentCid !== undefined && currentCid === args.documentCid) {
			return { uri, cid: '', skipped: true };
		}
		// Either absent (fresh write) or CID mismatch (overwrite) — fall through.
	} else {
		try {
			const existing = await session.com.atproto.repo.getRecord({
				repo: session.did,
				collection: ARTICLE_POINTER_COLLECTION,
				rkey
			});
			const existingDoc = (existing.data.value as { document?: { cid?: unknown } }).document;
			if (existingDoc && typeof existingDoc.cid === 'string' && existingDoc.cid === args.documentCid) {
				return { uri: existing.data.uri, cid: existing.data.cid ?? '', skipped: true };
			}
		} catch {
			// Not found — proceed.
		}
	}

	const record = buildArticlePointerRecord(args.documentUri, args.documentCid);
	const result = await session.com.atproto.repo.putRecord({
		repo: session.did,
		collection: ARTICLE_POINTER_COLLECTION,
		rkey,
		record: record as unknown as Record<string, unknown>
	});
	return { uri: result.data.uri, cid: result.data.cid, skipped: false };
}

// ────────────────────── app.offprint.actor.profile ───────────────────────────
//
// Per-user presence marker. Offprint's indexer requires its existence to
// surface a DID's articles. Shape is minimal — `{ $type, createdAt }` — no
// user-input fields. We use deterministic rkey `self` (atproto convention for
// profile-style records, mirrors `app.bsky.actor.profile`) so re-runs are
// idempotent without needing a pre-flight check.

export const ACTOR_PROFILE_COLLECTION = 'app.offprint.actor.profile';
export const ACTOR_PROFILE_RKEY = 'self';

export type ActorProfileRecord = {
	$type: 'app.offprint.actor.profile';
	createdAt: string;
};

export function buildActorProfileRecord(now: Date = new Date()): ActorProfileRecord {
	return {
		$type: 'app.offprint.actor.profile',
		createdAt: now.toISOString()
	};
}

/**
 * Ensure an `app.offprint.actor.profile` record exists for this user. Uses
 * putRecord with rkey `self`, so calling multiple times is harmless — the
 * record is created on first call and overwritten on subsequent calls with a
 * fresh `createdAt`. Offprint reads the record's existence, not its timestamp.
 *
 * Why we do this from the migration tool: offprint creates this record via
 * its own UI flows (settings page, profile editor), but users who only sign
 * up + create a publication can end up without one. Without it, their
 * `app.offprint.document.article` pointers are ignored by the indexer.
 * Writing it proactively at migration start removes a class of silent
 * "everything migrated but offprint shows nothing" failures.
 */
export async function writeOffprintActorProfile(
	session: RecordWriterSession
): Promise<{ uri: string; cid: string }> {
	const record = buildActorProfileRecord();
	const result = await session.com.atproto.repo.putRecord({
		repo: session.did,
		collection: ACTOR_PROFILE_COLLECTION,
		rkey: ACTOR_PROFILE_RKEY,
		record: record as unknown as Record<string, unknown>
	});
	return { uri: result.data.uri, cid: result.data.cid };
}
