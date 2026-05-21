# Substack → atproto migration tool — design spec

## Context

Substack authors (especially long-form writers like historians, essayists, academics) increasingly want off the platform. Atproto-native long-form reading apps — offprint.app, pckt.blog, leaflet.pub — exist, but moving a years-deep archive in by hand is impractical.

This tool exists to bridge that gap. Target user: a non-technical author with hundreds of posts who already knows how to use a computer but not git, the command line, or atproto internals. Success looks like: paste your ZIP, log in, walk away ~30 minutes, come back to a complete archive sitting in your own PDS, visible across every atproto reader that indexes the shared long-form lexicon.

The project is also a statement: that content is the author's, not the platform's, and the open web can compete on UX once the migration cost is gone.

## Primary target

**offprint.app is the primary atproto destination.** All format decisions (lexicon choice, embed shape, image variants, markdown dialect details) resolve in favor of what renders best in offprint. leaflet.pub and pckt.blog are secondary — we aim for compatibility, but never at offprint's expense.

## Goals (v1 / MVP)

- Migrate **published newsletter posts** from a Substack export ZIP into the signed-in user's atproto PDS as `site.standard.document` records, each with a dual-format body: plaintext in `textContent` (universal fallback) **and** a `content` union entry of `$type: 'site.standard.content.markdown'` (rich markdown for offprint/leaflet/pckt readers that parse it). See [docs/research/lexicon-compatibility.md](../../substack-to-atproto-migration-tool/docs/research/lexicon-compatibility.md) for primary-source evidence and shape.
- Create **one `site.standard.publication` record** per migration to satisfy `document.site` (required URI ref).
- Re-host all images from `substackcdn.com` to the user's PDS as blobs, with sensible resize/format normalization.
- Run **client-side** in the browser; only a stateless image proxy lives on our infra.
- Be **idempotent**: re-running on the same archive with the same login is a no-op.
- Be **resumable**: closing the tab mid-run never loses progress; reopening picks up from the PDS state.
- Produce a structured, human-readable **migration report** at the end.

## Non-goals (v1)

