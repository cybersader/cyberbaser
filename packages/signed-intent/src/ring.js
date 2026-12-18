// Owner key ring v1. No I/O or implicit clock. A caller must supply its trusted
// checkpoint and recovery observations separately from the candidate history.
import { canonicalJson } from './intent.js';
import { fromB64url, hex, sha256 } from './webcrypto.js';

export const RING_DOMAIN = 'cyberbaser.owner-ring.v1';
export const DEFAULT_RECOVERY_WAIT_MS = 72 * 60 * 60 * 1000;
export const DEFAULT_RING_POLICY = Object.freeze({
  approvalStrength: 'device', ringChangeStrength: 'device', requireLocalUnlock: true,
  recoveryWaitMs: DEFAULT_RECOVERY_WAIT_MS, sites: Object.freeze([]),
});

const encoder = new TextEncoder();
const envelope = ['v', 'ringId', 'seq', 'prev', 'kind', 'body', 'signer'];
const strengths = new Map([['device', 0], ['proven-unlock', 1]]);
const ringStrength = (value) => value === 'device' || value === 'proven-unlock';
const hash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const uint = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const typeName = (value) => typeof value === 'string' && /^[a-z0-9-]{1,32}$/u.test(value) && value !== 'webauthn';
const exact = (value, keys) => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const boundedB64 = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(max * 8 / 6)
  && fromB64url(value) !== null;
const framed = (value) => encoder.encode(`${RING_DOMAIN}\n${canonicalJson(value)}`);
const hashBytes = async (bytes) => hex(await sha256(bytes));

const validKey = (key) => exact(key, ['type', 'publicKey']) && typeName(key.type) && boundedB64(key.publicKey, 256);
const recoveryKey = (publicKey) => ({ type: 'ed25519', publicKey });
const validRecoveryKey = (value) => fromB64url(value, 32) !== null;

function validPolicy(policy) {
  if (!exact(policy, ['approvalStrength', 'ringChangeStrength', 'requireLocalUnlock', 'recoveryWaitMs', 'sites'])
    || !strengths.has(policy.approvalStrength) || !ringStrength(policy.ringChangeStrength)
    || typeof policy.requireLocalUnlock !== 'boolean'
    || !uint(policy.recoveryWaitMs) || policy.recoveryWaitMs === 0
    || !Array.isArray(policy.sites) || policy.sites.length > 256) return false;
  let previous = '';
  for (const site of policy.sites) {
    if (!hash(site) || site <= previous) return false;
    previous = site;
  }
  return true;
}

function validBody(kind, body) {
  switch (kind) {
    case 'genesis': return exact(body, ['device', 'recoveryKey', 'policy']) && validKey(body.device)
      && validRecoveryKey(body.recoveryKey) && validPolicy(body.policy);
    case 'add-device': return exact(body, ['device']) && validKey(body.device);
    case 'remove-device': return exact(body, ['keyId']) && hash(body.keyId);
    case 'policy': return validPolicy(body);
    case 'recovery-start': return exact(body, ['device', 'recoveryKey']) && validKey(body.device) && validRecoveryKey(body.recoveryKey);
    case 'recovery-cancel':
    case 'recovery-complete': return exact(body, ['start']) && hash(body.start);
    default: return false;
  }
}

function validEntry(entry, signed) {
  return exact(entry, signed ? [...envelope, 'signature'] : envelope) && entry.v === 1
    && hash(entry.signer) && uint(entry.seq) && validBody(entry.kind, entry.body)
    && (entry.kind === 'genesis' ? entry.ringId === null && entry.seq === 0 && entry.prev === null
      : hash(entry.ringId) && entry.seq > 0 && hash(entry.prev))
    && (!signed || boundedB64(entry.signature, 2048));
}

/** Unpadded base64url keys are identified by SHA-256 of their canonical typed key record. */
export async function ringKeyId(key) {
  if (!validKey(key)) throw new TypeError('invalid ring key');
  return hashBytes(encoder.encode(canonicalJson(key)));
}

/** The unsigned envelope, without its detached signature, framed for signing. */
export function ringEntryBytes(entry) {
  if (!validEntry(entry, false)) throw new TypeError('invalid unsigned ring entry');
  return framed(entry);
}

/** Chain a signature and its full envelope, not only the unsigned body. */
export async function ringEntryHash(entry) {
  if (!validEntry(entry, true)) throw new TypeError('invalid signed ring entry');
  return hashBytes(framed(entry));
}

