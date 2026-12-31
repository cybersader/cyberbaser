// Fault 4: refuse a wrong Public address on Connect before verifying with
// Cloudflare or saving the token to disk.
import { afterEach, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { createPublicDeploy, CREDENTIAL_FILE } from '../src/publisher/public-deploy/index.js';
import { deployRequest } from '../src/publisher/public-deploy/deploy-control.js';
import { startPublisher } from '../src/publisher/server.js';
import { removeTree } from '../src/safe-remove.js';
import { createFirstOwnerRing } from '../../obsidian-cyberbaser/src/core/ring-bootstrap.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { signAdminIntent, publicDeploySealContext, sealFor } from '../../../packages/signed-intent/src/admin-intent.js';
import { expectRejected } from './async-assert.js';
import { createFakeCloudflare } from './fake-cloudflare.js';

const example = JSON.parse(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).text());
const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });

test('createPublicDeploy with expectedBaseUrl refuses a wrong public address before verifying or saving the token', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-addr-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));

  const deployDir = path.join(root, 'deploy');
  const fake = createFakeCloudflare({ publicBaseUrl: 'https://cyberchief.example/' });
  const service = await createPublicDeploy({
    directory: deployDir,
    providerName: 'cloudflare-workers-assets',
    expectedBaseUrl: 'https://cyberchief.example/',
    http: fake.http,
    sleep: async () => {},
    liveDelayMs: 0,
  });

  await expectRejected(
    service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: 'https://wrong-address.example/' }),
    { code: 'public-deploy-address-mismatch' },
  );
  // Cloudflare was never called and no credential file was written.
  expect(fake.calls).toEqual([]);
  await expect(lstat(path.join(deployDir, CREDENTIAL_FILE))).rejects.toThrow();
  expect((await service.status()).connection).toBe('not-connected');

  // The exact configured address succeeds.
  const connected = await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: 'https://cyberchief.example/' });
  expect(connected.connection).toBe('connected');
});

test('startPublisher wires config.live.baseUrl so connect over deploy-control rejects a wrong public address before saving', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-pub-addr-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));

  // Site 1 admin ring.
  const s1Dir = path.join(root, 's1-owners');
  const s1Ck = path.join(root, 's1-ck');
  const s1Ipc = path.join(root, 'ipc1');
  await mkdir(s1Ipc, { mode: 0o700 });
  const s1 = await startOwnerServices({ owners: { directory: s1Dir, checkpointDirectory: s1Ck }, socketPath: path.join(s1Ipc, 'pub.sock'), log: () => {} });
  clean.push(() => s1.close());
  const adminRing = await createFirstOwnerRing({ sites: [s1.ownerKeys.publisher] });
  await s1.ownerKeys.importHistory(adminRing.publicHandoff.history, { pin: adminRing.publicHandoff.fingerprint });

  // Site 2 publisher wired via real startPublisher with config.live.baseUrl.
  const checkout = path.join(root, 'checkout');
  await mkdir(path.join(checkout, '.git', 'objects'), { recursive: true });
  const workspaceRoot = path.join(root, '.workspace', 'owner-alpha');
  const storeRoot = path.join(workspaceRoot, 'store');
  await mkdir(path.join(storeRoot, 'jobs'), { recursive: true, mode: 0o700 });
  const s2Ipc = path.join(root, 'ipc2');
  await mkdir(s2Ipc, { mode: 0o700 });
  const socketPath = path.join(s2Ipc, 'pub.sock');
  const deployDir = path.join(root, 's2-deploy');
  const fake = createFakeCloudflare({ publicBaseUrl: 'https://cyberchief.example/' });
  const config = validateOwnerAlphaConfig({
    ...example,
    repository: { ...example.repository, checkout, remote: { name: 'origin', url: 'https://github.com/cybersader/cyberchief.git' }, branch: 'main' },
    workflow: { provider: 'private-site', branch: 'main' },
    live: { baseUrl: 'https://cyberchief.example/' },
    publisher: { socketPath },
    publicSite: { provider: 'cloudflare-workers-assets' },
  });
  const pub = await startPublisher({
    config,
    context: { projectRoot: root, workspaceRoot, storeRoot },
    socketPath,
    repository: path.join(root, 'push.git'),
    forgeAccess: null,
    owners: { directory: path.join(root, 's2-owners'), checkpointDirectory: path.join(root, 's2-ck'), admin: { ring: { directory: s1Dir, checkpointDirectory: s1Ck }, site: 'cyberchief' } },
    publicDeploy: { directory: deployDir, site: 'cyberchief', http: fake.http, sleep: async () => {}, liveDelayMs: 0 },
    log: () => {},
  });
  clean.push(() => pub.close());

  const seal = await deployRequest({ socketPath, op: 'seal-key' });
  const chosen = { site: 'cyberchief', provider: 'cloudflare-workers-assets', target: fake.target, publicBaseUrl: 'https://wrong-address.example/', sealTo: seal.body.sealTo };
  const sealed = await sealFor(seal.body.sealTo, new TextEncoder().encode(fake.token), publicDeploySealContext(chosen));
  const now = Date.now();
  const intent = {
    v: 1,
    kind: 'public-deploy-connect',
    admin: s1.ownerKeys.publisher,
    keyId: adminRing.device.keyId,
    nonce: Buffer.alloc(32, 7).toString('base64url'),
    issuedAt: now,
    expiresAt: now + 60_000,
    subject: { ...chosen, sealed },
  };
  const signature = await signAdminIntent(adminRing.device.privateKey, intent);
  await expectRejected(deployRequest({ socketPath, op: 'connect', record: { intent, signature } }), { code: 'public-deploy-address-mismatch' });
  expect(fake.calls).toEqual([]);
  await expect(lstat(path.join(deployDir, CREDENTIAL_FILE))).rejects.toThrow();
  expect((await deployRequest({ socketPath, op: 'status' })).connection).toBe('not-connected');
}, 30_000);