- Scraping Substack (use the author's own export ZIP).
- Migrating drafts, podcasts, threads, Notes, comments, or subscribers.
- Hosting a PDS or creating atproto accounts.
- Ongoing sync (one-shot migration only).
- Server-side persistence of user content or credentials.

## High-level architecture

```
┌──────────────────────────────────────────┐
│           Browser (SvelteKit SPA)        │
│                                          │
│  ┌──────────┐   ┌──────────┐   ┌──────┐  │       ┌─────────────────┐
│  │  OAuth   │──▶│  ZIP     │──▶│ Job  │──┼──────▶│  User's PDS     │
│  │  client  │   │  parser  │   │ loop │  │  PAR/ │  (any host)     │
│  └──────────┘   └──────────┘   └──┬───┘  │  DPoP │                 │
│                                   │      │       │ uploadBlob      │
│                                   │      │       │ putRecord       │
│                                   ▼      │       └─────────────────┘
│                          ┌─────────────┐ │
│                          │ localStorage│ │
│                          │ checkpoint  │ │
│                          └─────────────┘ │
└────────────────┬─────────────────────────┘
                 │ (only for image fetch — CORS bypass)
                 ▼
       ┌─────────────────────────────┐
       │ Vercel serverless proxy     │
       │ /api/img?u=<substackcdn>    │
       │ stateless, no retention     │
       └─────────────────────────────┘
```

The browser is the worker. Vercel runs a single Route Handler that proxies image fetches from `substackcdn.com` (CORS-blocked from browser) with zero retention and a strict allowlist on the source host.

## Components

### 1. OAuth login (`src/lib/auth/`)
- Uses **atproto OAuth** (PAR + PKCE S256 + DPoP). See `atproto-oauth` skill for full implementation requirements.
- Public client, no client secret. Client metadata hosted at `https://<domain>/oauth/client-metadata.json`.
- Scope: `atproto transition:generic`.
- Handle input → resolve handle → DID → PDS URL → Authorization Server discovery → PAR → redirect → token exchange → DPoP-bound access/refresh tokens in memory + IndexedDB.
- "First time on atproto?" funnel: **offprint.app is the featured primary target** with a hero CTA to its onboarding. Secondary tiles for pckt.blog and leaflet.pub. Generic bsky.app link as a final fallback for users who explicitly want a different starting point.

### 2. ZIP upload + parser (`src/lib/substack/`)
- Drop-zone accepts the Substack export ZIP.
- Parses `posts.csv` (metadata) and `posts/<id>.html` (bodies) entirely in-browser via `@zip.js/zip.js` + `papaparse`.
- **Refuses three private file patterns** — surfaces a notice that they are ignored for privacy:
  - `email_list.<pub>.csv` (subscriber list — named per publication, NOT literal `subscribers.csv`)
  - `<post_id>.delivers.csv` (per-post email delivery telemetry)
  - `<post_id>.opens.csv` (per-post email open telemetry)
- Real `posts.csv` schema (verified against a real export fixture — `fixtures/private/`):
  ```
  post_id, post_date, is_published, email_sent_at, inbox_sent_at,
  type, audience, title, subtitle, podcast_url
  ```
  **Notable absences:** no `slug` column, no `web_cover_image` column, no `is_draft` column. Drafts are not exported by Substack at all.
- `post_id` is a **composite**: `<numeric>.<slug>` (e.g. `158358285.from-fat-cow-to-fiery-dragon-how`). Same composite is the HTML filename stem.
- Filter: `is_published === 'true' && type === 'newsletter'`. Podcast/thread posts → skipped with reason.
- **Empty-body posts** (HTML is just `<p></p>` or whitespace) → skipped with `reason: 'empty body'`.
- Captured metadata fields per post (mapped to `site.standard.document` shape):
  - numeric prefix of `post_id` → deterministic rkey (`subst-<numeric>`)
  - slug suffix of `post_id` → `path` (`/p/<slug>`)
  - `title` → `title`
  - `subtitle` → `description`
  - `post_date` → `publishedAt` (already ISO8601 in the CSV)
  - **cover image** → extracted from the HTML body (first `<img>` whose `data-attrs` JSON has `topImage: true`), then re-hosted per Component 4 cover policy. The export does NOT include cover URLs in the CSV.

### 3. HTML → Markdown pipeline (`src/lib/transform/`)
- **Chrome to strip** (pre-turndown DOM pass — verified against real fixture HTML):
  - Substack content widgets: subscribe forms, share/like/comment buttons, "Open in app" prompts, paywall dividers, footer "Thanks for reading…" CTAs.
  - Image-figure chrome: `<button>` and all SVG (`<svg>` + descendants `<path>/<polyline>/<line>/<title>`), `<source>` (responsive variants — keep `<img>` only), `<picture>` (unwrap to its `<img>`), `<form>`, `<input>`.
- **Preserve and convert to markdown:** `p, h1-h6, strong, em, a, img, ul/ol/li, figure/figcaption, blockquote, code, pre, table` and friends. Footnotes (GFM `[^n]`), math (`$$...$$` if LaTeX source is in DOM via `data-` attribute), pull quotes (`>`).
- **Image alt text:** hydrate from `data-attrs.alt` JSON on each `<img>` (the bare `alt=""` attribute is typically empty in Substack exports; the real alt lives in the JSON blob).
- **Embeds (YouTube, Twitter/X, Spotify, Vimeo, generic iframes)**: convert to markdown link with a type marker — e.g. `[▶ YouTube: Title](url)`, `[𝕏 Tweet by @user](url)`, `[♫ Spotify: Track](url)`. Each conversion logged to report.
- Use [Turndown](https://github.com/mixmark-io/turndown) for HTML→MD; add Substack-specific cleanup rules as a pre-pass.

### 4. Image rehost (`src/lib/images/`)
- **Source URL extraction**: Substack export HTML places the original S3 URL directly in `<img src=>` (e.g. `https://substack-post-media.s3.amazonaws.com/public/images/<uuid>_<dims>.<ext>`). The `substackcdn.com/image/fetch/...` URLs appear only in `srcset` responsive variants. Read `src` directly — no CDN-prefix recovery needed in the typical case.
- **Cover image detection**: identify the cover via `data-attrs.topImage === true` on the `<img>` (parsed from the JSON blob in the `data-attrs` attribute). Deterministic — no "first figure" heuristic needed.
- For **inline images** (non-cover `<img>` in the post body):
  1. Fetch `src` via `/api/img?u=<url>` proxy.
  2. **GIF branch**: if MIME is `image/gif`, upload as-is (no resize — preserves animation) up to a size cap; only fall back to first-frame JPEG if it exceeds blob limits.
  3. **Non-GIF**: decode + resize: max 1600px width, JPEG quality 82. Use WebP output if the user's PDS reports WebP support (probe once; fall back to JPEG).
  4. `com.atproto.repo.uploadBlob` → blob CID.
  5. Rewrite markdown image syntax (`![alt](url)`) to reference the blob via the PDS-served blob URL pattern.
- For the **cover image** (one per post — detected via `topImage: true`): stricter policy — **hard 1MB cap** per `coverImage` lexicon constraint. Iteratively reduce dimensions/quality until ≤1MB; if still over after max iterations, drop the cover with a report warning rather than fail the post. The cover `<img>` is also removed from the body before HTML→MD conversion to avoid duplication.
- Concurrency: max 3 in flight per post, max 1 post at a time globally (PDS-friendly).

### 5. Record writer (`src/lib/atproto/`)

**Publication record** (one-time, at migration start):
- Build a `site.standard.publication` record with `name` (from a small onboarding prompt: "What's this publication called?", defaulting to `posts.csv`-derived hint or user handle) and `url` (defaulting to `https://<handle>/` or user-provided). Optional `description` and `icon` (blob) from user input.
- rkey = `tid` (timestamp). Cached in localStorage so re-runs reuse the same publication.
- The resulting `at://<userDid>/site.standard.publication/<tid>` URI is used as `site` for every document below.

**Document record** (one per post):
- Build a `site.standard.document` record:
  - `site` = publication URI above. **Required.**
  - `path` = `/p/<substack-slug>`.
  - `title` = post title. **Required.**
  - `description` = Substack `subtitle`.
  - `coverImage` = blob ref (per Component 4 cover-image policy). Optional.
  - `publishedAt` = ISO8601 from `posts.csv` `post_date`. **Required.**
  - `textContent` = plaintext stripped of markdown (via `remark-strip-markdown` or equivalent). Guaranteed-render fallback for any reader.
  - `content` = `[{ $type: 'site.standard.content.markdown', text: <full GFM markdown>, version: '1.0' }]`. Rich rendering for readers that parse it.
  - `tags` = `[]` for v1 (Substack doesn't expose tags in the export schema we use).
  - Omit: `updatedAt`, `bskyPostRef`, `labels`, `links`, `contributors`.
- **rkey = deterministic** from Substack `post_id`: `subst-{post_id}` (or hash variant if collisions/length issues). Re-run produces same rkey → upsert/skip.
- Before write: `getRecord` to check existence. If present and identical → skip. If present and different → only overwrite if user opted into "re-migrate" mode.

**Why dual-write (textContent + markdown content block):**
Standard.site is a metadata interop layer, not a content standard ([research note](../../substack-to-atproto-migration-tool/docs/research/lexicon-compatibility.md)). Each consuming app (offprint, leaflet, pckt, …) may or may not parse `site.standard.content.markdown` — there's no registered lexicon for it (open union), only ecosystem convention from precedents like `astro-standard-site`. Readers that don't recognize the block fall back to `textContent`. Writing both ensures legibility everywhere AND rich rendering where supported, at trivial cost.

Secondary targets (Leaflet's `pub.leaflet.*`, WhiteWind's `com.whtwnd.*`) are out of scope for v1. Metadata-only visibility in those apps comes for free via `site.standard.document`; body rendering would require additional writes — deferred.

### 6. Job loop + checkpoint (`src/lib/runner/`)
- Sequential queue, one post at a time. Per-image concurrency = 3 inside a post.
- After each successful post: write checkpoint to `localStorage` (`{completed: [postIds], remaining: [postIds], errors: [...]}`).
- On reopen: load checkpoint, then **also** verify against PDS via `listRecords` filtered by deterministic rkey prefix — true source of truth lives in the PDS, localStorage is a cache.
- **Retry**: image fetch 3× exponential backoff (1s, 4s, 16s); post-level retry 1× after delay; record write 2× retry.
- **Circuit breaker**: pause after 5 consecutive post failures OR >30% error rate over the last 20 posts. UI surfaces "something looks broken — retry / skip these / cancel?"
- **Report**: streaming JSON in localStorage, rendered live in the UI. Downloadable as JSON + Markdown at end.

### 7. Image proxy (`src/routes/api/img/+server.ts`)
- Single SvelteKit endpoint on Vercel.
- Strict source-host allowlist: `substackcdn.com`, `substack-post-media.s3.amazonaws.com`, `substack.com`.
- Pass-through stream, no caching to disk, no logging of URL or body.
- Returns `Cache-Control: private, no-store`. Sets safe `Content-Type` from upstream. Hard 10MB response cap.
- Optional: BotID + lightweight rate limit per session to deter abuse.

### 8. Landing + report UI (`src/routes/`)
- `/` — value prop, "which atproto app are you migrating to?" picker, sign-in CTA.
- `/migrate` — post-auth: ZIP drop, parsed counts confirmation, big "Start migration" button.
- `/migrate/progress` — live progress: total / done / failed, current-post readout, scrolling log, pause/resume controls.
- `/migrate/report` — final report: per-post status, downloadable JSON + Markdown, "next steps" with a hero CTA to offprint.app (preselected target) and secondary tiles for pckt.blog / leaflet.pub.

## Data flow

### One-time, at migration start
```
user prompt: publication name + url
    │
    ▼
build site.standard.publication record
    │
    ▼
putRecord → publicationUri = at://<did>/site.standard.publication/<tid>
    │
    ▼
cache publicationUri in localStorage
```

### Per post
```
posts.csv row + posts/<id>.html
    │
    ▼
preflight: type=newsletter, is_published=true ──▶ skipped → report
    │
    ▼
HTML clean (strip widgets, CTAs, etc.)
    │
    ▼
parse <img> srcs → for each inline image:
    fetch via /api/img → resize 1600/Q82 → uploadBlob → blob CID
    │
    ▼
fetch web_cover_image → resize-to-fit ≤1MB → uploadBlob → coverBlob (or skip on failure)
    │
    ▼
HTML → Markdown (Turndown + custom rules; embed → markdown link)
    │
    ▼
rewrite inline image refs to blob URLs
    │
    ▼
plaintext = stripMarkdown(markdown)
    │
    ▼
build site.standard.document record:
    site = publicationUri
    title, description, publishedAt, path
    coverImage = coverBlob (if any)
    textContent = plaintext
    content = [{ $type: 'site.standard.content.markdown', text: markdown, version: '1.0' }]
    │
    ▼
rkey = subst-{post_id}
    │
    ▼
getRecord → exists? skip : putRecord
    │
    ▼
checkpoint += postId; report += {status, blobsUploaded, embedsConverted, warnings}
```

## Open items (must resolve before/during implementation)

1. ~~**Lexicon research — offprint-first**~~ **RESOLVED 2026-05-20.** See [docs/research/lexicon-compatibility.md](../../substack-to-atproto-migration-tool/docs/research/lexicon-compatibility.md). Decision: write `site.standard.document` + `site.standard.publication`, with dual body (`textContent` plaintext + `content[0]` `site.standard.content.markdown`). Remaining minor follow-up: inline-image content block (currently using markdown image syntax; revisit if a `site.standard.content.image` convention emerges).
2. **Domain registration** *(non-blocking, brand)*. Shortlist for spot-check on `nic.at` / registrar: `emigr.at`, `detach.at`, `exfiltr.at`, `unwall.at`. Pick first available; fall back to longer/weirder candidates if all squatted.
3. **PDS image-format probe**. Confirm whether mainstream PDSes (bsky.social, self-hosted) accept WebP via `uploadBlob`. If inconsistent, default to JPEG and skip WebP for v1.
4. **Substack ToS / legal disclosure**. Add a short, plain-language disclosure to the landing page: the tool processes the user's own export, runs locally in the browser, and does not store content on our servers. Optional: small footer note acknowledging Substack TM.

## Tech stack

- **Frontend**: SvelteKit (Svelte 5 runes) on Vercel.
- **Atproto**: `@atproto/api` + `@atproto/oauth-client-browser` (or equivalent).
- **HTML→MD**: Turndown + custom rules.
- **Image processing**: browser-native `createImageBitmap` + `OffscreenCanvas` + `canvas.convertToBlob({type, quality})` — no wasm/codec dependency.
- **ZIP**: `zip.js` (streaming, browser-native).
- **Storage**: `localStorage` for checkpoint; IndexedDB for in-flight blob buffering only.
- **Proxy**: SvelteKit `+server.ts` Route Handler on Vercel (Fluid Compute, Node runtime).
- **Hosting**: Vercel — single project, single domain.

## Verification plan (end-to-end)

1. **Unit tests**:
   - HTML→Markdown rules: subscribe widget removal, embed conversion, footnote handling, math preservation. Snapshot-test against 5 representative Substack post HTML fixtures (collected from real public posts).
   - Image URL extraction: recover original URL from various Substack CDN URL shapes.
   - Deterministic rkey: same input → same rkey across runs.
2. **Integration tests** (against a local PDS, e.g. via [`@atproto/dev-env`](https://github.com/bluesky-social/atproto)):
   - OAuth sign-in flow against a fake auth server.
   - Full migration of a synthetic 5-post archive (mix of plain text, images, embeds, footnotes).
   - Idempotency: second run is a no-op.
   - Resume: kill the tab mid-run, reopen, verify completion picks up correctly.
3. **Manual / acceptance** (post-implementation):
   - Migrate a small real Substack archive (with the author's consent) to a test PDS.
   - **Primary acceptance gate: records render correctly in offprint.app** — images load, captions present, embeds render as links, footnotes navigate.
   - Secondary check: same archive viewed in pckt.blog and leaflet.pub — note any rendering gaps in the report but do not block shipping on them.
4. **Failure injection**:
   - Image proxy returning 5xx → retry + circuit breaker fires after threshold.
   - PDS returning rate-limit → backoff respected.
   - Malformed HTML in one post → that post fails, others continue.

## Out of scope (v2+ ideas, not committed)

- Medium / Ghost / Wordpress importers (reuse the same write pipeline).
- Subscriber export → atproto follow suggestions (privacy-sensitive; needs careful design).
- Ongoing sync (poll Substack RSS, write new posts as they appear).
- Bluesky DM notification when complete (requires server-side state).
- Bulk re-migration with cleaner rkeys.
- Public "migrated by" provenance record.
