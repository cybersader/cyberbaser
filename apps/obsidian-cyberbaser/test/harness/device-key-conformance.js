// "This computer" unlock (no PIN). Runs under Bun and in real Chromium.
import { createDeviceKeyUnlockProvider, openWithDeviceKey, probeDeviceKeys, validDeviceWrappedKey,
  validWrappingKey, wrappedKeyMethod } from '../../src/core/device-key.js';
import { createLocalUnlockProvider } from '../../src/core/local-unlock.js';
import { MIN_PIN_ITERATIONS, openDeviceKey } from '../../src/core/pin-key.js';
import { createPinUnlockProvider } from '../../src/core/pin-unlock.js';
import { createRingDevice } from '../../src/core/ring-bootstrap.js';
import { approvalFor } from '../../src/core/signing.js';
import { createTapGate } from '../../src/core/tap.js';

const pin = '01234567';
const next = 'test pässphrase only';
const check = (ok, message) => { if (!ok) throw new Error(message); };
const matches = (actual, expected) => check(actual === expected, `expected ${expected}, got ${actual}`);
async function rejected(operation, reason) {
  try { await operation(); } catch (error) { matches(error.reason ?? error.name, reason); return; }
  throw new Error(`expected rejection: ${reason}`);
}

// Structured clone is what IndexedDB stores; a JSON copy loses the CryptoKey.
const stored = (value) => structuredClone(value);

export function deviceFixture({ backend = null, deviceSupported = true } = {}) {
  const prompts = [];
  let answer = pin;
  let record;
  const pinProvider = createPinUnlockProvider({ prompt: async (request) => { prompts.push(request); return answer; },
    calibrate: () => MIN_PIN_ITERATIONS });
  const device = createDeviceKeyUnlockProvider({ probe: deviceSupported ? () => probeDeviceKeys({ backend }) : async () => false });
  const provider = createLocalUnlockProvider({ pin: pinProvider, device });
  const gate = createTapGate((tap) => tap.finger);
  const tap = () => ({ finger: true });
  const setRetry = async (pinRetry) => { record = { ...record, pinRetry }; };
  const setup = async () => {
    const { device: created, wrappedKey } = await gate.authorize(tap(), provider).setup('fixture setup',
      () => createRingDevice({ forWrapping: true }));
    record = stored({ device: created, wrappedKey, pinRetry: null });
  };
  const sign = (act = tap()) => gate.authorize(act, provider).withKey(record, 'fixture approval', setRetry,
    (key) => approvalFor(key, new Uint8Array(32)));
  const switchTo = async (target) => {
    const wrappedKey = await gate.authorize(tap(), provider).switchMethod(record, target, setRetry);
    record = stored({ ...record, wrappedKey, pinRetry: null });
  };
  return { provider, device, gate, tap, setup, sign, switchTo, prompts, record: () => record,
    setRecord: (value) => { record = value; }, answer: (value) => { answer = value; } };
}

