// Single source of truth for OAuth scopes.
// Used by both the hosted client-metadata endpoint and the BrowserOAuthClient
// to guarantee the auth server sees a consistent scope set.
//
// Granular scopes (atproto-oauth skill recommendation):
// - atproto                                                    required base
// - repo:site.standard.publication?action=create               one publication record
// - repo:site.standard.document?action=create&action=update    per-post records
// - repo:app.offprint.document.article?action=create&action=update
//                                                              one pointer per
//                                                              migrated document
//                                                              so offprint's
//                                                              indexer discovers
//                                                              them
// - blob:image/*                                               cover + inline images
//
// Scope changes force re-auth — when adding a new entry, surface the cost
// to users in the migration UI.

export const SCOPES = [
	'atproto',
	'repo:site.standard.publication?action=create',
	'repo:site.standard.document?action=create&action=update',
	'repo:app.offprint.document.article?action=create&action=update',
	// Presence marker record — offprint's indexer requires it to surface
	// articles. Without this scope, the migration succeeds at the PDS level
	// but offprint's UI shows nothing.
	'repo:app.offprint.actor.profile?action=create&action=update',
	'blob:image/*'
] as const;

/** Space-separated scope string for client_metadata / OAuth request params. */
export const SCOPE = SCOPES.join(' ');
