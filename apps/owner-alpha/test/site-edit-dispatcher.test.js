import { expect, test } from 'bun:test';
import { createHash, randomBytes, sign } from 'node:crypto';
import { applyChangeSetProposal, serializeChangeSetProposal } from '@cyberbaser/proposal';
import * as wire from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringKeyId, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { expectRejectedToThrow } from './async-assert.js';
import {
  buildSiteEditIndex, invalidateSiteEditIndex, mapBlockOperationsToFileUtf8, resolveEditablePage,
} from '../src/site-edit/index-store.js';
import {
  createSiteEditDispatcher, verifySiteEditOwnerApply, verifySiteEditOwnerDecision,
} from '../src/site-edit/dispatcher.js';

const now = 1_800_000_000_000;
const token = () => randomBytes(32).toString('base64url');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const flip = (s) => (s[0] === '0' ? '1' : '0') + s.slice(1);
const denied = (promise) => expectRejectedToThrow(promise, /^Site edit unavailable$/u);
async function key(n) {
  const { privateKey, publicKey } = wire.ed25519FromSeed(Buffer.alloc(32, n));
  const signer = await crypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }),
    'Ed25519', false, ['sign']);
  const record = { type: 'ed25519', publicKey: publicKey.toString('base64url') };
  return { signer, privateKey, record, keyId: await ringKeyId(record), hex: publicKey.toString('hex') };
}
const [device, recovery, pubA, pubB, authA, authB] = await Promise.all([1, 2, 3, 4, 5, 6].map(key));
const policy = { ...DEFAULT_RING_POLICY, sites: [pubA.hex, pubB.hex].sort() };
const genesis = { v: 1, ringId: null, seq: 0, prev: null, kind: 'genesis', signer: device.keyId,
  body: { device: device.record, recoveryKey: recovery.record.publicKey, policy } };
const signature = sign(null, ringEntryBytes(genesis), device.privateKey).toString('base64url');
const { state: ringView } = await verifyRing([{ ...genesis, signature }], { anchor: null, now });
const { ringId, hash: head } = ringView.head;
const installationId = token();
const principal = token();
const chief = { installationId, site: 'cyberchief', publisher: pubA.hex, ringId, authEpoch: token(),
  origin: 'https://edit.chief.test', rpId: 'edit.chief.test', publicBaseUrl: 'https://chief.test' };
const base = { installationId, site: 'cyberbase', publisher: pubB.hex, ringId, authEpoch: token(),
  origin: 'https://edit.base.test', rpId: 'edit.base.test', publicBaseUrl: 'https://base.test/notes/' };
