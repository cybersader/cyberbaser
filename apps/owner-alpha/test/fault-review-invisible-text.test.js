import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exposeInvisibleText } from '@cyberbaser/review-projection';
import { proposalDisplay } from '../src/publication-display.js';
import { reviewModel, reviewShell } from '../src/proposal-review-page.js';
import { markSitePage } from '../src/site-review-page.js';
import { FIXTURE_TEXTS } from './proposal-document-fixtures.js';

const FIXTURES = path.join(import.meta.dir, 'fixtures/site-review');

function buildModel(baseText, find, oldText, replacementText) {
  const base = Buffer.from(baseText, 'utf8');
  const start = base.indexOf(find);
  const operations = [{ path: 'note.md', start, end: start + Buffer.byteLength(oldText), oldText, replacementText }];
  const candidate = Buffer.concat([base.subarray(0, start), Buffer.from(replacementText), base.subarray(start + Buffer.byteLength(oldText))]).toString('utf8');
  const document = { baseText, candidateText: candidate, reason: null };
  const display = proposalDisplay({ path: 'note.md', ...document, operations });
  return { operations, document, model: reviewModel({ operations, display, document }) };
}

test('a proposal mixing a word edit with a right-to-left override must not render raw RLO on the site review page', async () => {
  const html = await readFile(path.join(FIXTURES, 'backup.html'), 'utf8');
  const provenance = JSON.parse(await readFile(path.join(FIXTURES, 'backup.provenance.json'), 'utf8'));
  const { operations, model } = buildModel(FIXTURE_TEXTS.backup, 'original drive', 'original', 'spare\u202E');
  const marked = markSitePage({ html, provenance, baseText: FIXTURE_TEXTS.backup, operations, model });
  // Either markSitePage falls back (returns null) or it visibly exposes the RLO rather than emitting raw U+202E.
  expect(marked === null || (!marked.includes('\u202E') && marked.includes('U+202E'))).toBe(true);
  expect(model.mustSee.length).toBeGreaterThan(0);
});

test('inserting a zero-width space or RLO alone must not be labelled "Only spacing changes" with raw invisible characters', () => {
  const { model } = buildModel(FIXTURE_TEXTS.backup, 'original drive', 'original', 'orig\u200Binal');
  const shell = reviewShell({
    model,
    entry: {
      summary: { queueId: 'Q-00000000-0000-4000-8000-000000000099', reviewEvidenceDigest: 'sha-256=:test:' },
      evidence: { proposal: { submission: { rationale: 'Tiny fix.' } } },
    },
    title: 'Testing a backup',
    siteTitle: 'Example',
    senderHtml: 'From a visitor.',
    frameUrl: '/owner/review/Q-00000000-0000-4000-8000-000000000099/page',
    csrfToken: 'a'.repeat(43),
    maxReasonBytes: 4096,
    version: 2,
    advisory: '',
    detailsHtml: '',
  });
  expect(shell).not.toContain('Only spacing changes');
  expect(shell).not.toContain('orig\u200Binal');
  expect(shell).toContain('U+200B');
});

test('exposeInvisibleText must surface soft hyphens (U+00AD) and word joiners (U+2060)', () => {
  const softHyphen = exposeInvisibleText('pass\u00ADword');
  const wordJoiner = exposeInvisibleText('pass\u2060word');
  expect(softHyphen).not.toContain('\u00AD');
  expect(softHyphen).toContain('U+00AD');
  expect(wordJoiner).not.toContain('\u2060');
  expect(wordJoiner).toContain('U+2060');
});
