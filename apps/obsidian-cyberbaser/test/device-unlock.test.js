import { expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOwnerRing } from '../../owner-alpha/src/publisher/owner-ring.js';
import { createDeviceKeyUnlockProvider, probeDeviceKeys, wrappedKeyMethod } from '../src/core/device-key.js';
import { createLocalUnlockProvider } from '../src/core/local-unlock.js';
import { createOwnerRingClient } from '../src/core/owner-ring.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { createTapGate } from '../src/core/tap.js';
import { setupFromLink } from '../src/core/setup-link.js';
import { deviceKeyCases } from './harness/device-key-conformance.js';

for (const [name, check] of deviceKeyCases) test(`this-computer unlock: ${name}`, check);

const STAMP = 1_800_000_000_000;
const CODE = `cb1.ticket123.${'1'.repeat(32)}.${Buffer.alloc(32, 3).toString('base64url')}`;
const PIN = '12345678';

// IndexedDB stores a structured clone, never the live object.
function cloningBackend() {
  const map = new Map();
  return { map, get: async (key) => (map.has(key) ? structuredClone(map.get(key)) : null),
    put: async (key, value) => { map.set(key, structuredClone(value)); }, delete: async (key) => { map.delete(key); } };
}

test('probe keeps a non-extractable key through a structured-clone store and cleans up', async () => {
  const backend = cloningBackend();
  expect(await probeDeviceKeys({ backend, scope: 'probe' })).toBe(true);
  expect(backend.map.size).toBe(0);
  const lossy = { get: async () => ({ key: null }), put: async () => {}, delete: async () => {} };
  expect(await probeDeviceKeys({ backend: lossy })).toBe(false);
  const broken = { get: async () => { throw new Error('no db'); }, put: async () => { throw new Error('no db'); }, delete: async () => {} };
  expect(await probeDeviceKeys({ backend: broken })).toBe(false);
});

test('first computer and phone join with no PIN; each switches method without re-pairing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-device-unlock-'));
  const gatekeeper = await createOwnerRing({ directory: path.join(root, 'owners'), checkpointDirectory: path.join(root, 'checkpoint'), now: () => STAMP });
  let pending = null;
  const request = async (name, body) => {
    if (name === 'readOwnerRing') return gatekeeper.ringView(body);
    if (name === 'readOwnerRingPage') return gatekeeper.ringPage(body);
    if (name === 'claimOwnerRing') return gatekeeper.ringClaim(body);
    if (name === 'updateOwnerRing') return gatekeeper.ringUpdate(body.entry);
    if (name === 'openRingJoin') return { code: CODE, expiresAt: STAMP + 300_000 };
    if (name === 'submitRingJoin') { pending = body; return { ok: true }; }
    if (name === 'readRingJoin') return { request: pending };
    throw new Error('unexpected command');
  };
  const prompts = [];
  let answer = PIN;
  const asDevice = () => {
    const backend = cloningBackend();
    const unlockProvider = createLocalUnlockProvider({
      pin: createPinUnlockProvider({ prompt: async (r) => { prompts.push(r.kind); return answer; }, calibrate: () => MIN_PIN_ITERATIONS }),
      device: createDeviceKeyUnlockProvider({ probe: () => probeDeviceKeys({ backend, scope: 'probe' }) }) });
    const ring = createOwnerRingClient({ backend, scope: 'device', request, now: () => STAMP, pinIterations: () => MIN_PIN_ITERATIONS,
      tapGate: createTapGate((event) => event.fixture === true), unlockProvider });
    return { ring, backend };
  };
  const tap = () => ({ fixture: true });
  const desktop = asDevice(), phone = asDevice();
  const ticket = await desktop.ring.prepareClaim({ ...await gatekeeper.openClaim(), pin: null }, tap(), async () => {});
  await desktop.ring.bootstrapWithClaim(ticket, () => true);
  expect(await desktop.ring.identity()).toMatchObject({ joined: true, unlock: 'device' });
  const stored = desktop.backend.map.get('device');
  expect(Object.hasOwn(stored.device, 'privateKey')).toBe(false);
  expect(stored.wrappedKey.key.extractable).toBe(false);

  const invite = await desktop.ring.openPhoneInvite('Test site');
  const link = setupFromLink(Object.fromEntries(new URL(invite.link).searchParams), true);
  await phone.ring.beginGuidedJoin({ ...link, pin: null }, tap(), async () => {});
  await phone.ring.submitPhoneJoin(link);
  await desktop.ring.addPhone(invite, tap());
  expect((await phone.ring.refresh()).active).toBe(true);
  expect(await phone.ring.identity()).toMatchObject({ unlock: 'device' });
  expect(prompts).toEqual([]); // the default path never asked for a PIN

  // Switch this computer to a PIN, use it, then go back. Same key, same ring.
  const keyId = (await desktop.ring.identity()).keyId;
  await expect(desktop.ring.changeUnlock('pin', {})).rejects.toMatchObject({ reason: 'tap-required' });
  await desktop.ring.changeUnlock('pin', tap());
  expect(await desktop.ring.identity()).toMatchObject({ keyId, unlock: 'pin' });
  expect(prompts).toEqual(['setup']);
  expect(JSON.stringify(desktop.backend.map.get('device'))).not.toContain(PIN);
  await desktop.ring.changeUnlock('device', tap());
  expect(await desktop.ring.identity()).toMatchObject({ keyId, unlock: 'device' });
  await expect(desktop.ring.changeUnlock('device', tap())).rejects.toMatchObject({ reason: 'ring-unlock-method-unavailable' });
  const { state } = await desktop.ring.refresh();
  expect(state.devices).toHaveLength(2);

  // Unknown envelope kinds fail closed at load, never falling back.
  desktop.backend.map.set('device', { ...desktop.backend.map.get('device'), wrappedKey: { ...stored.wrappedKey, kind: 'other' } });
  await expect(desktop.ring.identity()).rejects.toMatchObject({ reason: 'ring-key-storage-invalid' });
  expect(wrappedKeyMethod(null)).toBeNull();
});

test('a ring client without a no-prompt provider refuses a PIN-less setup', async () => {
  const ring = createOwnerRingClient({ backend: cloningBackend(), scope: 's', request: async () => { throw new Error('none'); },
    tapGate: createTapGate(() => true), unlockProvider: createPinUnlockProvider({ prompt: async () => PIN }) });
  await expect(ring.prepareClaim({ publisher: 'a'.repeat(64), claim: 'b'.repeat(64), pin: null }, {}, async () => {}))
    .rejects.toMatchObject({ reason: 'ring-unlock-unavailable' });
});
