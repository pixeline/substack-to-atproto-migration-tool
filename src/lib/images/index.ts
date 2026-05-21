// Image rehost pipeline.
//
// For every image referenced by a Substack post (inline body image or cover
// image), we:
//   1. Strip Substack CDN wrapper → recover original URL
//   2. Fetch through our /api/img proxy (only path that bypasses CORS)
//   3. Decode + resize + encode in the browser via createImageBitmap +
//      OffscreenCanvas + convertToBlob
//   4. Upload to the user's PDS via session.com.atproto.repo.uploadBlob
//   5. Return the BlobRef for embedding in the document record
//
// Inline images use a fixed policy: 1600px max width, JPEG Q82 (1600/Q82).
// Cover images use a stricter iterative shrink (hard 1MB cap per the
// site.standard.document.coverImage lexicon constraint): try 1600/Q82, then
// 1200/Q70, then 800/Q60, then 600/Q50. Give up (return null) if all four
// attempts exceed 1MB.
//
// All browser-API calls (createImageBitmap, OffscreenCanvas) are isolated
// inside the default ImageProcessor. Tests inject a mock processor and
// fetch implementation; runtime uses the browser-native pipeline.

import type { BlobRef as AtprotoBlobRef } from '$lib/atproto';

/**
 * Re-exported BlobRef so callers can `import type { BlobRef } from '$lib/images'`
 * and get the same shape used by the record writer.
 */
export type BlobRef = AtprotoBlobRef;

/**
 * Structural session interface — only `uploadBlob` is needed for image rehost.
 * Real OAuthSession satisfies this through its Agent inheritance.
 */
export type BlobUploaderSession = {
	did: string;
	com: {
		atproto: {
			repo: {
				uploadBlob(input: Blob | Uint8Array): Promise<{ data: { blob: BlobRef } }>;
			};
		};
	};
};

export type ProcessImageOpts = {
	maxWidth: number;
	quality: number;
	type: 'image/jpeg' | 'image/webp' | 'image/png';
};

export type ImageProcessor = (
	sourceBlob: Blob,
	opts: ProcessImageOpts
) => Promise<{ blob: Blob; width: number; height: number }>;

export type ImagesDeps = {
	fetchImpl?: typeof fetch;
	processImage?: ImageProcessor;
};

const PROXY_PATH = '/api/img';
const INLINE_MAX_WIDTH = 1600;
const INLINE_QUALITY = 0.82;
const COVER_MAX_BYTES = 1 * 1024 * 1024; // site.standard.document.coverImage cap

/** Cover-image iterative shrink ladder. Each attempt strictly less aggressive. */
const COVER_ATTEMPTS: ReadonlyArray<{ maxWidth: number; quality: number }> = [
	{ maxWidth: 1600, quality: 0.82 },
	{ maxWidth: 1200, quality: 0.7 },
	{ maxWidth: 800, quality: 0.6 },
	{ maxWidth: 600, quality: 0.5 }
];

// ─────────────────────────────── pure helpers ─────────────────────────────────

/**
 * Recover the original image URL from a Substack CDN wrapper.
 *
 * Substack CDN URLs look like:
 *   https://substackcdn.com/image/fetch/<options>/<urlencoded-original>
 *
 * where `<options>` is a comma-list of cloudinary-style transforms and
 * `<urlencoded-original>` is the source URL with `:` and `/` escaped. We
 * recover by finding the last `https%3A%2F%2F` in the path and decoding from
 * that position.
 *
 * Non-CDN URLs (direct S3, plain URLs) pass through unchanged.
 */
