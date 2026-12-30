import { MIN_PIN_ITERATIONS, openDeviceKey, wrapDeviceKey } from '../../src/core/pin-key.js';
import { createPinUnlockProvider } from '../../src/core/pin-unlock.js';
import { createRingDevice } from '../../src/core/ring-bootstrap.js';
import { approvalFor } from '../../src/core/signing.js';
import { createTapGate } from '../../src/core/tap.js';
import { desktopLocalUnlock } from '../../src/touch-id-unlock.js';

const pin = '01234567';
const next = 'test pässphrase only';
const check = (ok, message) => { if (!ok) throw new Error(message); };
const matches = (actual, expected) => check(actual === expected, `expected ${expected}, got ${actual}`);
async function rejected(operation, reason, delay = 0) {
  try { await operation(); } catch (error) {
    matches(error.reason ?? error.name, reason);
    if (delay) matches(error.retryMs, delay);
    return;
  }
  throw new Error(`expected rejection: ${reason}`);
}

const pkcs8 = Uint8Array.from('302e020100300506032b657004220420'.concat('07'.repeat(32)).match(/../gu), (byte) => parseInt(byte, 16));
export async function pinVector() {
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  // Fixed inputs only in the cross-runtime fixture. Production uses fresh random bytes.
  const wrapped = await wrapDeviceKey(privateKey, 'synthetic-device', next, {
    iterations: MIN_PIN_ITERATIONS, random: (n) => Uint8Array.from({ length: n }, (_, i) => i + n),
  });
  const key = await openDeviceKey(JSON.parse(JSON.stringify(wrapped)), 'synthetic-device', next);
  matches(key.extractable, false);
  return JSON.stringify({ wrapped, approval: await approvalFor(key, new Uint8Array(32)) });
}

const make = ({ biometric = null, windowMs = () => 0 } = {}) => {
  const prompts = [];
  let record;
  let clock = 10_000;
  let answer = pin;
  const makeProvider = () => createPinUnlockProvider({ prompt: async (request) => { prompts.push(request); return answer; },
    biometric, windowMs, now: () => clock, calibrate: () => MIN_PIN_ITERATIONS });
  const provider = makeProvider();
  const gate = createTapGate((tap) => tap.finger);
  const tap = () => ({ finger: true });
  const setRetry = async (pinRetry) => { record = { ...record, pinRetry }; };
  const setup = async () => {
    const { device, wrappedKey } = await gate.authorize(tap(), provider).setup('fixture setup', () => createRingDevice({ forWrapping: true }));
    record = JSON.parse(JSON.stringify({ device, wrappedKey, pinRetry: null }));
  };
  const sign = async (using = provider, act = tap()) => gate.authorize(act, using).withKey(record, 'fixture approval', setRetry,
    (key) => approvalFor(key, new Uint8Array(32)));
  const change = async () => {
    const wrappedKey = await gate.authorize(tap(), provider).rewrap(record, setRetry);
    record = { ...record, wrappedKey, pinRetry: null };
  };
  return { provider, makeProvider, gate, tap, setup, prompts, sign, change, record: () => record,
    advance: (ms) => { clock += ms; }, answer: (value) => { answer = value; } };
};

