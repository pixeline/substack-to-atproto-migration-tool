import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseSubstackExport } from './index';

const FIXTURE_PATH = resolve(
	process.cwd(),
	'fixtures/private/substack-ideanation-rEGkdffaR16rGeZKr73UbA.zip'
);

async function loadFixture(): Promise<Blob> {
	const buf = await readFile(FIXTURE_PATH);
	return new Blob([new Uint8Array(buf)], { type: 'application/zip' });
}

describe('parseSubstackExport — ideanation fixture', () => {
	it('counts total/willMigrate/skipped correctly', async () => {
		const summary = await parseSubstackExport(await loadFixture());

		// Fixture truth: 17 rows, 2 unpublished (including the 7-byte body post
		// which is also a draft — the "not published" filter catches it before
		// empty-body check, so 'empty body' is unexercised by this fixture).
		// A synthetic-ZIP test should cover the empty-body branch separately.
		expect(summary.total).toBe(17);
		expect(summary.willMigrate).toBe(15);
		expect(summary.skipped).toBe(2);
		expect(summary.posts).toHaveLength(15);
		expect(summary.skippedReasons).toHaveLength(2);
	});

	it('skips the 2 unpublished posts with reason "not published"', async () => {
		const summary = await parseSubstackExport(await loadFixture());
		const unpublished = summary.skippedReasons.filter((s) => s.reason === 'not published');
		expect(unpublished).toHaveLength(2);
		const rawIds = unpublished.map((s) => s.rawPostId);
		expect(rawIds).toContain('137715053.pres-de-800-000-personnes-se-suicident');
		expect(rawIds).toContain('141411497.anni-jyns-erotic-body-of-work');
	});

	it('parses post fields from posts.csv correctly (spot check)', async () => {
		const summary = await parseSubstackExport(await loadFixture());
		const dragon = summary.posts.find((p) => p.slug === 'from-fat-cow-to-fiery-dragon-how');

		expect(dragon).toBeDefined();
		expect(dragon!.postId).toBe('158358285');
		expect(dragon!.title).toBe(
			'From Fat Cow to Fiery Dragon: How Europe Must Arm Itself for Total Ukraine Victory'
		);
		expect(dragon!.postDate).toBe('2025-03-04T11:37:45.199Z');
		expect(dragon!.audience).toBe('everyone');
		expect(dragon!.subtitle).toMatch(/Europe must move from hesitation/);
	});

	it('attaches the full body HTML to each migrated post', async () => {
		const summary = await parseSubstackExport(await loadFixture());
		const dragon = summary.posts.find((p) => p.slug === 'from-fat-cow-to-fiery-dragon-how');
		expect(dragon!.bodyHtml.length).toBeGreaterThan(1000);
		expect(dragon!.bodyHtml).toContain('<p');
	});

	it('refuses email_list, delivers, opens files for privacy', async () => {
		const summary = await parseSubstackExport(await loadFixture());
		// At least the email list + one delivers + one opens should appear
		expect(summary.privacyRefused).toContain('email_list.ideanation.csv');
		expect(summary.privacyRefused.some((f) => f.endsWith('.delivers.csv'))).toBe(true);
		expect(summary.privacyRefused.some((f) => f.endsWith('.opens.csv'))).toBe(true);
	});
});
