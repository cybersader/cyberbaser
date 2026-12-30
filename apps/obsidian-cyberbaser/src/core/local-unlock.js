// Chooses the ring-key provider for each stored record. Each unlock method is a
// provider with the same shape (available, lock, setup, withKey); the stored
// envelope says which one opens it, so a later method (for example a timed
// "remember this for N days" sign-in) can be added beside these two.
import { wrappedKeyMethod } from './device-key.js';
import { LocalUnlockProblem } from './tap.js';

export const UNLOCK_METHODS = Object.freeze(['device', 'pin']);
const refuse = (reason) => { throw new LocalUnlockProblem(reason); };

/** `device` is the default for new devices when this runtime supports it; PIN is the fallback. */
export function createLocalUnlockProvider({ pin = null, device = null } = {}) {
  const providers = { device, pin };
  const deviceReady = async () => device !== null && await device.ready() === true;
  const methodAvailable = async (method) => (method === 'device' ? deviceReady()
    : method === 'pin' ? pin?.available() === true : false);
  async function defaultMethod() {
    for (const method of UNLOCK_METHODS) if (await methodAvailable(method)) return method;
    return null;
  }
  const forRecord = (record) => providers[wrappedKeyMethod(record?.wrappedKey)] ?? refuse('ring-key-storage-invalid');
  return Object.freeze({
    available: () => pin?.available() === true || device?.available() === true,
    lock() { pin?.lock(); device?.lock(); },
    defaultMethod,
    methodAvailable,
    async setup(purpose, createDevice, finish) {
      const provider = providers[await defaultMethod()] ?? refuse('ring-unlock-unavailable');
      return provider.setup(purpose, createDevice, finish);
    },
    /** No prompt: only for the device method, inside an already tapped setup step. */
    async sealWithoutPrompt(privateKey, deviceId) {
      if (!await deviceReady()) refuse('ring-unlock-unavailable');
      return device.seal(privateKey, deviceId);
    },
    withKey(record, purpose, setRetry, sign) { return forRecord(record).withKey(record, purpose, setRetry, sign); },
    rewrap(record, setRetry) {
      if (wrappedKeyMethod(record?.wrappedKey) !== 'pin' || pin === null) refuse('ring-unlock-method-unavailable');
      return pin.rewrap(record, setRetry);
    },
    async switchMethod(record, target, setRetry) {
      const from = wrappedKeyMethod(record?.wrappedKey);
      if (from === null) refuse('ring-key-storage-invalid');
      if (from === 'device' && target === 'pin' && device !== null && pin?.available() === true) {
        return pin.sealNew(() => device.openForMove(record), record.device.keyId, 'approve with a PIN on this device');
      }
      if (from === 'pin' && target === 'device' && await deviceReady()) {
        const key = await pin.openForMove(record, setRetry, 'approve without a PIN on this device');
        return device.seal(key, record.device.keyId);
      }
      return refuse('ring-unlock-method-unavailable');
    },
  });
}
