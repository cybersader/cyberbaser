import { expect, mock, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { ed25519FromSeed, signStatement } from '../../../packages/signed-intent/src/index.js';
import { verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { hex, sha256 } from '../../../packages/signed-intent/src/webcrypto.js';
import { memoryBackend } from '../src/core/device-store.js';
import { createOwnerRingClient } from '../src/core/owner-ring.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { createSiteEditOwner } from '../src/core/site-edit-owner.js';
import { createTapGate } from '../src/core/tap.js';
import { utf8 } from '../src/core/wire.js';

class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.classes = new Set();
    this.attrs = {};
    this.listeners = new Map();
    this.textContent = '';
    this.disabled = false;
  }
  addClass(...names) { for (const name of names) this.classes.add(name); }
  createEl(tag, { text, cls, attr } = {}) {
    const el = new FakeElement(tag);
    if (text) el.textContent = text;
    if (cls) for (const c of cls.split(/\s+/u).filter(Boolean)) el.classes.add(c);
    if (attr) Object.assign(el.attrs, attr);
    el.parent = this;
    this.children.push(el);
    return el;
  }
  createDiv(opts) { return this.createEl('div', opts); }
  createSpan(opts) { return this.createEl('span', opts); }
  empty() { this.children = []; this.textContent = ''; }
  setText(text) { this.textContent = text; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  querySelector(selector) {
    if (!selector.startsWith('.')) return null;
    const cls = selector.slice(1);
    const walk = (node) => {
      for (const child of node.children) {
        if (child.classes.has(cls)) return child;
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  findButtons() {
    const out = [];
    const walk = (node) => {
      if (node.tag === 'button') out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this);
    return out;
  }
  async click(event) {
    for (const fn of this.listeners.get('click') ?? []) await fn(event);
  }
}

mock.module('obsidian', () => ({
  Modal: class Modal {
    constructor(app) {
      this.app = app;
      this.modalEl = new FakeElement('div');
      this.contentEl = new FakeElement('div');
    }
    setTitle(title) { this.title = title; }
  },
}));

const { SiteEditReviewModal } = await import('../src/site-edit-modal.js');

const rand32 = () => randomBytes(32).toString('base64url');
const digest = async (text) => hex(await sha256(utf8(text)));
const Q1 = 'Q-11111111-2222-4333-8444-555555555555';

test('closing SiteEditReviewModal or returning to the inbox after Approve must not strand Apply', async () => {
  const seed = randomBytes(32);
  const pubHex = ed25519FromSeed(seed).publicKey.toString('hex');
  const realTaps = new WeakSet();
  const tap = () => { const event = { real: true }; realTaps.add(event); return event; };
  const tapGate = createTapGate((event) => realTaps.has(event));
  const pin = '84729103';
  const unlockProvider = createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => pin });
  let clock = 1_800_000_000_000;
  let history = [];
  let head = null;
  let proposalStatus = 'waiting-for-owner';
  let decisionCount = 0;

  const before = 'On Friday.\n';
  const after = 'On Saturday.\n';
  const beforeSha256 = await digest(before);
  const afterSha256 = await digest(after);

  const request = async (command, input) => {
    if (command === 'readOwnerRing') {
      const body = { v: 1, kind: 'owner-ring-view', publisher: pubHex, challenge: input.challenge, nonce: input.nonce ?? null, head };
      return { body, signature: signStatement(body, seed) };
    }
    if (command === 'readOwnerRingPage') return { entries: history.slice(input.offset), total: history.length };
    if (command === 'claimOwnerRing') {
      const verified = await verifyRing(input.history, { anchor: null, now: clock });
      history = input.history;
      head = verified.state.head;
      return { head };
    }
    if (command === 'listSiteEditInbox') return [Q1];
    if (command === 'inspectSiteEditProposal') {
      return {
        ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
        repoPath: 'content/some-post.md', baseCommit: 'a'.repeat(40), scopedPrincipal: 'p1', authAttested: true,
        certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: proposalStatus,
        proposalDigest: '1'.repeat(64), evidenceDigest: '2'.repeat(64),
        diff: { before, after, beforeSha256, afterSha256, changes: [{ startByte: 3, endByte: 9, before: 'Friday', after: 'Saturday' }] },
      };
    }
    if (command === 'readSiteEditChallenge') {
      return { ok: true, queueId: input.queueId, act: input.act, challenge: rand32(), issuedAt: clock, expiresAt: clock + 60_000 };
    }
    if (command === 'recordSiteEditDecision') {
      // Mirrors apps/owner-alpha/src/site-edit/dispatcher.js:285 (!state.decision).
      if (decisionCount > 0) return { ok: false, code: 'unavailable' };
      decisionCount += 1;
      proposalStatus = 'approved';
      return { ok: true, status: 'approved' };
    }
    if (command === 'applySiteEditProposal') {
      proposalStatus = 'awaiting-publish-approval';
      return { ok: true, commit: 'b'.repeat(40), status: 'awaiting-publish-approval' };
    }
    throw new Error(`unexpected ${command}`);
  };

  const ring = createOwnerRingClient({
    backend: memoryBackend(),
    scope: 'test-site-edit-modal',
    request,
    tapGate,
    unlockProvider,
    now: () => clock,
    pinIterations: async () => MIN_PIN_ITERATIONS,
  });
  const ticket = await ring.prepareClaim({ publisher: pubHex, claim: randomBytes(32).toString('hex'), pin }, tap(), async () => {});
  await ring.bootstrapWithClaim(ticket, async () => true);

  const sitePin = {
    installationId: rand32(), site: 'cyberchief', publisher: pubHex, ringId: head.ringId, authEpoch: rand32(),
    origin: 'https://edit.cyberchief.example', rpId: 'edit.cyberchief.example', publicBaseUrl: 'https://cyberchief.example',
  };
  const owner = createSiteEditOwner({ pin: sitePin, request, ring, now: () => clock });
  const modal = new SiteEditReviewModal({ app: {} }, owner);

  await modal.showInbox();
  await modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(tap());
  await modal.contentEl.findButtons().find((b) => b.textContent === 'Approve edit').click(tap());
  expect(proposalStatus).toBe('approved');

  // Owner clicks "Back to inbox" (or closes and reopens the modal) before Apply.
  await modal.contentEl.findButtons().find((b) => b.textContent === 'Back to inbox').click(tap());
  await modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(tap());

  const labels = modal.contentEl.findButtons().map((b) => b.textContent);
  expect(labels).toContain('Apply to local repository');
});

function allText(node) {
  return [node.textContent, ...node.children.map(allText)].filter(Boolean).join('\n');
}

async function createRestartableHarness() {
  const { verifySiteEditApply, verifySiteEditDecision } = await import('../../../packages/signed-intent/src/public-site-editing.js');
  const seed = randomBytes(32);
  const pubHex = ed25519FromSeed(seed).publicKey.toString('hex');
  const realTaps = new WeakSet();
  const tap = () => { const event = { real: true }; realTaps.add(event); return event; };
  const tapGate = createTapGate((event) => realTaps.has(event));
  const pin = '84729103';
  const unlockProvider = createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => pin });
  const backend = memoryBackend();
  let clock = 1_800_000_000_000;
  let history = [];
  let head = null;
  let inboxForgotten = false;
  let proposalStatus = 'waiting-for-owner';
  let recordedDecision = null;
  let appliedCommit = null;
  let failApplyReason = null;
  let failPublishOnce = false;
  const challenges = new Map();
  const applyChallenges = [];
  const before = 'On Friday.\n';
  const after = 'On Saturday.\n';
  const beforeSha256 = await digest(before);
  const afterSha256 = await digest(after);
  const baseCommit = 'a'.repeat(40);
  const proposalDigest = '1'.repeat(64);
  const evidenceDigest = '2'.repeat(64);
  let sitePin = null;

  const request = async (command, input) => {
    if (command === 'readOwnerRing') {
      const body = { v: 1, kind: 'owner-ring-view', publisher: pubHex, challenge: input.challenge, nonce: input.nonce ?? null, head };
      return { body, signature: signStatement(body, seed) };
    }
    if (command === 'readOwnerRingPage') return { entries: history.slice(input.offset), total: history.length };
    if (command === 'claimOwnerRing') {
      const verified = await verifyRing(input.history, { anchor: null, now: clock });
      history = input.history;
      head = verified.state.head;
      return { head };
    }
    if (command === 'listSiteEditInbox') return inboxForgotten ? [] : [Q1];
    if (inboxForgotten) return { ok: false, code: 'unavailable' };
    if (command === 'inspectSiteEditProposal') {
      return {
        ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
        repoPath: 'content/some-post.md', baseCommit, scopedPrincipal: 'p1', authAttested: true,
        certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: proposalStatus,
        proposalDigest, evidenceDigest, decision: recordedDecision, commit: appliedCommit, message: null,
        diff: { before, after, beforeSha256, afterSha256, changes: [{ startByte: 3, endByte: 9, before: 'Friday', after: 'Saturday' }] },
      };
    }
    if (command === 'readSiteEditChallenge') {
      const challenge = rand32();
      challenges.set(`${input.queueId}:${input.act}`, challenge);
      return { ok: true, queueId: input.queueId, act: input.act, challenge, issuedAt: clock, expiresAt: clock + 60_000 };
    }
    if (command === 'recordSiteEditDecision') {
      if (recordedDecision) return { ok: false, code: 'decision-refused' };
      const expectedChallenge = challenges.get(`${input.queueId}:decision`);
      challenges.delete(`${input.queueId}:decision`);
      const ringView = (await verifyRing(history, { anchor: null, now: clock })).state;
      const proof = await verifySiteEditDecision({
        body: input.body, signature: input.signature, pin: sitePin, ringView, expectedChallenge, now: clock,
      });
      if (!proof.ok) return { ok: false, code: 'decision-refused' };
      recordedDecision = { body: proof.body, signature: input.signature };
      proposalStatus = proof.body.action === 'approve' ? 'approved' : 'rejected';
      return { ok: true, status: proposalStatus };
    }
    if (command === 'applySiteEditProposal') {
      const expectedChallenge = challenges.get(`${input.queueId}:apply`);
      challenges.delete(`${input.queueId}:apply`);
      applyChallenges.push(expectedChallenge);
      if (failApplyReason) return { ok: false, code: failApplyReason };
      const ringView = (await verifyRing(history, { anchor: null, now: clock })).state;
      const proof = await verifySiteEditApply({
        body: input.body, signature: input.signature, pin: sitePin, ringView, expectedChallenge, now: clock,
      });
      if (!proof.ok) return { ok: false, code: 'apply-refused' };
      appliedCommit = 'b'.repeat(40);
      proposalStatus = 'awaiting-publish-approval';
      return { ok: true, commit: appliedCommit, status: proposalStatus };
    }
    if (command === 'prepareSiteEditPublication') {
      const person = { name: 'Site Owner', email: 'owner@example.test', time: Math.floor(clock / 1000), tz: '+0000' };
      return {
        ok: true,
        intent: {
          v: 1, kind: 'publish', publisher: sitePin.publisher, keyId: input.keyId,
          nonce: rand32(), issuedAt: clock, expiresAt: clock + 60_000,
          target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
          base: baseCommit,
          commit: { author: person, committer: person, message: 'Edit page: content/some-post.md\n' },
          changes: [{ path: 'content/some-post.md', before: { mode: '100644', sha256: beforeSha256 }, after: { mode: '100644', sha256: afterSha256 } }],
        },
      };
    }
    if (command === 'publishSiteEditCommit') {
      if (failPublishOnce) {
        failPublishOnce = false;
        proposalStatus = 'saved-not-published';
        return { ok: false, code: 'saved-not-published', status: 'saved-not-published' };
      }
      proposalStatus = 'published';
      return { ok: true, status: 'published' };
    }
    throw new Error(`unexpected ${command}`);
  };

  const makeRing = () => createOwnerRingClient({
    backend, scope: 'test-site-edit-restart', request, tapGate, unlockProvider,
    now: () => clock, pinIterations: async () => MIN_PIN_ITERATIONS,
  });
  const firstRing = makeRing();
  const ticket = await firstRing.prepareClaim({ publisher: pubHex, claim: randomBytes(32).toString('hex'), pin }, tap(), async () => {});
  await firstRing.bootstrapWithClaim(ticket, async () => true);

  sitePin = {
    installationId: rand32(), site: 'cyberchief', publisher: pubHex, ringId: head.ringId, authEpoch: rand32(),
    origin: 'https://edit.cyberchief.example', rpId: 'edit.cyberchief.example', publicBaseUrl: 'https://cyberchief.example',
  };
  const openFreshSession = () => {
    const owner = createSiteEditOwner({ pin: sitePin, request, ring: makeRing(), now: () => clock });
    const modal = new SiteEditReviewModal({ app: {} }, owner);
    return { owner, modal };
  };
  return {
    tap, openFreshSession, applyChallenges,
    tick: (ms) => { clock += ms; },
    setFailApply: (reason) => { failApplyReason = reason; },
    setFailPublishOnce: (value) => { failPublishOnce = value; },
    setRecordedDecision: (value) => { recordedDecision = value; },
    setStatus: (value) => { proposalStatus = value; },
    forgetInbox: () => { inboxForgotten = true; },
  };
}

