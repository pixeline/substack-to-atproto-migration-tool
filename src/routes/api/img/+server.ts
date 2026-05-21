import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

const ALLOWED_HOSTS = new Set([
	'substackcdn.com',
	'substack-post-media.s3.amazonaws.com',
	'substack.com'
]);

const MAX_BYTES = 10 * 1024 * 1024; // 10MB hard cap

export const GET: RequestHandler = async ({ url, fetch }) => {
	const target = url.searchParams.get('u');
	if (!target) throw error(400, 'missing u param');

	let parsed: URL;
	try {
		parsed = new URL(target);
	} catch {
		throw error(400, 'invalid url');
	}

	if (parsed.protocol !== 'https:') throw error(400, 'https only');
	if (!ALLOWED_HOSTS.has(parsed.hostname)) throw error(403, 'host not allowed');

	const upstream = await fetch(parsed.toString(), {
		headers: { 'user-agent': 'substack-to-atproto-migration-tool/0.0' }
	});

	if (!upstream.ok) throw error(upstream.status, `upstream ${upstream.status}`);

	const len = upstream.headers.get('content-length');
	if (len && Number(len) > MAX_BYTES) throw error(413, 'too large');

	const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream';
	if (!contentType.startsWith('image/')) throw error(415, 'not an image');

	return new Response(upstream.body, {
		headers: {
			'content-type': contentType,
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff'
		}
	});
};
