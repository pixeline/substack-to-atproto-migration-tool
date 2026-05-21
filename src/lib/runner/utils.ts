// Pure utilities for the runner: URL handling, markdown rewriting, retry policy,
// circuit breaker decision logic. All of these are deterministic and free of
// browser/IO dependencies — every behavior here has a unit test.

/**
 * Pattern matching `![alt](url)` or `![alt](url "title")` where url is a
 * Substack-origin image host.
 *
 * The URL is captured up to the first whitespace OR `)` — this is essential
 * because Substack's HTML carries the alt text as BOTH alt= and title=, which
 * turndown converts to `![alt](url "title")`. A greedy `[^)]+` would capture
 * the trailing `"title"` as part of the URL and produce a malformed string
 * that fails the proxy's hostname check downstream.
 *
 * The optional `(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?` matches and discards
 * the optional markdown title syntax.
 */
const SUBSTACK_IMAGE_MD_PATTERN =
	/!\[[^\]]*\]\((https:\/\/(?:substackcdn\.com|substack-post-media\.s3\.amazonaws\.com)[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;

/**
 * Find every Substack-origin image URL in a markdown body.
 * Preserves source order, dedupes by exact URL.
 *
 * Non-Substack image URLs are intentionally ignored — the migration only
 * rehosts images that came from Substack (if the author already self-hosted
 * an image, leave it where it is).
 */
export function extractInlineImageUrls(markdown: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const match of markdown.matchAll(SUBSTACK_IMAGE_MD_PATTERN)) {
		const url = match[1];
		if (!seen.has(url)) {
			seen.add(url);
			out.push(url);
		}
	}
	return out;
}

/**
 * Substitute image URLs in markdown per a map. Handles regex metacharacters
 * (dots, question marks, plus signs) in source URLs safely. Replaces ALL
 * occurrences of each mapped URL.
 */
export function rewriteMarkdownImages(
	markdown: string,
	urlMap: Map<string, string>
): string {
	let out = markdown;
	for (const [original, replacement] of urlMap) {
		const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		out = out.replace(new RegExp(escaped, 'g'), replacement);
	}
	return out;
}

/**
 * Compose the standard atproto blob URL for a given PDS + DID + CID.
 * Spec: https://atproto.com/specs/sync#blobs
 */
export function pdsBlobUrl(pdsEndpoint: string, did: string, cid: string): string {
	const base = pdsEndpoint.replace(/\/+$/, '');
	const q = new URLSearchParams({ did, cid });
	return `${base}/xrpc/com.atproto.sync.getBlob?${q.toString()}`;
}

/**
 * Run `fn`. If it throws, wait `delaysMs[0]` ms and retry. If THAT throws,
 * wait `delaysMs[1]` ms and retry. Etc. After `delaysMs.length` retries are
 * exhausted, re-throw the last error.
 *
 * Examples:
 *   retryWithBackoff(fn, [])         → run once, no retries
 *   retryWithBackoff(fn, [1000])     → up to 2 attempts (1× retry after 1s)
 *   retryWithBackoff(fn, [1000, 4000, 16000]) → up to 4 attempts, exp backoff
 */
export async function retryWithBackoff<T>(
	fn: () => Promise<T>,
	delaysMs: ReadonlyArray<number>
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
		try {
			return await fn();
		} catch (err) {
			lastError = err;
			if (attempt < delaysMs.length) {
				await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
			}
		}
	}
	throw lastError;
}

export type CircuitBreakerInput = {
	/** Number of failures in a row, reset on any success. */
	consecutiveFailures: number;
	/** Last N outcomes (any order; recent slice). */
	recentOutcomes: ReadonlyArray<'ok' | 'fail'>;
};

/**
 * Circuit-breaker policy from the spec:
 *   - 5 consecutive failures → trip
 *   - >30% failure rate over the last 20 outcomes → trip
 *   - Below 20 outcomes recorded, never trip on rate (sample too small)
 */
const CB_CONSECUTIVE = 5;
const CB_WINDOW = 20;
const CB_FAIL_RATE = 0.3;

export function shouldTripCircuitBreaker(input: CircuitBreakerInput): boolean {
	if (input.consecutiveFailures >= CB_CONSECUTIVE) return true;
	if (input.recentOutcomes.length < CB_WINDOW) return false;
	const window = input.recentOutcomes.slice(-CB_WINDOW);
	const fails = window.filter((o) => o === 'fail').length;
	return fails / CB_WINDOW > CB_FAIL_RATE;
}
