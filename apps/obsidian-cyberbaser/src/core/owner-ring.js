import { ringEntryHash, verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { b64url, fromB64url, sha256, verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { createFirstOwnerRing, createRingDevice, signRingEntry } from './ring-bootstrap.js';
import { approvalFor, ApprovalProblem, intentDigest } from './signing.js';
import { PAIRING_WORDS, utf8 } from './wire.js';
import { validWrappedKey } from './pin-key.js';
import { validPinRetry } from './pin-unlock.js';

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
export function createOwnerRingClient({ backend, scope, request, tapGate, unlockProvider = null, now = Date.now,
  random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }) {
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
      record = { ...record, anchor: head, joined: record.joined || active, handoff: null };
      await save(record);
    }
    if (!state.policy.sites.includes(record.publisher)) refuse('ring-site-not-covered');
    return { state, active, record };
  }

  async function member(record, nonce = null) {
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

  return Object.freeze({
    identity: serial(async () => {
      const record = await load();
      return record === null ? null : { keyId: record.device.keyId, publisher: record.publisher,
        fingerprint: record.anchor.ringId, joined: record.joined, handoff: record.handoff };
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
      if (record === null || record.joined || record.handoff !== null) return null;
      const code = codeFor(record);
      return { code, words: await comparisonWords(code) };
    }),
    refresh: serial(async () => {
      const { state, active } = await checked(await load());
      if (!active) unlockProvider?.lock();
      return { state, active };
    }),
    changePin: serial(async (tap) => {
      const record = await load();
      if (record === null) refuse('ring-not-configured');
      const wrappedKey = await authorize(tap).rewrap(record, saveRetry(record));
      await save({ ...record, wrappedKey, pinRetry: null });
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
    remove: serial(async (keyId, tap) => {
      const { state, record } = await member(await load());
      return change(record, state, 'remove-device', { keyId }, tap);
    }),
    approvalPolicy: serial(async (intent) => {
      const { state } = await member(await load(), intent.nonce);
      return { head: state.head, requireLocalUnlock: state.policy.requireLocalUnlock };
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
  });
}
