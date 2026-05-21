import { describe, it, expect, vi } from 'vitest';
import {
	recoverOriginalImageUrl,
	pickFitDimensions,
	rehostInlineImage,
	rehostCoverImage,
	type ImageProcessor,
	type BlobUploaderSession
} from './index';

// ───────────────────────────── recoverOriginalImageUrl ────────────────────────

describe('recoverOriginalImageUrl', () => {
	it('decodes the original URL out of a Substack CDN /image/fetch/ path', () => {
		const cdn =
			'https://substackcdn.com/image/fetch/$s_!ABC!,f_auto,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fabc123.jpeg';
		expect(recoverOriginalImageUrl(cdn)).toBe(
			'https://substack-post-media.s3.amazonaws.com/public/images/abc123.jpeg'
		);
	});

	it('returns substack-post-media S3 URLs unchanged (no CDN wrapper to peel)', () => {
		const direct =
			'https://substack-post-media.s3.amazonaws.com/public/images/abc.jpeg';
		expect(recoverOriginalImageUrl(direct)).toBe(direct);
	});

	it('returns non-Substack URLs unchanged', () => {
		const other = 'https://example.com/some.jpg';
		expect(recoverOriginalImageUrl(other)).toBe(other);
	});

	it('returns the input unchanged when no encoded URL is found', () => {
		const malformed = 'https://substackcdn.com/image/fetch/garbage';
		expect(recoverOriginalImageUrl(malformed)).toBe(malformed);
	});

	it('handles URL-encoded original URLs preceded by transform options containing slashes', () => {
		// Real fixture pattern: options include "fl_progressive:steep/" before the encoded URL
		const cdn =
			'https://substackcdn.com/image/fetch/f_auto,q_auto:good,fl_progressive:steep/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fcover_1600x900.jpeg';
		expect(recoverOriginalImageUrl(cdn)).toBe(
			'https://substack-post-media.s3.amazonaws.com/public/images/cover_1600x900.jpeg'
		);
	});
});

// ────────────────────────────── pickFitDimensions ─────────────────────────────

describe('pickFitDimensions', () => {
	it('returns source dimensions unchanged when source ≤ max width', () => {
		expect(pickFitDimensions(800, 600, 1600)).toEqual({ w: 800, h: 600, scaled: false });
	});

	it('returns source dimensions unchanged when source = max width', () => {
		expect(pickFitDimensions(1600, 1000, 1600)).toEqual({ w: 1600, h: 1000, scaled: false });
	});

	it('scales down preserving aspect ratio when source > max width', () => {
		// 3200×2000 → 1600×1000
		expect(pickFitDimensions(3200, 2000, 1600)).toEqual({ w: 1600, h: 1000, scaled: true });
	});

	it('rounds height to nearest integer pixel', () => {
		// 1700×850 at max=1600 → 1600 × (850 * 1600/1700) = 1600 × 800
		expect(pickFitDimensions(1700, 850, 1600)).toEqual({ w: 1600, h: 800, scaled: true });
	});

	it('preserves aspect for tall portrait images', () => {
		// 2400 wide × 4800 tall → at max=1600 → 1600 × 3200
		expect(pickFitDimensions(2400, 4800, 1600)).toEqual({ w: 1600, h: 3200, scaled: true });
	});
});

// ─────────────────────────── pipeline test helpers ────────────────────────────

function makeMockSession(did = 'did:plc:test'): BlobUploaderSession & {
	mocks: { uploadBlob: ReturnType<typeof vi.fn> };
} {
	const uploadBlob = vi.fn();
	return {
		did,
		com: { atproto: { repo: { uploadBlob } } },
		mocks: { uploadBlob }
	};
}

/** Mock blob with controlled size. */
function fakeBlob(size: number, type = 'image/jpeg'): Blob {
	return new Blob([new Uint8Array(size)], { type });
}

function fakeUploadResponse(mime = 'image/jpeg', size = 1234) {
	return {
		data: {
			blob: {
				$type: 'blob' as const,
				ref: { $link: 'bafkreigh-fake-cid' },
				mimeType: mime,
				size
			}
		}
	};
}

// ─────────────────────────────── rehostInlineImage ────────────────────────────

