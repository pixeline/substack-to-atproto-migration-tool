// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { htmlToMarkdown } from './index';

function md(html: string): string {
	return htmlToMarkdown(html).markdown.trim();
}

describe('htmlToMarkdown — chrome stripping', () => {
	it('strips subscription-widget divs', () => {
		const html = `
			<p>Real content.</p>
			<div class="subscription-widget"><div class="subscription-widget-subscribe">Subscribe!</div></div>
			<div class="subscription-widget-wrap-editor">More widget chrome.</div>
			<p>More content.</p>
		`;
		const out = md(html);
		expect(out).not.toMatch(/Subscribe/i);
		expect(out).not.toMatch(/widget chrome/i);
		expect(out).toContain('Real content.');
		expect(out).toContain('More content.');
	});

	it('strips buttons (including pencraft icon-container)', () => {
		const html = `
			<p>Before.</p>
			<button class="pencraft pc-reset pencraft icon-container restack-image">Restack</button>
			<button class="pencraft pc-reset pencraft icon-container view-image">View</button>
			<button>Some other button</button>
			<p>After.</p>
		`;
		const out = md(html);
		expect(out).not.toMatch(/Restack|View|Some other button/);
		expect(out).toContain('Before.');
		expect(out).toContain('After.');
	});

	it('strips svg + all descendants', () => {
		const html = `
			<p>Text.</p>
			<svg viewBox="0 0 10 10"><title>icon</title><path d="M0,0L10,10"></path><polyline points="0,0 10,10"></polyline></svg>
		`;
		expect(md(html)).toBe('Text.');
	});

	it('strips forms and inputs', () => {
		const html = `<p>Text.</p><form><input type="email" placeholder="Email" /></form>`;
		expect(md(html)).toBe('Text.');
	});

	it('unwraps <picture> to keep only the <img>', () => {
		const html = `
			<picture>
				<source type="image/webp" srcset="x.webp 1x" />
				<source type="image/jpeg" srcset="x.jpg 1x" />
				<img src="https://example.com/x.jpg" alt="example" />
			</picture>
		`;
		expect(md(html)).toBe('![example](https://example.com/x.jpg)');
	});

	it('unwraps <a class="image-link">: image survives, substackcdn lightbox link drops', () => {
		const html = `
			<a class="image-link image2" href="https://substackcdn.com/image/fetch/$/.../fullscreen.jpg">
				<img src="https://example.com/inline.jpg" alt="inline" />
			</a>
		`;
		const out = md(html);
		expect(out).toContain('![inline](https://example.com/inline.jpg)');
		expect(out).not.toContain('substackcdn.com');
	});
});

describe('htmlToMarkdown — content preservation', () => {
	it('preserves headings h1-h3', () => {
		const out = md('<h1>One</h1><h2>Two</h2><h3>Three</h3>');
		expect(out).toContain('# One');
		expect(out).toContain('## Two');
		expect(out).toContain('### Three');
	});

	it('preserves bold and italic', () => {
		expect(md('<p><strong>bold</strong> and <em>ital</em></p>')).toMatch(/\*\*bold\*\*.*\*ital\*/);
	});

	it('preserves links', () => {
		expect(md('<p>Visit <a href="https://example.com">example</a>.</p>')).toContain(
			'[example](https://example.com)'
		);
	});

	it('preserves unordered lists', () => {
		const out = md('<ul><li>one</li><li>two</li></ul>');
		expect(out).toMatch(/[-*]\s+one/);
		expect(out).toMatch(/[-*]\s+two/);
	});

	it('preserves blockquotes', () => {
		expect(md('<blockquote><p>quoted</p></blockquote>')).toMatch(/^>\s*quoted/m);
	});

	it('preserves fenced code blocks', () => {
		expect(md('<pre><code>const x = 1;</code></pre>')).toMatch(/```[\s\S]*const x = 1;[\s\S]*```/);
	});

	it('preserves French UTF-8 content', () => {
		expect(md('<p>Voilà — déjà vu, été chaleureux.</p>')).toContain(
			'Voilà — déjà vu, été chaleureux.'
		);
	});
});

describe('htmlToMarkdown — image alt hydration', () => {
	it('uses the alt value from data-attrs JSON when img alt is empty', () => {
		const dataAttrs = JSON.stringify({ alt: 'a real description', topImage: false });
		const html = `<img src="https://example.com/x.jpg" alt="" data-attrs='${dataAttrs}' />`;
		expect(md(html)).toBe('![a real description](https://example.com/x.jpg)');
	});

	it('keeps the existing alt if it is already populated', () => {
		const dataAttrs = JSON.stringify({ alt: 'fallback', topImage: false });
		const html = `<img src="https://example.com/x.jpg" alt="primary alt" data-attrs='${dataAttrs}' />`;
		expect(md(html)).toBe('![primary alt](https://example.com/x.jpg)');
	});

	it('tolerates HTML-entity-encoded data-attrs (real Substack export shape)', () => {
		// Substack exports use &quot; instead of " — happy-dom should still parse the attr value.
		const html = `<img src="https://example.com/x.jpg" alt="" data-attrs="{&quot;alt&quot;:&quot;hidden alt&quot;,&quot;topImage&quot;:false}" />`;
		expect(md(html)).toBe('![hidden alt](https://example.com/x.jpg)');
	});
});