export function recoverOriginalImageUrl(url: string): string {
	const match = url.match(/https%3A%2F%2F[^?#]*$/i);
	if (!match) return url;
	try {
		const decoded = decodeURIComponent(match[0]);
		// Sanity check that decoded value is a plausible URL.
		new URL(decoded);
		return decoded;
	} catch {
		return url;
	}
}

/**
 * Pure: aspect-preserving fit. Never enlarges — if source ≤ max, returns
 * source dimensions and `scaled: false`. Otherwise scales width to max and
 * height proportionally (rounded to nearest pixel).
 */
export function pickFitDimensions(
	srcW: number,
	srcH: number,
	maxW: number
): { w: number; h: number; scaled: boolean } {
	if (srcW <= maxW) return { w: srcW, h: srcH, scaled: false };
	const ratio = maxW / srcW;
	return { w: maxW, h: Math.round(srcH * ratio), scaled: true };
}

function buildProxyUrl(originalUrl: string): string {
	return `${PROXY_PATH}?u=${encodeURIComponent(originalUrl)}`;
}

/** Hostnames the /api/img proxy is allowed to fetch from (kept in sync with the server route). */
const SUBSTACK_HOSTS = new Set([
	'substackcdn.com',
	'substack-post-media.s3.amazonaws.com',
	'substack.com'
]);

/**
 * Cheap client-side check: does this URL's host match one of our proxy's
 * allowlisted Substack origins? Use to skip non-Substack URLs (e.g. authors
 * who used Unsplash hero images) BEFORE attempting a doomed proxy fetch.
 */
export function isSubstackOriginUrl(url: string): boolean {
	try {
		return SUBSTACK_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

// ───────────────────────── browser-native processor ───────────────────────────

/**
 * Default ImageProcessor used at runtime in the browser.
 *
 * NOTE: this is only callable in a browser context. Detection is done at
 * CALL time (not module-load time) so the test environment (node + happy-dom)
 * can import this module without throwing — tests inject their own mock
 * processor and never invoke this function.
 */
export const browserProcessImage: ImageProcessor = async (sourceBlob, opts) => {
	if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') {
		throw new Error(
			'browserProcessImage requires createImageBitmap + OffscreenCanvas — call from a browser context only.'
		);
	}

	const bitmap = await createImageBitmap(sourceBlob);
	const { w, h, scaled } = pickFitDimensions(bitmap.width, bitmap.height, opts.maxWidth);

	const canvas = new OffscreenCanvas(w, h);
	const ctx = canvas.getContext('2d');
	if (!ctx) {
		bitmap.close();
		throw new Error('OffscreenCanvas.getContext("2d") returned null');
	}
	if (scaled) {
		ctx.drawImage(bitmap, 0, 0, w, h);
	} else {
		ctx.drawImage(bitmap, 0, 0);
	}
	bitmap.close();

	const blob = await canvas.convertToBlob({ type: opts.type, quality: opts.quality });
	return { blob, width: w, height: h };
};

// ─────────────────────────────── public pipeline ──────────────────────────────

export type RehostResult = {
	ref: BlobRef;
	/** Post-resize width in pixels — used for offprint `block.image.aspectRatio`. */
	width: number;
	/** Post-resize height in pixels. */
	height: number;
};

/**
 * Rehost an inline body image. Always uses the inline policy (1600 max width,
 * JPEG Q82). Throws on proxy failure — caller's retry/circuit-breaker policy
 * decides what to do.
 *
 * Returns the uploaded blob's ref AND its post-resize dimensions; the runner
 * uses dimensions to populate offprint's `block.image.aspectRatio`.
 */
export async function rehostInlineImage(
	session: BlobUploaderSession,
	substackUrl: string,
	deps: ImagesDeps = {}
): Promise<RehostResult> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const processImage = deps.processImage ?? browserProcessImage;

	const original = recoverOriginalImageUrl(substackUrl);
	const res = await fetchImpl(buildProxyUrl(original));
	if (!res.ok) {
		throw new Error(`Image proxy returned ${res.status} for ${original}`);
	}
	const sourceBlob = await res.blob();

	const processed = await processImage(sourceBlob, {
		maxWidth: INLINE_MAX_WIDTH,
		quality: INLINE_QUALITY,
		type: 'image/jpeg'
	});

	const uploaded = await session.com.atproto.repo.uploadBlob(processed.blob);
	return { ref: uploaded.data.blob, width: processed.width, height: processed.height };
}

/**
 * Rehost a cover image. Hard 1MB cap. Returns null when all four shrink
 * attempts exceed the cap OR when the proxy fetch fails.
 */
export async function rehostCoverImage(
	session: BlobUploaderSession,
	substackUrl: string,
	deps: ImagesDeps = {}
): Promise<RehostResult | null> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const processImage = deps.processImage ?? browserProcessImage;

	const original = recoverOriginalImageUrl(substackUrl);
	const res = await fetchImpl(buildProxyUrl(original));
	if (!res.ok) return null;
	const sourceBlob = await res.blob();

	for (const attempt of COVER_ATTEMPTS) {
		const processed = await processImage(sourceBlob, {
			maxWidth: attempt.maxWidth,
			quality: attempt.quality,
			type: 'image/jpeg'
		});
		if (processed.blob.size <= COVER_MAX_BYTES) {
			const uploaded = await session.com.atproto.repo.uploadBlob(processed.blob);
			return {
				ref: uploaded.data.blob,
				width: processed.width,
				height: processed.height
			};
		}
	}
	return null;
}