// Keep non-canonical Ed25519 encodings out before delegating the signature
// equation to WebCrypto. The small-order list has the sign bit cleared.
const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SMALL_ORDER = new Set([
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);

function littleEndian(bytes) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function validPoint(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false;
  const encodedY = new Uint8Array(bytes);
  encodedY[31] &= 127;
  const y = littleEndian(encodedY);
  if (y >= P || SMALL_ORDER.has(hex(encodedY))) return false;
  // The curve equation requires x² = (y² - 1) / (d*y² + 1). Checking
  // that the numerator times denominator is a nonzero square avoids a
  // modular inverse, and rejects invalid keys even if importKey accepts them.
  const yy = y * y % P;
  let square = ((yy - 1n) * (D * yy + 1n)) % P;
  let result = 1n;
  for (let e = (P - 1n) / 2n; e > 0n; e >>= 1n) {
    if (e & 1n) result = result * square % P;
    square = square * square % P;
  }
  return result === 1n;
}

// Detached ring-device proofs use the same point and scalar checks as entries.
export function validEd25519Signature(signature) {
  return signature instanceof Uint8Array && signature.length === 64
    && validPoint(signature.subarray(0, 32)) && littleEndian(signature.subarray(32)) < L;
}

export { validPoint as validEd25519Point };

const ed25519 = Object.freeze({
  validatePublicKey: validPoint,
  async verify({ publicKey, message, signature }) {
    if (!validEd25519Signature(signature)) return null;
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
    return await subtle.verify('Ed25519', key, signature, message) ? 'device' : null;
  },
});

const refuse = (code, at) => Object.freeze(at === undefined ? { ok: false, code } : { ok: false, code, at });
const freeze = (value) => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
};
const sameHead = (left, right) => left.seq === right.seq && left.hash === right.hash && left.ringId === right.ringId;

// A policy entry replaces the whole policy. Treat any mixed change as loosening
// if even one setting is loosened. Expanding site coverage is loosening.
function policyStrength(current, next) {
  const lowersApproval = strengths.get(next.approvalStrength) < strengths.get(current.approvalStrength);
  const loosens = lowersApproval || strengths.get(next.ringChangeStrength) < strengths.get(current.ringChangeStrength)
    || (current.requireLocalUnlock && !next.requireLocalUnlock)
    || next.recoveryWaitMs < current.recoveryWaitMs || next.sites.some((site) => !current.sites.includes(site));
  return loosens ? Math.max(strengths.get(current.ringChangeStrength), lowersApproval ? strengths.get(current.approvalStrength) : 0) : 0;
}

/**
 * Authenticator modules come from the trusted host, never from entry data.
 * Each extra provider has validatePublicKey(bytes) -> boolean and
 * verify({ publicKey, message, signature }) -> 'device' | 'proven-unlock' | null.
 * The result must come from the cryptographic proof for these exact bytes.
 * An ordinary browser passkey is not a ring authenticator.
 */