describe('htmlToMarkdown — cover image extraction', () => {
	it('detects cover via data-attrs.topImage=true, removes from body', () => {
		const dataAttrs = JSON.stringify({ alt: 'cover', topImage: true });
		const html = `
			<figure><img src="https://example.com/cover.jpg" alt="" data-attrs='${dataAttrs}' /></figure>
			<p>Article body starts here.</p>
		`;
		const result = htmlToMarkdown(html);
		expect(result.coverImageUrl).toBe('https://example.com/cover.jpg');
		expect(result.markdown).toContain('Article body starts here.');
		// Cover image markdown should NOT appear in the body
		expect(result.markdown).not.toMatch(/!\[cover\]\(https:\/\/example\.com\/cover\.jpg\)/);
	});

	it('returns null coverImageUrl when no top image', () => {
		const html = `<p>Plain post.</p>`;
		expect(htmlToMarkdown(html).coverImageUrl).toBeNull();
	});

	it('keeps non-cover inline images in the body', () => {
		const dataAttrs = JSON.stringify({ alt: 'inline', topImage: false });
		const html = `<p>Before.</p><img src="https://example.com/inline.jpg" alt="" data-attrs='${dataAttrs}' /><p>After.</p>`;
		const result = htmlToMarkdown(html);
		expect(result.markdown).toContain('![inline](https://example.com/inline.jpg)');
	});
});

describe('htmlToMarkdown — embed conversion', () => {
	it('converts YouTube iframe to typed markdown link', () => {
		const html = `<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="Never Gonna"></iframe>`;
		const result = htmlToMarkdown(html);
		expect(result.markdown).toMatch(/\[▶ YouTube: Never Gonna\]\(https:\/\/www\.youtube\.com\/embed\/dQw4w9WgXcQ\)/);
		expect(result.embedsConverted).toBe(1);
	});

	it('converts Spotify iframe', () => {
		const html = `<iframe src="https://open.spotify.com/embed/track/abc123" title="Song"></iframe>`;
		const result = htmlToMarkdown(html);
		expect(result.markdown).toMatch(/\[♫ Spotify: Song\]\(https:\/\/open\.spotify\.com\/embed\/track\/abc123\)/);
		expect(result.embedsConverted).toBe(1);
	});

	it('converts Vimeo iframe', () => {
		const html = `<iframe src="https://player.vimeo.com/video/12345" title="Clip"></iframe>`;
		const result = htmlToMarkdown(html);
		expect(result.markdown).toMatch(/\[▶ Vimeo: Clip\]\(https:\/\/player\.vimeo\.com\/video\/12345\)/);
	});

	it('converts Twitter/X blockquote embed', () => {
		const html = `<blockquote class="twitter-tweet"><p>Tweet text</p><a href="https://twitter.com/user/status/123">link</a></blockquote>`;
		const result = htmlToMarkdown(html);
		expect(result.markdown).toMatch(/\[𝕏 Tweet by @user\]\(https:\/\/twitter\.com\/user\/status\/123\)/);
		expect(result.embedsConverted).toBe(1);
	});

	it('counts multiple embeds correctly', () => {
		const html = `
			<iframe src="https://www.youtube.com/embed/aaa" title="A"></iframe>
			<iframe src="https://player.vimeo.com/video/bbb" title="B"></iframe>
		`;
		expect(htmlToMarkdown(html).embedsConverted).toBe(2);
	});
});

describe('htmlToMarkdown — image gallery (Substack image-gallery-embed)', () => {
	it('flattens a gallery into separate markdown images with caption on first', () => {
		const galleryAttrs = JSON.stringify({
			gallery: {
				images: [
					{ type: 'image/jpeg', src: 'https://example.com/a.jpg' },
					{ type: 'image/jpeg', src: 'https://example.com/b.jpg' }
				],
				caption: 'A gallery',
				alt: ''
			}
		});
		const html = `<div class="image-gallery-embed" data-attrs='${galleryAttrs}'></div>`;
		const out = md(html);
		expect(out).toContain('![A gallery](https://example.com/a.jpg)');
		expect(out).toContain('![](https://example.com/b.jpg)');
	});
});

describe('htmlToMarkdown — plaintext output', () => {
	it('returns plaintext stripped of markdown', () => {
		const html = `<h1>Title</h1><p>Some <strong>bold</strong> and <a href="x">link</a>.</p>`;
		const { plaintext } = htmlToMarkdown(html);
		expect(plaintext).not.toContain('#');
		expect(plaintext).not.toContain('**');
		expect(plaintext).not.toContain('[');
		expect(plaintext).toContain('Title');
		expect(plaintext).toContain('Some bold and link.');
	});
});
