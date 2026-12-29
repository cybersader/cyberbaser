import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { readJsonArtifact } from '../src/artifacts.js';
import { createOwnerCommands } from '../src/core/commands.js';
import { createMemoryEditSessionStore } from '../src/core/edit-sessions.js';
import { createBootstrapPrincipalAdapter } from '../src/core/principal.js';
import { OwnerAlphaError } from '../src/errors.js';
import { applyEditorOperation } from '../src/operation.js';
import { createOwnerHandoffStore, guardOwnerDirect } from '../src/owner-direct.js';
import { createEditSession } from '../src/source.js';
import { BASE, EDITED, MAPPING, cleanup, publicationFixture } from './publication-fixture.js';
import { expectRejected } from './async-assert.js';

const example = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
const reviewEnabled = { ...example.proposalReview, enabled: true, socketPath: '/tmp/core-review.sock' };
const enabled = { ...example, proposalReview: reviewEnabled, ownerPublication: { enabled: true, mappings: [MAPPING] } };
const page = { relativePath: MAPPING.relativePath, slug: MAPPING.slug };
const queueId = 'Q-00000000-0000-4000-8000-000000000001';
const viewId = '1'.repeat(64);
const draftId = '2'.repeat(64);
const jobId = 'OA-core-fixture';
const intent = { queueId, reviewEvidenceDigest: `sha-256=:${Buffer.alloc(32, 7).toString('base64')}:`, action: 'approve', reason: 'Matches reviewed source.' };

const principalAdapter = createBootstrapPrincipalAdapter();
const attest = (adapter, id = example.owner.identity, sessionId = 'device-one') => adapter.fromSession({ id, sessionId, authenticatedAt: 1 });
const principal = attest(principalAdapter);
const unverified = [undefined, null, 'owner', {}, { ...principal }, attest(createBootstrapPrincipalAdapter()), attest(principalAdapter, 'other-owner')];

function fixtureCommands(overrides = {}) {
  return createOwnerCommands({ config: enabled, principalAdapter, ...overrides });
}

afterEach(async () => {
  for (const root of cleanup.splice(0)) await rm(root, { recursive: true, force: true });
});

const protectedCommands = [
  'readPageSource', 'inspectOwnerDirect', 'saveOwnerDirect', 'openRawEdit', 'saveRawEdit',
  'listProposals', 'readProposal', 'recordDecision', 'readDecision', 'applyProposal',
  'preparePublication', 'readPublicationStatus', 'readPublicationReceipt', 'readPublicationCurrent',
  'readPublicationReview', 'publish', 'readJob',
];

test.each(protectedCommands)('%s refuses an absent or invalid principal before reading input or dependencies', async (command) => {
  const commands = fixtureCommands();
  const untouchable = new Proxy({}, { get() { throw new Error('input read before authorization'); } });
  for (const rejected of unverified) {
    const error = await expectRejected(commands[command](untouchable, rejected));
    expect(error).toBeInstanceOf(OwnerAlphaError);
    expect(error).toHaveProperty('code', 'invalid-session');
  }
});

