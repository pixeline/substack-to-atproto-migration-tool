import { describe, it, expect, vi } from 'vitest';
import {
	extractInlineImageUrls,
	rewriteMarkdownImages,
	pdsBlobUrl,
	retryWithBackoff,
	shouldTripCircuitBreaker
} from './utils';

// ───────────────────────── extractInlineImageUrls ─────────────────────────────

describe('extractInlineImageUrls', () => {
	it('extracts substackcdn image URLs from markdown ![]() syntax', () => {
		const md = `Hello.

![cover](https://substackcdn.com/image/fetch/$s_!a!,f_auto/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fa.jpg)

End.`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substackcdn.com/image/fetch/$s_!a!,f_auto/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fa.jpg'
		]);
	});

	it('extracts direct substack-post-media S3 URLs too', () => {
		const md = `![](https://substack-post-media.s3.amazonaws.com/public/images/b.jpg)`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/public/images/b.jpg'
		]);
	});

	it('returns multiple URLs in source order with dedupe', () => {
		const md = `![](https://substack-post-media.s3.amazonaws.com/x.jpg)
![](https://substack-post-media.s3.amazonaws.com/y.jpg)
![](https://substack-post-media.s3.amazonaws.com/x.jpg)`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/x.jpg',
			'https://substack-post-media.s3.amazonaws.com/y.jpg'
		]);
	});

	it('ignores non-Substack image URLs (self-hosted, other CDNs)', () => {
		const md = `![](https://example.com/x.jpg)
![](https://cdn.somewhere.io/y.png)`;
		expect(extractInlineImageUrls(md)).toEqual([]);
	});

	it('returns [] when markdown has no image syntax', () => {
		expect(extractInlineImageUrls('Just text.')).toEqual([]);
	});

	it('does NOT capture markdown title attribute as part of the URL (double-quoted)', () => {
		// Substack export gives turndown an img with alt=X title=X — turndown
		// renders ![X](url "X"). The trailing "X" must be excluded from the URL.
		const md = `![alt text](https://substack-post-media.s3.amazonaws.com/a.jpg "alt text")`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/a.jpg'
		]);
	});

	it('does NOT capture markdown title attribute (single-quoted)', () => {
		const md = `![alt](https://substack-post-media.s3.amazonaws.com/a.jpg 'sometitle')`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/a.jpg'
		]);
	});

	it('does NOT capture markdown title attribute (paren-wrapped)', () => {
		const md = `![alt](https://substack-post-media.s3.amazonaws.com/a.jpg (legacy title))`;
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/a.jpg'
		]);
	});

	it('handles real fixture pattern: long French alt + title with apostrophes', () => {
		const md =
			'![Capture d’écran montrant les liens de téléchargement de l’extension pour les différents navigateurs](https://substack-post-media.s3.amazonaws.com/public/images/24e81590-0b9a-403e-818b-83326dd41ff2_1024x376.png "Capture d’écran montrant les liens de téléchargement de l’extension pour les différents navigateurs")';
		expect(extractInlineImageUrls(md)).toEqual([
			'https://substack-post-media.s3.amazonaws.com/public/images/24e81590-0b9a-403e-818b-83326dd41ff2_1024x376.png'
		]);
	});
});

// ───────────────────────── rewriteMarkdownImages ──────────────────────────────

describe('rewriteMarkdownImages', () => {
	it('substitutes URLs per map and leaves other text unchanged', () => {
		const md = `Hello.

![alt](https://substack-post-media.s3.amazonaws.com/a.jpg)

Body.`;
		const out = rewriteMarkdownImages(
			md,
			new Map([
				['https://substack-post-media.s3.amazonaws.com/a.jpg', 'https://pds.example/xrpc/getBlob?cid=bafk']
			])
		);
		expect(out).toBe(`Hello.

![alt](https://pds.example/xrpc/getBlob?cid=bafk)

Body.`);
	});

	it('substitutes all occurrences of the same URL', () => {
		const md = `![](https://x.com/a.jpg) and ![](https://x.com/a.jpg)`;
		const out = rewriteMarkdownImages(md, new Map([['https://x.com/a.jpg', 'https://pds/b']]));
		expect(out).toBe(`![](https://pds/b) and ![](https://pds/b)`);
	});

	it('escapes regex metacharacters in URLs (dots, question marks, etc.)', () => {
		const md = `![](https://x.com/a.jpg?x=1)`;
		const out = rewriteMarkdownImages(md, new Map([['https://x.com/a.jpg?x=1', 'NEW']]));
		expect(out).toBe(`![](NEW)`);
	});

	it('returns markdown unchanged when map is empty', () => {
		const md = `![](https://x.com/a.jpg)`;
		expect(rewriteMarkdownImages(md, new Map())).toBe(md);
	});
});

