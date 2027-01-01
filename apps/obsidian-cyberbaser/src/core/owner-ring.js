import { ringEntryHash, verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { b64url, fromB64url, hex, sha256, verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { createFirstOwnerRing, createGenesis, createRingDevice, prepareRecoveryKit, signRingEntry } from './ring-bootstrap.js';
import { ringClaimMac } from '../../../../packages/signed-intent/src/ring-claim.js';
import { consoleHandoff, signConsoleCertificate, signConsoleRevocation } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { signAdminIntent } from '../../../../packages/signed-intent/src/admin-intent.js';
import { signSiteEditApply, signSiteEditCertificate, signSiteEditDecision, signSiteEditRevocation } from '../../../../packages/signed-intent/src/public-site-editing.js';
import { approvalFor, ApprovalProblem, intentDigest } from './signing.js';
import { check, enrollmentStatus, pairSite1, pollDeviceAuthorization, serverProfile, submitCandidate } from './admin-enrollment.js';
import { createDeviceKey, PAIRING_WORDS, utf8 } from './wire.js';
import { calibratePinIterations, validNewPin, wrapDeviceKey } from './pin-key.js';
import { validWrappedKey, wrappedKeyMethod } from './device-key.js';
import { validPinRetry } from './pin-unlock.js';
import { phoneLink, joinMac, verifyJoinMac } from './setup-link.js';
import { parsePairingCode } from './pairing-code.js';

export const ringDatabase = () => ({ database: 'cyberbaser-owner-ring', store: 'identity' });
const MAX_ENTRIES = 1024;
const MAX_HISTORY_BYTES = 1024 * 1024;
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const refuse = (reason) => { throw new ApprovalProblem(reason); };
const sameHead = (a, b) => a?.ringId === b?.ringId && a?.seq === b?.seq && a?.hash === b?.hash;
const codeFor = ({ publisher, anchor, device }) => `cb-ring1.${publisher}.${anchor.ringId}.${device.publicKey}`;

async function comparisonWords(code) {
  const digest = await sha256(utf8(`cyberbaser.ring-device-code.v1\n${code}`));
  return Array.from(digest.subarray(0, 4), (byte) => PAIRING_WORDS[byte]);
}

function parseCode(input) {
  const code = typeof input === 'string' && input.length <= 256 ? input.trim() : '';
  const [prefix, publisher, ringId, publicKey, ...extra] = code.split('.');
  if (prefix !== 'cb-ring1' || !isHash(publisher) || !isHash(ringId) || !fromB64url(publicKey, 32) || extra.length) refuse('ring-code-invalid');
  return { code, publisher, ringId, device: { type: 'ed25519', publicKey } };
}

function genesisAnchor(fingerprint) {
  if (!isHash(fingerprint)) refuse('ring-pin-invalid');
  return { ringId: fingerprint, seq: 0, hash: fingerprint };
}

/** Owns the vault-local checkpoint and sealed key. The paired site only relays public data. */
export function createOwnerRingClient({ backend, scope, request, tapGate, enrollmentClient = null, pairingStore = null, onPaired = null, unlockProvider = null, now = Date.now,
  random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)), pinIterations = calibratePinIterations }) {
  const load = async () => {
    const record = await backend.get(scope);
    // Pre-release unwrapped ring records are not supported. Do not fall back
    // to the legacy signing path when a ring record exists but cannot open.
    if (record !== null && (record.v !== 2 || !validWrappedKey(record.wrappedKey) || record.device?.type !== 'ed25519'
      || !isHash(record.device.keyId) || !fromB64url(record.device.publicKey, 32) || Object.hasOwn(record.device, 'privateKey')
      || (record.pinRetry !== null && !validPinRetry(record.pinRetry)))) refuse('ring-key-storage-invalid');
    return record;
  };
  const save = (record) => backend.put(scope, record);
  const saveRetry = (record) => (pinRetry) => save({ ...record, pinRetry });
  function authorize(tap, strength = 'device', required = true) {
    if (tapGate === null) refuse(required ? 'ring-unlock-unavailable' : 'tap-required');
    return tapGate.authorize(tap, unlockProvider, strength);
  }
  const createDevice = () => createRingDevice({ forWrapping: true });
  // Serialize local checkpoint changes, including multiple open modals.
  let queue = Promise.resolve();
  const serial = (operation) => (...args) => {
    const next = queue.then(() => operation(...args));
    queue = next.catch(() => {});
    return next;
  };

  async function signedHead(publisher, nonce = null, send = request) {
    const challenge = b64url(random(32));
    const { body, signature } = await send('readOwnerRing', { challenge, nonce }) ?? {};
    const head = body?.head;
    if (body?.v !== 1 || body.kind !== 'owner-ring-view' || body.publisher !== publisher || body.challenge !== challenge
      || body.nonce !== nonce || !isHash(head?.ringId) || !isHash(head.hash)
      || !Number.isSafeInteger(head.seq) || head.seq < 0 || head.seq >= MAX_ENTRIES
      || !await verifyPublisherStatement(body, signature, publisher)) refuse('ring-unverified');
    return head;
  }

  async function checked(record, nonce = null, { exactGenesis = false, pairingRequest = null } = {}) {
    if (record === null) refuse('ring-not-configured');
    if (record.enrollment && !pairingRequest) refuse('ring-unverified');
    const send = pairingRequest ?? request;
    const head = await signedHead(record.publisher, nonce, send);
    if (head.ringId !== record.anchor.ringId || head.seq < record.anchor.seq
      || (exactGenesis && !sameHead(record.anchor, head))) refuse('ring-unverified');

    const history = [];
    let bytes = 0;
    while (history.length <= head.seq) {
      const page = await send('readOwnerRingPage', { head: head.hash, offset: history.length });
      if (!Array.isArray(page?.entries) || page.entries.length === 0 || history.length + page.entries.length > head.seq + 1) refuse('ring-unverified');
      bytes += utf8(JSON.stringify(page.entries)).length;
      if (bytes > MAX_HISTORY_BYTES) refuse('ring-unverified');
      history.push(...page.entries);
    }
    // Client recovery ceremonies are not implemented. Never accept a claimed
    // earlier observation from the relay to make a recovery complete sooner.
    const result = await verifyRing(history, { anchor: record.anchor, now: now() });
    if (!result.ok || !sameHead(result.state.head, head)) refuse('ring-unverified');
    const { state } = result;
    const active = state.devices.some((entry) => entry.keyId === record.device.keyId);
    if (!state.policy.sites.includes(record.publisher)) refuse('ring-site-not-covered');
    if (!pairingRequest && (!sameHead(record.anchor, head) || active !== record.joined)) {
      record = { ...record, anchor: head, joined: active, handoff: null };
      if (active) delete record.pendingClaim;
      await save(record);
    }
    return { state, active, record };
  }

  async function member(record, nonce = null) {
    if (record?.pendingClaim) refuse('ring-claim-unconfirmed');
    const current = await checked(record, nonce);
    if (!current.active) refuse('ring-device-inactive');
    return current;
  }

  async function change(record, state, kind, body, tap) {
    if (kind === 'remove-device') {
      if (!state.devices.some((item) => item.keyId === body.keyId)) refuse('ring-device-inactive');
      if (state.devices.length === 1) refuse('ring-last-device');
    }
    const provider = authorize(tap, state.policy.ringChangeStrength, state.policy.requireLocalUnlock);
    const purpose = kind === 'add-device' ? 'add a Cyberbaser device' : 'remove a Cyberbaser device';
    const { ringId, seq, hash } = state.head;
    const unsigned = { v: 1, ringId, seq: seq + 1, prev: hash, kind, body, signer: record.device.keyId };
    const entry = await provider.withKey(record, purpose, saveRetry(record), (key) => signRingEntry(unsigned, key));
    await request('updateOwnerRing', { entry });
    const { state: current, active } = await checked(await load());
    if (current.head.hash !== await ringEntryHash(entry)) refuse('ring-update-unconfirmed');
    if (!active) provider.lock();
    return { state: current, active };
  }

  // A null PIN selects the no-prompt device-key method (the default for new devices).
  const validSetupPin = (pin) => pin === null || validNewPin(pin);
  async function sealNew(pin) {
    if (!validSetupPin(pin)) refuse('ring-pin-invalid');
    if (pin === null && typeof unlockProvider?.sealWithoutPrompt !== 'function') refuse('ring-unlock-unavailable');
    const { privateKey, ...device } = await createDevice();
    const wrappedKey = pin === null ? await unlockProvider.sealWithoutPrompt(privateKey, device.keyId)
      : await wrapDeviceKey(privateKey, device.keyId, pin, { iterations: await pinIterations(), random });
    return { privateKey, device, wrappedKey };
  }

  const staged = new WeakMap();
  const phoneInvites = new WeakMap();

  async function phoneCandidate(record, invite) {
    const { state } = await member(record);
    if (!invite || now() >= invite.expiresAt + 5 * 60_000 || state.head.ringId !== invite.fingerprint
      || record.publisher !== invite.publisher) refuse('ring-code-wrong-ring');
    const { enrollmentId, secret, fingerprint, publisher } = invite;
    const reply = await request('readRingJoin', { enrollmentId });
    const candidate = reply?.request;
    if (!candidate) return null;
    if (!await verifyJoinMac({ secret, fingerprint, publisher, publicKey: candidate.publicKey, mac: candidate.mac })) refuse('ring-join-unverified');
    return { state, device: { type: 'ed25519', publicKey: candidate.publicKey } };
  }
  async function confirmClaim(record) {
    if (!record?.pendingClaim) refuse('ring-not-configured');
    // A lost reply may mean the checkpoint is already durable. Verify it
    // first rather than treating a duplicate or the relay's reply as proof.
    const head = await signedHead(record.publisher).catch(() => null);
    if (head !== null && head.ringId !== record.anchor.ringId) {
      await backend.delete(scope);
      refuse('ring-claim-other-ring');
    }
    if (head === null) {
      const { history, mac } = record.pendingClaim;
      const reply = await request('claimOwnerRing', { history, mac }).catch(() => null);
      const body = reply?.body;
      if (body?.v === 1 && body.kind === 'owner-ring-claim-refusal' && body.publisher === record.publisher
        && body.genesis === record.anchor.hash && body.mac === mac
        && ['claim-not-open', 'claim-expired', 'claim-invalid-proof', 'claim-wrong-site'].includes(body.reason)
        && await verifyPublisherStatement(body, reply.signature, record.publisher)) {
        await backend.delete(scope);
        refuse('ring-claim-refused');
      }
    }
    const confirmed = await checked(record, null, { exactGenesis: true }).catch(() => null);
    if (!confirmed?.active) refuse('ring-claim-unconfirmed');
    return confirmed.state;
  }

  const profileScope = `admin-profile:${scope}`;
  const pending = async () => {
    const record = await load();
    check(record?.enrollment && !record.joined && record.publisher === record.enrollment.profile.publisher);
    return record;
  };
  async function newPairing(profile, deviceLabel) {
    return { profile, deviceLabel, ...await createDeviceKey(), irohSecret: random(32) };
  }
  async function submit(record, key) {
    const review = await submitCandidate(enrollmentClient, record.enrollment, key, now);
    // The one-time display code and complete URI belong only to the live sheet.
    const { userCode, verificationUri, verificationUriComplete, ...stored } = review;
    await save({ ...record, enrollment: { ...record.enrollment, review: stored } });
    return review;
  }
  // Use the ring queue for every transition. Pending keys are device-local,
  // never a reusable setup link. A lost reply cannot erase or replace them.
  const enrollment = Object.freeze({
    install: serial(async (text, fingerprint) => {
      const record = await load();
      if (await pairingStore.load() || record?.pendingClaim || record?.enrollment || record?.handoff) refuse('ring-already-configured');
      const profile = await serverProfile(text, fingerprint);
      check(record ? record.publisher === profile.publisher : now() < profile.expiresAt);
      await backend.put(profileScope, profile);
      return profile.ref;
    }),
    // Settings may display the verified profile name, never its ticket or keys.
    // A verified profile alone can be resumed before genesis is saved.
    connection: serial(async () => {
      const profile = await backend.get(profileScope);
      if (!profile) return null;
      const record = await load();
      const pairing = await pairingStore.load();
      if (record && profile.publisher !== record.publisher) return null;
      if (pairing && profile.nodeId !== pairing.nodeId) return null;
      if (!record && now() >= profile.expiresAt) return null;
      return { serverName: profile.serverName, pending: !pairing && !record };
    }),
    inspect: serial(async (ref = null) => {
      const record = await load();
      const profile = record?.enrollment?.profile ?? await backend.get(profileScope);
      const existing = await pairingStore.load();
      if (existing && (!record?.enrollment || existing.publicKey !== record.enrollment.publicKey)) refuse('ring-already-configured');
      check(profile && (ref === null || ref === profile.ref && now() < profile.expiresAt));
      if (!record) check(now() < profile.expiresAt);
      else check(!record.pendingClaim && !record.handoff && profile.publisher === record.publisher);
      return { ref: profile.ref, serverName: profile.serverName, origin: profile.origin, pending: Boolean(record?.enrollment), member: Boolean(record && !record.enrollment),
        canSubmit: Boolean(record?.enrollment?.genesis),
        review: record?.enrollment?.review ?? null };
    }),
    prepare: serial(async ({ pin = null, deviceLabel, ref }, tap) => {
      if (await load() || await pairingStore.load()) refuse('ring-already-configured');
      const profile = await backend.get(profileScope);
      check(profile && ref === profile.ref && now() < profile.expiresAt);
      tapGate.consume(tap);
      const key = await sealNew(pin);
      const { recoveryKit, recoveryKey } = await prepareRecoveryKit();
      const ticket = Object.freeze({ recoveryKit });
      staged.set(ticket, { key, recoveryKey, enrollment: await newPairing(profile, deviceLabel) });
      return ticket;
    }),
    saveKit: serial(async (ticket, verifySaved) => {
      const stage = staged.get(ticket);
      check(stage?.enrollment && !await load() && !await pairingStore.load());
      if (await verifySaved(ticket.recoveryKit) !== true) return null;
      const { key: { device, privateKey, wrappedKey }, recoveryKey, enrollment } = stage;
      const { publisher } = enrollment.profile;
      const { history, fingerprint } = await createGenesis({ device: { ...device, privateKey }, recoveryKey, sites: [publisher] });
      check(!await pairingStore.load());
      await backend.add(scope, { v: 2, publisher, device, wrappedKey, pinRetry: null, anchor: genesisAnchor(fingerprint),
        joined: false, handoff: null, enrollment: { ...enrollment, genesis: history[0] } });
      staged.delete(ticket);
      const saved = await pending();
      check(saved.device.keyId === device.keyId && saved.enrollment.privateKey?.extractable === false
        && saved.enrollment.irohSecret?.length === 32 && saved.enrollment.publicKey === enrollment.publicKey);
      return submit(saved, privateKey);
    }),
    resubmit: serial(async (tap) => {
      const record = await pending();
      check(record.enrollment.genesis && !await pairingStore.load());
      return authorize(tap).withKey(record, 'submit your administrator request', saveRetry(record), (key) => submit(record, key));
    }),
    pollDevice: serial(async (expectedB = null) => {
      const record = await pending();
      const { enrollment } = record;
      check(expectedB === null || enrollment.review?.B === expectedB);
      if (enrollment.review?.state === 'failed') return { state: 'failed' };
      const result = await pollDeviceAuthorization(enrollmentClient, enrollment);
      if (result.state === 'failed') {
        // Do not resume a burned exchange when the sheet is reopened.
        await save({ ...record, enrollment: { ...enrollment, review: { ...enrollment.review, state: 'failed' } } });
      }
      return result;
    }),
    status: serial(async (expectedB = null) => {
      const { enrollment } = await pending();
      // A concurrent resubmission must not light up the old sheet's match code.
      check(expectedB === null || enrollment.review?.B === expectedB);
      return enrollmentStatus(enrollmentClient, enrollment);
    }),
    pair: serial(async (tap, member = null) => {
      const provider = authorize(tap);
      // An independently added ring member can pair without any live bootstrap
      // transaction. Do not replace an existing pairing, even for the same site.
      if (member) {
        const current = await load();
        const profile = await backend.get(profileScope);
        check(current && !current.pendingClaim && !current.handoff && !current.enrollment && !await pairingStore.load()
          && profile?.publisher === current.publisher && profile.ref === member.ref);
        await save({ ...current, joined: false, enrollment: await newPairing(profile, member.deviceLabel) });
      }
      const record = await pending();
      const existing = await pairingStore.load();
      if (existing && existing.publicKey !== record.enrollment.publicKey) refuse('ring-already-configured');
      const { head, pairing } = await provider.withKey(record, 'pair this administrator device', saveRetry(record),
        (key) => pairSite1(enrollmentClient, record, key, now));
      const { state, active } = await checked(record, null, {
        pairingRequest: (name, input) => enrollmentClient.request(pairing, name, input) });
      check(active && sameHead(head, state.head) && !state.pendingRecovery && state.policy.ringChangeStrength === 'device');
      if (existing) check(existing.keyId === pairing.keyId && existing.nodeId === pairing.nodeId);
      else await pairingStore.add(pairing);
      const { enrollment: completed, ...joined } = record;
      await save({ ...joined, joined: true, anchor: state.head });
      onPaired(pairing);
      return state.head;
    }),
  });

  async function administrator() {
    const loaded = await load();
    if (!loaded?.joined || loaded.enrollment || loaded.pendingClaim) refuse('admin-not-ring');
    const { state, record } = await member(loaded);
    if (state.pendingRecovery || state.policy.ringChangeStrength !== 'device') refuse('admin-not-ring');
    return { state, record };
  }
  // The independently imported profile survives genesis. Never learn an
  // installation, publisher or auth origin from the pasted request.
  async function browserPins(record) {
    const profile = await backend.get(profileScope);
    if (profile?.kind !== 'passkey' || profile.publisher !== record.publisher || !isHash(profile.nodeId)
      || !fromB64url(profile.installationId, 32) || (await pairingStore?.load())?.nodeId !== profile.nodeId) return null;
    const url = new URL(profile.origin);
    check(url.protocol === 'https:' && url.origin === profile.origin);
    return { publisher: record.publisher, origin: profile.origin, installationId: profile.installationId };
  }
  return Object.freeze({
    enrollment,
    adminReady: serial(async ({ browser = false } = {}) => {
      const { state, record } = await administrator();
      return { publisher: record.publisher, keyId: record.device.keyId, joined: true,
        ...(browser ? { head: state.head, browser: await browserPins(record) } : {}) };
    }),
    signBrowser: serial(async (request, tap) => {
      const { state, record } = await administrator();
      const pins = await browserPins(record);
      const certificate = consoleHandoff(request, record.device.keyId, now());
      check(pins && certificate.publisher === pins.publisher && certificate.origin === pins.origin
        && certificate.installationId === pins.installationId && sameHead(state.head, certificate.head));
      const provider = authorize(tap, state.policy.ringChangeStrength, state.policy.requireLocalUnlock);
      const allow = request.action === 'allow';
      const sign = allow ? signConsoleCertificate : signConsoleRevocation;
      return provider.withKey(record, allow ? 'allow read-only browser sign-in' : 'revoke browser sign-in', saveRetry(record), async (key) => {
        check(now() < request.expiresAt);
        return { kind: 'cyberbaser.console-cert.v1', action: request.action, certificate, signature: await sign(key, certificate) };
      });
    }),
    prepareClaim: serial(async ({ publisher, claim, pin = null }, tap, pair) => {
      if (!isHash(publisher) || !isHash(claim)) refuse('ring-pin-invalid');
      if (await load() !== null) refuse('ring-already-configured');
      if (!validSetupPin(pin)) refuse('ring-pin-invalid');
      tapGate.consume(tap);
      await pair();
      const key = await sealNew(pin);
      const { recoveryKey, recoveryKit } = await prepareRecoveryKit();
      const ticket = Object.freeze({ recoveryKit });
      staged.set(ticket, { publisher, claim, recoveryKey, key });
      return ticket;
    }),
    bootstrapWithClaim: serial(async (ticket, saveKit) => {
      const stage = staged.get(ticket);
      if (stage === undefined || await load() !== null) refuse('ring-already-configured');
      if (await saveKit(ticket.recoveryKit) !== true) return null;
      const { publisher, claim, recoveryKey, key: { privateKey, device, wrappedKey } } = stage;
      const { history, fingerprint } = await createGenesis({ sites: [publisher], recoveryKey, device: { ...device, privateKey } });
      const mac = await ringClaimMac(claim, publisher, fingerprint);
      const record = { v: 2, publisher, device, wrappedKey, pinRetry: null, anchor: genesisAnchor(fingerprint),
        joined: false, handoff: null, pendingClaim: { history, mac } };
      await save(record);
      staged.delete(ticket);
      return confirmClaim(record);
    }),
    resumeClaim: serial(async () => confirmClaim(await load())),
    beginGuidedJoin: serial(async ({ publisher, fingerprint = null, pin = null }, tap, pair) => {
      if (!isHash(publisher) || !validSetupPin(pin)) refuse('ring-pin-invalid');
      if (await load() !== null) refuse('ring-already-configured');
      tapGate.consume(tap);
      await pair();
      const head = await signedHead(publisher);
      if (fingerprint !== null && head.ringId !== fingerprint) refuse('ring-code-wrong-ring');
      const { device, wrappedKey } = await sealNew(pin);
      const record = { v: 2, publisher, device, wrappedKey, pinRetry: null, anchor: genesisAnchor(head.ringId),
        joined: false, handoff: null };
      const { state } = await checked(record);
      await save({ ...record, anchor: state.head });
      return codeFor(record);
    }),
    requestComparison: serial(async () => {
      const record = await load();
      if (!record || record.joined || record.handoff !== null || record.pendingClaim || record.enrollment) refuse('ring-join-unavailable');
      const code = codeFor(record);
      await request('requestRingComparison', { code });
      return comparisonWords(code);
    }),
    pendingComparisons: serial(async () => {
      const record = await load();
      if (!record?.joined) return [];
      const reply = await request('listRingComparisons', { publisher: record.publisher, fingerprint: record.anchor.ringId });
      if (!Array.isArray(reply?.requests) || reply.requests.length === 0 || reply.requests.length > 16) return [];
      const { state } = await member(record);
      const existing = new Set(state.devices.map(({ publicKey }) => publicKey));
      const result = [];
      for (const item of reply.requests) {
        try {
          const parsed = parseCode(item.code);
          if (parsed.publisher === record.publisher && parsed.ringId === record.anchor.ringId && !existing.has(parsed.device.publicKey) && item.expiresAt > now()) {
            result.push({ code: parsed.code, words: await comparisonWords(parsed.code) });
          }
        } catch { /* ignore malformed relay entries */ }
      }
      // Entries are only a request to compare, never authority to add.
      return [...new Map(result.map((item) => [item.code, item])).values()];
    }),
    openPhoneInvite: serial(async (siteName) => {
      const record = await load();
      const { state } = await member(record);
      const { code, expiresAt } = await request('openRingJoin', { phone: true });
      const parsed = parsePairingCode(code);
      if (!parsed || !Number.isSafeInteger(expiresAt)) refuse('ring-join-unavailable');
      parsed.secret.fill(0);
      const invite = { code, expiresAt, enrollmentId: parsed.enrollmentId, secret: hex(random(32)),
        publisher: record.publisher, fingerprint: state.head.ringId, siteName };
      const ticket = Object.freeze({ link: phoneLink(invite), expiresAt });
      phoneInvites.set(ticket, invite);
      return ticket;
    }),
    waitPhone: serial(async (ticket) => Boolean(await phoneCandidate(await load(), phoneInvites.get(ticket)))),
    addPhone: serial(async (ticket, tap) => {
      const record = await load();
      const candidate = await phoneCandidate(record, phoneInvites.get(ticket));
      if (!candidate) refuse('ring-join-unavailable');
      const result = await change(await load(), candidate.state, 'add-device', { device: candidate.device }, tap);
      phoneInvites.delete(ticket);
      return result;
    }),
    submitPhoneJoin: serial(async ({ fingerprint, publisher, enrollmentId, secret }) => {
      const record = await load();
      if (!record || record.publisher !== publisher || record.anchor.ringId !== fingerprint || record.joined) refuse('ring-code-wrong-ring');
      const { publicKey } = record.device;
      const mac = await joinMac({ secret, fingerprint, publisher, publicKey });
      return request('submitRingJoin', { enrollmentId, publicKey, mac });
    }),
    identity: serial(async () => {
      const record = await load();
      return record === null ? null : { keyId: record.device.keyId, publisher: record.publisher,
        fingerprint: record.anchor.ringId, joined: record.joined, ...(record.enrollment ? { pendingEnrollment: true } : {}), handoff: record.handoff, pendingClaim: Boolean(record.pendingClaim),
        unlock: wrappedKeyMethod(record.wrappedKey) };
    }),
    bootstrap: serial(async (publisher, tap) => {
      if (!isHash(publisher)) refuse('ring-pin-invalid');
      if (await load() !== null) refuse('ring-already-configured');
      const provider = authorize(tap);
      const { device, wrappedKey, result: { publicHandoff, recoveryKit } } = await provider.setup('create your Cyberbaser key ring',
        createDevice, async (created) => {
          const { publicHandoff, recoveryKit } = await createFirstOwnerRing({ sites: [publisher], device: created });
          return { publicHandoff, recoveryKit };
        });
      await save({ v: 2, publisher, device, wrappedKey, pinRetry: null, anchor: genesisAnchor(publicHandoff.fingerprint),
        joined: false, handoff: publicHandoff });
      return { publicHandoff, recoveryKit };
    }),
    beginJoin: serial(async ({ publisher, fingerprint }, tap) => {
      if (!isHash(publisher)) refuse('ring-pin-invalid');
      const anchor = genesisAnchor(fingerprint);
      if (await load() !== null) refuse('ring-already-configured');
      const { device, wrappedKey } = await authorize(tap).setup('set up this Cyberbaser device', createDevice);
      const record = { v: 2, publisher, device, wrappedKey, pinRetry: null, anchor, joined: false, handoff: null };
      await save(record);
      const code = codeFor(record);
      return { code, words: await comparisonWords(code) };
    }),
    joinCode: serial(async () => {
      const record = await load();
      if (record === null || record.joined || record.handoff !== null || record.pendingClaim || record.enrollment) return null;
      const code = codeFor(record);
      return { code, words: await comparisonWords(code) };
    }),
    refresh: serial(async () => {
      const record = await load();
      if (record?.pendingClaim) refuse('ring-claim-unconfirmed');
      const { state, active } = await checked(record);
      if (!active) unlockProvider?.lock();
      return { state, active };
    }),
    changePin: serial(async (tap) => {
      const record = await load();
      if (record === null) refuse('ring-not-configured');
      const wrappedKey = await authorize(tap).rewrap(record, saveRetry(record));
      await save({ ...record, wrappedKey, pinRetry: null });
    }),
    /** Switch between 'device' (no PIN) and 'pin' without re-pairing. Same signing key, new envelope. */
    changeUnlock: serial(async (target, tap) => {
      const record = await load();
      if (record === null) refuse('ring-not-configured');
      const wrappedKey = await authorize(tap).switchMethod(record, target, saveRetry(record));
      if (wrappedKeyMethod(wrappedKey) !== target) refuse('ring-unlock-method-unavailable');
      await save({ ...record, wrappedKey, pinRetry: null });
      return target;
    }),
    add: serial(async (input, wordsInput, tap) => {
      const parsed = parseCode(input);
      const words = await comparisonWords(parsed.code);
      const compared = typeof wordsInput === 'string' ? wordsInput.trim().toLowerCase().split(/\s+/u) : [];
      if (compared.length !== 4 || words.some((word, i) => word !== compared[i])) refuse('ring-words-mismatch');
      const { state, record } = await member(await load());
      if (parsed.publisher !== record.publisher || parsed.ringId !== state.head.ringId) refuse('ring-code-wrong-ring');
      if (state.devices.some(({ publicKey }) => publicKey === parsed.device.publicKey)) refuse('ring-device-already-added');
      return change(record, state, 'add-device', { device: parsed.device }, tap);
    }),
    addScanned: serial(async (input, tap) => {
      const parsed = parseCode(input);
      const { state, record } = await member(await load());
      if (parsed.publisher !== record.publisher || parsed.ringId !== state.head.ringId) refuse('ring-code-wrong-ring');
      if (state.devices.some(({ publicKey }) => publicKey === parsed.device.publicKey)) refuse('ring-device-already-added');
      return change(record, state, 'add-device', { device: parsed.device }, tap);
    }),
    remove: serial(async (keyId, tap) => {
      const { state, record } = await member(await load());
      return change(record, state, 'remove-device', { keyId }, tap);
    }),
    approvalPolicy: serial(async (intent) => {
      const { state, record } = await member(await load(), intent.nonce);
      return { head: state.head, requireLocalUnlock: state.policy.requireLocalUnlock, unlock: wrappedKeyMethod(record.wrappedKey) };
    }),
    // Manage server: one admin intent for the server whose first site this
    // ring was made for, on a real tap, under the ring's own change strength.
    signAdmin: serial(async (intent, tap) => {
      const loaded = await load();
      if (loaded === null || intent?.admin !== loaded.publisher || intent.keyId !== loaded.device.keyId) refuse('admin-invalid');
      const { state, record } = await member(loaded);
      if (state.pendingRecovery) refuse('admin-not-ring');
      const provider = authorize(tap, state.policy.ringChangeStrength, state.policy.requireLocalUnlock);
      return provider.withKey(record, 'manage your Cyberbaser server', saveRetry(record), (key) => {
        if (intent.expiresAt <= now()) refuse('approval-expired');
        return signAdminIntent(key, intent);
      });
    }),
    signApproval: serial(async (intent, shown, tap) => {
      const loaded = await load();
      if (loaded === null || intent.publisher !== loaded.publisher || intent.keyId !== loaded.device.keyId) refuse('approval-invalid');
      const { state, record } = await member(loaded, intent.nonce);
      if (!sameHead(shown?.head, state.head) || shown.requireLocalUnlock !== state.policy.requireLocalUnlock) refuse('ring-review-again');
      const provider = authorize(tap, state.policy.approvalStrength, state.policy.requireLocalUnlock);
      const digest = await intentDigest(intent);
      return provider.withKey(record, 'approve this Cyberbaser publish', saveRetry(record), (key) => {
        if (intent.expiresAt <= now()) refuse('approval-expired');
        return approvalFor(key, digest);
      });
    }),
    siteEditReady: serial(async () => {
      const loaded = await load();
      if (loaded === null) refuse('ring-not-configured');
      const { state, record } = await member(loaded);
      if (state.pendingRecovery) refuse('ring-recovery-pending');
      return Object.freeze({ publisher: record.publisher, keyId: record.device.keyId, head: state.head,
        sites: Object.freeze([...state.policy.sites]), ringView: state });
    }),
    // Public-site editing owner acts: each domain requires its own fresh real
    // tap, live verified ring head, active membership and exact site publisher.
    // Snapshot plain own data properties synchronously before queuing so a
    // caller cannot mutate fields or sneak accessors across awaits.
    signSiteEdit(kind, body, tap) {
      const actions = {
        decision: [signSiteEditDecision, 'review a public-site edit', 'approvalStrength'],
        apply: [signSiteEditApply, 'apply an approved public-site edit', 'approvalStrength'],
        certificate: [signSiteEditCertificate, 'certify a public-site editor passkey', 'ringChangeStrength'],
        revoke: [signSiteEditRevocation, 'revoke a public-site editor passkey', 'ringChangeStrength'],
      };
      const entry = Object.hasOwn(actions, kind) ? actions[kind] : null;
      const proto = body && typeof body === 'object' ? Object.getPrototypeOf(body) : undefined;
      let snapshot = null;
      if (entry && (proto === Object.prototype || proto === null) && Object.getOwnPropertySymbols(body).length === 0) {
        const copy = Object.create(null);
        let ok = true;
        for (const key of Object.getOwnPropertyNames(body)) {
          const desc = Object.getOwnPropertyDescriptor(body, key);
          if (!desc || !desc.enumerable || desc.get || desc.set) { ok = false; break; }
          copy[key] = desc.value;
        }
        if (ok) snapshot = Object.freeze(copy);
      }
      return serial(async () => {
        const loaded = await load();
        if (!entry || loaded === null || snapshot === null || snapshot.site === 'site-1'
          || snapshot.publisher !== loaded.publisher || snapshot.keyId !== loaded.device.keyId) refuse('approval-invalid');
        const { state, record } = await member(loaded);
        if (state.pendingRecovery || !state.policy.sites.includes(loaded.publisher)
          || snapshot.ringId !== state.head.ringId || snapshot.head !== state.head.hash) refuse('ring-review-again');
        const [sign, label, strength] = entry;
        const provider = authorize(tap, state.policy[strength], state.policy.requireLocalUnlock);
        return provider.withKey(record, label, saveRetry(record), (key) => {
          const at = now();
          const valid = snapshot.deadline !== undefined ? at <= snapshot.deadline : at < snapshot.expiresAt;
          if (!valid) refuse('approval-expired');
          return sign(key, snapshot);
        });
      })();
    },
  });
}
