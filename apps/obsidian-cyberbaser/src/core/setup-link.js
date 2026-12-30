import { fromB64url, hex } from '../../../../packages/signed-intent/src/webcrypto.js';
import { parsePairingCode } from './pairing-code.js';
import { utf8 } from './wire.js';

export const ENROLL_ACTION = 'cyberbaser-enroll';
export function enrollmentRef(input) {
  if (typeof input === 'string') {
    const match = /^(?:obsidian:\/\/cyberbaser-enroll\?ref=|#cyberbaser-enroll=)?([\w-]{22})$/u.exec(input);
    return match && fromB64url(match[1], 16) ? match[1] : null;
  }
  if (!input || !Object.hasOwn(input, 'ref') || Object.keys(input).some((key) => !['action', 'ref'].includes(key))
    || ('action' in input && input.action !== ENROLL_ACTION)) return null;
  return fromB64url(input.ref, 16) ? input.ref : null;
}

export const SETUP_ACTION = 'cyberbaser-setup';
export const JOIN_ACTION = 'cyberbaser-join';
export const ADD_PHONE_ACTION = 'cyberbaser-add-phone';
export const ADD_RING_ACTION = 'cyberbaser-ring-add';
const HASH = /^[0-9a-f]{64}$/u;
const hash = (input) => typeof input === 'string' && HASH.test(input);

export function setupFromLink(params, phone = false) {
  const parsed = parsePairingCode(params?.p);
  if (!parsed || !hash(params?.g) || (phone ? !hash(params.r) || !hash(params.j) || params.k !== undefined
    : params.k !== undefined && !hash(params.k))) return null;
  parsed.secret.fill(0);
  const siteName = typeof params.n === 'string' && /^[^\p{Cc}\p{Cf}]{1,80}$/u.test(params.n) ? params.n : 'your Cyberbaser site';
  return { code: params.p, publisher: params.g, siteName, claim: params.k ?? null, phone,
    ...(phone ? { fingerprint: params.r, secret: params.j, enrollmentId: parsed.enrollmentId } : {}) };
}

export function phoneLink({ code, publisher, fingerprint, secret, siteName }) {
  return `obsidian://${JOIN_ACTION}?${new URLSearchParams({ p: code, r: fingerprint, g: publisher, j: secret,
    ...(siteName === undefined ? {} : { n: siteName }) })}`;
}

const subtle = () => globalThis.crypto.subtle;
const importKey = (secret, operation) => subtle().importKey('raw', Uint8Array.from(secret.match(/../gu), (byte) => Number.parseInt(byte, 16)),
  { name: 'HMAC', hash: 'SHA-256' }, false, [operation]);
const joinBytes = (fingerprint, publisher, publicKey) => utf8(JSON.stringify(['cyberbaser.ring-join.v1', fingerprint, publisher, publicKey]));
const valid = ({ secret, fingerprint, publisher, publicKey }) => [secret, fingerprint, publisher].every(hash) && fromB64url(publicKey, 32) !== null;

export async function joinMac(input) {
  if (!valid(input)) throw new TypeError('invalid ring join');
  const { secret, fingerprint, publisher, publicKey } = input;
  return hex(new Uint8Array(await subtle().sign('HMAC', await importKey(secret, 'sign'), joinBytes(fingerprint, publisher, publicKey))));
}

export async function verifyJoinMac(input) {
  if (!valid(input) || !hash(input.mac)) return false;
  const { secret, mac, fingerprint, publisher, publicKey } = input;
  return subtle().verify('HMAC', await importKey(secret, 'verify'), Uint8Array.from(mac.match(/../gu), (byte) => Number.parseInt(byte, 16)),
    joinBytes(fingerprint, publisher, publicKey));
}
