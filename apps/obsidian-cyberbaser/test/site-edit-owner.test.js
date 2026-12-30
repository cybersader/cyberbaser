// Paired Obsidian plugin owner flow for public-site editing: real OwnerRing
// client with PIN-wrapped device key, genuine one-use tap gate, digest checks
// before signing, and strict cross-site isolation.
import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ed25519FromSeed, signStatement } from '../../../packages/signed-intent/src/index.js';
import { verifySiteEditApply, verifySiteEditCertificate, verifySiteEditDecision, verifySiteEditRevocation } from '../../../packages/signed-intent/src/public-site-editing.js';
import { verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { hex, sha256 } from '../../../packages/signed-intent/src/webcrypto.js';
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { memoryBackend } from '../src/core/device-store.js';
import { createOwnerRingClient } from '../src/core/owner-ring.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { createSiteEditOwner } from '../src/core/site-edit-owner.js';
import { createTapGate } from '../src/core/tap.js';
import { utf8 } from '../src/core/wire.js';

const rand32 = () => randomBytes(32).toString('base64url');
const digest = async (text) => hex(await sha256(utf8(text)));
const Q1 = 'Q-11111111-2222-4333-8444-555555555555';

function publisherKey() {
  const seed = randomBytes(32);
  const { publicKey } = ed25519FromSeed(seed);
  return { seed, hex: publicKey.toString('hex') };
}

async function pairedPlugin({ site = 'cyberchief' } = {}) {
  const pub = publisherKey();
  const realTaps = new WeakSet();
  const tap = () => { const event = { real: true }; realTaps.add(event); return event; };
  const tapGate = createTapGate((event) => realTaps.has(event));
  const pin = '84729103';
  const unlockProvider = createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => pin });
  let clock = 1_800_000_000_000;
  let history = [];
  let head = null;
  const claim = randomBytes(32).toString('hex');
  const ringHandlers = {
    async readOwnerRing({ challenge, nonce }) {
      const body = { v: 1, kind: 'owner-ring-view', publisher: pub.hex, challenge, nonce: nonce ?? null, head };
      return { body, signature: signStatement(body, pub.seed) };
    },
    async readOwnerRingPage({ offset }) {
      return { entries: history.slice(offset), total: history.length };
    },
    async claimOwnerRing({ history: entries }) {
      const verified = await verifyRing(entries, { anchor: null, now: clock });
      history = entries;
      head = verified.state.head;
      return { head };
    },
  };
  let siteHandler = async () => { throw new Error('unexpected command'); };
  const request = async (command, input) => (Object.hasOwn(ringHandlers, command)
    ? ringHandlers[command](input) : siteHandler(command, input));

  const ring = createOwnerRingClient({
    backend: memoryBackend(),
    scope: `test-${site}`,
    request,
    tapGate,
    unlockProvider,
    now: () => clock,
    pinIterations: async () => MIN_PIN_ITERATIONS,
  });
  const ticket = await ring.prepareClaim({ publisher: pub.hex, claim, pin }, tap(), async () => {});
  await ring.bootstrapWithClaim(ticket, async () => true);

  const sitePin = {
    installationId: rand32(),
    site,
    publisher: pub.hex,
    ringId: head.ringId,
    authEpoch: rand32(),
    origin: `https://edit.${site}.example`,
    rpId: `edit.${site}.example`,
    publicBaseUrl: `https://${site}.example`,
  };
  const owner = createSiteEditOwner({ pin: sitePin, request, ring, now: () => clock });
  const ringView = async () => (await verifyRing(history, { anchor: null, now: clock })).state;
  return { pub, ring, owner, sitePin, tap, ringView, setHandler: (fn) => { siteHandler = fn; }, tick: (ms) => { clock += ms; }, now: () => clock };
}

test('site-edit-owner.js bundles cleanly for browsers', async () => {
  const entry = fileURLToPath(new URL('../src/core/site-edit-owner.js', import.meta.url));
  const built = await Bun.build({ target: 'browser', format: 'esm', entrypoints: [entry] });
  expect(built.success).toBe(true);
});

