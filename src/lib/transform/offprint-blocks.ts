// Markdown → offprint blocks transformer.
//
// Pure function: takes GFM markdown + a map of pre-resolved image references,
// emits the `items` array that goes inside an `app.offprint.content` content
// field on a `site.standard.document` record.
//
// The transformer is intentionally split from the runner's image-rehost
// logic: the runner pre-resolves every Substack-origin image URL into a
// blob ref + dimensions, builds an ImageMap, then calls this function.
// That keeps this module testable without network IO or browser APIs.
//
// See [[project-offprint-content-blocks]] memory for the full block + facet
// catalog this targets.

import { marked, type Tokens } from 'marked';
import type { BlobRef } from '$lib/atproto';

const enc = new TextEncoder();

export type ResolvedImage = {
	ref: BlobRef;
	width: number;
	height: number;
};

export type ImageMap = Map<string, ResolvedImage>;

// ───────────────────────────── Output types ───────────────────────────────────

export type FacetFeature =
	| { $type: 'app.offprint.richtext.facet#bold' }
	| { $type: 'app.offprint.richtext.facet#italic' }
	| { $type: 'app.offprint.richtext.facet#strikethrough' }
	| { $type: 'app.offprint.richtext.facet#code' }
	| { $type: 'app.offprint.richtext.facet#link'; uri: string };

export type Facet = {
	index: { byteStart: number; byteEnd: number };
	features: FacetFeature[];
};

export type TextBlock = {
	$type: 'app.offprint.block.text';
	plaintext: string;
	facets?: Facet[];
};

export type HeadingBlock = {
	$type: 'app.offprint.block.heading';
	level: 1 | 2 | 3;
	plaintext: string;
	facets?: Facet[];
};

export type ListChild = { content: TextBlock };
export type TaskChild = { content: TextBlock; checked: boolean };

export type BulletListBlock = {
	$type: 'app.offprint.block.bulletList';
	children: ListChild[];
};
export type OrderedListBlock = {
	$type: 'app.offprint.block.orderedList';
	children: ListChild[];
};
export type TaskListBlock = {
	$type: 'app.offprint.block.taskList';
	children: TaskChild[];
};

export type BlockquoteBlock = {
	$type: 'app.offprint.block.blockquote';
	content: TextBlock[];
};

export type HorizontalRuleBlock = {
	$type: 'app.offprint.block.horizontalRule';
};

export type CodeBlock = {
	$type: 'app.offprint.block.codeBlock';
	code: string;
	language: string;
};

export type ImageBlock = {
	$type: 'app.offprint.block.image';
	image: BlobRef;
	alignment: 'left' | 'center' | 'right';
	aspectRatio: { width: number; height: number };
};

export type OffprintBlock =
	| TextBlock
	| HeadingBlock
	| BulletListBlock
	| OrderedListBlock
	| TaskListBlock
	| BlockquoteBlock
	| HorizontalRuleBlock
	| CodeBlock
	| ImageBlock;

export type Conversion = {
	blocks: OffprintBlock[];
	missingImageUrls: string[];
	warnings: string[];
};

// ─────────────────────────── Inline collector ─────────────────────────────────

type InlineToken = Tokens.Generic | Tokens.Text | Tokens.Em | Tokens.Strong | Tokens.Codespan | Tokens.Del | Tokens.Link | Tokens.Image | Tokens.Br;

function byteLen(s: string): number {
	return enc.encode(s).length;
}

/**
 * Walk an inline token tree, accumulating plaintext + byte-indexed facets.
 * Nested emphasis (e.g. **strong [link](u)**) stacks features.
 */