const pagePath = '/notes/caf%C3%A9';
const prose = '☕ On Friday. 😀';
const prefix = '﻿---\r\ntitle: Private\r\n---\r\n';
const suffix = '\r\nHidden paragraph.\r\n';
const metadata = { deploymentVersion: 'deployment-3', commit: 'a'.repeat(40), policyRevision: 'selection-2', rendererPin: 'renderer-1' };
function page(text = prose, before = prefix, after = suffix) {
  const sourceBytes = Buffer.from(before + text + after);
  const blobSha = createHash('sha1').update(`blob ${sourceBytes.length}\0`).update(sourceBytes).digest('hex');
  const startByte = Buffer.byteLength(before);
  const endByte = startByte + Buffer.byteLength(text);
  return { pagePath, repoPath: 'Private Folder/Note.md', repository: 'https://forge.test/owner/notes.git',
    mode: '100644', blobSha, sourceBytes, publicText: text, pageDigest: hash(text),
    hiddenRanges: after ? [{ startByte: endByte, endByte: sourceBytes.length }] : [],
    blocks: [{ startByte, endByte, text, kind: 'paragraph' }] };
}
function view(p = page(), pin = chief) {
  const index = buildSiteEditIndex({ pin, ...metadata, pages: [p] });
  return { index, currentCommit: metadata.commit, currentPolicyRevision: metadata.policyRevision,
    confirmedDeploymentVersion: metadata.deploymentVersion, currentPageDigest: p.pageDigest };
}
function operation(blockId, startByte = 7, expectedText = 'Friday', replacementText = 'Saturday') {
  return { blockId, startByte, endByte: startByte + Buffer.byteLength(expectedText), expectedText, replacementText };
}
function mapping(p = page()) {
  const live = view(p);
  const { entry } = resolveEditablePage({ ...live, pagePath });
  const [id] = Object.keys(entry.blocks);
  return { id, entry, live, map: (...operations) => mapBlockOperationsToFileUtf8({ entry, sourceBytes: p.sourceBytes, operations }) };
}
function binding({ site, publisher }) { return { installationId, site, publisher }; }
const ownerFields = (pin) => ({ ...binding(pin), ringId, keyId: device.keyId, head, issuedAt: now });
function certificate(pin, overrides = {}) {
  return { ...ownerFields(pin), principal, credentialIdHash: hash('credential'), cosePublicKeyHash: hash('key'),
    scope: 'site-edit-propose', providerId: 'passkey', origin: pin.origin, rpId: pin.rpId, authEpoch: pin.authEpoch,
    expiresAt: now + 600_000, challenge: token(), ...overrides };
}
async function fixture(pin = chief, { p = page(), limits, consume, read } = {}) {
  const auth = pin === chief ? authA : authB;
  const cert = certificate(pin);
  const nonces = new Set();
  const inbox = new Map();
  const state = { view: view(p, pin), ringView, bytes: p.sourceBytes, reads: 0, lookups: 0 };
  const api = createSiteEditDispatcher({ pin, siteAuthPublicKey: auth.hex, getRingView: () => state.ringView,
    getIndex: () => { state.lookups++; return state.view; },
    readSourceBytes: () => { state.reads++; return read ? read() : state.bytes; }, ownerInbox: inbox, limits,
    consumeNonce: consume ?? (async ({ nonce }) => {
      if (nonces.has(nonce)) return false;
      nonces.add(nonce);
      return true;
    }) });
  async function frame(action, payload, { at = now, identity = cert, change = {}, signer = auth } = {}) {
    const certificateSignature = await wire.signSiteEditCertificate(device.signer, identity);
    const request = { ...binding(pin), principal: identity.principal, certificateDigest: await wire.siteEditCertificateDigest(identity),
      head, action, bodyDigest: await wire.siteEditRequestBodyDigest(payload), nonce: token(), issuedAt: at,
      expiresAt: at + 30_000, ...change };
    return { request, signature: await wire.signSiteEditRequest(signer.signer, request), certificate: identity,
      certificateSignature, payload, now: at, peerId: 'local-peer' };
  }
  async function call(action, payload, opts) { return api[action](await frame(action, payload, opts)); }
  const open = (opts) => call('open', { pagePath }, opts);
  async function draft() {
    const { handle, blocks } = await open();
    return { handle, requestId: token(), operations: [operation(blocks[0].blockId)] };
  }
  async function revoke(identity = cert, signer = device) {
    const body = { ...ownerFields(pin), authEpoch: pin.authEpoch, certificateDigest: await wire.siteEditCertificateDigest(identity),
      nonce: token(), deadline: now + 60_000 };
    return api.registerRevocation({ body, signature: await wire.signSiteEditRevocation(signer.signer, body), now });
  }
  return { pin, api, frame, call, open, draft, cert, revoke, inbox, state, nonces };
}

test('only the current verified edition resolves; unavailable pages disclose nothing; invalidation retires handles', () => {
  const { id, live, map } = mapping();
  const missing = { ok: false, code: 'unavailable' };
  for (const route of ['/private', '/missing', '/../private', '/notes%2Fprivate', '//evil.test']) {
    expect(resolveEditablePage({ ...live, pagePath: route })).toEqual(missing);
  }
  for (const field of ['currentCommit', 'currentPolicyRevision', 'currentPageDigest', 'confirmedDeploymentVersion']) {
    expect(resolveEditablePage({ ...live, pagePath, [field]: 'changed' })).toEqual({ ok: false, code: 'page-unverified',
      message: 'Page changed or not verified. Reopen after publishing finishes.' });
  }
  const store = new Map([[chief.site, live.index], [base.site, view(page(), base).index]]);
  expect(invalidateSiteEditIndex(store, chief.site, 'restore')).toBe(true);
  expect(store.size).toBe(1);
  expect(resolveEditablePage({ ...live, pagePath })).toEqual(missing);
  expect(() => map(operation(id))).toThrow();
  for (const reason of ['policy', 'pin', 'unpublish']) {
    const fresh = view();
    expect(invalidateSiteEditIndex(fresh.index, chief.site, reason)).toBe(true);
    expect(resolveEditablePage({ ...fresh, pagePath })).toEqual(missing);
  }
});