test('paired plugin enforces three separate real taps, verifies diff and intent digests, and refuses synthetic or reused taps', async () => {
  const f = await pairedPlugin();
  const before = 'On Friday.\n';
  const after = 'On Saturday.\n';
  const beforeSha256 = await digest(before);
  const afterSha256 = await digest(after);
  const baseCommit = 'a'.repeat(40);
  const proposalDigest = '1'.repeat(64);
  const evidenceDigest = '2'.repeat(64);
  const calls = [];
  const issued = new Map();

  f.setHandler(async (command, input) => {
    calls.push(command);
    if (command === 'listSiteEditInbox') return [Q1];
    if (command === 'inspectSiteEditProposal') {
      return {
        ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
        repoPath: 'content/some-post.md', baseCommit, scopedPrincipal: 'p1', authAttested: true,
        certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: 'waiting-for-owner',
        proposalDigest, evidenceDigest,
        diff: { before, after, beforeSha256, afterSha256, changes: [{ startByte: 3, endByte: 9, before: 'Friday', after: 'Saturday' }] },
      };
    }
    if (command === 'readSiteEditChallenge') {
      const challenge = rand32();
      issued.set(`${input.queueId}:${input.act}`, challenge);
      return { ok: true, queueId: input.queueId, act: input.act, challenge, issuedAt: f.now(), expiresAt: f.now() + 60_000 };
    }
    if (command === 'recordSiteEditDecision') {
      expect(Object.hasOwn(input, 'expectedChallenge')).toBe(false);
      const expectedChallenge = issued.get(`${input.queueId}:decision`);
      issued.delete(`${input.queueId}:decision`);
      const check = await verifySiteEditDecision({
        body: input.body, signature: input.signature, pin: f.sitePin, ringView: await f.ringView(),
        expectedChallenge, now: f.now(),
      });
      expect(check.ok).toBe(true);
      return { ok: true, status: 'approved' };
    }
    if (command === 'applySiteEditProposal') {
      expect(Object.hasOwn(input, 'expectedChallenge')).toBe(false);
      const expectedChallenge = issued.get(`${input.queueId}:apply`);
      issued.delete(`${input.queueId}:apply`);
      const check = await verifySiteEditApply({
        body: input.body, signature: input.signature, pin: f.sitePin, ringView: await f.ringView(),
        expectedChallenge, now: f.now(),
      });
      expect(check.ok).toBe(true);
      return { ok: true, commit: 'b'.repeat(40), status: 'awaiting-publish-approval' };
    }
    if (command === 'prepareSiteEditPublication') {
      const person = { name: 'Site Owner', email: 'owner@example.test', time: Math.floor(f.now() / 1000), tz: '+0000' };
      return {
        ok: true,
        intent: {
          v: 1, kind: 'publish', publisher: f.sitePin.publisher, keyId: input.keyId,
          nonce: rand32(), issuedAt: f.now(), expiresAt: f.now() + 60_000,
          target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
          base: baseCommit,
          commit: { author: person, committer: person, message: 'Edit page: content/some-post.md\n' },
          changes: [{ path: 'content/some-post.md', before: { mode: '100644', sha256: beforeSha256 }, after: { mode: '100644', sha256: afterSha256 } }],
        },
      };
    }
    if (command === 'publishSiteEditCommit') {
      expect(typeof input.publishSignature).toBe('string');
      return { ok: true, status: 'published' };
    }
    throw new Error(`unexpected ${command}`);
  });

  expect(await f.owner.listInbox()).toEqual([Q1]);
  const review = await f.owner.inspect(Q1);
  expect(review.diff.beforeSha256).toBe(beforeSha256);

  // Synthetic clicks fail with tap-required before signing.
  await expectRejected(f.owner.decide(review, 'approve', { type: 'click', isTrusted: true }), { reason: 'tap-required' });

  const t1 = f.tap();
  const decision = await f.owner.decide(review, 'approve', t1);
  expect(decision.status).toBe('approved');
  // Reusing the same tap or review ticket is refused.
  await expectRejected(f.owner.decide(review, 'reject', f.tap()), { reason: 'approval-review-required' });
  await expectRejected(f.owner.apply(decision, t1), { reason: 'tap-required' });

  const applied = await f.owner.apply(decision, f.tap());
  expect(applied.status).toBe('awaiting-publish-approval');

  const pubTicket = await f.owner.preparePublish(Q1);
  await expectRejected(f.owner.publish(pubTicket, { type: 'click', isTrusted: true }), { reason: 'tap-required' });
  const published = await f.owner.publish(pubTicket, f.tap());
  expect(published).toEqual({ ok: true, status: 'published' });
  expect(calls).toEqual([
    'listSiteEditInbox', 'inspectSiteEditProposal', 'readSiteEditChallenge',
    'readSiteEditChallenge', 'recordSiteEditDecision', 'readSiteEditChallenge',
    'readSiteEditChallenge', 'applySiteEditProposal', 'prepareSiteEditPublication', 'publishSiteEditCommit',
  ]);
});

