// HTML → Markdown pipeline for Substack post bodies.
//
// Pipeline order matters:
//   1. Strip chrome (buttons, svg, form, input, source, subscription widgets)
//   2. Unwrap <picture> to its <img>
//   3. Hydrate <img alt=""> from data-attrs JSON (Substack stores real alt there)
//   4. Extract + remove the cover image (data-attrs.topImage === true)
//   5. Flatten image galleries (div.image-gallery-embed) into discrete <img>s
//   6. Convert iframes / Twitter blockquotes into typed markdown links
//   7. Turndown the cleaned DOM to markdown
//   8. Compute plaintext from the cleaned DOM's textContent (for the
//      site.standard.document.textContent fallback field)

import TurndownService from 'turndown';

export type TransformResult = {
	markdown: string;
	plaintext: string;
	/** URL of the post's cover image (data-attrs.topImage=true), if any. */
	coverImageUrl: string | null;
	/** Number of iframe/Twitter embeds converted to typed markdown links. */
	embedsConverted: number;
	/** Non-fatal issues to surface in the migration report. */
	warnings: string[];
};

type DataAttrs = {
	src?: string;
	alt?: string;
	topImage?: boolean;
	gallery?: {
		images?: Array<{ src: string; type?: string }>;
		caption?: string;
		alt?: string;
	};
};

function parseDataAttrs(el: Element): DataAttrs | null {
	const raw = el.getAttribute('data-attrs');
	if (!raw) return null;
	try {
		return JSON.parse(raw) as DataAttrs;
	} catch {
		return null;
	}
}

function stripChrome(root: Element): void {
	// Single tags whose entire subtree is chrome.
	for (const sel of ['button', 'svg', 'form', 'input', 'source']) {
		root.querySelectorAll(sel).forEach((el) => el.remove());
	}
	// Substack subscribe-widget variants — match any element whose class contains the prefix.
	root
		.querySelectorAll('[class*="subscription-widget"]')
		.forEach((el) => el.remove());
}

function unwrapPictures(root: Element): void {
	root.querySelectorAll('picture').forEach((pic) => {
		const img = pic.querySelector('img');
		if (img) pic.replaceWith(img);
		else pic.remove();
	});
}

/**
 * Substack wraps inline images in `<a class="image-link ...">` whose href points
 * to a substackcdn fullscreen URL. We don't want clickable images pointing back
 * to the platform we're leaving — unwrap to keep the image only.
 */
function unwrapImageLinks(root: Element): void {
	root.querySelectorAll('a[class*="image-link"]').forEach((a) => {
		const parent = a.parentNode;
		if (!parent) return;
		while (a.firstChild) parent.insertBefore(a.firstChild, a);
		parent.removeChild(a);
	});
}

function hydrateImgAlts(root: Element): void {
	root.querySelectorAll('img').forEach((img) => {
		if (img.getAttribute('alt')) return;
		const attrs = parseDataAttrs(img);
		if (attrs?.alt && typeof attrs.alt === 'string') {
			img.setAttribute('alt', attrs.alt);
		}
	});
}

function extractAndRemoveCoverImage(root: Element): string | null {
	for (const img of Array.from(root.querySelectorAll('img'))) {
		const attrs = parseDataAttrs(img);
		if (attrs?.topImage !== true) continue;
		const src = img.getAttribute('src');
		const figure = img.closest('figure');
		const container = img.closest('.captioned-image-container');
		(container ?? figure ?? img).remove();
		return src;
	}
	return null;
}

function flattenGalleries(root: Element): void {
	root.querySelectorAll('div.image-gallery-embed').forEach((div) => {
		const attrs = parseDataAttrs(div);
		const images = attrs?.gallery?.images;
		const caption = attrs?.gallery?.caption ?? '';
		if (!Array.isArray(images) || images.length === 0) {
			div.remove();
			return;
		}
		const doc = div.ownerDocument!;
		const frag = doc.createDocumentFragment();
		images.forEach((img, i) => {
			if (!img?.src) return;
			const el = doc.createElement('img');
			el.setAttribute('src', img.src);
			el.setAttribute('alt', i === 0 ? caption : '');
			frag.appendChild(el);
		});
		div.replaceWith(frag);
	});
}

function convertIframeEmbeds(root: Element): number {
	let count = 0;
	root.querySelectorAll('iframe').forEach((iframe) => {
		const src = iframe.getAttribute('src') ?? '';
		const title = iframe.getAttribute('title') || 'embed';
		let label: string;
		if (src.includes('youtube.com') || src.includes('youtu.be')) {
			label = `▶ YouTube: ${title}`;
		} else if (src.includes('spotify.com')) {
			label = `♫ Spotify: ${title}`;
		} else if (src.includes('vimeo.com')) {
			label = `▶ Vimeo: ${title}`;
		} else {
			label = `▶ Embed: ${title}`;
		}
		const a = iframe.ownerDocument!.createElement('a');
		a.setAttribute('href', src);
		a.textContent = label;
		iframe.replaceWith(a);
		count++;
	});
	return count;
}

function convertTwitterEmbeds(root: Element): number {
	let count = 0;
	root.querySelectorAll('blockquote.twitter-tweet').forEach((bq) => {
		const link = bq.querySelector(
			'a[href*="twitter.com/"], a[href*="x.com/"]'
		) as HTMLAnchorElement | null;
		const href = link?.getAttribute('href') ?? '';
		const userMatch = href.match(/(?:twitter|x)\.com\/([^/]+)\/status\//);
		const user = userMatch ? `@${userMatch[1]}` : '@unknown';
		const a = bq.ownerDocument!.createElement('a');
		a.setAttribute('href', href);
		a.textContent = `𝕏 Tweet by ${user}`;
		bq.replaceWith(a);
		count++;
	});
	return count;
}

function computePlaintext(root: Element): string {
	return (root.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function htmlToMarkdown(html: string): TransformResult {
	const warnings: string[] = [];

	const doc = new DOMParser().parseFromString(
		`<!DOCTYPE html><body><div id="__root">${html}</div></body>`,
		'text/html'
	);
	const root = doc.getElementById('__root');
	if (!root) {
		return {
			markdown: '',
			plaintext: '',
			coverImageUrl: null,
			embedsConverted: 0,
			warnings: ['DOMParser failed to find root container']
		};
	}

	stripChrome(root);
	unwrapPictures(root);
	unwrapImageLinks(root);
	hydrateImgAlts(root);
	const coverImageUrl = extractAndRemoveCoverImage(root);
	flattenGalleries(root);
	const embedsConverted = convertIframeEmbeds(root) + convertTwitterEmbeds(root);

	const td = new TurndownService({
		headingStyle: 'atx',
		codeBlockStyle: 'fenced',
		bulletListMarker: '-',
		emDelimiter: '*'
	});

	const markdown = td.turndown(root.innerHTML).trim();
	const plaintext = computePlaintext(root);

	return { markdown, plaintext, coverImageUrl, embedsConverted, warnings };
}
