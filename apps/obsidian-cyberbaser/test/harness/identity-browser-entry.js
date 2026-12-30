// Browser-only conformance fixture, bundled like plugin code (no Obsidian UI needed).
import { ringCases } from '../../../../packages/signed-intent/test/ring-conformance.js';
import vectors from '../../../../packages/signed-intent/test/vectors.json' with { type: 'json' };
import * as signing from '../../src/core/signing.js';
import { indexedDbBackend } from '../../src/core/device-store.js';
import { pinCases, pinVector } from './pin-conformance.js';
import { deviceKeyCases } from './device-key-conformance.js';
import { createDeviceKeyUnlockProvider, probeDeviceKeys, validDeviceWrappedKey } from '../../src/core/device-key.js';
import { createRingDevice } from '../../src/core/ring-bootstrap.js';
import adminVectors from '../../../../packages/signed-intent/test/admin-vectors.json' with { type: 'json' };
import { admitAdminIntent, adminIntentDigest, createSealKey, openSealed, sealFor, signAdminIntent } from '../../../../packages/signed-intent/src/admin-intent.js';

const unhex = (value) => Uint8Array.from(value.match(/../gu), (byte) => parseInt(byte, 16));
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const expect = (actual, expected) => { if (actual !== expected) throw new Error(`expected ${expected}, got ${actual}`); };
const pluginCases = [
  ...Object.values(vectors.intents).map(({ intent, digestHex }) => [`plugin intent: ${intent.kind}`, async () => {
    expect(hex(await signing.intentDigest(intent)), digestHex);
  }]),
  ['plugin enrollment proof and confirmation', async () => {
    const { secretHex, key, proof, confirm } = vectors.enrollment;
    expect(await signing.enrollProof(unhex(secretHex), vectors.publisher, key), proof);
    expect(await signing.enrollConfirm(unhex(secretHex), vectors.publisher, vectors.intents.enroll.digestHex), confirm);
  }],
  ['plugin publish signature', async () => {
    // RFC 8410 PKCS#8 for the synthetic seed used by the published vector.
    const privateKey = await crypto.subtle.importKey('pkcs8', unhex('302e020100300506032b657004220420' + '07'.repeat(32)),
      'Ed25519', false, ['sign']);
    const fixture = vectors.approvals.find(({ name }) => name === 'ed25519 valid');
    const approval = await signing.approvalFor(privateKey, unhex(fixture.digest));
    expect(approval.type, fixture.approval.type);
    expect(approval.signature, fixture.approval.signature);
  }],
  // Manage server in a browser workspace: the same admin bytes and signatures,
  // and a sealed claim that opens only here.
  ...Object.entries(adminVectors.intents).map(([kind, vector]) => [`admin intent: ${kind}`, async () => {
    expect(await adminIntentDigest(vector.intent), vector.digestHex);
    const privateKey = await crypto.subtle.importKey('pkcs8', unhex('302e020100300506032b657004220420' + '09'.repeat(32)), 'Ed25519', false, ['sign']);
    expect(await signAdminIntent(privateKey, vector.intent), vector.signature);
    const ring = { devices: [adminVectors.device], policy: { ringChangeStrength: 'device', sites: [adminVectors.admin] } };
    const admitted = await admitAdminIntent({ intent: vector.intent, signature: vector.signature, ring, admin: adminVectors.admin,
      now: vector.intent.issuedAt, consume: () => true });
    expect(admitted.ok, true);
  }]),
  ['admin sealed claim', async () => {
    const { privateKey, sealTo } = await createSealKey();
    const sealed = await sealFor(sealTo, new TextEncoder().encode('c'.repeat(64)), 'digest');
    expect(new TextDecoder().decode(await openSealed(privateKey, sealed, 'digest')), 'c'.repeat(64));
  }],
];

export async function run() {
  for (const [name, check] of [...ringCases, ...pluginCases, ...pinCases, ...deviceKeyCases]) {
    try { await check(); } catch (error) { throw new Error(`${name}: ${error.message}`, { cause: error }); }
  }
  const vector = await pinVector();
  const backend = indexedDbBackend(indexedDB, { database: 'cyberbaser-pin-fixture', store: 'keys' });
  await backend.put('test-device', JSON.parse(vector));
  expect(JSON.stringify(await backend.get('test-device')), vector);
  // "This computer" method: the non-extractable wrapping key survives a real IndexedDB round trip and still opens.
  const ringStore = indexedDbBackend(indexedDB, { database: 'cyberbaser-device-key-fixture', store: 'identity' });
  expect(await probeDeviceKeys({ backend: ringStore }), true);
  const provider = createDeviceKeyUnlockProvider({ probe: () => probeDeviceKeys({ backend: ringStore }) });
  const { device, wrappedKey } = await provider.setup('fixture', () => createRingDevice({ forWrapping: true }));
  await ringStore.put('ring', { device, wrappedKey, pinRetry: null });
  const reread = await ringStore.get('ring');
  expect(validDeviceWrappedKey(reread.wrappedKey) && reread.wrappedKey.key.extractable === false, true);
  const signature = await provider.withKey(reread, 'fixture', null, (key) => signing.approvalFor(key, new Uint8Array(32)));
  expect(typeof signature.signature, 'string');
  return { ring: ringCases.length, plugin: pluginCases.length, pin: pinCases.length, device: deviceKeyCases.length + 1, vector };
}
