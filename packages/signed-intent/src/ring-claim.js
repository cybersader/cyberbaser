// First-device proof wire, shared by the installed client and the gatekeeper.
import { canonicalJson } from './intent.js';
import { hex, sha256 } from './webcrypto.js';

export const isRingClaimHex = (text) => typeof text === 'string' && /^[0-9a-f]{64}$/u.test(text);
export const ringClaimText = (publisher, genesis) => canonicalJson(['cyberbaser.ring-claim.v1', publisher, genesis]);

export async function ringClaimMac(claim, publisher, genesis) {
  if (![claim, publisher, genesis].every(isRingClaimHex)) throw new TypeError('invalid ring claim');
  const raw = Uint8Array.from(claim.match(/../gu), (byte) => Number.parseInt(byte, 16));
  const digest = await sha256(raw);
  raw.fill(0);
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ringClaimText(publisher, genesis)))));
  } finally { digest.fill(0); }
}
