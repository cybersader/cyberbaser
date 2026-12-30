// Versioned, device-bound envelope for an Ed25519 private key. All key
// derivation, wrapping and unwrapping stays in WebCrypto (no raw key bytes in JS).
import { b64url, fromB64url } from '../../../../packages/signed-intent/src/webcrypto.js';
import { utf8 } from './wire.js';

export const MIN_PIN_ITERATIONS = 600_000;
const MAX_PIN_ITERATIONS = 2_400_000;
const TARGET_MS = 350;
const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
const subtle = () => globalThis.crypto.subtle;

export function validNewPin(secret) {
  if (typeof secret !== 'string' || secret.length > 256) return false;
  return /^[0-9]+$/u.test(secret) ? secret.length >= 8 : secret.trim().length > 0 && [...secret].length >= 12;
}

const validIterations = (n) => Number.isSafeInteger(n) && n >= MIN_PIN_ITERATIONS && n <= MAX_PIN_ITERATIONS;

/** The PIN envelope (`v: 1`, no `kind`). Records stored before the device-key method keep this exact shape. */
export function validPinWrappedKey(blob) {
  return blob?.v === 1 && !Object.hasOwn(blob, 'kind') && blob.kdf?.name === 'PBKDF2' && blob.kdf.hash === 'SHA-256'
    && validIterations(blob.kdf.iterations) && fromB64url(blob.kdf.salt, 16) !== null
    && blob.cipher?.name === 'AES-GCM' && fromB64url(blob.cipher.iv, 12) !== null
    // RFC 8410 Ed25519 PKCS#8 (48 bytes) plus the 128-bit GCM tag.
    && fromB64url(blob.wrapped, 64) !== null;
}

async function derive(secret, salt, iterations, usages) {
  const bytes = utf8(secret);
  try {
    const material = await subtle().importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    return await subtle().deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material,
      { name: 'AES-GCM', length: 256 }, false, usages);
  } finally { bytes.fill(0); }
}

/** Measure the floor once at setup/rewrap; clamp the rounded estimate to a bounded work factor. */
export async function calibratePinIterations() {
  const salt = randomBytes(16);
  const start = performance.now();
  await derive('cyberbaser-pin-calibration', salt, MIN_PIN_ITERATIONS, ['wrapKey']);
  const elapsed = Math.max(performance.now() - start, 1);
  const estimated = Math.ceil(MIN_PIN_ITERATIONS * TARGET_MS / elapsed / 50_000) * 50_000;
  return Math.min(MAX_PIN_ITERATIONS, Math.max(MIN_PIN_ITERATIONS, estimated));
}

const algorithm = (iv, deviceId) => ({ name: 'AES-GCM', iv, tagLength: 128,
  additionalData: utf8(`cyberbaser.ring-device-key.v1\n${deviceId}`) });

export async function wrapDeviceKey(privateKey, deviceId, secret, { iterations, random = randomBytes }) {
  if (!validIterations(iterations)) throw new TypeError('invalid PIN work factor');
  const salt = random(16);
  const iv = random(12);
  const wrapper = await derive(secret, salt, iterations, ['wrapKey']);
  const wrapped = await subtle().wrapKey('pkcs8', privateKey, wrapper, algorithm(iv, deviceId));
  return { v: 1, kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: b64url(salt) },
    cipher: { name: 'AES-GCM', iv: b64url(iv) }, wrapped: b64url(new Uint8Array(wrapped)) };
}

export async function openDeviceKey(blob, deviceId, secret, { forRewrap = false } = {}) {
  if (!validPinWrappedKey(blob)) throw new TypeError('invalid device key envelope');
  const wrapper = await derive(secret, fromB64url(blob.kdf.salt, 16), blob.kdf.iterations, ['unwrapKey']);
  return subtle().unwrapKey('pkcs8', fromB64url(blob.wrapped, 64), wrapper,
    algorithm(fromB64url(blob.cipher.iv, 12), deviceId), 'Ed25519', forRewrap, ['sign']);
}
