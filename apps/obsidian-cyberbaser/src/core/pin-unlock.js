import { calibratePinIterations, openDeviceKey, validNewPin, validPinWrappedKey, wrapDeviceKey } from './pin-key.js';
import { LocalUnlockProblem } from './tap.js';

export const PIN_WINDOWS_MS = Object.freeze([0, 30_000, 60_000, 120_000]);
const delayFor = (failures) => Math.min(60_000, 1000 * 2 ** (failures - 1));
const refuse = (reason, retryMs) => { throw new LocalUnlockProblem(reason, retryMs); };

export function validPinRetry(retry) {
  return Number.isInteger(retry?.failures) && retry.failures >= 1 && retry.failures <= 7
    && Number.isSafeInteger(retry.until) && retry.until >= 0;
}

/**
 * Default ring-key provider. `prompt` is local-only and resolves to null on
 * cancellation. An optional biometric provider can use an existing PIN-open
 * memory session; it never receives the PIN or the key, or opens a sealed key.
 */
export function createPinUnlockProvider({ prompt, biometric = null, windowMs = () => 0,
  now = Date.now, calibrate = calibratePinIterations } = {}) {
  let generation = 0;
  let session = null;
  let expiry;
  function lock() {
    generation += 1;
    clearTimeout(expiry);
    session = null;
  }
  const ensureCurrent = (token) => {
    if (generation !== token) refuse('ring-unlock-not-confirmed');
  };

  function checkRetry(record) {
    if (validPinRetry(record.pinRetry) && record.pinRetry.until > now()) {
      refuse('ring-pin-delayed', Math.min(60_000, record.pinRetry.until - now()));
    }
  }

  async function recover(record, secret, setRetry, token, forRewrap = false) {
    let key;
    try {
      key = await openDeviceKey(record.wrappedKey, record.device.keyId, secret, { forRewrap });
    } catch (error) {
      if (error?.name !== 'OperationError') throw error;
      const failures = Math.min((record.pinRetry?.failures ?? 0) + 1, 7);
      const delay = delayFor(failures);
      await setRetry({ failures, until: now() + delay });
      refuse('ring-pin-wrong', delay);
    }
    ensureCurrent(token);
    return key;
  }

  const available = () => typeof prompt === 'function' && typeof globalThis.crypto?.subtle?.unwrapKey === 'function';
  return Object.freeze({
    available,
    lock,
    async setup(purpose, createDevice, finish) {
      const token = generation;
      const secret = await prompt({ kind: 'setup', purpose });
      if (secret === null) refuse('ring-unlock-not-confirmed');
      if (!validNewPin(secret)) refuse('ring-pin-invalid');
      ensureCurrent(token);
      const iterations = await calibrate();
      ensureCurrent(token);
      const { privateKey, ...device } = await createDevice();
      const wrappedKey = await wrapDeviceKey(privateKey, device.keyId, secret, { iterations });
      ensureCurrent(token);
      const result = await finish?.({ ...device, privateKey });
      ensureCurrent(token);
      return { device, wrappedKey, result };
    },
    async withKey(record, purpose, setRetry, sign) {
      if (!validPinWrappedKey(record?.wrappedKey)) refuse('ring-key-storage-invalid');
      checkRetry(record);
      const width = windowMs();
      const canCache = biometric !== null && width !== 0 && PIN_WINDOWS_MS.includes(width);
      if (session !== null && (!canCache || session.expiresAt <= now() || session.wrapped !== record.wrappedKey.wrapped)) lock();
      const token = generation;
      if (session !== null) {
        const current = session;
        let confirmed = false;
        try { confirmed = await biometric.confirm(purpose) === true; } catch { /* declined or unavailable */ }
        ensureCurrent(token);
        if (!confirmed || current.expiresAt <= now()) {
          lock(); // The next explicit approval can fall back to the PIN.
          refuse('ring-unlock-not-confirmed');
        }
        return sign(current.key);
      }
      const secret = await prompt({ kind: 'unlock', purpose });
      if (secret === null) refuse('ring-unlock-not-confirmed');
      ensureCurrent(token);
      const key = await recover(record, secret, setRetry, token);
      if (record.pinRetry !== null) await setRetry(null);
      ensureCurrent(token);
      if (canCache) {
        session = { key, wrapped: record.wrappedKey.wrapped, expiresAt: now() + width };
        expiry = setTimeout(lock, width);
      }
      return sign(key);
    },
    /** Switch another method to PIN: ask for a new PIN first, then open and rewrap. */
    async sealNew(open, deviceId, purpose) {
      lock();
      const token = generation;
      const secret = await prompt({ kind: 'setup', purpose });
      if (secret === null) refuse('ring-unlock-not-confirmed');
      if (!validNewPin(secret)) refuse('ring-pin-invalid');
      ensureCurrent(token);
      const iterations = await calibrate();
      ensureCurrent(token);
      const wrappedKey = await wrapDeviceKey(await open(), deviceId, secret, { iterations });
      ensureCurrent(token);
      return wrappedKey;
    },
    /** Switch PIN to another method: the current PIN opens an extractable key for one rewrap. */
    async openForMove(record, setRetry, purpose) {
      if (!validPinWrappedKey(record?.wrappedKey)) refuse('ring-unlock-method-unavailable');
      lock();
      checkRetry(record);
      const token = generation;
      const secret = await prompt({ kind: 'unlock', purpose });
      if (secret === null) refuse('ring-unlock-not-confirmed');
      ensureCurrent(token);
      return recover(record, secret, setRetry, token, true);
    },
    async rewrap(record, setRetry) {
      if (!validPinWrappedKey(record?.wrappedKey)) refuse('ring-unlock-method-unavailable');
      lock();
      checkRetry(record);
      const token = generation;
      const answer = await prompt({ kind: 'change' });
      if (answer === null) refuse('ring-unlock-not-confirmed');
      if (!validNewPin(answer.next)) refuse('ring-pin-invalid');
      ensureCurrent(token);
      const key = await recover(record, answer.current, setRetry, token, true);
      const iterations = Math.max(record.wrappedKey.kdf.iterations, await calibrate());
      const wrappedKey = await wrapDeviceKey(key, record.device.keyId, answer.next, { iterations });
      ensureCurrent(token);
      return wrappedKey;
    },
  });
}
