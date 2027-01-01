// Fault 3: safe error codes on public-deploy / redeploy must not be hidden
// behind public-website-unavailable, and must never leak paths, file contents
// or note text.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signAdminIntent } from '../../../packages/signed-intent/src/admin-intent.js';
import { createFirstOwnerRing } from '../../obsidian-cyberbaser/src/core/ring-bootstrap.js';
import { createNodeClient } from '../../obsidian-cyberbaser/src/core/client.js';
import { messageFor } from '../../obsidian-cyberbaser/src/core/controller.js';
import { createServerAdmin } from '../../obsidian-cyberbaser/src/core/server-admin.js';
import { createDeviceKey } from '../../obsidian-cyberbaser/src/core/wire.js';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { createApprovalRelay, publisherSigningFromSocket } from '../src/core/approvals.js';
import { createOwnerCommands } from '../src/core/commands.js';
import { openDeviceStore } from '../src/core/device-store.js';
import * as nodePairing from '../src/core/pairing.js';
import { createDevicePrincipalAdapter } from '../src/core/principal.js';
import { OwnerAlphaError } from '../src/errors.js';
import { bindEndpoint, CMD_ALPN, connectToNode, irohAudience, PAIR_ALPN, startIrohCarrier } from '../src/iroh-carrier.js';
import { ownerRequest } from '../src/publisher/owner-control.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { createPublicJobDeployer } from '../src/publisher/public-deploy/job.js';
import { PINNED_QUARTZ_COMMIT, PINNED_QUARTZ_REF } from '../src/quartz-renderer.js';
import { removeTree } from '../src/safe-remove.js';
import { createAdminConsole, gatekeeperRing } from '../src/sites/admin-console.js';
import { startSiteHost } from '../src/sites/host.js';
import { openSiteRegistry } from '../src/sites/registry.js';
import { createFakeCloudflare } from './fake-cloudflare.js';

const example = JSON.parse(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).text());
const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  },
}).trim();

function nodeBindingsCarrier() {
  return {
    async open(secretKey, ticket, alpn) {
      const { connection, endpoint, nodeId, clientEndpointId } = await connectToNode({ secretKey: Buffer.from(secretKey), ticket, alpn });
      return {
        nodeId: () => nodeId,
        endpointId: () => clientEndpointId,
        async exchange(bytes) {
          const stream = await connection.openBi();
          await stream.send.writeAll([...bytes]);
          await stream.send.finish();
          return new Uint8Array(await stream.recv.readToEnd(512 * 1024));
        },
        async close() { try { connection.close(0n, []); } catch { /* closed */ } await endpoint.close(); },
      };
    },
  };
}

