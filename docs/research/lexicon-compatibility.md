# Lexicon compatibility research

**Question:** What lexicon and record shape should the Substack→atproto migration tool write, given that **offprint.app is the primary target**?

**Status:** Resolved for v1 — primary research questions answered. One implementation-detail follow-up (inline image content block) deferred to the image-rehost module.

## Verdict — what to write per migrated post

For each Substack post, write **two records** to the user's PDS:

1. One `site.standard.publication` record — once per migration, representing the user's "publication" (their migrated-Substack-equivalent home). Required so `site.standard.document.site` can point at it.
2. One `site.standard.document` record per post — populated as follows:

```ts
{
  $type: 'site.standard.document',
  site: 'at://<userDid>/site.standard.publication/<tid>', // ref to the publication record above
  path: '/p/<substack-slug>',                              // from posts.csv
  title: '<post title>',                                    // required
  description: '<post subtitle>',                           // Substack subtitle field
  coverImage: <blob ref, max 1MB>,                          // from Substack web_cover_image
  publishedAt: '<ISO8601 from posts.csv post_date>',        // required
  textContent: '<plaintext, stripped of markdown>',         // REQUIRED-IN-PRACTICE: schema says
                                                             // "should not contain markdown or other
                                                             // formatting" — guaranteed fallback
                                                             // for any reader.
  content: [
    {
      $type: 'site.standard.content.markdown',
      text: '<full GFM markdown body>',
      version: '1.0',
    }
  ],
  tags: [],
  // updatedAt, bskyPostRef, labels, links, contributors: omitted for v1
}
```

**Rkey:** deterministic `subst-{post_id}` per the parent spec.

## Why this shape — evidence