export const pinCases = [
  ['production calibration records bounded PBKDF2 parameters in a usable envelope', async () => {
    const provider = createPinUnlockProvider({ prompt: async () => pin });
    const { device, wrappedKey } = await provider.setup('setup', () => createRingDevice({ forWrapping: true }));
    check(wrappedKey.kdf.iterations >= MIN_PIN_ITERATIONS && wrappedKey.kdf.iterations <= 2_400_000, 'calibration fell outside limits');
    matches(wrappedKey.kdf.iterations % 50_000, 0);
    matches(wrappedKey.kdf.hash, 'SHA-256');
    const key = await openDeviceKey(wrappedKey, device.keyId, pin);
    matches(key.extractable, false);
  }],
  ['sealed storage and PIN-only signing on each tap', async () => {
    const f = make();
    await f.setup();
    const { device, wrappedKey } = f.record();
    check(!Object.hasOwn(device, 'privateKey'), 'storage contains a private key');
    check(!JSON.stringify(f.record()).includes(pin), 'storage contains the PIN');
    matches(wrappedKey.kdf.iterations, MIN_PIN_ITERATIONS);
    await rejected(() => openDeviceKey(wrappedKey, device.keyId, ''), 'OperationError');
    await rejected(() => openDeviceKey(wrappedKey, 'swapped-device', pin), 'OperationError');
    const tap = f.tap();
    const signature = await f.sign(f.provider, tap);
    await rejected(() => f.sign(f.provider, tap), 'tap-required');
    await rejected(() => f.sign(null), 'ring-unlock-unavailable');
    await rejected(async () => f.gate.authorize(f.tap(), f.provider, 'proven-unlock'), 'ring-proven-unlock-required');
    matches((await f.sign()).signature, signature.signature);
    matches(f.prompts.map(({ kind }) => kind).join(','), 'setup,unlock,unlock');
  }],
  ['wrong PIN cooldown escalates, survives a new provider and never wipes the key', async () => {
    const f = make();
    await f.setup();
    const wrapped = f.record().wrappedKey.wrapped;
    f.answer('wrong');
    await rejected(() => f.sign(), 'ring-pin-wrong', 1000);
    const reopened = f.makeProvider();
    f.answer(pin);
    await rejected(() => f.sign(reopened), 'ring-pin-delayed', 1000);
    matches(f.prompts.length, 2);
    f.advance(1000);
    f.answer('wrong again');
    await rejected(() => f.sign(reopened), 'ring-pin-wrong', 2000);
    f.advance(2000);
    f.answer(pin);
    await f.sign(reopened);
    matches(f.record().pinRetry, null);
    matches(f.record().wrappedKey.wrapped, wrapped);
  }],
  ['PIN change rewraps the same signing key with a fresh salt and rejects the old PIN', async () => {
    const f = make();
    await f.setup();
    const before = f.record();
    const signature = await f.sign();
    f.answer({ current: pin, next });
    await f.change();
    const after = f.record();
    matches(after.device.keyId, before.device.keyId);
    check(after.wrappedKey.kdf.salt !== before.wrappedKey.kdf.salt, 'salt was reused');
    check(after.wrappedKey.cipher.iv !== before.wrappedKey.cipher.iv, 'IV was reused');
    f.answer(pin);
    await rejected(() => f.sign(), 'ring-pin-wrong', 1000);
    f.advance(1000);
    f.answer(next);
    matches((await f.sign()).signature, signature.signature);
  }],
  ['Touch ID provider only runs in an explicit live PIN session', async () => {
    let accepted = true;
    let nativeCalls = 0;
    const load = () => ({ remote: { systemPreferences: { canPromptTouchID: () => true, promptTouchID: async () => {
      nativeCalls += 1;
      if (!accepted) throw new Error('native prompt declined');
    } } } });
    matches(desktopLocalUnlock({ platform: { isMobile: true, isMacOS: true }, load }), null);
    matches(desktopLocalUnlock({ platform: { isMacOS: false }, load }), null);
    matches(desktopLocalUnlock({ platform: { isMacOS: true }, load: () => undefined }), null);
    const biometric = desktopLocalUnlock({ platform: { isMacOS: true }, load });
    const f = make({ biometric, windowMs: () => 30_000 });
    try {
      await f.setup();
      f.answer(null);
      await rejected(() => f.sign(), 'ring-unlock-not-confirmed');
      matches(nativeCalls, 0);
      f.answer(pin);
      await f.sign();
      await f.sign();
      matches(nativeCalls, 1);
      accepted = false;
      await rejected(() => f.sign(), 'ring-unlock-not-confirmed');
      matches(f.prompts.length, 3);
      await f.sign(); // cancellation cleared the cached key; a new tap uses PIN.
      f.advance(30_000);
      f.answer(null);
      await rejected(() => f.sign(), 'ring-unlock-not-confirmed');
      matches(nativeCalls, 2);
      matches(f.prompts.length, 5);
    } finally { f.provider.lock(); }
  }],
];