async function setupFaultEnv({ renderBehavior, hasHead = true, liveMismatch = false, customDeployJob = null } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-err-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));
  const ipc = async (name) => { const d = path.join(root, name); await mkdir(d, { mode: 0o700 }); return path.join(d, 'pub.sock'); };

  const s1Owners = { directory: path.join(root, 's1-owners'), checkpointDirectory: path.join(root, 's1-checkpoint') };
  const s1Sock = await ipc('ipc1');
  const gatekeeperKeys = new Map();
  const s1 = await startOwnerServices({ owners: { ...s1Owners, siteGatekeepers: async (slug) => gatekeeperKeys.get(slug) ?? null }, socketPath: s1Sock, log: () => {} });
  clean.push(() => s1.close());
  const adminRing = await createFirstOwnerRing({ sites: [s1.ownerKeys.publisher] });
  await s1.ownerKeys.importHistory(adminRing.publicHandoff.history, { pin: adminRing.publicHandoff.fingerprint });

  const s2Owners = { directory: path.join(root, 's2-owners'), checkpointDirectory: path.join(root, 's2-checkpoint') };
  const s2Sock = await ipc('ipc2');
  const s2 = await startOwnerServices({ owners: { ...s2Owners, admin: { ring: s1Owners, site: 'cyberchief' } }, socketPath: s2Sock, log: () => {} });
  clean.push(() => s2.close());
  gatekeeperKeys.set('cyberchief', s2.ownerKeys.publisher);

  const mirrorDir = path.join(root, 'mirror.git');
  git(root, 'init', '-q', '--bare', mirrorDir);
  if (hasHead) {
    const src = path.join(root, 'src');
    await mkdir(path.join(src, 'pub'), { recursive: true });
    git(src, 'init', '-q', '-b', 'main');
    await writeFile(path.join(src, 'publish.yml'), 'allow:\n  - "pub/**"\n');
    await writeFile(path.join(src, 'pub', 'Page.md'), '# Secret Note Content 9981\n');
    git(src, 'add', '-A');
    git(src, 'commit', '-q', '-m', 'init');
    git(root, '--git-dir', mirrorDir, 'fetch', '-q', src, '+refs/heads/main:refs/heads/main');
  }
  const mirror = {
    head: async () => (hasHead ? { branch: 'main', head: git(root, '--git-dir', mirrorDir, 'rev-parse', 'refs/heads/main') } : null),
  };

  const publicBaseUrl = 'https://cyberchief.example/';
  const site2Config = validateOwnerAlphaConfig({
    ...example,
    repository: { ...example.repository, remote: { name: 'origin', url: 'https://github.com/cybersader/cyberchief.git' }, branch: 'main' },
    workflow: { provider: 'private-site', branch: 'main' },
    live: { baseUrl: publicBaseUrl },
    publisher: { socketPath: s2Sock, mirror: mirrorDir },
    publicSite: { provider: 'cloudflare-workers-assets' },
  });

  const fakeCf = createFakeCloudflare({ publicBaseUrl, scripts: ['cyberchief'] });
  const http = async (req) => {
    if (liveMismatch && req.method === 'GET' && req.url.startsWith(publicBaseUrl)) {
      return { status: 200, headers: {}, body: new TextEncoder().encode('<html>stale page</html>') };
    }
    return fakeCf.http(req);
  };
  const service = await createPublicDeploy({
    directory: path.join(root, 'deploy'),
    providerName: 'cloudflare-workers-assets',
    http,
    sleep: async () => {},
    liveAttempts: 1,
    liveDelayMs: 0,
  });
  await service.saveCredential({ token: fakeCf.token, target: fakeCf.target, publicBaseUrl });

  const deployJob = customDeployJob ?? createPublicJobDeployer({
    config: site2Config,
    context: null,
    service,
    mirror,
    ownerKeys: s2.ownerKeys,
    workDirectory: path.join(root, 'public-build'),
    rendererPinFile: path.join(root, 'secret-dir-9981', 'renderer-pin.json'),
    ...(renderBehavior === 'missing-pin' ? {} : { render: renderBehavior }),
  });
  const deployControl = await startDeployControl({ socketPath: s2Sock, service, ownerKeys: s2.ownerKeys, site: 'cyberchief', deployJob });
  clean.push(() => deployControl.close());

  const hostRoot = path.join(root, 'host');
  const roots = {
    appRoot: path.join(hostRoot, 'app'), nodeHome: path.join(hostRoot, 'node'), nodeConfig: path.join(hostRoot, 'node/config'),
    notes: path.join(hostRoot, 'notes'), mirrorParent: path.join(hostRoot, 'mirror'), nodeRun: path.join(hostRoot, 'run'),
    publisherHome: path.join(hostRoot, 'pub'), publisherRun: path.join(hostRoot, 'pubrun'),
    publisherCheckpoint: path.join(hostRoot, 'pubck'), publisherConfig: path.join(hostRoot, 'pubconfig'),
  };
  for (const d of [roots.appRoot, path.join(roots.appRoot, '.workspace'), roots.nodeHome, roots.nodeConfig, roots.notes]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
  }
  const host = await startSiteHost({
    firstPort: 4517,
    registry: openSiteRegistry({ file: path.join(roots.nodeConfig, 'sites.json') }),
    startSite: async () => ({
      mode: 'normal',
      origin: 'http://127.0.0.1:4521',
      readerOrigin: null,
      issueOwnerInvitation: async () => { throw new Error('unused'); },
      publicDeploy: (op, fields = {}) => deployRequest({ socketPath: s2Sock, op, ...fields }),
      stop: async () => {},
    }),
    roots,
  });
  clean.push(() => host.stop());
  await host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });

  // Site 1 real Iroh carrier + device auth
  const site1Config = validateOwnerAlphaConfig(example);
  const store = await openDeviceStore({ directory: path.join(root, 'devices'), ownerId: site1Config.owner.identity });
  const pairingMgr = nodePairing.createPairingManager({ ownerId: site1Config.owner.identity, store });
  const endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, PAIR_ALPN] });
  const nodeId = endpoint.id().toString();
  const verifier = createDevicePrincipalAdapter({ registry: store.registry, audience: irohAudience(nodeId), requireChannelBinding: true });
  const s1Pub = publisherSigningFromSocket({ socketPath: s1Sock, ownerRequest });
  const commands = createOwnerCommands({
    config: site1Config,
    devicePrincipalAdapter: verifier,
    approvals: createApprovalRelay({ publisher: s1Pub }),
    adminConsole: createAdminConsole({ siteAdmin: () => host, readRing: gatekeeperRing({ gatekeeper: s1Pub }), certifySite: (slug) => s1Pub.siteCertificate(slug) }),
  });
  const carrier = startIrohCarrier({ endpoint, commands, verifier, pairing: pairingMgr, relay: 'none' });
  pairingMgr.attachNode({ nodeId: carrier.nodeId, ticket: carrier.ticket });
  clean.push(() => carrier.close());

  const client = createNodeClient({ carrier: nodeBindingsCarrier() });
  const pairing = await client.pair(pairingMgr.start({ kind: 'owner-device', access: 'full', label: 'Admin', confirm: 'in-hand' }).code, { requireInHand: true });
  const admin = createServerAdmin({
    request: (name, input, options) => client.request(pairing, name, input, options),
    ring: {
      adminReady: async () => ({ joined: true, pendingClaim: false, publisher: s1.ownerKeys.publisher, keyId: adminRing.device.keyId }),
      signAdmin: (intent) => signAdminIntent(adminRing.device.privateKey, intent),
    },
  });
  return { admin };
}