### 1. `site.standard.document` schema (canonical)
Source: [standard.site/lexicons on tangled.org](https://tangled.org/standard.site/lexicons), file `src/lexicons/site.standard.document.ts`.

Key fields fetched verbatim:

- `site` — **required**, URI format. "Points to a publication record (at://) or a publication url (https://) for loose documents."
- `path` — combine with site for canonical URL. Leading slash.
- `title` — **required**, maxGraphemes 500.
- `description` — maxGraphemes 3000.
- `coverImage` — blob, **maxSize 1MB**, image/* only.
- `content` — **open union, no entries defined here**. Each entry must specify `$type`. Extensible by other lexicons.
- `textContent` — string, "Plaintext representation of the documents contents. **Should not contain markdown or other formatting.**"
- `publishedAt` — **required**, datetime.
- `updatedAt` — datetime, optional.
- `bskyPostRef` — strongRef to a Bluesky post (for off-platform comments).
- `tags`, `labels`, `links`, `contributors` — extensible metadata.

### 2. `site.standard.publication` schema
Source: same repo, `src/lexicons/site.standard.publication.ts`.

Required: `url` (URI) and `name`. Optional: `icon` (blob, 1MB max, image/\*), `description`, `basicTheme`, `preferences.showInDiscover`.

### 3. Standard.site is NOT a content standard — only metadata interop
Source: [Leaflet Lab Notes: "Leaflet, standard.site, and open social publishing!"](https://lab.leaflet.pub/3md4qsktbms24).

Direct quote: *"this is not a standard for site content."*

The shared lexicons (document wrapper, publication, subscriptions) enable cross-app discovery and social interop. **Body content remains per-app** — each app chooses what `$type` blocks it puts in (and reads from) the `content` union.

Apps confirmed implementing standard.site at time of research: **Leaflet, Pckt, Weaver, Greengale, Offprint, Micro.blog, Wisp.place, Aether OS, Blento.**

### 4. The markdown content block: `site.standard.content.markdown`
Source: [astro-standard-site (musicjunkieg/astro-standard-site on GitHub)](https://github.com/musicjunkieg/astro-standard-site), a working Astro→atproto blog publisher.

README snippet quoted verbatim:

```ts
content: {
  $type: 'site.standard.content.markdown',
  text: '# Full markdown content...',
  version: '1.0',
}
```

The block is **convention rather than registered lexicon**: it does not appear in standard.site/lexicons (only the 8 files listed in the parent spec — document, publication, authFull, authSocial, graph.recommend, graph.subscription, theme.basic, theme.color). Atproto open unions accept any `$type` regardless of registration, so this is valid as long as readers know what to do with it.

### 5. Reader-side fallback warning
Source: same astro-standard-site article ([impulsivestatic.leaflet.pub/3mbngcvusks2w](https://impulsivestatic.leaflet.pub/3mbngcvusks2w)).

Quote: *"right now you still need to write parsers for each different content type, otherwise it'll just be plaintext."*

**Implication:** readers that don't recognize `site.standard.content.markdown` fall back to displaying `textContent`. This is why we write **both** — markdown for rich rendering where supported, plaintext for guaranteed legibility everywhere else.

## What about offprint specifically?

Offprint is in the list of apps implementing standard.site. We did not get a direct primary-source confirmation of (a) whether offprint reads `site.standard.content.markdown` specifically, or (b) whether it has its own content block. The astro-standard-site precedent and the "fallback to textContent" pattern make this **safe regardless**: even if offprint doesn't render the markdown block today, it will render `textContent`, and we lose nothing by also including the markdown block for offprint-future and other readers.

This pragmatic answer means **we can build v1 without further blocking research**. If/when offprint ships its own content block, we add a second `content` entry — no rewrite of the rest of the tool.

## Compatibility with secondaries (informational)

- **Leaflet (`pub.leaflet.*`):** uses its own content/document lexicons. Per the lab notes: "Leaflet maintains dual records: standard.site lexicons for metadata/discovery, plus proprietary Leaflet records for content structure." A migrated archive will be **discoverable** in Leaflet via the metadata but body content won't render natively. Leaflet shows "previews of posts created on Pckt" so some level of cross-reading happens — degree unknown. **Compatibility = best-effort, no rewrite expected.**
- **Pckt.blog:** also in the implementing-apps list. Same expectation as offprint: at minimum will surface the metadata; body rendering depends on whether Pckt parses `site.standard.content.markdown`.
- **WhiteWind (`com.whtwnd.blog.entry`):** different lexicon entirely. Not a target. Could be added in a v2 with a second collection write.

## Implementation impact on the parent spec

These changes are needed before coding starts:

1. **Component 5 (record writer):** stop treating `textContent` as the markdown carrier. New behavior:
   - Strip markdown → plaintext via `remark-strip-markdown` or equivalent → goes in `textContent`.
   - Full GFM markdown → `content[0]` entry with `$type: 'site.standard.content.markdown'`, `version: '1.0'`.
2. **Component 5 (record writer):** add a one-time `site.standard.publication` write at migration start. The user's publication record's `url` field can be `https://<their-handle>.bsky.social/` or a Substack profile URL or user-provided — needs a small UI prompt during onboarding.
3. **Component 4 (image rehost):** cover image gets a stricter resize policy (≤1MB hard cap, image/\* only) than inline images.
4. **Component 2 (parser):** ensure Substack metadata fields are captured: `post_date` (→ `publishedAt`), `subtitle` (→ `description`), `web_cover_image` (→ `coverImage`), slug (→ `path`).
5. **Open follow-up (deferred, image module):** inline-image content block. Currently markdown-internal (e.g. `![alt](<blob-url>)`) is the default. If a `site.standard.content.image` block exists or emerges, we add it then.

## Confidence + gaps

- **High confidence:** `site.standard.document` shape, required fields, the dual-write pattern (textContent + markdown content block).
- **Medium confidence:** `site.standard.content.markdown` is THE markdown convention — based on one practical precedent (astro-standard-site) plus ecosystem messaging. No counter-evidence found.
- **Lower confidence:** how `site` URI references resolve for migrated content — need to settle on a URL for the user's publication. Probably `https://<handle>/` is fine.
- **Unverified:** inline image content blocks; whether offprint specifically parses `site.standard.content.markdown` today vs falls back to textContent.

## Decision

**v1 ships writing `site.standard.document` + `site.standard.publication` + `content[0]` of `$type: 'site.standard.content.markdown'` + populated `textContent` plaintext fallback.** Image inlining stays as markdown image syntax referencing blob CIDs uploaded to the user's PDS. Unblocking — implementation can proceed.