test('build requires unambiguous site-pinned Markdown and matching public and private slices', () => {
  const p = page();
  const build = (...pages) => buildSiteEditIndex({ ...metadata, pin: chief, pages });
  expect(() => view(p, { ...chief, site: 'site-1' })).toThrow();
  expect(() => createSiteEditDispatcher({ pin: { ...chief, site: 'site-1' } })).toThrow();
  expect(() => build(p, p)).toThrow();
  expect(() => build(p, { ...p, pagePath: '/alias' })).toThrow();
  for (const patch of [{ repoPath: '../hidden.md' }, { repoPath: 'note.pdf' }, { mode: '120000' }, { site: base.site },
    { pagePath: '/%2e%2e' }, { ambiguous: true }, { blobSha: flip(p.blobSha) }, { pageDigest: flip(p.pageDigest) },
    { publicText: 'different', pageDigest: hash('different') }, { publicBytes: Buffer.from('other'), pageDigest: hash('other') },
    { hiddenRanges: [{ startByte: 0, endByte: p.sourceBytes.length }] }]) {
    expect(() => build({ ...p, ...patch })).toThrow();
  }
  for (const patch of [{ hidden: true }, { generated: true }, { kind: 'frontmatter' }, { kind: 'transclusion' },
    { kind: 'generated-list' }, { startByte: 0 }, { text: 'other' }]) {
    expect(() => build({ ...p, blocks: [{ ...p.blocks[0], ...patch }] })).toThrow();
  }
  expect(() => build(page('Private', '﻿---\r\ntitle: ', '\r\n---\r\nBody'))).toThrow();
  expect(() => build(page('![[note]]'))).toThrow();
  expect(() => build(page('x'.repeat(4 * 1024 * 1024)))).toThrow();
});

test('server maps relative UTF-8 only; rejects splits, coverage, hidden ranges and combined unsafe markup', () => {
  const { id, map } = mapping();
  expect(map(operation(id))[0].start).toBe(Buffer.byteLength(prefix) + 7);
  for (const ops of [[], [operation(id, 1, '', 'x')], [operation(id, 16, '', 'x')], [operation('hidden')],
    [operation(id, -1, '', 'x')], [operation(id, 7, 'Sunday')], [operation(id, 7, 'Friday. 😀\r\n')],
    [operation(id), operation(id, 8, 'r')], [operation(id), operation(id, 7, '', 'x')], [operation(id), operation(id, 0, '☕')],
    [{ ...operation(id), repoPath: 'other.md' }], [operation(id, 7, 'F', 'java'), operation(id, 8, 'r', 'script:')],
    [operation(id, 7, 'Friday', 'x'.repeat(16385))], Array(51).fill(operation(id))]) {
    expect(() => map(...ops)).toThrow();
  }
  for (const replacement of ['<iframe>', '<script>bad()', '<i>', '[x](javascript:x)', 'JaVaScript:', 'data:text/html,',
    '![[secret]]', '![asset](image.png)', '{{include file}}', '%%', '\ud800',
    'https://evil.example/x', 'www.evil.example', '#secret-tag', 'Sat\n\n# Owned heading']) {
    expect(() => map(operation(id, 7, 'Friday', replacement))).toThrow();
  }
  const bare = mapping(page('abcdef', '', ''));
  expect(() => bare.map(operation(bare.id, 0, 'abc'), operation(bare.id, 3, 'def'))).toThrow();
  expect(() => bare.map(operation(bare.id, 0, '', '---\nslug: moved\n---\n'))).toThrow();
  const lines = mapping(page('a\r\nb'));
  expect(() => lines.map(operation(lines.id, 2, '', 'x'))).toThrow();
  const full = mapping(page('x'.repeat(70_000)));
  expect(() => full.map(operation(full.id, 0, 'x'.repeat(16385)))).toThrow();
  expect(() => full.map(...[0, 1, 2, 3].map((n) => operation(full.id, n, 'x', 'y'.repeat(16384))))).toThrow();
  expect(full.map(...Array.from({ length: 50 }, (_, i) => operation(full.id, i, 'x', 'y')))).toHaveLength(50);
});