test('restarting Obsidian after Approve or Apply verifies the recorded decision, shows the diff again, and completes with fresh taps and challenges', async () => {
  const h = await createRestartableHarness();
  const first = h.openFreshSession();
  await first.modal.showInbox();
  await first.modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(h.tap());
  await first.modal.contentEl.findButtons().find((b) => b.textContent === 'Approve edit').click(h.tap());

  // Advance past the original decision deadline and simulate a full Obsidian restart.
  h.tick(120_000);
  h.setFailApply('worktree-not-clean');
  const afterRestart = h.openFreshSession();
  await afterRestart.modal.showInbox();
  await afterRestart.modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(h.tap());
  expect(afterRestart.modal.contentEl.findButtons().map((b) => b.textContent)).toContain('Apply to local repository');
  expect(allText(afterRestart.modal.contentEl)).toContain('Friday');
  expect(allText(afterRestart.modal.contentEl)).toContain('Saturday');

  // Refused Apply (dirty worktree) explains the problem and does not strand the approval.
  await afterRestart.modal.contentEl.findButtons().find((b) => b.textContent === 'Apply to local repository').click(h.tap());
  expect(allText(afterRestart.modal.contentEl)).toContain('unsaved changes');

  // After cleaning the folder, retrying Apply uses a fresh challenge and succeeds.
  h.setFailApply(null);
  h.setFailPublishOnce(true);
  await afterRestart.modal.contentEl.findButtons().find((b) => b.textContent === 'Apply to local repository').click(h.tap());
  expect(h.applyChallenges.length).toBe(2);
  expect(h.applyChallenges[0]).not.toBe(h.applyChallenges[1]);
  expect(afterRestart.modal.contentEl.findButtons().map((b) => b.textContent)).toContain('Publish to live site');

  // Restart Obsidian again while awaiting publish approval.
  const beforePublish = h.openFreshSession();
  await beforePublish.modal.showInbox();
  await beforePublish.modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(h.tap());
  expect(beforePublish.modal.contentEl.findButtons().map((b) => b.textContent)).toContain('Publish to live site');
  expect(allText(beforePublish.modal.contentEl)).toContain('Saturday');

  // First publish hits saved-not-published, then a third restart still resumes Retry deployment.
  await beforePublish.modal.contentEl.findButtons().find((b) => b.textContent === 'Publish to live site').click(h.tap());
  const retrySession = h.openFreshSession();
  await retrySession.modal.showInbox();
  await retrySession.modal.contentEl.findButtons().find((b) => b.textContent === 'Review').click(h.tap());
  expect(retrySession.modal.contentEl.findButtons().map((b) => b.textContent)).toContain('Retry deployment');
  await retrySession.modal.contentEl.findButtons().find((b) => b.textContent === 'Retry deployment').click(h.tap());
  expect(allText(retrySession.modal.contentEl)).toContain('The updated page is live and verified.');
});

test('a forged approved status without a valid signed decision is refused, and a forgotten server inbox shows no dead action buttons', async () => {
  const h = await createRestartableHarness();
  h.setStatus('approved');
  h.setRecordedDecision(null);
  const forged = h.openFreshSession();
  await forged.modal.showProposal(Q1);
  expect(forged.modal.contentEl.findButtons().map((b) => b.textContent)).toEqual(['Back to inbox']);
  expect(allText(forged.modal.contentEl)).toContain('did not match');

  // Server restarted and forgot its inbox while the proposal was open.
  h.setStatus('waiting-for-owner');
  const live = h.openFreshSession();
  await live.modal.showProposal(Q1);
  expect(live.modal.contentEl.findButtons().map((b) => b.textContent)).toContain('Approve edit');
  h.forgetInbox();
  await live.modal.contentEl.findButtons().find((b) => b.textContent === 'Approve edit').click(h.tap());
  expect(live.modal.contentEl.findButtons().map((b) => b.textContent)).toEqual(['Back to inbox']);
  expect(allText(live.modal.contentEl)).toContain('no longer in the server inbox');
});
