import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  ADMIN_DOMAIN, admitAdminIntent, adminIntentBytes, adminIntentDigest, createSealKey, openSealed, sealFor, signAdminIntent,
  validateAdminIntent,
} from '../src/admin-intent.js';
import { admitApproval, ed25519Provider, intentDigest, validateIntent } from '../src/index.js';
import { DEFAULT_RING_POLICY, ringKeyId } from '../src/ring.js';
import { b64url } from '../src/webcrypto.js';

const vectors = JSON.parse(readFileSync(new URL('./admin-vectors.json', import.meta.url), 'utf8'));
const NOW = 1_800_000_010_000;
const ring = (devices, overrides = {}) => ({ devices, policy: { ...DEFAULT_RING_POLICY, sites: [vectors.admin], ...overrides } });
const once = () => { const used = new Set(); return (nonce) => (used.has(nonce) ? false : (used.add(nonce), true)); };

test('the vectors reproduce byte for byte and admit against a ring that holds the key', async () => {
  for (const [kind, vector] of Object.entries(vectors.intents)) {
    expect(vector.intent.kind).toBe(kind);
    const bytes = adminIntentBytes(vector.intent);
    expect(new TextDecoder().decode(bytes)).toBe(vector.bytesUtf8);
    expect(vector.bytesUtf8.startsWith(`${ADMIN_DOMAIN}\n`)).toBe(true);
    expect(await adminIntentDigest(vector.intent)).toBe(vector.digestHex);
    const result = await admitAdminIntent({ intent: vector.intent, signature: vector.signature, ring: ring([vectors.device]),
      admin: vectors.admin, now: NOW, consume: once() });
    expect(result).toMatchObject({ ok: true, digest: vector.digestHex, keyId: vectors.device.keyId });
  }
  for (const { name, intent } of vectors.invalid) expect(() => validateAdminIntent(intent), name).toThrow();
});

test('admission refuses the wrong admin, a stranger key, a bad signature, a stale request and a replay', async () => {
  const { intent, signature } = vectors.intents['site-pause'];
  const admit = (overrides) => admitAdminIntent({ intent, signature, ring: ring([vectors.device]), admin: vectors.admin, now: NOW,
    consume: once(), ...overrides });
  expect(await admit({ admin: 'b'.repeat(64) })).toEqual({ ok: false, code: 'wrong-admin' });
  // A device of another site's ring (site B) is not in site 1's ring.
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const other = { type: 'ed25519', publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))) };
  const stranger = { ...intent, keyId: await ringKeyId(other) };
  expect(await admit({ intent: stranger, signature: await signAdminIntent(pair.privateKey, stranger) })).toEqual({ ok: false, code: 'unknown-key' });
  expect(await admit({ ring: ring([vectors.device], { sites: ['b'.repeat(64)] }) })).toEqual({ ok: false, code: 'ring-site-not-covered' });
  expect(await admit({ ring: ring([vectors.device], { ringChangeStrength: 'proven-unlock' }) })).toEqual({ ok: false, code: 'insufficient-strength' });
  expect(await admit({ signature: vectors.intents['site-resume'].signature })).toEqual({ ok: false, code: 'bad-signature' });
  expect(await admit({ now: intent.expiresAt })).toEqual({ ok: false, code: 'expired' });
  expect(await admit({ now: intent.issuedAt - 61_000 })).toEqual({ ok: false, code: 'not-yet-valid' });
  // During a pending recovery, only a caller holding the trusted observation may admit.
  const recovering = { ...ring([vectors.device]), pendingRecovery: { start: 'e'.repeat(64), observedAt: 1, notBefore: 2 } };
  expect(await admit({ ring: recovering })).toEqual({ ok: false, code: 'recovery-unobserved' });
  expect((await admit({ ring: recovering, recoveryObserved: true })).ok).toBe(true);
  const consume = once();
  expect((await admit({ consume })).ok).toBe(true);
  expect(await admit({ consume })).toEqual({ ok: false, code: 'nonce-unknown-or-used' });
  // A bad signature never burns the nonce.
  const fresh = once();
  expect((await admit({ signature: vectors.intents['site-resume'].signature, consume: fresh })).code).toBe('bad-signature');
  expect((await admit({ consume: fresh })).ok).toBe(true);
});

test('an admin intent is never a publish intent, and its signature never a publish approval', async () => {
  const { intent, signature } = vectors.intents['site-add'];
  expect(() => validateIntent(intent)).toThrow();
  const roster = new Map([[vectors.device.keyId, { type: 'ed25519', publicKey: vectors.device.publicKey, may: ['publish'] }]]);
  const asPublish = admitApproval({ intent, approval: { type: 'ed25519', signature }, roster, publisherId: vectors.admin,
    nonces: { consume: () => true }, now: NOW });
  expect(asPublish).toEqual({ ok: false, code: 'intent-invalid' });
  // Domain separation: an approval message for any digest differs from admin bytes.
  const publishVector = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url), 'utf8')).intents.publish.intent;
  const approvalBytes = ed25519Provider.message(intentDigest(publishVector));
  expect(Buffer.from(approvalBytes).toString('utf8').startsWith(ADMIN_DOMAIN)).toBe(false);
});

test('a sealed secret opens only with the requesting device key and the same context', async () => {
  const { privateKey, sealTo } = await createSealKey();
  const secret = new TextEncoder().encode('f'.repeat(64));
  const sealed = await sealFor(sealTo, secret, 'context-1');
  expect(new TextDecoder().decode(await openSealed(privateKey, sealed, 'context-1'))).toBe('f'.repeat(64));
  await expect(openSealed(privateKey, sealed, 'context-2')).rejects.toThrow();
  const other = await createSealKey();
  await expect(openSealed(other.privateKey, sealed, 'context-1')).rejects.toThrow();
  await expect(openSealed(privateKey, { ...sealed, extra: 1 }, 'context-1')).rejects.toThrow();
});
