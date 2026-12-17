// Synthetic Site 1 installation for Bun and the isolated Chromium tap test.
// The only secret imported is a disposable fixture key, wrapped as in the app.
import { createController } from '../src/core/controller.js';
import { memoryBackend } from '../src/core/device-store.js';
import { createDeviceKeyUnlockProvider } from '../src/core/device-key.js';

export async function browserAdmin({ profile, device, pkcs8, anchor, at }, request, tapGate) {
  const unlockProvider = createDeviceKeyUnlockProvider();
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(pkcs8), 'Ed25519', true, ['sign']);
  const wrappedKey = await unlockProvider.seal(key, device.keyId);
  const ringStore = memoryBackend();
  await ringStore.put('vault', { v: 2, publisher: profile.publisher, joined: true, device, anchor, pinRetry: null, wrappedKey });
  await ringStore.put('admin-profile:vault', profile);
  const store = { load: async () => ({ nodeId: profile.nodeId }) };
  const client = { request: (_, name, input) => request(name, input) };
  const controller = createController({ ringStore, ringScope: 'vault', store, client, unlockProvider, tapGate, now: () => at });
  return { controller, ringStore };
}
