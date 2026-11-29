// "This computer" unlock: the ring device key is wrapped (AES-GCM) under a
// non-extractable AES key that WebCrypto generated on this device. The wrapping
// key lives inside the stored ring record as a structured-cloned CryptoKey in
// this app's IndexedDB, which never syncs. No PIN and no prompt: being signed
// in to this computer with this Obsidian profile is the local unlock (alpha
// threat model). The key is still unwrapped only inside a signing callback,
// after a real tap; the raw device key and the wrapping key never reach JS.
import { b64url, fromB64url } from '../../../../packages/signed-intent/src/webcrypto.js';
import { validPinWrappedKey } from './pin-key.js';
import { LocalUnlockProblem } from './tap.js';
import { utf8 } from './wire.js';

export const DEVICE_KEY_KIND = 'device-key';
const ENVELOPE_KEYS = ['cipher', 'key', 'kind', 'v', 'wrapped'];
const AES = { name: 'AES-GCM', length: 256 };
const USAGES = ['unwrapKey', 'wrapKey'];
const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const subtle = () => globalThis.crypto.subtle;
const refuse = (reason) => { throw new LocalUnlockProblem(reason); };

/** A same-device AES-GCM-256 wrapping key that WebCrypto will never export. */
export function validWrappingKey(key) {
  return Object.prototype.toString.call(key) === '[object CryptoKey]' && key.type === 'secret'
    && key.extractable === false && key.algorithm?.name === 'AES-GCM' && key.algorithm.length === 256
    && Array.isArray(key.usages) && [...key.usages].sort().join() === USAGES.join();
}

export function validDeviceWrappedKey(blob) {
  return blob !== null && typeof blob === 'object' && blob.v === 1 && blob.kind === DEVICE_KEY_KIND
    && Object.keys(blob).sort().join() === ENVELOPE_KEYS.join()
    && blob.cipher?.name === 'AES-GCM' && Object.keys(blob.cipher).length === 2 && fromB64url(blob.cipher.iv, 12) !== null
    // RFC 8410 Ed25519 PKCS#8 (48 bytes) plus the 128-bit GCM tag.
    && fromB64url(blob.wrapped, 64) !== null && validWrappingKey(blob.key);
}

/** 'pin' | 'device' | null. Unknown or malformed envelopes are null: callers fail closed. */
export function wrappedKeyMethod(blob) {
  if (validPinWrappedKey(blob)) return 'pin';
  if (validDeviceWrappedKey(blob)) return 'device';
  return null;
}

export const validWrappedKey = (blob) => wrappedKeyMethod(blob) !== null;

const algorithm = (iv, deviceId) => ({ name: 'AES-GCM', iv, tagLength: 128,
  additionalData: utf8(`cyberbaser.ring-device-key.local.v1\n${deviceId}`) });

const newWrappingKey = () => subtle().generateKey(AES, false, USAGES);

export async function wrapWithDeviceKey(privateKey, deviceId, { random = randomBytes } = {}) {
  const key = await newWrappingKey();
  if (!validWrappingKey(key)) refuse('ring-unlock-unavailable');
  const iv = random(12);
  const wrapped = await subtle().wrapKey('pkcs8', privateKey, key, algorithm(iv, deviceId));
  return { v: 1, kind: DEVICE_KEY_KIND, cipher: { name: 'AES-GCM', iv: b64url(iv) }, wrapped: b64url(new Uint8Array(wrapped)), key };
}

export async function openWithDeviceKey(blob, deviceId, { forRewrap = false } = {}) {
  if (!validDeviceWrappedKey(blob)) throw new TypeError('invalid device key envelope');
  return subtle().unwrapKey('pkcs8', fromB64url(blob.wrapped, 64), blob.key,
    algorithm(fromB64url(blob.cipher.iv, 12), deviceId), 'Ed25519', forRewrap, ['sign']);
}

/**
 * True when this runtime can make a non-extractable wrapping key and, with a
 * `backend`, keep it through an IndexedDB structured-clone round trip.
 */
export async function probeDeviceKeys({ backend = null, scope = 'cyberbaser-device-key-probe' } = {}) {
  try {
    if (typeof subtle()?.wrapKey !== 'function' || typeof subtle().unwrapKey !== 'function') return false;
    const key = await newWrappingKey();
    if (!validWrappingKey(key)) return false;
    if (backend === null) return true;
    try {
      await backend.put(scope, { key });
      return validWrappingKey((await backend.get(scope))?.key);
    } finally { await backend.delete(scope).catch(() => {}); }
  } catch { return false; }
}

/** Ring-key provider for the no-PIN method. Same shape as the PIN provider. */
export function createDeviceKeyUnlockProvider({ probe = probeDeviceKeys } = {}) {
  let supported = null;
  let probing = null;
  const ready = () => (probing ??= Promise.resolve().then(probe)
    .then((ok) => { supported = ok === true; return supported; }, () => { supported = false; return false; }));
  const open = async (record, forRewrap) => {
    try { return await openWithDeviceKey(record.wrappedKey, record.device.keyId, { forRewrap }); }
    catch { return refuse('ring-key-storage-invalid'); }
  };
  return Object.freeze({
    method: 'device',
    available: () => supported === true,
    ready,
    lock() { /* nothing is cached in memory */ },
    async seal(privateKey, deviceId) {
      if (!await ready()) refuse('ring-unlock-unavailable');
      return wrapWithDeviceKey(privateKey, deviceId);
    },
    async setup(purpose, createDevice, finish) {
      if (!await ready()) refuse('ring-unlock-unavailable');
      const { privateKey, ...device } = await createDevice();
      const wrappedKey = await wrapWithDeviceKey(privateKey, device.keyId);
      const result = await finish?.({ ...device, privateKey });
      return { device, wrappedKey, result };
    },
    async withKey(record, purpose, setRetry, sign) { return sign(await open(record, false)); },
    /** Extractable only so the caller can rewrap it under another method. */
    openForMove: (record) => open(record, true),
  });
}