// ─────────────────────────────── pdsBlobUrl ────────────────────────────────────

describe('pdsBlobUrl', () => {
	it('composes a standard com.atproto.sync.getBlob URL', () => {
		expect(
			pdsBlobUrl('https://pds.example.com', 'did:plc:abc', 'bafkreigh2akiscaildc3')
		).toBe(
			'https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aabc&cid=bafkreigh2akiscaildc3'
		);
	});

	it('strips trailing slash from pds endpoint', () => {
		expect(pdsBlobUrl('https://pds.example.com/', 'did:plc:abc', 'cid1')).toBe(
			'https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aabc&cid=cid1'
		);
	});

	it('URL-encodes did and cid', () => {
		// did contains : which must be encoded for query-string safety
		const url = pdsBlobUrl('https://pds.example.com', 'did:plc:abc', 'cid+special=1');
		expect(url).toContain('did=did%3Aplc%3Aabc');
		expect(url).toContain('cid=cid%2Bspecial%3D1');
	});
});

// ──────────────────────────── retryWithBackoff ────────────────────────────────

describe('retryWithBackoff', () => {
	it('returns result immediately when fn succeeds on first try', async () => {
		const fn = vi.fn(async () => 'ok');
		const result = await retryWithBackoff(fn, [10, 20]);
		expect(result).toBe('ok');
		expect(fn).toHaveBeenCalledOnce();
	});

	it('retries on failure and returns the eventual success', async () => {
		let calls = 0;
		const fn = async () => {
			calls++;
			if (calls < 3) throw new Error('fail');
			return 'ok';
		};
		const result = await retryWithBackoff(fn, [1, 1, 1]);
		expect(result).toBe('ok');
		expect(calls).toBe(3);
	});

	it('throws the last error when all attempts exhausted', async () => {
		let calls = 0;
		const fn = async () => {
			calls++;
			throw new Error(`fail-${calls}`);
		};
		await expect(retryWithBackoff(fn, [1, 1])).rejects.toThrow('fail-3');
		expect(calls).toBe(3); // initial + 2 retries
	});

	it('does not retry when attempts array is empty', async () => {
		const fn = vi.fn(async () => {
			throw new Error('first');
		});
		await expect(retryWithBackoff(fn, [])).rejects.toThrow('first');
		expect(fn).toHaveBeenCalledOnce();
	});
});

// ──────────────────────── shouldTripCircuitBreaker ────────────────────────────

describe('shouldTripCircuitBreaker', () => {
	it('trips on 5 consecutive failures', () => {
		expect(
			shouldTripCircuitBreaker({
				consecutiveFailures: 5,
				recentOutcomes: ['fail', 'fail', 'fail', 'fail', 'fail']
			})
		).toBe(true);
	});

	it('does not trip on 4 consecutive failures', () => {
		expect(
			shouldTripCircuitBreaker({
				consecutiveFailures: 4,
				recentOutcomes: ['ok', 'fail', 'fail', 'fail', 'fail']
			})
		).toBe(false);
	});

	it('trips on >30% failure rate over the last 20 outcomes', () => {
		// 7 fails out of 20 = 35% → trip
		const outcomes = Array(13)
			.fill('ok' as const)
			.concat(Array(7).fill('fail' as const));
		expect(
			shouldTripCircuitBreaker({ consecutiveFailures: 1, recentOutcomes: outcomes })
		).toBe(true);
	});

	it('does not trip on exactly 30% over the last 20', () => {
		const outcomes = Array(14)
			.fill('ok' as const)
			.concat(Array(6).fill('fail' as const));
		expect(
			shouldTripCircuitBreaker({ consecutiveFailures: 1, recentOutcomes: outcomes })
		).toBe(false);
	});

	it('does not trip when fewer than 20 outcomes have been recorded yet', () => {
		// Even at 100% fail rate over 5 outcomes, the breaker waits for a meaningful sample
		const outcomes = Array(5).fill('fail' as const);
		expect(
			shouldTripCircuitBreaker({ consecutiveFailures: 1, recentOutcomes: outcomes })
		).toBe(false);
	});
});