test('paired plugin refuses tampered diffs, tampered publish intents, wrong sites, and supports tap-gated certification and revocation', async () => {
  const f = await pairedPlugin();
  const before = 'On Friday.\n';
  const after = 'On Saturday.\n';
  const beforeSha256 = await digest(before);
  const afterSha256 = await digest(after);

  // Tampered diff digest refuses at inspect time.
  f.setHandler(async () => ({
    ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
    repoPath: 'content/some-post.md', baseCommit: 'a'.repeat(40), scopedPrincipal: 'p1', authAttested: true,
    certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: 'waiting-for-owner',
    proposalDigest: '1'.repeat(64), evidenceDigest: '2'.repeat(64),
    diff: { before, after: 'Tampered!\n', beforeSha256, afterSha256, changes: [] },
  }));
  await expectRejected(f.owner.inspect(Q1), { reason: 'approval-tampered' });

  // Wrong site address, userinfo, query, fragment, mismatched pagePath, or non-OID baseCommit refuse at inspect time.
  const baseInspect = {
    ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
    repoPath: 'content/some-post.md', baseCommit: 'a'.repeat(40), scopedPrincipal: 'p1', authAttested: true,
    certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: 'waiting-for-owner',
    proposalDigest: '1'.repeat(64), evidenceDigest: '2'.repeat(64),
    diff: { before, after, beforeSha256, afterSha256, changes: [] },
  };
  for (const patch of [
    { publicAddress: 'https://evil.example/some-post' },
    { publicAddress: 'https://user@cyberchief.example/some-post' },
    { publicAddress: 'https://cyberchief.example/some-post?x=1' },
    { publicAddress: 'https://cyberchief.example/some-post#top' },
    { publicAddress: 'https://cyberchief.example/other-post' },
    { pagePath: '/some-post/../secret' },
    { baseCommit: 'not-a-commit-oid' },
  ]) {
    f.setHandler(async () => ({ ...baseInspect, ...patch }));
    await expectRejected(f.owner.inspect(Q1), { reason: 'approval-invalid' });
  }

  // Certify + revoke on real taps verify cleanly against signed-intent verifiers.
  const identity = await f.ring.siteEditReady();
  const certBody = {
    installationId: f.sitePin.installationId, site: f.sitePin.site, publisher: f.sitePin.publisher,
    ringId: f.sitePin.ringId, head: identity.head.hash, keyId: identity.keyId,
    origin: f.sitePin.origin, rpId: f.sitePin.rpId, authEpoch: f.sitePin.authEpoch,
    principal: rand32(), credentialIdHash: '4'.repeat(64), cosePublicKeyHash: '5'.repeat(64),
    challenge: rand32(), scope: 'site-edit-propose', providerId: 'better-auth-passkey',
    issuedAt: f.now(), expiresAt: f.now() + 86_400_000,
  };
  await expectRejected(f.owner.certifyEditor({ rendezvous: rand32(), body: certBody }, { isTrusted: true }), { reason: 'tap-required' });
  // Accessor properties on certifyEditor body are rejected before signing.
  const withGetter = { ...certBody };
  Object.defineProperty(withGetter, 'scope', { enumerable: true, get: () => 'site-edit-propose' });
  await expectRejected(f.owner.certifyEditor({ rendezvous: rand32(), body: withGetter }, f.tap()), { reason: 'approval-invalid' });
  // Mutating caller body after calling certifyEditor cannot alter the signed snapshot.
  const mutableBody = { ...certBody };
  const pendingCert = f.owner.certifyEditor({ rendezvous: rand32(), body: mutableBody }, f.tap());
  mutableBody.origin = 'https://evil.example';
  const certified = await pendingCert;
  expect(certified.body.origin).toBe(f.sitePin.origin);
  expect((await verifySiteEditCertificate({
    body: certified.body, signature: certified.signature, pin: f.sitePin, ringView: await f.ringView(),
    expectedChallenge: certBody.challenge, now: f.now(),
  })).ok).toBe(true);

  const revoked = await f.owner.revokeEditor('6'.repeat(64), f.tap());
  expect((await verifySiteEditRevocation({
    body: revoked.body, signature: revoked.signature, pin: f.sitePin, ringView: await f.ringView(), now: f.now(),
  })).ok).toBe(true);

  // Wrong site refuses certification.
  await expectRejected(f.owner.certifyEditor({ rendezvous: rand32(), body: { ...certBody, site: 'cyberbase' } }, f.tap()), { reason: 'ring-wrong-site' });

  // Reject cannot proceed to Apply; tampered publishIntent refuses before signing; saved-not-published can retry Publish.
  let intentPatch = {};
  let challengePatch = {};
  let failPublishOnce = true;
  f.setHandler(async (command, input) => {
    if (command === 'inspectSiteEditProposal') {
      return {
        ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
        repoPath: 'content/some-post.md', baseCommit: 'a'.repeat(40), scopedPrincipal: 'p1', authAttested: true,
        certificateDigest: '3'.repeat(64), revokedAfterSubmission: false, status: 'waiting-for-owner',
        proposalDigest: '1'.repeat(64), evidenceDigest: '2'.repeat(64),
        diff: { before, after, beforeSha256, afterSha256, changes: [] },
      };
    }
    if (command === 'readSiteEditChallenge') {
      return {
        ok: true, queueId: input.queueId, act: input.act, challenge: rand32(),
        issuedAt: f.now(), expiresAt: f.now() + 60_000, ...challengePatch,
      };
    }
    if (command === 'recordSiteEditDecision') return { ok: true, status: input.body.action === 'reject' ? 'rejected' : 'approved' };
    if (command === 'applySiteEditProposal') return { ok: true, commit: 'b'.repeat(40), status: 'awaiting-publish-approval' };
    if (command === 'prepareSiteEditPublication') {
      const person = { name: 'Site Owner', email: 'owner@example.test', time: Math.floor(f.now() / 1000), tz: '+0000' };
      return {
        ok: true,
        intent: {
          v: 1, kind: 'publish', publisher: f.sitePin.publisher, keyId: input.keyId,
          nonce: rand32(), issuedAt: f.now(), expiresAt: f.now() + 60_000,
          target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
          base: 'a'.repeat(40),
          commit: { author: person, committer: person, message: 'Edit page: content/some-post.md\n' },
          changes: [{ path: 'content/some-post.md', before: { mode: '100644', sha256: beforeSha256 }, after: { mode: '100644', sha256: afterSha256 } }],
          ...intentPatch,
        },
      };
    }
    if (command === 'publishSiteEditCommit') {
      if (failPublishOnce) { failPublishOnce = false; return { ok: false, code: 'saved-not-published', status: 'saved-not-published' }; }
      return { ok: true, status: 'published' };
    }
    throw new Error(`unexpected ${command}`);
  });
  const rejectedReview = await f.owner.inspect(Q1);
  // Malformed, wrong-act, wrong-queueId or already-expired server challenges are refused before signing.
  for (const badChallenge of [
    { ok: false },
    { challenge: 'not-base64url-32-bytes' },
    { act: 'apply' },
    { queueId: 'Q-22222222-2222-4333-8444-555555555555' },
    { expiresAt: f.now() },
    { expiresAt: f.now() + 6 * 60_000 },
  ]) {
    challengePatch = badChallenge;
    await expectRejected(f.owner.decide(rejectedReview, 'reject', f.tap()), { reason: 'approval-invalid' });
  }
  challengePatch = {};
  const rejected = await f.owner.decide(rejectedReview, 'reject', f.tap());
  expect(rejected.status).toBe('rejected');
  await expectRejected(f.owner.apply(rejected, f.tap()), { reason: 'approval-review-required' });

  const goodReview = await f.owner.inspect(Q1);
  // Two concurrent decisions on the same review ticket refuse the overlapping call.
  const concurrent = await Promise.allSettled([
    f.owner.decide(goodReview, 'approve', f.tap()),
    f.owner.decide(goodReview, 'reject', f.tap()),
  ]);
  expect(concurrent.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  expect(concurrent[1].reason).toMatchObject({ reason: 'approval-review-required' });
  const approved = concurrent[0].value;
  await f.owner.apply(approved, f.tap());
  for (const badPatch of [
    { changes: [{ path: 'content/some-post.md', before: { mode: '100644', sha256: beforeSha256 }, after: { mode: '100644', sha256: 'f'.repeat(64) } }] },
    { expiresAt: f.now() },
    { commit: { message: 'missing author' } },
  ]) {
    intentPatch = badPatch;
    await expectRejected(f.owner.preparePublish(Q1), { reason: 'approval-tampered' });
  }
  intentPatch = {};
  const firstPub = await f.owner.preparePublish(Q1);
  expect((await f.owner.publish(firstPub, f.tap())).status).toBe('saved-not-published');
  const retryPub = await f.owner.preparePublish(Q1);
  expect((await f.owner.publish(retryPub, f.tap())).status).toBe('published');
});
