// Writes admin-vectors.json: fixed admin intents, their exact signed bytes,
// digests and deterministic Ed25519 signatures, which the plugin, the node and
// the gatekeeper must all reproduce. Run when the format changes:
//   bun test/make-admin-vectors.js
import { sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { adminIntentBytes, adminIntentDigest } from '../src/admin-intent.js';
import { b64url, ed25519FromSeed } from '../src/index.js';
import { ringKeyId } from '../src/ring.js';

const ADMIN = 'a'.repeat(64);
const device = ed25519FromSeed(Buffer.alloc(32, 9));
const key = { type: 'ed25519', publicKey: b64url(device.publicKey) };
const keyId = await ringKeyId(key);
// A fixed, valid P-256 point (the generator G), standing in for a one-use seal key.
const SEAL_TO = b64url(Buffer.from('04'
  + '6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'
  + '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5', 'hex'));
const envelope = { v: 1, admin: ADMIN, keyId, nonce: b64url(Buffer.alloc(32, 2)), issuedAt: 1_800_000_000_000, expiresAt: 1_800_000_120_000 };
const intents = {
  'site-add': { ...envelope, kind: 'site-add', subject: { label: 'Cyberchief', repository: 'example/cyberchief', owner: 'Dad' } },
  'site-pause': { ...envelope, kind: 'site-pause', subject: { site: 'cyberchief' } },
  'site-resume': { ...envelope, kind: 'site-resume', subject: { site: 'cyberchief' } },
  'owner-invite': { ...envelope, kind: 'owner-invite', subject: { site: 'cyberchief', sealTo: SEAL_TO } },
  'owner-invite-revoke': { ...envelope, kind: 'owner-invite-revoke', subject: { site: 'cyberchief' } },
};
const vectors = {
  note: 'Conformance vectors for @cyberbaser/signed-intent admin intents, format v1. Deterministic: Ed25519 signatures over the exact bytes.',
  admin: ADMIN,
  device: { keyId, ...key },
  intents: {},
  invalid: [
    { name: 'unknown member', intent: { ...intents['site-pause'], note: 'x' } },
    { name: 'publish kind', intent: { ...intents['site-pause'], kind: 'publish' } },
    { name: 'lifetime over 5 minutes', intent: { ...intents['site-pause'], expiresAt: envelope.issuedAt + 5 * 60_000 + 1 } },
    { name: 'bad slug', intent: { ...intents['site-pause'], subject: { site: '../site-1' } } },
    { name: 'seal key not a point', intent: { ...intents['owner-invite'], subject: { site: 'cyberchief', sealTo: b64url(Buffer.alloc(65, 1)) } } },
    { name: 'label with markup', intent: { ...intents['site-add'], subject: { label: '<b>x</b>', repository: 'a/b', owner: null } } },
  ],
};
for (const [name, intent] of Object.entries(intents)) {
  const bytes = adminIntentBytes(intent);
  vectors.intents[name] = { intent, bytesUtf8: Buffer.from(bytes).toString('utf8'), digestHex: await adminIntentDigest(intent),
    signature: b64url(sign(null, bytes, device.privateKey)) };
}
writeFileSync(new URL('./admin-vectors.json', import.meta.url), `${JSON.stringify(vectors, null, 2)}\n`);
