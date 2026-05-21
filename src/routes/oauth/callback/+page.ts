// OAuth callback must run client-side — it reads code/state from
// window.location and talks to IndexedDB. No SSR.
export const ssr = false;
export const prerender = false;
