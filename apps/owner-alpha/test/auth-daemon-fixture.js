import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { removeTree } from '../src/safe-remove.js';
import { clean, key, token } from './enrollment-fixture.js';

export async function daemonEnv(root, group = process.getgid()) {
  const consoleKey = await key(9);
  const secrets = path.join(root, 'secrets');
  for (const name of ['auth-socket', 'ingress', 'secrets', 'state']) {
    const dir = path.join(root, name);
    await mkdir(dir, { mode: 0o700 });
    clean.push(async () => { await chmod(dir, 0o700); await removeTree(dir); });
    if (name === 'auth-socket' || name === 'ingress') await chmod(dir, 0o750);
  }
  const der = consoleKey.privateKey.export({ type: 'pkcs8', format: 'der' });
  await writeFile(path.join(secrets, 'session'), token(16), { mode: 0o400 });
  await writeFile(path.join(secrets, 'console.pk8'), der.toString('base64url'), { mode: 0o400 });
  await chmod(secrets, 0o500);
  return { CYBERBASER_AUTH_SOCKET_PATH: path.join(root, 'auth-socket/publisher.sock'),
    CYBERBASER_AUTH_INGRESS_SOCKET: path.join(root, 'ingress/auth.sock'), CYBERBASER_AUTH_INGRESS_GID: String(group),
    CYBERBASER_AUTH_STATE: path.join(root, 'state'), CYBERBASER_AUTH_SECRETS: secrets,
    CYBERBASER_AUTH_EPOCH: token(17), CYBERBASER_AUTH_PUBLIC_KEY: consoleKey.hex };
}