export const deviceKeyCases = [
  ['default method is this computer and setup asks nothing', async () => {
    const f = deviceFixture();
    matches(await f.provider.defaultMethod(), 'device');
    await f.setup();
    matches(wrappedKeyMethod(f.record().wrappedKey), 'device');
    matches(f.prompts.length, 0);
  }],
  ['stored record round trips, keeps no raw key and the wrapping key is non-extractable', async () => {
    const f = deviceFixture();
    await f.setup();
    const { device, wrappedKey } = f.record();
    check(!Object.hasOwn(device, 'privateKey'), 'storage contains a private key');
    check(validDeviceWrappedKey(wrappedKey), 'envelope did not survive structured clone');
    check(validWrappingKey(wrappedKey.key), 'wrapping key shape');
    matches(wrappedKey.key.extractable, false);
    await rejected(() => crypto.subtle.exportKey('raw', wrappedKey.key), 'InvalidAccessError');
    const opened = await openWithDeviceKey(wrappedKey, device.keyId);
    matches(opened.extractable, false);
    await rejected(() => openWithDeviceKey(wrappedKey, 'swapped-device'), 'OperationError');
    // A JSON copy (for example a synced file) cannot open: the key is not data.
    matches(wrappedKeyMethod(JSON.parse(JSON.stringify(wrappedKey))), null);
  }],
  ['signs on each tap with no PIN prompt; a tap is still required once each', async () => {
    const f = deviceFixture();
    await f.setup();
    const tap = f.tap();
    const first = await f.sign(tap);
    await rejected(() => f.sign(tap), 'tap-required');
    matches((await f.sign()).signature, first.signature);
    matches(f.prompts.length, 0);
  }],
  ['switch this computer to PIN and back keeps the same signing key', async () => {
    const f = deviceFixture();
    await f.setup();
    const keyId = f.record().device.keyId;
    const signature = (await f.sign()).signature;
    f.answer(next);
    await f.switchTo('pin');
    matches(wrappedKeyMethod(f.record().wrappedKey), 'pin');
    matches(f.prompts.map(({ kind }) => kind).join(','), 'setup');
    await openDeviceKey(f.record().wrappedKey, keyId, next);
    matches((await f.sign()).signature, signature);
    matches(f.prompts.length, 2);
    f.answer('wrong pin entirely');
    await rejected(() => f.switchTo('device'), 'ring-pin-wrong');
    matches(wrappedKeyMethod(f.record().wrappedKey), 'pin');
    f.setRecord({ ...f.record(), pinRetry: null });
    f.answer(next);
    await f.switchTo('device');
    matches(wrappedKeyMethod(f.record().wrappedKey), 'device');
    matches(f.record().device.keyId, keyId);
    const before = f.prompts.length;
    matches((await f.sign()).signature, signature);
    matches(f.prompts.length, before);
  }],
  ['cancelling the new PIN leaves this computer method in place', async () => {
    const f = deviceFixture();
    await f.setup();
    const wrapped = f.record().wrappedKey.wrapped;
    f.answer(null);
    await rejected(() => f.switchTo('pin'), 'ring-unlock-not-confirmed');
    f.answer('1234');
    await rejected(() => f.switchTo('pin'), 'ring-pin-invalid');
    matches(f.record().wrappedKey.wrapped, wrapped);
  }],
  ['existing PIN records still unlock with their PIN', async () => {
    const f = deviceFixture();
    const pinOnly = createPinUnlockProvider({ prompt: async () => pin, calibrate: () => MIN_PIN_ITERATIONS });
    const { device, wrappedKey } = await pinOnly.setup('older device', () => createRingDevice({ forWrapping: true }));
    f.setRecord(JSON.parse(JSON.stringify({ device, wrappedKey, pinRetry: null })));
    matches(wrappedKeyMethod(f.record().wrappedKey), 'pin');
    await f.sign();
    matches(f.prompts.map(({ kind }) => kind).join(','), 'unlock');
  }],
  ['corrupted and unknown envelopes refuse without a prompt', async () => {
    const f = deviceFixture();
    await f.setup();
    const good = f.record();
    const bad = [
      { ...good.wrappedKey, kind: 'something-else' },
      { ...good.wrappedKey, v: 2 },
      { ...good.wrappedKey, extra: true },
      { ...good.wrappedKey, key: null },
      { ...good.wrappedKey, wrapped: 'AAAA' },
      { ...good.wrappedKey, cipher: { name: 'AES-GCM', iv: 'short' } },
      { v: 1, kind: 'pin', kdf: {}, cipher: {}, wrapped: '' },
      null,
    ];
    const exportable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['wrapKey', 'unwrapKey']);
    bad.push({ ...good.wrappedKey, key: exportable });
    for (const wrappedKey of bad) {
      matches(wrappedKeyMethod(wrappedKey), null);
      f.setRecord({ ...good, wrappedKey });
      await rejected(() => f.sign(), 'ring-key-storage-invalid');
      await rejected(() => f.switchTo('pin'), 'ring-key-storage-invalid');
    }
    // Wrong wrapping key of the right shape: valid envelope, but it cannot open.
    const other = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']);
    f.setRecord({ ...good, wrappedKey: { ...good.wrappedKey, key: other } });
    await rejected(() => f.sign(), 'ring-key-storage-invalid');
    matches(f.prompts.length, 0);
  }],
  ['without non-extractable key storage, new devices fall back to PIN', async () => {
    const f = deviceFixture({ deviceSupported: false });
    matches(await f.provider.defaultMethod(), 'pin');
    await f.setup();
    matches(wrappedKeyMethod(f.record().wrappedKey), 'pin');
    matches(f.prompts.map(({ kind }) => kind).join(','), 'setup');
    await rejected(() => f.switchTo('device'), 'ring-unlock-method-unavailable');
    await rejected(() => f.provider.sealWithoutPrompt({}, 'x'), 'ring-unlock-unavailable');
  }],
];