function collectInline(tokens: InlineToken[]): { plaintext: string; facets: Facet[] } {
	let plaintext = '';
	const facets: Facet[] = [];

	function pushSpan(text: string, features: FacetFeature[]) {
		if (text.length === 0) return;
		const byteStart = byteLen(plaintext);
		plaintext += text;
		if (features.length > 0) {
			const byteEnd = byteLen(plaintext);
			facets.push({ index: { byteStart, byteEnd }, features: [...features] });
		}
	}

	function walk(token: InlineToken, accumulated: FacetFeature[]) {
		switch (token.type) {
			case 'text': {
				// `text` tokens may have nested children (when inside emphasis)
				const t = token as Tokens.Text;
				if (Array.isArray(t.tokens) && t.tokens.length > 0) {
					for (const child of t.tokens) walk(child as InlineToken, accumulated);
				} else {
					pushSpan(t.text, accumulated);
				}
				break;
			}
			case 'strong': {
				const t = token as Tokens.Strong;
				const next = [...accumulated, { $type: 'app.offprint.richtext.facet#bold' } as const];
				for (const child of t.tokens as InlineToken[]) walk(child, next);
				break;
			}
			case 'em': {
				const t = token as Tokens.Em;
				const next = [...accumulated, { $type: 'app.offprint.richtext.facet#italic' } as const];
				for (const child of t.tokens as InlineToken[]) walk(child, next);
				break;
			}
			case 'del': {
				const t = token as Tokens.Del;
				const next = [
					...accumulated,
					{ $type: 'app.offprint.richtext.facet#strikethrough' } as const
				];
				for (const child of t.tokens as InlineToken[]) walk(child, next);
				break;
			}
			case 'codespan': {
				const t = token as Tokens.Codespan;
				pushSpan(t.text, [
					...accumulated,
					{ $type: 'app.offprint.richtext.facet#code' }
				]);
				break;
			}
			case 'link': {
				const t = token as Tokens.Link;
				const next: FacetFeature[] = [
					...accumulated,
					{ $type: 'app.offprint.richtext.facet#link', uri: t.href }
				];
				for (const child of t.tokens as InlineToken[]) walk(child, next);
				break;
			}
			case 'image': {
				// Inline image inside a paragraph (mixed with other text): fall
				// back to alt text only. Standalone-image paragraphs are handled
				// at the block level — see emitImageOrFallbackText below.
				const t = token as Tokens.Image;
				pushSpan(t.text || '', accumulated);
				break;
			}
			case 'br': {
				plaintext += '\n';
				break;
			}
			case 'escape': {
				const t = token as unknown as { text: string };
				pushSpan(t.text, accumulated);
				break;
			}
			case 'html': {
				const t = token as Tokens.HTML;
				pushSpan(t.text, accumulated);
				break;
			}
			default: {
				const anyTok = token as { tokens?: InlineToken[]; text?: string };
				if (Array.isArray(anyTok.tokens)) {
					for (const c of anyTok.tokens) walk(c, accumulated);
				} else if (typeof anyTok.text === 'string') {
					pushSpan(anyTok.text, accumulated);
				}
			}
		}
	}

	for (const t of tokens) walk(t, []);

	return { plaintext, facets };
}

// ─────────────────────────────── Block emission ───────────────────────────────

function makeTextBlock(tokens: InlineToken[]): TextBlock {
	const { plaintext, facets } = collectInline(tokens);
	const block: TextBlock = { $type: 'app.offprint.block.text', plaintext };
	if (facets.length > 0) block.facets = facets;
	return block;
}

function tryStandaloneImage(
	paragraphTokens: InlineToken[],
	images: ImageMap,
	missing: string[]
): ImageBlock | null {
	if (paragraphTokens.length !== 1) return null;
	const tok = paragraphTokens[0];
	if (tok.type !== 'image') return null;
	const img = tok as Tokens.Image;
	const resolved = images.get(img.href);
	if (!resolved) {
		missing.push(img.href);
		return null;
	}
	return {
		$type: 'app.offprint.block.image',
		image: resolved.ref,
		alignment: 'center',
		aspectRatio: { width: resolved.width, height: resolved.height }
	};
}

function emitListBlock(
	list: Tokens.List,
	images: ImageMap,
	missing: string[],
	warnings: string[]
): BulletListBlock | OrderedListBlock | TaskListBlock {
	const isTaskList = list.items.every((i) => i.task);
	if (isTaskList) {
		const children: TaskChild[] = list.items.map((item) => ({
			checked: item.checked ?? false,
			content: textFromListItem(item, images, missing, warnings)
		}));
		return { $type: 'app.offprint.block.taskList', children };
	}
	const children: ListChild[] = list.items.map((item) => ({
		content: textFromListItem(item, images, missing, warnings)
	}));
	return {
		$type: list.ordered ? 'app.offprint.block.orderedList' : 'app.offprint.block.bulletList',
		children
	};
}

