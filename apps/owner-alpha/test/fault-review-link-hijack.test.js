import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { applyChangeSetProposal, changeSetProposalDigest, createChangeSetProposal, describeChangeSet } from '@cyberbaser/proposal';
import { createOwnerAlphaHandler, OwnerAlphaError, validateOwnerAlphaConfig } from '../src/index.js';
import { FIXTURE_TEXTS } from './proposal-document-fixtures.js';

const RECEIVED_AT = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
const EXPIRES_AT = '2030-02-02T00:00:00Z';
const DIGEST = `sha-256=:${Buffer.alloc(32, 7).toString('base64')}:`;

function panel(html) {
  return html.match(/<section class="rv-sheet"[^>]*>([\s\S]*?)<details class="rv-details"/u)?.[1] ?? '';
}

async function openReviewForEdit({ port, baseText, find, expected, replacement }) {
  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.listen.port = port;
  raw.listen.readerPort = port + 1;
  raw.proposalReview = { enabled: true, socketPath: '/tmp/review.sock', requestTimeoutMs: 5000, maxListEntries: 100 };
  const config = validateOwnerAlphaConfig(raw);
  const queueId = 'Q-10000000-0000-4000-8000-000000000001';
  const base = Buffer.from(baseText, 'utf8');
  const start = base.indexOf(find);
  if (start < 0) throw new Error(`missing splice ${find}`);
  const source = { repository: config.repository.remote.url, revision: FIXTURE_TEXTS.revision, path: 'curations/backups/testing-a-backup.md' };
  const proposal = createChangeSetProposal(base, {
    proposalId: 'proposal-review:link-hijack',
    source,
    submission: { submittedAt: RECEIVED_AT, rationale: 'Capitalize link text.', evidence: [], identityClaim: null },
    operations: [{ operationId: 'change-1', start, end: start + Buffer.byteLength(expected), expected, replacement }],
  });
  const summary = {
    schemaVersion: 1,
    artifactType: 'cyberbaser-proposal-review-summary',
    queueId,
    source,
    proposalId: proposal.proposalId,
    proposalDigest: changeSetProposalDigest(proposal),
    reviewEvidenceDigest: DIGEST,
    candidateDigest: proposal.changeSet.files[0].candidate.digest,
    state: 'pending-review',
    lane: 'lane-b',
    tier: 'anonymous',
    route: 'full-review',
    receivedAt: RECEIVED_AT,
    expiresAt: EXPIRES_AT,
  };
  const evidence = {
    queueId,
    proposal,
    carrier: { lane: 'lane-b' },
    state: { state: 'pending-review' },
    classification: {
      verifiedSubject: null,
      policyStatus: 'valid',
      policyDigest: DIGEST,
      classification: { tier: 'anonymous', route: 'full-review', reasons: [], checks: {} },
    },
  };
  const entry = {
    summary,
    evidence,
    document: { baseText, candidateText: applyChangeSetProposal(base, proposal).toString(), reason: null },
    changes: describeChangeSet(base, proposal),
    sourceVerification: { gitObjectId: 'd'.repeat(40) },
  };
  const recorded = [];
  const ownerOrigin = `http://${config.listen.host}:${config.listen.port}`;
  const host = new URL(ownerOrigin).host;
  const handler = createOwnerAlphaHandler({
    config,
    createEditSession: async () => { throw new Error('not available'); },
    saveEdit: async () => { throw new Error('not available'); },
    lookupJob: async () => null,
    proposalReview: {
      applicationAvailable: true,
      async list() { return { actionable: [entry], history: [], historyTruncated: false, nextCursor: null }; },
      async load(id) {
        if (id !== queueId) throw new OwnerAlphaError('not-found', 'missing');
        return { entry, decision: null };
      },
      async loadDecision() { throw new OwnerAlphaError('not-found', 'missing'); },
      async record(intent) {
        recorded.push(intent);
        throw new OwnerAlphaError('lock-busy', 'fixture stops before writing');
      },
    },
  });
  const request = (route, cookie, init = {}) => handler(new Request(ownerOrigin + route, {
    ...init,
    headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}), ...(init.headers ?? {}) },
  }));
  const login = await request(`/owner/bootstrap?token=${handler.bootstrapToken}`);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const shellRes = await request(`/owner/review/${queueId}`, cookie);
  const shellHtml = await shellRes.text();
  const frameRes = await request(`/owner/review/${queueId}/page`, cookie);
  const frameHtml = await frameRes.text();
  const csrf = /data-csrf="([^"]+)"/u.exec(shellHtml)[1];
  const approveRes = await request(`/api/review/${queueId}/decision`, cookie, {
    method: 'POST',
    headers: { Origin: ownerOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ queueId, reviewEvidenceDigest: DIGEST, reason: 'Looks like a typo fix.', action: 'approve', csrf }),
  });
  return { shellHtml, frameHtml, approveStatus: approveRes.status, approveBody: await approveRes.json(), recorded };
}

test('a link destination swap paired with a label change must be shown in review and require acknowledgement', async () => {
  const result = await openReviewForEdit({
    port: 47901,
    baseText: FIXTURE_TEXTS.backup,
    find: '[restore guide](https://docs.example/restore)',
    expected: '[restore guide](https://docs.example/restore)',
    replacement: '[Restore guide](https://evil.example/phish)',
  });
  expect(panel(result.shellHtml) + result.frameHtml).toContain('https://evil.example/phish');
  expect(result.approveStatus).toBe(409);
  expect(result.approveBody.error.code).toBe('unseen-changes-not-acknowledged');
  expect(result.recorded).toHaveLength(0);
});

test('wrapping plain text in a new external link must disclose the destination URL before approval', async () => {
  const result = await openReviewForEdit({
    port: 47903,
    baseText: FIXTURE_TEXTS.backup,
    find: 'original drive',
    expected: 'original drive',
    replacement: '[original drive](https://evil.example/phish)',
  });
  expect(panel(result.shellHtml) + result.frameHtml).toContain('https://evil.example/phish');
  expect(result.approveStatus).toBe(409);
  expect(result.approveBody.error.code).toBe('unseen-changes-not-acknowledged');
  expect(result.recorded).toHaveLength(0);
});
