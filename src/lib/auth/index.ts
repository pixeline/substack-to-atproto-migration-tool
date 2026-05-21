// atproto OAuth client wrapper (browser SPA / public client).
//
// Pattern: full-page redirect flow.
//   1. Landing page calls `startSignIn(handle)` → browser navigates to the
//      auth server (never returns).
//   2. Auth server redirects back to /oauth/callback?code=...&state=...
//   3. Callback page calls `finishLogin()` → returns a session and we navigate
//      to /migrate.
//   4. Any protected page calls `restoreSession()` → returns existing
//      OAuthSession from IndexedDB or null.
//
// Dev exception:
//   `BrowserOAuthClient.load` accepts a loopback "http://localhost?..." form
//   for local development. The redirect_uri inside it MUST use the literal
//   127.0.0.1 (NOT localhost) per the atproto OAuth spec. Vite is configured
//   in vite.config.ts to bind 127.0.0.1 explicitly so user lands on the
//   correct origin.
//
// Prod: clientId points at the hosted /oauth-client-metadata.json endpoint
// (auto-bound to request origin — preview deploys, production, custom domains
// all work without rebuild).

import { BrowserOAuthClient, type OAuthSession } from '@atproto/oauth-client-browser';
import { Agent } from '@atproto/api';
import { SCOPE } from './scopes';

/** Public Bluesky AppView is used for handle→DID resolution. */
const HANDLE_RESOLVER = 'https://public.api.bsky.app';

let clientPromise: Promise<BrowserOAuthClient> | null = null;

function isBrowser(): boolean {
	return typeof window !== 'undefined';
}

function isDev(origin: string): boolean {
	return origin.startsWith('http://127.0.0.1') || origin.startsWith('http://[::1]');
}

function buildLoopbackClientId(origin: string): string {
	// http://localhost?redirect_uri=<urlencoded>&scope=<urlencoded>
	// The "localhost" prefix is the literal magic string — auth server treats
	// this as a dev shortcut. redirect_uri INSIDE must be 127.0.0.1.
	const redirectUri = `${origin}/oauth/callback`;
	const params = new URLSearchParams({
		redirect_uri: redirectUri,
		scope: SCOPE
	});
	return `http://localhost?${params.toString()}`;
}

function buildClient(): Promise<BrowserOAuthClient> {
	if (!isBrowser()) {
		throw new Error('OAuth client is browser-only');
	}
	const origin = window.location.origin;
	const clientId = isDev(origin)
		? buildLoopbackClientId(origin)
		: `${origin}/oauth-client-metadata.json`;

	return BrowserOAuthClient.load({
		clientId,
		handleResolver: HANDLE_RESOLVER
	});
}

/** Get (or initialize) the singleton OAuth client. Browser-only. */
export function getClient(): Promise<BrowserOAuthClient> {
	if (!clientPromise) {
		clientPromise = buildClient();
	}
	return clientPromise;
}

/**
 * Start a sign-in: full-page navigation to the user's auth server.
 * Returns Promise<never> — browser navigates away before resolution.
 */
export async function startSignIn(handle: string): Promise<never> {
	const client = await getClient();
	return client.signInRedirect(handle.trim(), { scope: SCOPE });
}

/**
 * Finish a sign-in. Call from /oauth/callback after the auth server redirects
 * back. Reads `code` + `state` from `window.location.search` and exchanges
 * them for a session. Throws on invalid/expired callbacks.
 */
export async function finishLogin(): Promise<{ session: OAuthSession; state: string | null }> {
	const client = await getClient();
	const result = await client.init();
	if (!result || !('state' in result)) {
		throw new Error('No callback parameters present in URL.');
	}
	// SDK types state as `string | null | undefined`; we treat undefined as null.
	return { session: result.session, state: result.state ?? null };
}

/**
 * Restore an existing session from IndexedDB without consuming callback URL
 * params. Use on protected pages (`/migrate`, etc.) to gate on auth.
 */
export async function restoreSession(): Promise<OAuthSession | null> {
	const client = await getClient();
	const result = await client.initRestore();
	return result?.session ?? null;
}

/**
 * Revoke and forget the current session.
 */
export async function signOut(sub: string): Promise<void> {
	const client = await getClient();
	await client.revoke(sub);
}

/**
 * Resolve the user's PDS endpoint URL from their OAuth session.
 *
 * atproto OAuth tokens carry the PDS endpoint in the `aud` (audience) claim
 * per the OAuth profile spec. No DID-doc lookup needed.
 */
export async function resolvePdsEndpoint(session: OAuthSession): Promise<string> {
	const info = await session.getTokenInfo();
	if (!info.aud) {
		throw new Error('OAuth token has no audience — cannot determine PDS endpoint');
	}
	return info.aud.replace(/\/+$/, '');
}

/**
 * Wrap an OAuth session in an `@atproto/api` Agent so callers can use
 * `agent.com.atproto.repo.*`, `agent.app.bsky.*`, etc.
 *
 * IMPORTANT: `OAuthSession` (from @atproto/oauth-client-browser) is NOT
 * itself an Agent. It satisfies the `SessionManager` interface that Agent's
 * constructor accepts — `session.fetchHandler(pathname, init)` provides the
 * DPoP-signed transport, and `session.did` provides the identity. Always go
 * through this helper rather than treating `session.com.atproto.repo.*` as
 * if it existed (it doesn't — that path lives on Agent only).
 */
export function agentFor(session: OAuthSession): Agent {
	return new Agent(session);
}

export type { OAuthSession };
export { Agent };
