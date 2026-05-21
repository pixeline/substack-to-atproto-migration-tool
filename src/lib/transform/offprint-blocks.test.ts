import { describe, it, expect } from 'vitest';
import { markdownToOffprintBlocks, type ImageMap } from './offprint-blocks';
import type { BlobRef } from '$lib/atproto';

function fakeBlobRef(cid: string): BlobRef {
	return { $type: 'blob', ref: { $link: cid }, mimeType: 'image/jpeg', size: 1000 };
}

const emptyImages: ImageMap = new Map();

// ─────────────────────────────── headings ─────────────────────────────────────

describe('markdownToOffprintBlocks — headings', () => {
	it('emits app.offprint.block.heading at level 1/2/3 for #, ##, ###', () => {
		const { blocks } = markdownToOffprintBlocks(`# One\n\n## Two\n\n### Three`, emptyImages);
		expect(blocks).toEqual([
			{ $type: 'app.offprint.block.heading', level: 1, plaintext: 'One' },
			{ $type: 'app.offprint.block.heading', level: 2, plaintext: 'Two' },
			{ $type: 'app.offprint.block.heading', level: 3, plaintext: 'Three' }
		]);
	});

	it('downgrades H4+ to H3 and emits a warning', () => {
		const { blocks, warnings } = markdownToOffprintBlocks(`#### Four\n\n##### Five`, emptyImages);
		expect(blocks).toEqual([
			{ $type: 'app.offprint.block.heading', level: 3, plaintext: 'Four' },
			{ $type: 'app.offprint.block.heading', level: 3, plaintext: 'Five' }
		]);
		expect(warnings.length).toBeGreaterThanOrEqual(2);
		expect(warnings.some((w) => /H4|downgraded/i.test(w))).toBe(true);
	});
});

// ─────────────────────────────── paragraphs ───────────────────────────────────

describe('markdownToOffprintBlocks — paragraphs and inline facets', () => {
	it('emits a block.text for a plain paragraph with no facets', () => {
		const { blocks } = markdownToOffprintBlocks(`Hello world.`, emptyImages);
		expect(blocks).toEqual([{ $type: 'app.offprint.block.text', plaintext: 'Hello world.' }]);
	});

	it('extracts bold as a byte-indexed facet#bold', () => {
		const { blocks } = markdownToOffprintBlocks(`This is **bold** text.`, emptyImages);
		expect(blocks).toHaveLength(1);
		const text = blocks[0] as {
			$type: string;
			plaintext: string;
			facets?: Array<{ index: { byteStart: number; byteEnd: number }; features: unknown[] }>;
		};
		expect(text.$type).toBe('app.offprint.block.text');
		expect(text.plaintext).toBe('This is bold text.');
		expect(text.facets).toHaveLength(1);
		expect(text.facets![0].index).toEqual({ byteStart: 8, byteEnd: 12 });
		expect(text.facets![0].features).toEqual([{ $type: 'app.offprint.richtext.facet#bold' }]);
	});

	it('extracts italic, inline code, and strikethrough facets', () => {
		const { blocks } = markdownToOffprintBlocks(`*ital* \`code\` ~~strike~~`, emptyImages);
		const text = blocks[0] as { plaintext: string; facets: { features: { $type: string }[] }[] };
		expect(text.plaintext).toBe('ital code strike');
		const types = text.facets.map((f) => f.features[0].$type).sort();
		expect(types).toEqual([
			'app.offprint.richtext.facet#code',
			'app.offprint.richtext.facet#italic',
			'app.offprint.richtext.facet#strikethrough'
		]);
	});

	it('extracts links with uri', () => {
		const { blocks } = markdownToOffprintBlocks(
			`See [docs](https://example.com/docs).`,
			emptyImages
		);
		const text = blocks[0] as { plaintext: string; facets: { features: unknown[] }[] };
		expect(text.plaintext).toBe('See docs.');
		expect(text.facets[0].features).toEqual([
			{ $type: 'app.offprint.richtext.facet#link', uri: 'https://example.com/docs' }
		]);
	});

	it('byte indices respect UTF-8 multi-byte characters (apostrophe + accent)', () => {
		// 'l’extension' has a U+2019 apostrophe (3 bytes UTF-8: 0xE2 0x80 0x99)
		// "extension" is 9 bytes, "l" is 1, apostrophe is 3, total prefix 'l’' is 4 bytes
		const { blocks } = markdownToOffprintBlocks(`l’extension is **bold**.`, emptyImages);
		const text = blocks[0] as { plaintext: string; facets: { index: { byteStart: number; byteEnd: number } }[] };
		expect(text.plaintext).toBe('l’extension is bold.');
		// "l’extension is " in bytes: 1 + 3 + 9 + 1 + 2 + 1 = 17. "bold" = 4. Range [17, 21].
		expect(text.facets[0].index.byteStart).toBe(17);
		expect(text.facets[0].index.byteEnd).toBe(21);
	});

	it('stacks multiple features on the same span (bold + italic)', () => {
		const { blocks } = markdownToOffprintBlocks(`***bothat once***`, emptyImages);
		const text = blocks[0] as { plaintext: string; facets: { features: { $type: string }[] }[] };
		expect(text.plaintext).toBe('bothat once');
		// Bold-italic emphasis in marked yields nested em+strong; we expect both features on one facet OR two overlapping facets — either is acceptable. Assert both feature kinds appear.
		const allFeatures = text.facets.flatMap((f) => f.features.map((x) => x.$type));
		expect(allFeatures).toContain('app.offprint.richtext.facet#bold');
		expect(allFeatures).toContain('app.offprint.richtext.facet#italic');
	});
});