test('a verified owner can read and Save raw source and separately inspect and Save a staged exact change', async () => {
  const f = await publicationFixture();
  const owner = attest(principalAdapter, f.config.owner.identity);
  const otherDevice = attest(principalAdapter, f.config.owner.identity, 'device-two');
  const saves = [];
  const rawJobId = 'OA-core-raw';
  const directJobId = 'OA-core-direct';
  const commands = fixtureCommands({
    config: f.config,
    projectRoot: f.root,
    createEditSession: (input) => createEditSession({ ...input, git: f.git }),
    editSessions: createMemoryEditSessionStore(),
    handoffs: createOwnerHandoffStore(),
    directEdits: createMemoryEditSessionStore(),
    createJobId: () => saves.length ? directJobId : rawJobId,
    async saveEdit(input) {
      if (input.operation) await guardOwnerDirect({ context: f.context, config: f.config, ...input });
      saves.push(input);
      return { jobId: input.jobId, state: 'accepted' };
    },
  });

  const source = await commands.readPageSource(page, owner);
  expect(source.source.text).toBe(BASE);
  const raw = await commands.openRawEdit(page, owner);
  expect(raw.session).toEqual(source);
  expect(await commands.saveRawEdit({ editSessionId: raw.editSessionId, editedText: EDITED }, owner)).toEqual({ jobId: rawJobId, state: 'accepted' });
  expect(saves[0]).toEqual({ jobId: rawJobId, session: source, editedText: EDITED });
  expect(await expectRejected(commands.saveRawEdit({ editSessionId: raw.editSessionId, editedText: EDITED }, owner))).toHaveProperty('code', 'edit-session-expired');

  const bytes = Buffer.from(BASE);
  const offset = bytes.indexOf('old');
  const handoff = {
    source: { path: source.relativePath, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    revision: source.baseCommit,
    slug: source.slug,
    operations: [{ operationId: 'change-old', start: offset, end: offset + 3, expected: 'old', replacement: 'new' }],
  };
  // Staging alone is the intentionally unauthenticated exception.
  expect(await expectRejected(commands.stageOwnerDirect({ handoff: {} }))).toHaveProperty('code', 'invalid-owner-handoff');
  const staged = await commands.stageOwnerDirect({ handoff });
  const review = await commands.inspectOwnerDirect(staged, owner);
  expect(review.session).toEqual(source);
  expect(review.operationCount).toBe(1);
  const authorizationPath = `owner-direct/${directJobId}.json`;
  expect(await expectRejected(readJsonArtifact(f.context, authorizationPath))).toHaveProperty('code', 'artifact-not-found');
  const directSave = { editId: review.editId };
  expect(await expectRejected(commands.saveOwnerDirect(directSave, otherDevice))).toHaveProperty('code', 'owner-handoff-expired');
  expect(saves).toHaveLength(1);
  expect(await commands.saveOwnerDirect(directSave, owner)).toEqual({ jobId: directJobId, state: 'accepted' });
  expect(saves).toHaveLength(2);
  expect(applyEditorOperation(saves[1].session, saves[1].operation).toString()).toBe(EDITED);
  expect((await readJsonArtifact(f.context, authorizationPath)).authority).toBe('owner-direct');
  expect(await expectRejected(commands.inspectOwnerDirect(staged, owner))).toHaveProperty('code', 'owner-handoff-expired');
});

test('a verified owner can list, inspect, decide, read a receipt, and apply an approved proposal', async () => {
  const decision = { action: 'approve', decidedAt: '2026-11-19T12:00:00Z' };
  const summary = { queueId, ...decision };
  const entry = { summary: { queueId }, sourceVerification: { status: 'verified' } };
  const history = { decision, summary, queueRetained: true };
  const application = { queueId, state: 'ready' };
  const applied = { applied: true, event: { attempt: 1 }, job: { jobId, state: 'accepted' } };
  const proposalReview = {
    applicationAvailable: true,
    async list({ cursor }) { expect(cursor).toBeNull(); return { actionable: [entry], history: [], nextCursor: null }; },
    async load(id) { expect(id).toBe(queueId); return { entry, decision: null }; },
    async record(input) { expect(input).toEqual(intent); return { decision, index: { decisions: [summary] }, replayed: false }; },
    async loadDecision(id) { expect(id).toBe(queueId); return history; },
    async applicationStatus(id) { expect(id).toBe(queueId); return application; },
    async apply(id) { expect(id).toBe(queueId); return applied; },
  };
  const commands = fixtureCommands({ proposalReview });
  expect(await commands.listProposals({ cursor: null }, principal)).toEqual({ actionable: [entry], history: [], nextCursor: null });
  expect(await commands.readProposal({ queueId }, principal)).toEqual({ entry, decision: null });
  expect(await commands.recordDecision(intent, principal)).toEqual({ ...decision, summary, replayed: false });
  expect(await commands.readDecision({ queueId }, principal)).toEqual({ ...history, application });
  expect(await commands.applyProposal({ queueId }, principal)).toEqual(applied);
});

test('a verified owner can prepare and read publication reviews, publish, and read job status', async () => {
  const job = { jobId, state: 'accepted' };
  const draft = { draftId, jobId };
  const publication = {
    publishAvailable: true,
    async prepare({ mappingId }) { expect(mappingId).toBe(MAPPING.id); return { outcome: 'unchanged', viewId }; },
    async loadCurrent(input) { expect(input).toEqual({ viewId }); return { text: BASE }; },
    async load(input) { expect(input).toEqual({ draftId }); return draft; },
    async readJob(id) { expect(id).toBe(jobId); return job; },
    async publish(input) { expect(input).toEqual({ draftId }); return { draftId, ...job }; },
  };
  const commands = fixtureCommands({ publication, lookupJob: publication.readJob });
  expect(await commands.preparePublication({ mappingId: MAPPING.id }, principal)).toEqual({ outcome: 'unchanged', viewId });
  expect(await commands.readPublicationCurrent({ viewId }, principal)).toEqual({ text: BASE });
  expect(await commands.readPublicationReview({ draftId }, principal)).toEqual({ draft, job, publishAvailable: true });
  expect(await commands.publish({ draftId }, principal)).toEqual({ draftId, ...job });
  expect(await commands.readJob({ jobId }, principal)).toEqual(job);
});

test('valid principals do not bypass disabled, unavailable, or read-only grants', async () => {
  const disabled = fixtureCommands({ config: example });
  expect(await expectRejected(disabled.listProposals({}, principal))).toHaveProperty('code', 'proposal-review-disabled');
  expect(await expectRejected(disabled.applyProposal({ queueId }, principal))).toHaveProperty('code', 'proposal-review-disabled');
  expect(await expectRejected(disabled.preparePublication({}, principal))).toHaveProperty('code', 'publication-disabled');
  expect(await expectRejected(disabled.publish({}, principal))).toHaveProperty('code', 'publication-disabled');
  const unavailable = fixtureCommands({ proposalReview: { applicationAvailable: false }, publication: { publishAvailable: false } });
  expect(await expectRejected(unavailable.applyProposal({ queueId }, principal))).toHaveProperty('code', 'application-unavailable');
  expect(await expectRejected(unavailable.publish({ draftId }, principal))).toHaveProperty('code', 'publication-read-only');
});

test('unexpected effect errors use the existing route fallback codes', async () => {
  const unexpected = () => { throw new Error('internal fixture failure'); };
  const commands = fixtureCommands({ proposalReview: { list: unexpected }, publication: { prepare: unexpected }, lookupJob: unexpected });
  for (const [run, code] of [
    [() => commands.listProposals({ cursor: null }, principal), 'review-list-failed'],
    [() => commands.preparePublication({ mappingId: MAPPING.id }, principal), 'publication-prepare-failed'],
    [() => commands.readJob({ jobId }, principal), 'job-lookup-failed'],
  ]) {
    const error = await expectRejected(run());
    expect(error).toBeInstanceOf(OwnerAlphaError);
    expect(error).toHaveProperty('code', code);
  }
});

test.each(['stageAsset', 'submitPageBundle', 'listBundles', 'approveBundle', 'declineBundle', 'readApprovalChunk', 'readPageBundle', 'withdrawPageBundle'])(
  'page bundle command %s refuses an absent or invalid principal before reading input', async (command) => {
    const commands = fixtureCommands();
    const untouchable = new Proxy({}, { get() { throw new Error('input read before authorization'); } });
    for (const rejected of unverified) {
      const error = await expectRejected(commands[command](untouchable, rejected));
      expect(error).toBeInstanceOf(OwnerAlphaError);
      expect(error).toHaveProperty('code', 'invalid-session');
    }
  });

test('page bundles: an owner device that may publish goes to its signature, a propose-only device to review', async () => {
  const submitted = [];
  const bundleDesk = { staging: { stage: () => ({ received: 1, complete: true }) },
    submit: async (input, who, tier) => { submitted.push([who.keyId, tier]); return { bundleId: 'b', state: tier === 'owner' ? 'signing' : 'review' }; } };
  const device = (keyId, kind, grants) => ({ method: 'device-key', keyId, id: kind === 'owner-device' ? example.owner.identity : 'agent-1',
    actor: { kind, id: kind === 'owner-device' ? example.owner.identity : 'agent-1', label: keyId }, grants });
  const devicePrincipalAdapter = { ownerId: example.owner.identity, isVerified: () => true, consumeRequest: () => true,
    hasGrant: (p, grant) => p.grants.includes(grant) };
  const commands = fixtureCommands({ devicePrincipalAdapter, bundleDesk, proposalReview: { submitSigned: async () => ({}) } });
  const input = { main: { path: 'topic/a.md', text: '# A\n' }, assets: [] };
  expect(await commands.submitPageBundle(input, device('phone', 'owner-device', ['publish', 'propose']))).toMatchObject({ state: 'signing' });
  expect(await commands.submitPageBundle(input, device('agent', 'agent', ['propose']))).toMatchObject({ state: 'review' });
  expect(submitted).toEqual([['phone', 'owner'], ['agent', 'propose']]);
  expect(await expectRejected(commands.submitPageBundle(input, device('reader', 'agent', [])))).toHaveProperty('code', 'invalid-session');
});

test('page bundles: only the device that sent a bundle reads its progress or withdraws it; withdrawing takes the approval back', async () => {
  const bundleId = 'bundle-00000000-0000-4000-8000-000000000009';
  const record = { bundleId, state: 'signing', submitter: { keyId: 'phone' }, publicAdditions: [{ path: 'topic/a.md', address: '/topic/a' }] };
  const withdrawn = [];
  let listed = 0;
  const bundleDesk = { staging: {}, load: async (id) => { if (id !== bundleId) throw new OwnerAlphaError('bundle-not-found', 'no'); return record; },
    withdraw: async (id, keyId) => { if (keyId !== 'phone') throw new OwnerAlphaError('bundle-not-found', 'no'); withdrawn.push(id); return { bundleId: id, state: 'withdrawn' }; } };
  const approvals = { list: async () => { listed += 1; return []; } };
  const device = (keyId) => ({ method: 'device-key', keyId, id: example.owner.identity,
    actor: { kind: 'owner-device', id: example.owner.identity, label: keyId }, grants: ['publish', 'propose'] });
  const devicePrincipalAdapter = { ownerId: example.owner.identity, isVerified: () => true, consumeRequest: () => true,
    hasGrant: (p, grant) => p.grants.includes(grant) };
  const commands = fixtureCommands({ devicePrincipalAdapter, bundleDesk, approvals });
  expect(await commands.readPageBundle({ bundleId }, device('phone'))).toMatchObject({ bundleId, step: 'waiting' });
  expect(await expectRejected(commands.readPageBundle({ bundleId }, device('laptop')))).toHaveProperty('code', 'bundle-not-found');
  expect(await expectRejected(commands.withdrawPageBundle({ bundleId }, device('laptop')))).toHaveProperty('code', 'bundle-not-found');
  expect(withdrawn).toEqual([]);
  expect(await commands.withdrawPageBundle({ bundleId }, device('phone'))).toEqual({ bundleId, state: 'withdrawn' });
  expect(withdrawn).toEqual([bundleId]);
  expect(listed).toBe(1);
  expect(await expectRejected(commands.withdrawPageBundle({ bundleId: 'x' }, device('phone')))).toHaveProperty('code', 'bundle-not-found');
});

test('public-site edit commands refuse non-owner, propose-only, disabled and wrong-site calls', async () => {
  const siteEditCommands = [
    ['listSiteEditInbox', { site: 'cyberchief' }],
    ['inspectSiteEditProposal', { site: 'cyberchief', queueId }],
    ['readSiteEditChallenge', { queueId, act: 'decision' }],
    ['recordSiteEditDecision', { queueId, body: {}, signature: 'sig' }],
    ['applySiteEditProposal', { queueId, body: {}, decisionBody: {}, signature: 'sig' }],
    ['prepareSiteEditPublication', { queueId, keyId: 'k'.repeat(64) }],
    ['publishSiteEditCommit', { queueId, publishIntent: {}, publishSignature: 'sig' }],
  ];
  const device = (keyId, kind, grants) => ({
    method: 'device-key',
    keyId,
    id: kind === 'owner-device' ? example.owner.identity : 'agent-1',
    actor: { kind, id: kind === 'owner-device' ? example.owner.identity : 'agent-1', label: keyId },
    grants,
  });
  const devicePrincipalAdapter = {
    ownerId: example.owner.identity,
    isVerified: () => true,
    consumeRequest: () => true,
    hasGrant: (p, grant) => p.grants.includes(grant),
  };
  const ownerDevice = device('phone', 'owner-device', ['publish', 'propose']);
  const proposeDevice = device('tablet', 'owner-device', ['propose']);
  const agentDevice = device('agent', 'agent', ['propose']);

  // Disabled by default (siteEdit omitted -> site-edit-unavailable).
  const disabled = fixtureCommands({ devicePrincipalAdapter });
  for (const [name, input] of siteEditCommands) {
    expect(await expectRejected(disabled[name](input, ownerDevice))).toHaveProperty('code', 'site-edit-unavailable');
  }

  // Enabled: refuse bootstrap sessions, propose-only devices and agents before reading input.
  let called = 0;
  const siteEdit = {
    pin: { site: 'cyberchief' },
    listInbox: () => { called += 1; return [queueId]; },
    inspectProposal: () => { called += 1; return { ok: true }; },
    issueChallenge: () => { called += 1; return { ok: true, queueId, act: 'decision', challenge: 'A'.repeat(43), issuedAt: 1, expiresAt: 60_001 }; },
    recordOwnerDecision: () => { called += 1; return { ok: true }; },
    applyApprovedProposal: () => { called += 1; return { ok: true }; },
    preparePublication: () => { called += 1; return { ok: true }; },
    publishAppliedCommit: () => { called += 1; return { ok: true }; },
  };
  const active = fixtureCommands({ devicePrincipalAdapter, siteEdit });
  const untouchable = new Proxy({}, { get() { throw new Error('input read before authorization'); } });
  for (const [name] of siteEditCommands) {
    for (const rejected of [principal, proposeDevice, agentDevice, ...unverified]) {
      expect(await expectRejected(active[name](untouchable, rejected))).toHaveProperty('code', 'invalid-session');
    }
  }
  expect(await expectRejected(active.listSiteEditInbox({ site: 'cyberbase' }, ownerDevice))).toHaveProperty('code', 'site-edit-refused');
  expect(await expectRejected(active.inspectSiteEditProposal({ site: 'cyberbase', queueId }, ownerDevice))).toHaveProperty('code', 'site-edit-refused');
  expect(await expectRejected(active.readSiteEditChallenge({ queueId, act: 'publish' }, ownerDevice))).toHaveProperty('code', 'site-edit-refused');
  expect(called).toBe(0);
  expect(await active.listSiteEditInbox({ site: 'cyberchief' }, ownerDevice)).toEqual([queueId]);
  expect(await active.readSiteEditChallenge({ queueId, act: 'decision' }, ownerDevice)).toMatchObject({ ok: true, queueId, act: 'decision' });
  expect(called).toBe(2);
});

test('recordSiteEditDecision and applySiteEditProposal refuse expectedChallenge in closed input and pass no caller challenge through', async () => {
  const seen = [];
  const devicePrincipalAdapter = {
    ownerId: example.owner.identity,
    isVerified: () => true,
    consumeRequest: () => true,
    hasGrant: (p, grant) => p.grants.includes(grant),
  };
  const ownerDevice = {
    method: 'device-key',
    keyId: 'phone',
    id: example.owner.identity,
    actor: { kind: 'owner-device', id: example.owner.identity, label: 'phone' },
    grants: ['publish', 'propose'],
  };
  const siteEdit = {
    pin: { site: 'cyberchief' },
    recordOwnerDecision: (input) => { seen.push(['decision', input]); return { ok: false, code: 'decision-refused' }; },
    applyApprovedProposal: (input) => { seen.push(['apply', input]); return { ok: false, code: 'apply-refused' }; },
  };
  const commands = fixtureCommands({ devicePrincipalAdapter, siteEdit });
  const clientChallenge = 'A'.repeat(43);
  for (const extra of [{ expectedChallenge: clientChallenge }, { expectedChallenge: undefined }]) {
    expect(await expectRejected(commands.recordSiteEditDecision({
      queueId,
      body: { challenge: clientChallenge },
      signature: 'sig',
      ...extra,
    }, ownerDevice))).toHaveProperty('code', 'invalid-command-input');
    expect(await expectRejected(commands.applySiteEditProposal({
      queueId,
      body: { challenge: clientChallenge },
      decisionBody: { challenge: 'B'.repeat(43) },
      signature: 'sig',
      ...extra,
    }, ownerDevice))).toHaveProperty('code', 'invalid-command-input');
  }
  expect(seen).toEqual([]);
  expect(await commands.recordSiteEditDecision({
    queueId,
    body: { challenge: clientChallenge },
    signature: 'sig',
  }, ownerDevice)).toEqual({ ok: false, code: 'decision-refused' });
  expect(await commands.applySiteEditProposal({
    queueId,
    body: { challenge: clientChallenge },
    decisionBody: { challenge: 'B'.repeat(43) },
    signature: 'sig',
  }, ownerDevice)).toEqual({ ok: false, code: 'apply-refused' });
  expect(seen.map(([act, input]) => [act, Object.keys(input).sort()])).toEqual([
    ['decision', ['body', 'queueId', 'signature']],
    ['apply', ['body', 'decisionBody', 'queueId', 'signature']],
  ]);
});