test('client model is identical apart from random identifiers across private lengths, no owner methods or source metadata', async () => {
  const a = await fixture();
  const b = await fixture(chief, { p: page(prose, prefix.replace('Private', 'Private'.repeat(500))) });
  expect(Object.keys(a.api).sort()).toEqual(['dispatch', 'open', 'pin', 'registerRevocation', 'status', 'submit']);
  const first = await a.open();
  const second = await b.open();
  for (const result of [first, second]) {
    expect(result).toEqual({ handle: expect.any(String), expiresAt: now + 300_000, pagePath,
      blocks: [{ blockId: expect.stringMatching(/^[\w-]{32}$/u), kind: 'paragraph', text: prose, byteLength: Buffer.byteLength(prose) }] });
  }
  expect(first.blocks[0].blockId).not.toBe(second.blocks[0].blockId);
  expect(first.handle).not.toBe(second.handle);
  expect(a.state.reads).toBe(0);
  expect(await a.call('open', { pagePath: '/hidden' })).toEqual({ ok: false, code: 'unavailable' });
  a.state.view.currentPageDigest = 'stale';
  expect((await a.open()).code).toBe('page-unverified');
});

test('two visible blocks straddle private bytes without exposing, crossing or moving them', async () => {
  const p = page(prose, prefix, suffix + 'Later.');
  const startByte = p.sourceBytes.length - 6;
  p.hiddenRanges[0].endByte = startByte;
  p.blocks.push({ kind: 'paragraph', text: 'Later.', startByte, endByte: p.sourceBytes.length });
  p.publicText += '\nLater.';
  p.publicBytes = Buffer.from(`<p>${prose}</p><p>Later.</p>`);
  p.pageDigest = hash(p.publicBytes);
  const a = await fixture(chief, { p });
  const { blocks, handle } = await a.open();
  expect(blocks.map((b) => b.text)).toEqual([prose, 'Later.']);
  const [first, last] = blocks.map((b) => b.blockId);
  const submit = (...operations) => a.call('submit', { requestId: token(), handle, operations });
  await denied(submit(operation(last, 0, 'Later'), operation(first)));
  await denied(submit(operation(first, 0, prose + suffix)));
  await submit(operation(first), operation(last, 0, 'Later', 'Tomorrow'));
  const [receipt] = a.inbox.values();
  expect(applyChangeSetProposal(p.sourceBytes, receipt.proposal)).toEqual(Buffer.from(prefix + '☕ On Saturday. 😀' + suffix + 'Tomorrow.'));
});

test('cross-site, cross-principal, publisher, ring and auth-key swaps fail before page/source lookup', async () => {
  const a = await fixture();
  const b = await fixture(base);
  const draft = await a.draft();
  const { receiptId } = await a.call('submit', draft);
  await denied(b.call('submit', draft));
  await denied(b.call('status', { receiptId }));
  await denied(b.api.open(await a.frame('open', { pagePath })));
  for (const opts of [{ identity: a.cert }, { change: { publisher: chief.publisher } }, { change: { principal: token() } },
    { identity: certificate(base, { ringId: flip(ringId) }) }, { signer: authA }, { identity: certificate(base, { rpId: chief.rpId, origin: chief.origin }) }]) {
    await denied(b.open(opts));
  }
  b.state.ringView = { ...ringView, head: { ...ringView.head, hash: flip(head) } };
  await denied(b.open());
  expect(b.state.lookups).toBe(0);
  expect(b.state.reads).toBe(0);
  const other = certificate(chief, { principal: token() });
  await denied(a.call('submit', draft, { identity: other }));
  await denied(a.call('submit', draft, { identity: certificate(chief) }));
  await denied(a.call('status', { receiptId }, { identity: other }));
  await denied(a.call('status', { receiptId }, { identity: certificate(chief, { providerId: 'team' }) }));
  b.state.ringView = ringView;
  expect((await b.call('submit', await b.draft())).status).toBe('waiting-for-owner');
});

test('one-use live admission, expiry, action, strict payload and certificate scope are mandatory', async () => {
  const a = await fixture();
  const frame = await a.frame('open', { pagePath });
  await a.api.open(frame);
  await denied(a.api.open(frame));
  await denied(a.api.open({ ...await a.frame('open', { pagePath }), now: now + 30_001 }));
  await denied(a.api.submit(await a.frame('open', { pagePath })));
  await denied(a.api.open({ ...frame, payload: { pagePath: '/other' } }));
  await denied(a.call('open', { pagePath, repoPath: 'leak' }));
  await denied(a.call('submit', { ...await a.draft(), files: [] }));
  await denied(a.call('status', { receiptId: 'x', jobs: true }));
  const { site, ringId: ignored, providerId, issuedAt, ...common } = a.cert;
  const consoleCert = { ...common, head: ringView.head, scope: 'console-read' };
  const consoleFrame = await a.frame('open', { pagePath }, { change: { certificateDigest: await wire.consoleCertificateDigest(consoleCert) } });
  await denied(a.api.open({ ...consoleFrame, certificate: consoleCert,
    certificateSignature: await wire.signConsoleCertificate(device.signer, consoleCert) }));
  const stopped = await fixture(chief, { consume: () => { throw new Error('private auth failure'); } });
  await denied(stopped.open());
  expect(stopped.state.lookups).toBe(0);
});

