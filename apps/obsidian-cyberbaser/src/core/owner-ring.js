import { DEFAULT_RING_POLICY, ringEntryHash, verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { b64url, fromB64url, sha256, verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { createFirstOwnerRing, createRingDevice, signRingEntry } from './ring-bootstrap.js';
import { approvalFor, ApprovalProblem, intentDigest } from './signing.js';
import { PAIRING_WORDS, utf8 } from './wire.js';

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

export async function authorizeRingKey({ policy, tapGate, tap, unlock, purpose, strength }) {
  // A real click is consent, not a fingerprint, face, or PIN check.
  if (tapGate === null) refuse(policy.requireLocalUnlock ? 'ring-unlock-unavailable' : 'tap-required');
  tapGate.consume(tap);
  if (strength !== 'device') refuse('ring-proven-unlock-required');
  if (!policy.requireLocalUnlock) return;
  if (unlock === null) refuse('ring-unlock-unavailable');
  let confirmed = false;
  try { confirmed = await unlock(purpose) === true; } catch { /* cancelled or unavailable */ }
  if (!confirmed) refuse('ring-unlock-not-confirmed');
}

/** Owns the vault-local checkpoint and key. The paired site only relays public data. */
export function createOwnerRingClient({ backend, scope, request, tapGate, unlock = null, now = Date.now,
  random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }) {
  const load = () => backend.get(scope);
  const save = (record) => backend.put(scope, record);
  // Serialize local checkpoint changes, including multiple open modals.
  let queue = Promise.resolve();
  const serial = (operation) => (...args) => {
    const next = queue.then(() => operation(...args));
    queue = next.catch(() => {});
    return next;
  };

  async function checked(record, nonce = null) {
    if (record === null) refuse('ring-not-configured');
    const challenge = b64url(random(32));
    const { body, signature } = await request('readOwnerRing', { challenge, nonce }) ?? {};
    const head = body?.head;
    if (body?.v !== 1 || body.kind !== 'owner-ring-view' || body.publisher !== record.publisher || body.challenge !== challenge
      || body.nonce !== nonce || head?.ringId !== record.anchor.ringId || !isHash(head.hash)
      || !Number.isSafeInteger(head.seq) || head.seq < record.anchor.seq || head.seq >= MAX_ENTRIES
      || !await verifyPublisherStatement(body, signature, record.publisher)) refuse('ring-unverified');

    const history = [];
    let bytes = 0;
    while (history.length <= head.seq) {
      const page = await request('readOwnerRingPage', { head: head.hash, offset: history.length });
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
    if (!sameHead(record.anchor, head) || (active && !record.joined)) {
      await save({ ...record, anchor: head, joined: record.joined || active, handoff: null });
    }
    if (!state.policy.sites.includes(record.publisher)) refuse('ring-site-not-covered');
    return { state, active };
  }

  async function member(record, nonce = null) {
    const { state, active } = await checked(record, nonce);
    if (!active) refuse('ring-device-inactive');
    return state;
  }

  async function change(record, state, kind, body, tap) {
    if (kind === 'remove-device') {
      if (!state.devices.some((item) => item.keyId === body.keyId)) refuse('ring-device-inactive');
      if (state.devices.length === 1) refuse('ring-last-device');
    }
    await authorizeRingKey({ policy: state.policy, tapGate, tap, unlock, purpose: kind === 'add-device' ? 'add a Cyberbaser device' : 'remove a Cyberbaser device',
      strength: state.policy.ringChangeStrength });
    const { ringId, seq, hash } = state.head;
    const entry = await signRingEntry({ v: 1, ringId, seq: seq + 1, prev: hash, kind, body, signer: record.device.keyId }, record.device.privateKey);
    await request('updateOwnerRing', { entry });
    const result = await checked(record);
    if (result.state.head.hash !== await ringEntryHash(entry)) refuse('ring-update-unconfirmed');
    return result;
  }

  return Object.freeze({
    identity: serial(async () => {
      const record = await load();
      return record === null ? null : { keyId: record.device.keyId, publisher: record.publisher,
        fingerprint: record.anchor.ringId, joined: record.joined, handoff: record.handoff };
    }),
    bootstrap: serial(async (publisher, tap) => {
      if (!isHash(publisher)) refuse('ring-pin-invalid');
      if (await load() !== null) refuse('ring-already-configured');
      await authorizeRingKey({ policy: DEFAULT_RING_POLICY, tapGate, tap, unlock, purpose: 'create your Cyberbaser key ring', strength: 'device' });
      const { publicHandoff, device, recoveryKit } = await createFirstOwnerRing({ sites: [publisher] });
      await save({ publisher, device, anchor: genesisAnchor(publicHandoff.fingerprint), joined: false, handoff: publicHandoff });
      return { publicHandoff, recoveryKit };
    }),
    beginJoin: serial(async ({ publisher, fingerprint }) => {
      if (!isHash(publisher)) refuse('ring-pin-invalid');
      if (await load() !== null) refuse('ring-already-configured');
      const record = { publisher, device: await createRingDevice(), anchor: genesisAnchor(fingerprint), joined: false, handoff: null };
      await save(record);
      const code = codeFor(record);
      return { code, words: await comparisonWords(code) };
    }),
    joinCode: serial(async () => {
      const record = await load();
      if (record === null || record.joined || record.handoff !== null) return null;
      const code = codeFor(record);
      return { code, words: await comparisonWords(code) };
    }),
    refresh: serial(async () => checked(await load())),
    add: serial(async (input, wordsInput, tap) => {
      const parsed = parseCode(input);
      const words = await comparisonWords(parsed.code);
      const compared = typeof wordsInput === 'string' ? wordsInput.trim().toLowerCase().split(/\s+/u) : [];
      if (compared.length !== 4 || words.some((word, i) => word !== compared[i])) refuse('ring-words-mismatch');
      const record = await load();
      const state = await member(record);
      if (parsed.publisher !== record.publisher || parsed.ringId !== state.head.ringId) refuse('ring-code-wrong-ring');
      if (state.devices.some(({ publicKey }) => publicKey === parsed.device.publicKey)) refuse('ring-device-already-added');
      return change(record, state, 'add-device', { device: parsed.device }, tap);
    }),
    remove: serial(async (keyId, tap) => {
      const record = await load();
      return change(record, await member(record), 'remove-device', { keyId }, tap);
    }),
    approvalPolicy: serial(async (intent) => {
      const record = await load();
      const state = await member(record, intent.nonce);
      return { head: state.head, requireLocalUnlock: state.policy.requireLocalUnlock };
    }),
    signApproval: serial(async (intent, shown, tap) => {
      const record = await load();
      if (record === null || intent.publisher !== record.publisher || intent.keyId !== record.device.keyId) refuse('approval-invalid');
      const state = await member(record, intent.nonce);
      if (!sameHead(shown?.head, state.head) || shown.requireLocalUnlock !== state.policy.requireLocalUnlock) refuse('ring-review-again');
      await authorizeRingKey({ policy: state.policy, tapGate, tap, unlock, purpose: 'approve this Cyberbaser publish', strength: state.policy.approvalStrength });
      if (intent.expiresAt <= now()) refuse('approval-expired');
      return approvalFor(record.device.privateKey, await intentDigest(intent));
    }),
  });
}
