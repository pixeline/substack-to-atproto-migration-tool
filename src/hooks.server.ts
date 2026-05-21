import { dev } from '$app/environment';
import { redirect, type Handle } from '@sveltejs/kit';

/**
 * In dev, redirect any request that arrives via `localhost` to its `127.0.0.1`
 * equivalent. Vite binds the interface to 127.0.0.1, but DNS resolves
 * `localhost` → `127.0.0.1` on most systems, so the browser still reaches the
 * server when the user types `localhost:5173` — they just end up on the wrong
 * origin for atproto OAuth (which requires the literal 127.0.0.1 in the
 * loopback redirect_uri, never `localhost`).
 *
 * Without this redirect, the OAuth SDK builds a client_id of
 *   http://localhost:5173/oauth-client-metadata.json
 * and the auth server rejects it with
 *   "Invalid loopback client ID: Value must not contain a path component."
 */
export const handle: Handle = async ({ event, resolve }) => {
	if (dev && event.url.hostname === 'localhost') {
		const fixed = new URL(event.url);
		fixed.hostname = '127.0.0.1';
		throw redirect(307, fixed.toString());
	}
	return resolve(event);
};