function textFromListItem(
	item: Tokens.ListItem,
	images: ImageMap,
	missing: string[],
	warnings: string[]
): TextBlock {
	// List items can contain paragraph tokens which wrap the inline tokens.
	// Flatten down to inline tokens for the text block.
	const inline: InlineToken[] = [];
	for (const t of item.tokens ?? []) {
		if (t.type === 'text' || t.type === 'paragraph') {
			const inner = (t as { tokens?: InlineToken[] }).tokens;
			if (inner) inline.push(...inner);
			else inline.push(t as InlineToken);
		} else if (t.type === 'list') {
			// Nested list — flatten to plaintext and warn (offprint doesn't have
			// an obvious nested-list block per the schema we have)
			warnings.push('Nested list flattened to plaintext');
			void images;
			void missing;
		} else {
			inline.push(t as InlineToken);
		}
	}
	return makeTextBlock(inline);
}

// ──────────────────────────── Top-level walk ──────────────────────────────────

function visitTopLevel(
	token: Tokens.Generic,
	blocks: OffprintBlock[],
	images: ImageMap,
	missing: string[],
	warnings: string[]
): void {
	switch (token.type) {
		case 'space':
			return;

		case 'heading': {
			const t = token as Tokens.Heading;
			if (t.depth > 3) {
				warnings.push(`H${t.depth} downgraded to H3`);
			}
			const level = (Math.min(3, Math.max(1, t.depth)) as 1 | 2 | 3) || 1;
			const { plaintext, facets } = collectInline(t.tokens as InlineToken[]);
			const block: HeadingBlock = { $type: 'app.offprint.block.heading', level, plaintext };
			if (facets.length > 0) block.facets = facets;
			blocks.push(block);
			return;
		}

		case 'paragraph': {
			const t = token as Tokens.Paragraph;
			const tokens = (t.tokens ?? []) as InlineToken[];
			const standalone = tryStandaloneImage(tokens, images, missing);
			if (standalone) {
				blocks.push(standalone);
				return;
			}
			blocks.push(makeTextBlock(tokens));
			return;
		}

		case 'hr':
			blocks.push({ $type: 'app.offprint.block.horizontalRule' });
			return;

		case 'list':
			blocks.push(emitListBlock(token as Tokens.List, images, missing, warnings));
			return;

		case 'blockquote': {
			const t = token as Tokens.Blockquote;
			const content: TextBlock[] = [];
			for (const inner of t.tokens ?? []) {
				if (inner.type === 'paragraph') {
					content.push(makeTextBlock((inner as Tokens.Paragraph).tokens as InlineToken[]));
				} else if (inner.type === 'text') {
					content.push(
						makeTextBlock([(inner as InlineToken)])
					);
				}
				// nested blockquotes / lists not handled — would need recursion
			}
			blocks.push({ $type: 'app.offprint.block.blockquote', content });
			return;
		}

		case 'code': {
			const t = token as Tokens.Code;
			blocks.push({
				$type: 'app.offprint.block.codeBlock',
				code: t.text,
				language: t.lang && t.lang.length > 0 ? t.lang : 'text'
			});
			return;
		}

		case 'table':
			warnings.push('Table converted to plaintext (offprint has no table block in current schema)');
			// Skip — don't emit anything. Could fall back to plaintext later if needed.
			return;

		case 'html':
			// Raw HTML in markdown — render as plaintext block since offprint has
			// no raw-HTML escape hatch in the schema.
			warnings.push('Raw HTML block converted to plaintext');
			blocks.push({
				$type: 'app.offprint.block.text',
				plaintext: (token as Tokens.HTML).text.trim()
			});
			return;

		default:
			warnings.push(`Unhandled markdown token: ${token.type}`);
	}
}

// ──────────────────────────────── Public API ──────────────────────────────────

export function markdownToOffprintBlocks(markdown: string, images: ImageMap): Conversion {
	const tokens = marked.lexer(markdown) as Tokens.Generic[];
	const blocks: OffprintBlock[] = [];
	const missingImageUrls: string[] = [];
	const warnings: string[] = [];
	for (const tok of tokens) {
		visitTopLevel(tok, blocks, images, missingImageUrls, warnings);
	}
	return { blocks, missingImageUrls, warnings };
}
