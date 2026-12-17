// One isolated Linux process. No node config, general publisher socket,
// TCP fallback, provider discovery or browser-facing certification API.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fromB64url } from '../../../../packages/signed-intent/src/index.js';
import { hash, loadHostAnchor, requireEnrollment as check } from '../publisher/enrollment-policy.js';
import { listenPrivate } from '../publisher/auth-socket.js';
import { authPublisher } from './publisher.js';

async function readSecret(directory, name, size) {
  const file = await open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    check(info.isFile() && info.uid === process.getuid() && info.nlink === 1 && (info.mode & 0o7777) === 0o400 && info.size <= 128);
    const bytes = fromB64url((await file.readFile('utf8')).replace(/\n$/u, ''), size);
    check(bytes);
    return bytes;
  } finally { await file.close(); }
}

export async function startAuthDaemon({ env = process.env, now = Date.now, source = env.CYBERBASER_AUTH_POLICY } = {}) {
  check(process.platform === 'linux' && process.getuid() > 0);
  const { policy } = await loadHostAnchor(source);
  check(policy.provider.kind === 'passkey'); // validates exact HTTPS origin and RP ID
  const { CYBERBASER_AUTH_STATE: directory, CYBERBASER_AUTH_SECRETS: secrets, CYBERBASER_AUTH_PUBLIC_KEY: authPublicKey,
    CYBERBASER_AUTH_EPOCH: authEpoch, CYBERBASER_AUTH_INGRESS_SOCKET: socket, CYBERBASER_AUTH_INGRESS_GID: gid } = env;
  const publisher = authPublisher(env.CYBERBASER_AUTH_SOCKET_PATH);
  check(/^[1-9][0-9]{0,9}$/u.test(gid) && Number(gid) <= 0x7fffffff && Number(gid) !== 65534
    && await realpath(directory) === directory && await realpath(secrets) === secrets
    && !secrets.startsWith(directory + '/') && directory !== secrets && authEpoch !== policy.epoch);
  const info = await lstat(secrets);
  check(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o7777) === 0o500);
  check(hash(authPublicKey) && fromB64url(authEpoch, 32));
  const bytes = await readSecret(secrets, 'console.pk8', 48);
  let authPrivateKey, session, secret;
  try {
    session = await readSecret(secrets, 'session', 32);
    const key = createPrivateKey({ format: 'der', type: 'pkcs8', key: bytes });
    const seed = bytes.subarray(-32);
    check(key.asymmetricKeyType === 'ed25519' && !seed.equals(session)
      && createPublicKey(key).export({ format: 'jwk' }).x === Buffer.from(authPublicKey, 'hex').toString('base64url'));
    for (const epoch of [policy.epoch, authEpoch]) {
      const pin = fromB64url(epoch, 32);
      check(!pin.equals(session) && !pin.equals(seed));
    }
    secret = session.toString('base64url');
    authPrivateKey = await crypto.subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']);
  } finally { bytes.fill(0); session?.fill(0); }

  // This order is required in the single executable (no ambient preload).
  await import('reflect-metadata');
  const { createPasskeyStore } = await import('./better-auth-passkey.js');
  const { startAuthService } = await import('./server.js');
  const store = await createPasskeyStore({ policy, publisher, now, directory, authEpoch, authPrivateKey, authPublicKey, secret });
  try {
    const ingressGroup = Number(gid);
    const listener = await listenPrivate({ address: socket, group: ingressGroup,
      listen: () => startAuthService({ enabled: true, policy, publisher, socket, ingressGroup, store, now }) });
    // Only trusted in-process callers get the separate ring-certificate API.
    return { certificationOptions: store.certificationOptions, certify: store.certify,
      async close() { try { await listener.close(); } finally { store.close(); } } };
  } catch (error) { store.close(); throw error; }
}