test('v2 proposal preserves all other bytes, separates evidence, and records concurrent canonical retries once', async () => {
  const a = await fixture();
  const draft = await a.draft();
  const [one, two] = await Promise.all([a.call('submit', draft), a.call('submit', draft)]);
  expect(one).toEqual(two);
  expect(one).toEqual({ receiptId: expect.any(String), status: 'waiting-for-owner', proposalDigest: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  expect(a.inbox.size).toBe(1);
  const [receipt] = a.inbox.values();
  const { proposal, evidence } = receipt;
  expect(proposal.schemaVersion).toBe(2);
  expect(applyChangeSetProposal(a.state.bytes, proposal)).toEqual(Buffer.from(prefix + '☕ On Saturday. 😀' + suffix));
  expect(hash(serializeChangeSetProposal(proposal))).toBe(one.proposalDigest);
  expect(proposal.submission.identityClaim).toBeNull();
  expect(JSON.stringify(proposal)).not.toContain(principal);
  expect(evidence).toEqual({ authAttested: true, scopedPrincipal: receipt.scopedPrincipal, site: chief.site, pagePath,
    certificateDigest: await wire.siteEditCertificateDigest(a.cert), proposalDigest: one.proposalDigest,
    policyRevision: metadata.policyRevision, submittedAt: now });
  expect(receipt.evidenceDigest).toBe(hash(wire.canonicalJson(evidence)));
  expect(await a.call('status', { receiptId: one.receiptId })).toEqual({ receiptId: one.receiptId, status: one.status });
  expect(await a.call('submit', { operations: draft.operations, requestId: draft.requestId, handle: draft.handle })).toEqual(one);
  await denied(a.call('submit', { ...draft, operations: [{ ...draft.operations[0], replacementText: 'Sunday' }] }));
  expect(a.inbox.size).toBe(1);
});

test('expiry, stale blob, changed policy, deployment, commit, same-commit index replacement or restore never rebase', async () => {
  const a = await fixture();
  const draft = await a.draft();
  await denied(a.call('submit', draft, { at: now + 300_000 }));
  const original = a.state.view;
  a.state.bytes = page(prose, prefix, suffix + 'x').sourceBytes;
  await denied(a.call('submit', draft));
  a.state.bytes = page().sourceBytes;
  for (const field of ['currentCommit', 'currentPolicyRevision', 'currentPageDigest', 'confirmedDeploymentVersion']) {
    a.state.view = { ...original, [field]: 'changed' };
    await denied(a.call('submit', draft));
  }
  a.state.view = view();
  await denied(a.call('submit', draft));
  a.state.view = original;
  invalidateSiteEditIndex(original.index, chief.site, 'restore');
  await denied(a.call('submit', draft));
  expect(a.inbox.size).toBe(0);
});

test('only a ring revocation cuts off outstanding proofs and flags immutable prior evidence', async () => {
  const a = await fixture();
  const draft = await a.draft();
  await denied(a.revoke(a.cert, authA));
  const { receiptId } = await a.call('submit', draft);
  const [receipt] = a.inbox.values();
  const before = wire.canonicalJson(receipt.evidence);
  expect(receipt.revokedAfterSubmission).toBe(false);
  const pending = await a.frame('submit', { ...draft, requestId: token() });
  await a.revoke();
  await denied(a.open());
  await denied(a.api.submit(pending));
  await denied(a.call('status', { receiptId }));
  expect(receipt.revokedAfterSubmission).toBe(true);
  expect(Object.isFrozen(receipt.evidence)).toBe(true);
  expect(wire.canonicalJson(receipt.evidence)).toBe(before);
  expect(a.inbox.size).toBe(1);
  expect(await a.call('status', { receiptId }, { identity: certificate(chief) })).toEqual({ receiptId, status: 'waiting-for-owner' });
});

test('revocation wins while submission is reading the source', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const a = await fixture(chief, { read: () => { started.resolve(); return release.promise; } });
  const submitting = a.call('submit', await a.draft());
  await started.promise;
  await a.revoke();
  release.resolve(page().sourceBytes);
  await denied(submitting);
  expect(a.inbox.size).toBe(0);
});

test('rate, frame size before parsing, handle and global pending caps fail closed without displacing retries', async () => {
  const a = await fixture(chief, { limits: { maxAttempts: 1 } });
  await a.open();
  await denied(a.open());
  await a.open({ at: now + 60_001 });
  const b = await fixture(chief, { limits: { maxRequestBytes: 4096, maxHandles: 1 } });
  const frame = await b.frame('open', { pagePath });
  await denied(b.api.open({ ...frame, payload: Buffer.alloc(4097) }));
  await denied(b.api.open({ ...frame, payload: '{"pagePath":"/a","pagePath":"/b"}' }));
  expect(b.nonces.size).toBe(0);
  await b.api.open({ ...frame, payload: Buffer.from(wire.canonicalJson(frame.payload)) });
  await denied(b.open());
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const c = await fixture(chief, { limits: { maxPending: 1 }, read: () => {
    if (c.state.reads === 1) { started.resolve(); return release.promise; }
    return page().sourceBytes;
  } });
  const draft = await c.draft();
  const other = certificate(chief, { principal: token() });
  const opened = await c.open({ identity: other });
  const loser = c.call('submit', { ...draft, handle: opened.handle }, { identity: other });
  await started.promise;
  const winner = await c.call('submit', draft);
  release.resolve(page().sourceBytes);
  await denied(loser);
  expect(await c.call('submit', draft)).toEqual(winner);
  expect(c.inbox.size).toBe(1);
  await denied(c.open());
  // Once the owner decides the waiting receipt, pending capacity frees up for new submissions.
  const [waiting] = c.inbox.values();
  const decisionBody = { ...ownerFields(chief), queueId: waiting.queueId, proposalDigest: waiting.proposalDigest,
    evidenceDigest: waiting.evidenceDigest, challenge: token(), action: 'reject', deadline: now + 30_000 };
  expect((await verifySiteEditOwnerDecision({ pin: chief, ringView, body: decisionBody,
    signature: await wire.signSiteEditDecision(device.signer, decisionBody), expectedChallenge: decisionBody.challenge,
    receipt: waiting, now })).ok).toBe(true);
  expect(await c.call('status', { receiptId: winner.receiptId })).toEqual({ receiptId: winner.receiptId, status: 'rejected' });
  const reopened = await c.open();
  expect(reopened.blocks).toHaveLength(1);
});

async function review() {
  const a = await fixture();
  await a.call('submit', await a.draft());
  const [receipt] = a.inbox.values();
  const { queueId, proposalDigest, evidenceDigest } = receipt;
  const fields = { ...ownerFields(chief), queueId, proposalDigest, evidenceDigest, deadline: now + 30_000 };
  const approval = { ...fields, challenge: token(), action: 'approve' };
  const apply = { ...fields, challenge: token(), action: 'apply', decisionDigest: await wire.siteEditDecisionDigest(approval) };
  const options = { pin: chief, receipt, ringView, now };
  const decide = async (body = approval, patch = {}) => verifySiteEditOwnerDecision({ ...options, body,
    signature: await wire.signSiteEditDecision(device.signer, body), expectedChallenge: approval.challenge, ...patch });
  const authorize = async (body = apply, patch = {}) => verifySiteEditOwnerApply({ ...options, body, decisionBody: approval,
    signature: await wire.signSiteEditApply(device.signer, body), expectedChallenge: apply.challenge, ...patch });
  return { ...a, receipt, approval, apply, decide, authorize };
}

test('paired guards bind all three digests, site, ring, challenge and revision; reject replay and a moved base', async () => {
  const { receipt, state, approval, apply, decide, authorize } = await review();
  expect((await authorize()).ok).toBe(false);
  for (const key of ['proposalDigest', 'evidenceDigest']) {
    expect((await decide({ ...approval, [key]: flip(approval[key]) })).ok).toBe(false);
  }
  for (const patch of [{ pin: base }, { expectedChallenge: token() }, { receipt: { ...receipt } },
    { ringView: { ...ringView, devices: [] } }, { now: now + 30_001 }]) {
    expect((await decide(approval, patch)).ok).toBe(false);
  }
  expect((await decide()).ok).toBe(true);
  expect((await decide()).ok).toBe(false);
  for (const key of ['proposalDigest', 'evidenceDigest', 'decisionDigest']) {
    expect((await authorize({ ...apply, [key]: flip(apply[key]) })).ok).toBe(false);
  }
  expect((await authorize(apply, { decisionBody: { ...approval, action: 'reject' } })).ok).toBe(false);
  state.view.currentCommit = 'b'.repeat(40);
  expect((await authorize()).ok).toBe(false);
  state.view.currentCommit = metadata.commit;
  expect((await authorize()).ok).toBe(false);
  state.bytes = page(prose, prefix, 'changed').sourceBytes;
  const stale = { ...apply, challenge: token() };
  expect((await authorize(stale, { expectedChallenge: stale.challenge })).ok).toBe(false);
  state.bytes = page().sourceBytes;
  const fresh = { ...apply, challenge: token() };
  expect((await authorize(fresh, { expectedChallenge: fresh.challenge })).ok).toBe(true);
  expect((await authorize(fresh, { expectedChallenge: fresh.challenge })).ok).toBe(false);
  const other = await review();
  expect((await other.decide({ ...other.approval, action: 'reject' })).ok).toBe(true);
  expect((await other.authorize()).ok).toBe(false);
});

test('maxInFlight refuses concurrent excess requests and maxPeerAttempts caps attempts across distinct principals', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const busy = await fixture(chief, {
    limits: { maxInFlight: 1 },
    consume: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
      }
      return true;
    },
  });
  const firstFrame = await busy.frame('open', { pagePath });
  const secondFrame = await busy.frame('open', { pagePath });
  const first = busy.api.open(firstFrame);
  await started.promise;
  await denied(busy.api.open(secondFrame));
  release.resolve();
  expect((await first).blocks).toHaveLength(1);
  // Capacity returns once the active request finishes.
  expect((await busy.api.open(await busy.frame('open', { pagePath }))).blocks).toHaveLength(1);

  const peerCapped = await fixture(chief, { limits: { maxPeerAttempts: 2, maxAttempts: 10 } });
  const secondPrincipal = certificate(chief, { principal: token() });
  const thirdPrincipal = certificate(chief, { principal: token() });
  expect((await peerCapped.open()).blocks).toHaveLength(1);
  expect((await peerCapped.open({ identity: secondPrincipal })).blocks).toHaveLength(1);
  // Third distinct principal from the same peer exceeds maxPeerAttempts before its own per-principal cap.
  await denied(peerCapped.open({ identity: thirdPrincipal }));
  // After the rate window expires, the peer can make requests again.
  expect((await peerCapped.open({ identity: thirdPrincipal, at: now + 60_001 })).blocks).toHaveLength(1);
});

