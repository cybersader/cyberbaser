// Browser-compatible helpers for the frozen signed-intent wire format.
import { intentBytes } from './intent.js';
import { enrollConfirmText, enrollProofText, statementText } from './signing-wire.js';

export { ED25519_APPROVAL_DOMAIN } from './signing-wire.js';

const encoder = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export function b64url(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function fromB64url(text, length) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/u.test(text)) return null;
  if (length !== undefined && text.length !== Math.ceil(length * 8 / 6)) return null;
  const padded = text.replaceAll('-', '+').replaceAll('_', '/');
  let binary;
  try { binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4)); } catch { return null; }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return (length === undefined || bytes.length === length) && b64url(bytes) === text ? bytes : null;
}

export const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
export const sha256 = async (bytes) => new Uint8Array(await subtle().digest('SHA-256', bytes));
export const intentDigest = async (intent) => sha256(intentBytes(intent));

/** Verify a publisher statement against an independently pinned publisher key. */
export async function verifyPublisherStatement(body, signature, publisher) {
  if (typeof publisher !== 'string' || !/^[0-9a-f]{64}$/u.test(publisher)) return false;
  const sig = fromB64url(signature, 64);
  if (sig === null) return false;
  try {
    const key = await subtle().importKey('raw', Uint8Array.from(publisher.match(/../gu), (byte) => parseInt(byte, 16)), 'Ed25519', false, ['verify']);
    return await subtle().verify('Ed25519', key, sig, encoder.encode(statementText(body)));
  } catch { return false; }
}

async function hmac(secret, text) {
  const key = await subtle().importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await subtle().sign('HMAC', key, encoder.encode(text))));
}

export const enrollProof = (secret, publisher, key) => hmac(secret, enrollProofText(publisher, key));
export const enrollConfirm = (secret, publisher, digestHex) => hmac(secret, enrollConfirmText(publisher, digestHex));