export function createRingVerifier({ authenticators = {} } = {}) {
  const providers = new Map([['ed25519', ed25519]]);
  for (const [type, provider] of Object.entries(authenticators)) {
    if (!typeName(type) || providers.has(type) || typeof provider?.validatePublicKey !== 'function' || typeof provider.verify !== 'function') {
      throw new TypeError('invalid ring authenticator');
    }
    providers.set(type, Object.freeze({ validatePublicKey: provider.validatePublicKey, verify: provider.verify }));
  }

  function checkKey(key) {
    const provider = providers.get(key.type);
    try { return provider?.validatePublicKey(fromB64url(key.publicKey)) === true; } catch { return false; }
  }

  /**
   * Fold a candidate history from genesis. Explicit anchor: null is for
   * bootstrap only; otherwise anchor is a locally trusted { ringId, seq, hash }.
   * recoveryObservations is a trusted Map<startHash, firstObservedAt>, not
   * received with the candidate. A new start is observed at `now`.
   */
  return async function verifyRing(entries, { anchor, now, recoveryObservations = new Map() } = {}) {
    if (!uint(now) || !(recoveryObservations instanceof Map) || (anchor !== null
      && (!exact(anchor, ['ringId', 'seq', 'hash']) || !hash(anchor.ringId) || !uint(anchor.seq) || !hash(anchor.hash)
        || (anchor.seq === 0 && anchor.hash !== anchor.ringId)))) return refuse('invalid-context');
    if (!Array.isArray(entries)) return refuse('invalid-history');
    if (anchor !== null && entries.length <= anchor.seq) return refuse('rollback');
    if (entries.length === 0) return refuse('missing-genesis');
    // Snapshot JSON before any async operations so admission and its returned
    // state cannot disagree if the caller edits a candidate during verification.
    const pinned = anchor === null ? null : { ...anchor };
    const observations = new Map(recoveryObservations);
    const history = [];
    for (const [at, entry] of entries.entries()) {
      if (!validEntry(entry, true)) return refuse('invalid-entry', at);
      history.push(JSON.parse(canonicalJson(entry)));
    }
    const devices = new Map();
    const usedKeys = new Set();
    const seenHashes = [];
    let head = null;
    let policy = null;
    let recovery = null;
    let pending = null;
    for (const [at, entry] of history.entries()) {
      const { seq, kind, body, signer, signature, ...rest } = entry;
      if (at === 0 && kind !== 'genesis') return refuse('missing-genesis', at);
      if (entry.seq > at) return refuse('sequence-gap', at);
      const digest = await ringEntryHash(entry);
      if (seq < at) return refuse(seenHashes[seq] === digest ? 'replay' : 'fork', at);
      if (head !== null) {
        if (entry.ringId !== head.ringId) return refuse('wrong-ring', at);
        if (entry.prev !== head.hash) return refuse('fork', at);
      }
      const candidate = { ringId: head?.ringId ?? digest, seq, hash: digest };
      if (pinned !== null && candidate.ringId !== pinned.ringId) return refuse('wrong-ring', at);
      if (pinned?.seq === seq && !sameHead(candidate, pinned)) return refuse('fork', at);

      let key;
      let required = 0;
      switch (kind) {
        case 'genesis': key = body.device; break;
        case 'recovery-start': key = recovery; break;
        case 'recovery-complete': key = pending?.device; break;
        case 'recovery-cancel': key = devices.get(signer); break;
        case 'policy':
          key = devices.get(signer);
          required = policyStrength(policy, body);
          break;
        default:
          key = devices.get(signer);
          required = strengths.get(policy.ringChangeStrength);
      }
      if ((kind === 'recovery-cancel' || kind === 'recovery-complete') && (!pending || body.start !== pending.start)) {
        return refuse('wrong-recovery-start', at);
      }
      if (!key || await ringKeyId(key) !== signer) return refuse('wrong-signer', at);
      if (!checkKey(key)) return refuse('invalid-key', at);
      let strength;
      try {
        const proof = { publicKey: fromB64url(key.publicKey), message: framed({ ...rest, kind, body, seq, signer }),
          signature: fromB64url(signature) };
        strength = await providers.get(key.type).verify(proof);
      } catch { return refuse('bad-signature', at); }
      if (!ringStrength(strength)) return refuse('bad-signature', at);
      if (strengths.get(strength) < required) return refuse('insufficient-strength', at);

      if (kind === 'genesis' || kind === 'add-device' || kind === 'recovery-start') {
        const kit = body.recoveryKey === undefined ? null : recoveryKey(body.recoveryKey);
        if (!checkKey(body.device) || (kit && !checkKey(kit))) return refuse('invalid-key', at);
        if (usedKeys.has(body.device.publicKey) || (kit && (usedKeys.has(kit.publicKey) || kit.publicKey === body.device.publicKey))
          || (kind === 'add-device' && pending && [pending.device.publicKey, pending.recovery.publicKey].includes(body.device.publicKey))) {
          return refuse('key-reused', at);
        }
        if (kind === 'recovery-start') {
          if (pending) return refuse('recovery-pending', at);
          const observedAt = observations.has(digest) ? observations.get(digest) : now;
          const notBefore = observedAt + policy.recoveryWaitMs;
          if (!uint(observedAt) || observedAt > now || !uint(notBefore)) return refuse('invalid-recovery-observation', at);
          pending = { start: digest, observedAt, notBefore, device: body.device, recovery: kit };
        } else {
          devices.set(await ringKeyId(body.device), body.device);
          usedKeys.add(body.device.publicKey);
          if (kind === 'genesis') {
            policy = body.policy;
            recovery = kit;
            usedKeys.add(kit.publicKey);
          }
        }
      } else if (kind === 'remove-device') {
        if (!devices.has(body.keyId)) return refuse('unknown-device', at);
        if (devices.size === 1) return refuse('last-device', at);
        devices.delete(body.keyId);
      } else if (kind === 'policy') {
        policy = body;
      } else if (kind === 'recovery-cancel') {
        pending = null;
      } else if (kind === 'recovery-complete') {
        if (now < pending.notBefore) return refuse('recovery-wait', at);
        devices.clear();
        devices.set(signer, pending.device);
        usedKeys.add(pending.device.publicKey);
        recovery = pending.recovery;
        usedKeys.add(recovery.publicKey);
        pending = null;
      }
      seenHashes.push(digest);
      head = candidate;
    }
    return freeze({ ok: true, state: { head, devices: Array.from(devices, ([keyId, key]) => ({ keyId, ...key })),
      policy, recoveryKey: recovery.publicKey, pendingRecovery: pending === null ? null
        : { start: pending.start, observedAt: pending.observedAt, notBefore: pending.notBefore } } });
  };
}

export const verifyRing = createRingVerifier();
