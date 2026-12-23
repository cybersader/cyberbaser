// Standalone entry for bun build --compile. Run from an empty working
// directory, not under bun:test or with ambient decorator metadata loaded.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdir, rmdir, unlink } from 'node:fs/promises';
import { signConsoleCertificate } from '../../../packages/signed-intent/src/index.js';
import { cleanup, device, fixture, jwt, key, token } from './enrollment-fixture.js';
import { connectPublisher } from './auth-fixture.js';
import { authenticator } from './passkey-authenticator.js';

if (import.meta.main) {
  const f = await fixture();
  const directory = path.join(f.root, 'accounts');
  let store;
  try {
    const { flow, nonce } = await f.gate.startFlow(await f.prepare());
    await f.gate.submitEvidence({ flow, idToken: await jwt(nonce) });
    const readKey = await key(9);
    assert.equal(Reflect.getMetadata, undefined);
    const { createPasskeyStore } = await import('../src/auth/better-auth-passkey.js');
    store = await createPasskeyStore({ directory, policy: f.policy, publisher: await connectPublisher(f),
      now: () => f.clock.at, secret: token(16), authEpoch: token(17), authPrivateKey: readKey.cryptoKey, authPublicKey: readKey.hex });
    assert.equal(typeof Reflect.getMetadata, 'function');
    const auth = await authenticator(token(19));
    const { certificate, publicKey } = await store.certificationOptions({ ...auth, keyId: device.keyId, expiresAt: f.clock.at + 120_000 });
    await store.certify({ certificate, signature: await signConsoleCertificate(device.cryptoKey, certificate), authentication: auth.get(publicKey) });
    const begin = await store.beginLogin();
    const cookie = await store.login(begin.state, auth.get(begin.publicKey));
    const admission = await store.access.admit(await store.issueRead(cookie));
    assert.equal(admission.kind, 'console-read');
    console.log('Compiled passkey sign-in and certified console read passed.');
  } finally {
    store?.close();
    for (const file of await readdir(directory).catch((e) => { if (e.code === 'ENOENT') return []; throw e; })) {
      await unlink(path.join(directory, file));
    }
    await rmdir(directory).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await cleanup();
  }
}
