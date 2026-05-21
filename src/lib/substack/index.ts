// Substack export ZIP parser.
// Reads posts.csv + posts/<composite_post_id>.html in-browser via @zip.js/zip.js + papaparse.
// Refuses email_list.*.csv, *.delivers.csv, *.opens.csv (privacy).
// Filters to is_published=true && type=newsletter; skips empty bodies.

import { BlobReader, ZipReader, TextWriter, type Entry } from '@zip.js/zip.js';
import Papa from 'papaparse';

/** Read a zip entry as UTF-8 text, narrowing the Entry union past DirectoryEntry. */
async function readEntryAsText(entry: Entry): Promise<string> {
	if (!('getData' in entry) || typeof entry.getData !== 'function') {
		throw new Error(`zip entry "${entry.filename}" has no readable data`);
	}
	return entry.getData(new TextWriter());
}

export type SubstackPost = {
	/** Numeric Substack post ID — used for deterministic atproto rkey */
	postId: string;
	/** URL-safe slug from the composite post_id — used for `path` field */
	slug: string;
	title: string;
	subtitle: string;
	/** ISO8601 datetime — used for `publishedAt` */
	postDate: string;
	audience: string;
	/** Raw HTML body of the post */
	bodyHtml: string;
};

export type SkipReason = 'not published' | 'empty body' | 'unsupported type' | 'missing body';

export type SkippedPost = {
	/** Composite post_id from posts.csv */
	rawPostId: string;
	title: string;
	reason: SkipReason;
};

export type ParseSummary = {
	total: number;
	willMigrate: number;
	skipped: number;
	posts: SubstackPost[];
	skippedReasons: SkippedPost[];
	/** Filenames inside the ZIP that the parser refused to read for privacy reasons */
	privacyRefused: string[];
};

type CsvRow = {
	post_id: string;
	post_date: string;
	is_published: string;
	email_sent_at: string;
	inbox_sent_at: string;
	type: string;
	audience: string;
	title: string;
	subtitle: string;
	podcast_url: string;
};

const POSTS_CSV = 'posts.csv';

function basename(path: string): string {
	const idx = path.lastIndexOf('/');
	return idx === -1 ? path : path.slice(idx + 1);
}

function isPrivacyRefused(filename: string): boolean {
	const base = basename(filename);
	if (base.startsWith('email_list.') && base.endsWith('.csv')) return true;
	if (base.endsWith('.delivers.csv')) return true;
	if (base.endsWith('.opens.csv')) return true;
	return false;
}

/** Composite post_id from posts.csv is `<numeric>.<slug>`. */
function splitCompositeId(composite: string): { numericId: string; slug: string } {
	const dotIdx = composite.indexOf('.');
	if (dotIdx === -1) return { numericId: composite, slug: '' };
	return {
		numericId: composite.slice(0, dotIdx),
		slug: composite.slice(dotIdx + 1)
	};
}

/** True if HTML body contains no actual content (e.g. just `<p></p>` or whitespace). */
function isEmptyBody(html: string): boolean {
	return html.replace(/<[^>]*>/g, '').replace(/\s+/g, '').length === 0;
}

export async function parseSubstackExport(zip: File | Blob): Promise<ParseSummary> {
	const reader = new ZipReader(new BlobReader(zip));
	try {
		const entries = await reader.getEntries();

		// Index relevant entries by filename for O(1) lookup.
		const htmlByName = new Map<string, (typeof entries)[number]>();
		let postsCsvEntry: (typeof entries)[number] | null = null;
		const privacyRefused: string[] = [];

		for (const entry of entries) {
			if (entry.directory) continue;
			if (isPrivacyRefused(entry.filename)) {
				privacyRefused.push(entry.filename);
				continue;
			}
			if (entry.filename === POSTS_CSV) {
				postsCsvEntry = entry;
			} else if (entry.filename.startsWith('posts/') && entry.filename.endsWith('.html')) {
				htmlByName.set(entry.filename, entry);
			}
		}

		if (!postsCsvEntry) {
			throw new Error('posts.csv not found in archive — is this a Substack export?');
		}

		const csvText = await readEntryAsText(postsCsvEntry);
		const parsed = Papa.parse<CsvRow>(csvText, { header: true, skipEmptyLines: true });
		if (parsed.errors.length > 0) {
			throw new Error(`posts.csv parse error: ${parsed.errors[0].message}`);
		}

		const posts: SubstackPost[] = [];
		const skippedReasons: SkippedPost[] = [];

		for (const row of parsed.data) {
			if (!row.post_id) continue;

			if (row.type !== 'newsletter') {
				skippedReasons.push({
					rawPostId: row.post_id,
					title: row.title,
					reason: 'unsupported type'
				});
				continue;
			}

			if (row.is_published !== 'true') {
				skippedReasons.push({
					rawPostId: row.post_id,
					title: row.title,
					reason: 'not published'
				});
				continue;
			}

			const htmlEntry = htmlByName.get(`posts/${row.post_id}.html`);
			if (!htmlEntry) {
				skippedReasons.push({
					rawPostId: row.post_id,
					title: row.title,
					reason: 'missing body'
				});
				continue;
			}

			const bodyHtml = await readEntryAsText(htmlEntry);
			if (isEmptyBody(bodyHtml)) {
				skippedReasons.push({
					rawPostId: row.post_id,
					title: row.title,
					reason: 'empty body'
				});
				continue;
			}

			const { numericId, slug } = splitCompositeId(row.post_id);
			posts.push({
				postId: numericId,
				slug,
				title: row.title,
				subtitle: row.subtitle,
				postDate: row.post_date,
				audience: row.audience,
				bodyHtml
			});
		}

		return {
			total: posts.length + skippedReasons.length,
			willMigrate: posts.length,
			skipped: skippedReasons.length,
			posts,
			skippedReasons,
			privacyRefused
		};
	} finally {
		await reader.close();
	}
}
