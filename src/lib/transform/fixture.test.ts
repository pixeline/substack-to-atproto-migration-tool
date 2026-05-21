// @vitest-environment happy-dom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseSubstackExport, type SubstackPost } from '$lib/substack';
import { htmlToMarkdown } from './index';

const FIXTURE_PATH = resolve(
	process.cwd(),
	'fixtures/private/substack-ideanation-rEGkdffaR16rGeZKr73UbA.zip'
);

// Snapshots go under fixtures/private/ to inherit the gitignore on real content.
const SNAPSHOT_DIR = resolve(process.cwd(), 'fixtures/private/snapshots');

let posts: SubstackPost[] = [];

beforeAll(async () => {
	const buf = await readFile(FIXTURE_PATH);
	const blob = new Blob([new Uint8Array(buf)], { type: 'application/zip' });
	const summary = await parseSubstackExport(blob);
	posts = summary.posts;
});

describe('htmlToMarkdown — fixture snapshot tests', () => {
	it('parses 15 migratable posts from the fixture', () => {
		expect(posts).toHaveLength(15);
	});

	// One snapshot per post — gives readable .md files in fixtures/private/snapshots/.
	it.each([
		['constructive-assertiveness'],
		['constructivism-as-a-learning-strategy-274340742dba'],
		['why-we-need-to-stop-calling-entertainers-artists-7960d49ae269'],
		['fatigue-1988973fba8b'],
		['3-questions-to-help-you-and-your-team-prioritize-cfde06295b90'],
		['sexprimer-de-maniere-assertive-et-non-agressive-6c0aebbd4d7a'],
		['natures-pendulum-swings-back-at-humans-in-the-form-of-a-virus-391754013b24'],
		['comment-suivre-le-travail-a-domicile-avec-trello-2976f4442b5e'],
		['proteger-son-reseau-de-la-pub-du-malware-et-du-porn-pour-les-nuls-3d09871082c3'],
		['adolescence-trauma-eb3e8159b715'],
		['how-to-save-democracy-from-itself'],
		['comment-sauver-la-democratie-delle'],
		['preparing-a-world-post-russia'],
		['bluesky-decentralization-done-right'],
		['from-fat-cow-to-fiery-dragon-how']
	])('matches snapshot: %s', async (slug) => {
		const post = posts.find((p) => p.slug === slug);
		expect(post, `post with slug "${slug}" not found in fixture`).toBeDefined();

		const result = htmlToMarkdown(post!.bodyHtml);

		const rendered = [
			`# ${post!.title}`,
			'',
			`> ${post!.subtitle || '(no subtitle)'}`,
			'',
			`**published:** ${post!.postDate}`,
			`**coverImageUrl:** ${result.coverImageUrl ?? '(none)'}`,
			`**embedsConverted:** ${result.embedsConverted}`,
			`**warnings:** ${result.warnings.length ? result.warnings.join('; ') : '(none)'}`,
			'',
			'---',
			'',
			result.markdown
		].join('\n');

		await expect(rendered).toMatchFileSnapshot(`${SNAPSHOT_DIR}/${slug}.md`);
	});
});