async function catchError(promise) {
  try { await promise; } catch (error) { return error; }
  throw new Error('expected rejection');
}

function assertSafeSentence(error, expectedReason) {
  expect(error.reason).toBe(expectedReason);
  const text = messageFor(error);
  expect(text).not.toBe("Couldn't reach that site's public website settings. Check that the site is running, then try again.");
  expect(text).not.toBe('Your node refused this. This device may not be allowed to do it.');
  expect(text).not.toContain('secret-dir-9981');
  expect(text).not.toContain('Secret Note Content 9981');
  expect(text).not.toContain('192.168.1.99');
  expect(text).not.toMatch(/[·•∙▶▸►]/u);
  expect(text.endsWith('.')).toBe(true);
}

test('safe error codes pass through Iroh to plugin messages without hiding behind public-website-unavailable or leaking private text', async () => {
  // 1. Missing renderer pin
  const e1 = await setupFaultEnv({ renderBehavior: 'missing-pin' });
  const p1 = await e1.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e1.admin.confirmRedeploy(p1, { dryRun: true }, 'tap')), 'renderer-pin-missing');

  // 2. Changed renderer pin (digest mismatch)
  const e2 = await setupFaultEnv({
    renderBehavior: async () => { throw new OwnerAlphaError('renderer-digest-mismatch', '/secret-dir-9981/quartz changed'); },
  });
  const p2 = await e2.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e2.admin.confirmRedeploy(p2, { dryRun: true }, 'tap')), 'renderer-digest-mismatch');

  // 3. Failed build (both renderer-build-failed and generic render throw -> renderer-build-failed)
  const e3 = await setupFaultEnv({
    renderBehavior: async () => { throw new Error('build blew up on /secret-dir-9981 Secret Note Content 9981'); },
  });
  const p3 = await e3.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e3.admin.confirmRedeploy(p3, { dryRun: true }, 'tap')), 'renderer-build-failed');

  // 4. Leak refusal (private IP in rendered HTML)
  const e4 = await setupFaultEnv({
    renderBehavior: async ({ outputDir, mode }) => {
      await mkdir(outputDir, { recursive: true });
      await writeFile(path.join(outputDir, 'index.html'), '<!doctype html><html><body><a href="http://192.168.1.99/secret">Secret Note Content 9981</a></body></html>');
      return { renderer: 'quartz-cyberbase', revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF, outputDir, mode };
    },
  });
  const p4 = await e4.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e4.admin.confirmRedeploy(p4, { dryRun: true }, 'tap')), 'leak-private-address');

  // 5. Missing branch head
  const e5 = await setupFaultEnv({ hasHead: false });
  assertSafeSentence(await catchError(e5.admin.prepareRedeploy('cyberchief')), 'publication-evidence-missing');

  // 6. Busy publisher (both public-deploy-busy and deploy-busy)
  const e6 = await setupFaultEnv({
    customDeployJob: Object.assign(async () => {}, {
      head: async () => 'f'.repeat(40),
      headSubject: async () => 'busy test',
      redeploy: async () => { throw new OwnerAlphaError('public-deploy-busy', 'busy'); },
    }),
  });
  const p6 = await e6.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e6.admin.confirmRedeploy(p6, { dryRun: true }, 'tap')), 'public-deploy-busy');

  const e6b = await setupFaultEnv({
    customDeployJob: Object.assign(async () => {}, {
      head: async () => 'f'.repeat(40),
      headSubject: async () => 'busy test',
      redeploy: async () => { throw new OwnerAlphaError('deploy-busy', 'busy'); },
    }),
  });
  const p6b = await e6b.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e6b.admin.confirmRedeploy(p6b, { dryRun: true }, 'tap')), 'deploy-busy');

  // 7. Live check mismatch
  const e7 = await setupFaultEnv({
    liveMismatch: true,
    renderBehavior: async ({ outputDir, mode }) => {
      await mkdir(outputDir, { recursive: true });
      await writeFile(path.join(outputDir, 'index.html'), '<!doctype html><html><body>new content</body></html>');
      return { renderer: 'quartz-cyberbase', revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF, outputDir, mode };
    },
  });
  const p7 = await e7.admin.prepareRedeploy('cyberchief');
  assertSafeSentence(await catchError(e7.admin.confirmRedeploy(p7, {}, 'tap')), 'public-deploy-live-mismatch');
}, 30_000);