// ─────────────────────────────── lists ────────────────────────────────────────

describe('markdownToOffprintBlocks — lists', () => {
	it('emits bulletList with children of text blocks', () => {
		const { blocks } = markdownToOffprintBlocks(`- one\n- two\n- three`, emptyImages);
		expect(blocks).toEqual([
			{
				$type: 'app.offprint.block.bulletList',
				children: [
					{ content: { $type: 'app.offprint.block.text', plaintext: 'one' } },
					{ content: { $type: 'app.offprint.block.text', plaintext: 'two' } },
					{ content: { $type: 'app.offprint.block.text', plaintext: 'three' } }
				]
			}
		]);
	});

	it('emits orderedList for numbered lists', () => {
		const { blocks } = markdownToOffprintBlocks(`1. one\n2. two`, emptyImages);
		expect(blocks[0]).toMatchObject({ $type: 'app.offprint.block.orderedList' });
	});

	it('emits taskList for GFM task syntax', () => {
		const { blocks } = markdownToOffprintBlocks(
			`- [x] done\n- [ ] todo`,
			emptyImages
		);
		expect(blocks[0]).toMatchObject({
			$type: 'app.offprint.block.taskList',
			children: [
				expect.objectContaining({ checked: true }),
				expect.objectContaining({ checked: false })
			]
		});
	});

	it('preserves facets inside list items', () => {
		const { blocks } = markdownToOffprintBlocks(`- **bold** item`, emptyImages);
		const list = blocks[0] as {
			children: Array<{ content: { plaintext: string; facets?: unknown[] } }>;
		};
		expect(list.children[0].content.plaintext).toBe('bold item');
		expect(list.children[0].content.facets).toBeDefined();
	});
});

// ───────────────────────── blockquote, hr, code ───────────────────────────────

describe('markdownToOffprintBlocks — structural blocks', () => {
	it('emits horizontalRule for ---', () => {
		const { blocks } = markdownToOffprintBlocks(`a\n\n---\n\nb`, emptyImages);
		expect(blocks[1]).toEqual({ $type: 'app.offprint.block.horizontalRule' });
	});

	it('emits blockquote with content array of text blocks', () => {
		const { blocks } = markdownToOffprintBlocks(`> quoted text`, emptyImages);
		expect(blocks[0]).toEqual({
			$type: 'app.offprint.block.blockquote',
			content: [{ $type: 'app.offprint.block.text', plaintext: 'quoted text' }]
		});
	});

	it('emits codeBlock with language', () => {
		const { blocks } = markdownToOffprintBlocks(
			'```js\nconst x = 1;\n```',
			emptyImages
		);
		expect(blocks[0]).toEqual({
			$type: 'app.offprint.block.codeBlock',
			code: 'const x = 1;',
			language: 'js'
		});
	});

	it('emits codeBlock with default language when fence has no language hint', () => {
		const { blocks } = markdownToOffprintBlocks('```\nplain\n```', emptyImages);
		expect(blocks[0]).toMatchObject({
			$type: 'app.offprint.block.codeBlock',
			code: 'plain',
			language: 'text'
		});
	});
});

// ─────────────────────────────── images ───────────────────────────────────────

describe('markdownToOffprintBlocks — images', () => {
	it('emits block.image when a paragraph contains only an image and the URL is in the map', () => {
		const url = 'https://substack-post-media.s3.amazonaws.com/a.jpg';
		const images: ImageMap = new Map([
			[url, { ref: fakeBlobRef('cidA'), width: 1600, height: 900 }]
		]);
		const { blocks, missingImageUrls } = markdownToOffprintBlocks(
			`![alt text](${url})`,
			images
		);
		expect(blocks).toEqual([
			{
				$type: 'app.offprint.block.image',
				image: fakeBlobRef('cidA'),
				alignment: 'center',
				aspectRatio: { width: 1600, height: 900 }
			}
		]);
		expect(missingImageUrls).toEqual([]);
	});

	it('records missingImageUrls when image URL is NOT in the map and skips the block', () => {
		const { blocks, missingImageUrls } = markdownToOffprintBlocks(
			`![](https://example.com/missing.jpg)`,
			emptyImages
		);
		expect(blocks).not.toContainEqual(expect.objectContaining({ $type: 'app.offprint.block.image' }));
		expect(missingImageUrls).toEqual(['https://example.com/missing.jpg']);
	});

	it('inline images inside paragraphs with text fall back to plaintext (alt text only)', () => {
		const url = 'https://substack-post-media.s3.amazonaws.com/a.jpg';
		const images: ImageMap = new Map([
			[url, { ref: fakeBlobRef('cidA'), width: 100, height: 100 }]
		]);
		const { blocks } = markdownToOffprintBlocks(
			`Before ![alt](${url}) after.`,
			images
		);
		// Single paragraph block (no standalone image block) because the image is inline
		expect(blocks).toEqual([
			{ $type: 'app.offprint.block.text', plaintext: 'Before alt after.' }
		]);
	});
});

// ─────────────────────── tables and footnotes (unsupported) ───────────────────

describe('markdownToOffprintBlocks — unsupported features', () => {
	it('warns and skips tables', () => {
		const md = `| a | b |\n|---|---|\n| 1 | 2 |`;
		const { warnings, blocks } = markdownToOffprintBlocks(md, emptyImages);
		expect(warnings.some((w) => /table/i.test(w))).toBe(true);
		// Should not throw; should emit something parseable or skip cleanly
		expect(blocks).toBeDefined();
	});
});