describe('rehostInlineImage', () => {
	it('fetches via /api/img proxy with the recovered URL', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(500_000))) as unknown as typeof fetch;
		const processImage = vi.fn(async (b: Blob) => ({
			blob: fakeBlob(200_000),
			width: 1600,
			height: 1000
		})) satisfies ImageProcessor;
		session.mocks.uploadBlob.mockResolvedValue(fakeUploadResponse());

		const cdn =
			'https://substackcdn.com/image/fetch/$s_!a!,f_auto/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fa.jpg';

		await rehostInlineImage(session, cdn, { fetchImpl, processImage });

		expect(fetchImpl).toHaveBeenCalledOnce();
		const fetchedUrl = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
		expect(fetchedUrl).toContain('/api/img?u=');
		// Decoded original should be inside the encoded query param
		expect(decodeURIComponent(fetchedUrl)).toContain(
			'https://substack-post-media.s3.amazonaws.com/public/images/a.jpg'
		);
	});

	it('runs the processor with the inline image policy (1600 width, JPEG Q82)', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(100_000))) as unknown as typeof fetch;
		const processImage = vi.fn(async () => ({
			blob: fakeBlob(40_000),
			width: 1200,
			height: 800
		})) satisfies ImageProcessor;
		session.mocks.uploadBlob.mockResolvedValue(fakeUploadResponse());

		await rehostInlineImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/public/images/a.jpg',
			{ fetchImpl, processImage }
		);

		expect(processImage).toHaveBeenCalledOnce();
		const opts = (processImage as ReturnType<typeof vi.fn>).mock.calls[0][1];
		expect(opts).toMatchObject({ maxWidth: 1600, quality: 0.82, type: 'image/jpeg' });
	});

	it('uploads the processed blob and returns the BlobRef from the response', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(100_000))) as unknown as typeof fetch;
		const processImage = vi.fn(async () => ({
			blob: fakeBlob(40_000),
			width: 1200,
			height: 800
		})) satisfies ImageProcessor;
		const blobRef = fakeUploadResponse('image/jpeg', 40_000).data.blob;
		session.mocks.uploadBlob.mockResolvedValue({ data: { blob: blobRef } });

		const result = await rehostInlineImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/a.jpg',
			{ fetchImpl, processImage }
		);

		expect(session.mocks.uploadBlob).toHaveBeenCalledOnce();
		expect(result.ref).toEqual(blobRef);
		expect(result.width).toBe(1200);
		expect(result.height).toBe(800);
	});
});

// ─────────────────────────────── rehostCoverImage ─────────────────────────────

describe('rehostCoverImage — iterative shrink', () => {
	const MB = 1024 * 1024;

	it('returns the blob ref on first-attempt success (under 1MB)', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(3 * MB))) as unknown as typeof fetch;
		const processImage = vi.fn(async () => ({
			blob: fakeBlob(800_000), // under 1MB on first try
			width: 1600,
			height: 1000
		})) satisfies ImageProcessor;
		const blobRef = fakeUploadResponse('image/jpeg', 800_000).data.blob;
		session.mocks.uploadBlob.mockResolvedValue({ data: { blob: blobRef } });

		const result = await rehostCoverImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/cover.jpg',
			{ fetchImpl, processImage }
		);

		expect(processImage).toHaveBeenCalledOnce();
		expect(session.mocks.uploadBlob).toHaveBeenCalledOnce();
		expect(result?.ref).toEqual(blobRef);
		expect(result?.width).toBe(1600);
		expect(result?.height).toBe(1000);
	});

	it('falls through to the next attempt when current output exceeds 1MB', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(5 * MB))) as unknown as typeof fetch;
		let attempt = 0;
		const processImage = vi.fn(async () => {
			attempt++;
			// First two attempts produce >1MB; third succeeds
			const size = attempt < 3 ? 2 * MB : 900_000;
			return { blob: fakeBlob(size), width: 800, height: 500 };
		}) satisfies ImageProcessor;
		session.mocks.uploadBlob.mockResolvedValue({
			data: { blob: fakeUploadResponse('image/jpeg', 900_000).data.blob }
		});

		const result = await rehostCoverImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/cover.jpg',
			{ fetchImpl, processImage }
		);

		expect(processImage).toHaveBeenCalledTimes(3);
		expect(session.mocks.uploadBlob).toHaveBeenCalledOnce();
		expect(result).not.toBeNull();
	});

	it('attempts use progressively smaller maxWidth and quality', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(5 * MB))) as unknown as typeof fetch;
		const processImage = vi.fn(async () => ({
			blob: fakeBlob(2 * MB), // always too big — exercise all attempts
			width: 1,
			height: 1
		})) satisfies ImageProcessor;

		await rehostCoverImage(session, 'https://substack-post-media.s3.amazonaws.com/cover.jpg', {
			fetchImpl,
			processImage
		});

		const calls = (processImage as ReturnType<typeof vi.fn>).mock.calls;
		const widths = calls.map((c) => c[1].maxWidth);
		const qualities = calls.map((c) => c[1].quality);
		// Should be monotonically non-increasing
		for (let i = 1; i < widths.length; i++) {
			expect(widths[i]).toBeLessThanOrEqual(widths[i - 1]);
			expect(qualities[i]).toBeLessThanOrEqual(qualities[i - 1]);
		}
	});

	it('returns null when all attempts exceed 1MB', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response(fakeBlob(5 * MB))) as unknown as typeof fetch;
		const processImage = vi.fn(async () => ({
			blob: fakeBlob(2 * MB),
			width: 1,
			height: 1
		})) satisfies ImageProcessor;

		const result = await rehostCoverImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/cover.jpg',
			{ fetchImpl, processImage }
		);

		expect(result).toBeNull();
		expect(session.mocks.uploadBlob).not.toHaveBeenCalled();
	});

	it('returns null when the proxy fetch fails (network/4xx/5xx)', async () => {
		const session = makeMockSession();
		const fetchImpl = vi.fn(async () => new Response('upstream', { status: 502 })) as unknown as typeof fetch;
		const processImage = vi.fn() satisfies ImageProcessor;

		const result = await rehostCoverImage(
			session,
			'https://substack-post-media.s3.amazonaws.com/cover.jpg',
			{ fetchImpl, processImage }
		);

		expect(result).toBeNull();
		expect(processImage).not.toHaveBeenCalled();
	});
});
