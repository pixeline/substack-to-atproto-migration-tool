import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { SCOPE } from '$lib/auth/scopes';

/**
 * atproto OAuth public client metadata.
 *
 * Hosted endpoint used in PRODUCTION. `client_id` must equal the absolute URL
 * where this metadata is served, so we compute it from the request origin —
 * the same JSON works on preview deploys, production, and any custom domain
 * without rebuild.
 *
 * Local dev (`http://127.0.0.1:5173/...`) uses the loopback client_id form
 * instead — see $lib/auth/client.ts. This endpoint stays online in dev for
 * visual inspection, but $lib/auth bypasses it.
 *
 * Granular scopes (not transition:generic) per the atproto-oauth skill scope
 * inventory — only what this tool actually does:
 *   - atproto:                                 required base
 *   - repo:site.standard.publication?create:   one publication record per user
 *   - repo:site.standard.document?create+update: per-post records, update for
 *                                               re-migrate mode
 *   - blob:image/*:                            cover + inline image uploads
 */
export const GET: RequestHandler = ({ url }) => {
	const origin = url.origin;
	const clientId = `${origin}/oauth-client-metadata.json`;

	return json({
		client_id: clientId,
		client_name: 'Substack → atproto migration',
		client_uri: origin,
		logo_uri: `${origin}/favicon.svg`,
		tos_uri: `${origin}/`,
		policy_uri: `${origin}/`,
		redirect_uris: [`${origin}/oauth/callback`],
		grant_types: ['authorization_code', 'refresh_token'],
		response_types: ['code'],
		scope: SCOPE,
		token_endpoint_auth_method: 'none',
		application_type: 'web',
		dpop_bound_access_tokens: true
	});
};