test('fault reproduction: a declared ATX heading block opened by the client can be edited and submitted', async () => {
  const before = '---\ntitle: Demo\n---\n# ';
  const heading = 'Welcome';
  const after = '\n\nBody.\n';
  const p = page(heading, before, after);
  p.blocks[0].kind = 'heading';
  const a = await fixture(chief, { p });
  const opened = await a.open();
  expect(opened.blocks).toEqual([{ blockId: expect.any(String), kind: 'heading', text: 'Welcome', byteLength: 7 }]);
  const result = await a.call('submit', {
    handle: opened.handle,
    requestId: token(),
    operations: [operation(opened.blocks[0].blockId, 0, 'Welcome', 'Updated')],
  });
  expect(result.status).toBe('waiting-for-owner');
  const [receipt] = a.inbox.values();
  expect(applyChangeSetProposal(p.sourceBytes, receipt.proposal)).toEqual(Buffer.from(before + 'Updated' + after));
});

test('heading edits allow only the original heading marker and refuse creating, removing, re-leveling, tagging, markup or Setext underlines', () => {
  // Valid ATX headings across levels 1-6, optional indentation, CRLF, and two edits on one heading line.
  for (const marker of ['# ', '## ', '### ', '###### ', '   ##\t']) {
    const p = page('Alpha Beta', `---\r\ntitle: Demo\r\n---\r\n${marker}`, '\r\n\r\nBody.\r\n');
    p.blocks[0].kind = 'heading';
    const m = mapping(p);
    const ops = m.map(operation(m.id, 0, 'Alpha', 'First'), operation(m.id, 6, 'Beta', 'Second'));
    expect(ops).toHaveLength(2);
    expect(ops[0].start).toBe(Buffer.byteLength(`---\r\ntitle: Demo\r\n---\r\n${marker}`));
  }

  // Refusals on an ATX heading block: re-leveling, removing, tagging, closing hashes, markup (single and two ops).
  const atxPage = page('Alpha Beta', '---\ntitle: Demo\n---\n## ', '\n\nBody.\n');
  atxPage.blocks[0].kind = 'heading';
  const atx = mapping(atxPage);
  for (const badOps of [
    [operation(atx.id, 0, 'Alpha Beta', '# Alpha Beta')],
    [operation(atx.id, 0, 'Alpha Beta', '### Alpha Beta')],
    [operation(atx.id, 0, 'Alpha', '#')],
    [operation(atx.id, 0, 'Alpha Beta', '')],
    [operation(atx.id, 0, 'Alpha Beta', '   \t  ')],
    [operation(atx.id, 0, 'Alpha', ''), operation(atx.id, 5, ' Beta', '   ')],
    [operation(atx.id, 0, 'Alpha ', ''), operation(atx.id, 6, 'Beta', '# Beta')],
    [operation(atx.id, 0, 'Alpha Beta', 'Alpha #tag')],
    [operation(atx.id, 0, 'Alpha', 'Alpha #'), operation(atx.id, 5, ' Beta', 'tag')],
    [operation(atx.id, 0, 'Alpha Beta', 'Alpha ##')],
    [operation(atx.id, 0, 'Alpha', 'Alpha '), operation(atx.id, 5, ' Beta', '#')],
    [operation(atx.id, 0, 'Alpha Beta', '<script>x</script>')],
    [operation(atx.id, 0, 'Alpha', 'java'), operation(atx.id, 5, ' Beta', 'script:x')],
    [operation(atx.id, 0, 'Alpha Beta', '![[secret]]')],
    [operation(atx.id, 0, 'Alpha Beta', 'https://evil.test')],
    [operation(atx.id, 0, 'Alpha Beta', '===')],
    [operation(atx.id, 0, 'Alpha Beta', '---')],
  ]) {
    expect(() => atx.map(...badOps)).toThrow();
  }

  // A paragraph block or a malformed heading prefix cannot get the ATX heading exemption.
  const paraOnHashLine = mapping(page('Alpha', '---\ntitle: Demo\n---\n# ', '\n'));
  expect(() => paraOnHashLine.map(operation(paraOnHashLine.id, 0, 'Alpha', 'Beta'))).toThrow();
  for (const badMarker of ['#', '####### ', '    # ']) {
    const bad = page('Alpha', `---\ntitle: Demo\n---\n${badMarker}`, '\n');
    bad.blocks[0].kind = 'heading';
    const m = mapping(bad);
    expect(() => m.map(operation(m.id, 0, 'Alpha', 'Beta'))).toThrow();
  }

  // Turning a paragraph into a heading (ATX or Setext) is refused, including across two edits on the same line.
  const para = mapping(page('First line\nSecond line', '---\ntitle: Demo\n---\n', '\n'));
  for (const badOps of [
    [operation(para.id, 0, 'First', '# First')],
    [operation(para.id, 0, 'F', '#'), operation(para.id, 1, 'irst', ' heading')],
    [operation(para.id, 11, 'Second line', '===')],
    [operation(para.id, 11, 'Second line', '---')],
    [operation(para.id, 11, 'Second line', '=')],
    [operation(para.id, 11, 'Second line', '-')],
    [operation(para.id, 11, 'Second line', '  ===  ')],
    [operation(para.id, 11, 'Second', '=='), operation(para.id, 17, ' line', '=')],
    [operation(para.id, 11, 'Second', '--'), operation(para.id, 17, ' line', '-')],
  ]) {
    expect(() => para.map(...badOps)).toThrow();
  }
  const crlfPara = mapping(page('First\r\nSecond', '---\r\ntitle: Demo\r\n---\r\n', '\r\n'));
  expect(() => crlfPara.map(operation(crlfPara.id, 7, 'Second', '==='))).toThrow();
  expect(() => crlfPara.map(operation(crlfPara.id, 7, 'Second', '---'))).toThrow();

  // Setext headings: text edits succeed, while removing, re-leveling to ATX, tagging or turning into an underline fail.
  for (const underline of ['=======', '-------']) {
    const setextPage = page('Welcome', '---\ntitle: Demo\n---\n', `\n${underline}\n\nBody.\n`);
    setextPage.blocks[0].kind = 'heading';
    const setext = mapping(setextPage);
    expect(setext.map(operation(setext.id, 0, 'Welcome', 'Updated'))).toHaveLength(1);
    for (const bad of ['', '   ', '# Updated', '## Updated', 'Updated #tag', '===', '---', '<b>x</b>']) {
      expect(() => setext.map(operation(setext.id, 0, 'Welcome', bad))).toThrow();
    }
  }
});
