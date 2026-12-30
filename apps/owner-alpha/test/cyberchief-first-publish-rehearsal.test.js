// End-to-end rehearsal of the two-site server state for Cyberchief's first
// live publish:
//   Site 1 ("First site"): state ready, passkey enrollment policy (armed,
//     not pinned; first verifying that a closed window blocks admin-setup,
//     then enrolling with an open window).
//   Site 2 ("Cyberchief", slug cyberchief): layout cell, state
//     "waiting-for-owner", owners [], uninitialized owner ring, repository
//     connected earlier (mirror has a commit), publicSite
//     cloudflare-workers-assets configured, no Cloudflare token entered.
//
// Proves with real code (no network, fake Cloudflare):
//   1. After Site 1 admin enrollment + pairing, the administrator CAN connect
//      Cloudflare, run "Check only" and run "Publish" while Cyberchief stays
//      "waiting-for-owner" with no owner ring pinned.
//   2. One Obsidian vault cannot be both Site 1 admin and Cyberchief owner;
//      a second vault in the same browser workspace can claim Cyberchief.
//   3. Real session blockers and faults: closed passkey window, Check-only
//      consuming the one-use challenge before Publish, missing renderer pin
//      masked as public-website-unavailable, and live.baseUrl mismatch only
//      caught on Publish (after Connect and Check only succeed).
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, sha256Hex } from '../../../packages/signed-intent/src/index.js';
import { publisherEnrollmentCommand } from '../../../packaging/src/cli.js';
import { runHostAdminSetup } from '../../../packaging/src/approve-registration.js';
import { createNodeClient } from '../../obsidian-cyberbaser/src/core/client.js';
import { createController } from '../../obsidian-cyberbaser/src/core/controller.js';
import { createDeviceKeyUnlockProvider } from '../../obsidian-cyberbaser/src/core/device-key.js';
import { createDeviceStore, memoryBackend } from '../../obsidian-cyberbaser/src/core/device-store.js';
import { createLocalUnlockProvider } from '../../obsidian-cyberbaser/src/core/local-unlock.js';
import { shortFingerprint } from '../../obsidian-cyberbaser/src/core/server-admin.js';
import { setupFromLink } from '../../obsidian-cyberbaser/src/core/setup-link.js';
import { createTapGate } from '../../obsidian-cyberbaser/src/core/tap.js';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { createApprovalRelay, publisherSigningFromSocket } from '../src/core/approvals.js';
import { createOwnerCommands } from '../src/core/commands.js';
import { openDeviceStore } from '../src/core/device-store.js';
import * as nodePairing from '../src/core/pairing.js';
import { createDevicePrincipalAdapter } from '../src/core/principal.js';
import { bindEndpoint, CMD_ALPN, connectToNode, ENROLL_ALPN, irohAudience, PAIR_ALPN, startIrohCarrier } from '../src/iroh-carrier.js';
import { ownerRequest } from '../src/publisher/owner-control.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { createPublicJobDeployer } from '../src/publisher/public-deploy/job.js';
import { publisherCall } from '../src/publisher/socket-client.js';
import { removeTree } from '../src/safe-remove.js';
import { createAdminConsole, gatekeeperRing } from '../src/sites/admin-console.js';
import { startSiteHost } from '../src/sites/host.js';
import { openSiteRegistry } from '../src/sites/registry.js';
import { PINNED_QUARTZ_COMMIT, PINNED_QUARTZ_REF } from '../src/quartz-renderer.js';
import { expectRejected } from './async-assert.js';
import { anchor, host, passkey, start, token } from './enrollment-fixture.js';
import { createFakeCloudflare } from './fake-cloudflare.js';

const example = JSON.parse(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).text());
const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Cyberchief Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Cyberchief Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  },
}).trim();

function nodeBindingsCarrier() {
  return {
    ticketRelay: () => null,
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
        async close() {
          try { connection.close(0n, []); } catch { /* already closed */ }
          await endpoint.close();
        },
      };
    },
  };
}

function fakeRoots(base) {
  return {
    appRoot: path.join(base, 'opt/cyberbaser'),
    nodeHome: path.join(base, 'var/lib/cyberbaser'),
    nodeConfig: path.join(base, 'var/lib/cyberbaser/config'),
    notes: path.join(base, 'shared/notes'),
    mirrorParent: path.join(base, 'shared/mirror'),
    nodeRun: path.join(base, 'run/cyberbaser'),
    publisherHome: path.join(base, 'publisher'),
    publisherRun: path.join(base, 'run/publisher'),
    publisherCheckpoint: path.join(base, 'publisher-checkpoint'),
    publisherConfig: path.join(base, 'publisher-config'),
  };
}

async function fakeRender({ contentDir, outputDir, mode }) {
  const page = await readFile(path.join(contentDir, 'pub', 'Welcome.md'), 'utf8');
  await mkdir(path.join(outputDir, 'pub'), { recursive: true });
  await writeFile(path.join(outputDir, 'index.html'), '<!doctype html><html><body><a href="/pub/Welcome">Welcome</a></body></html>');
  await writeFile(path.join(outputDir, 'pub', 'Welcome.html'), `<!doctype html><html><body>${page}</body></html>`);
  return { renderer: 'quartz-cyberbase', revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF, outputDir, mode };
}

async function buildTwoSiteFixture({ publicBaseUrl = 'https://cyberchief.example/', withRender = true, closedWindow = false } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-cyberchief-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));

  const ipc = async (name) => {
    const dir = path.join(root, name);
    await mkdir(dir, { mode: 0o700 });
    return path.join(dir, 'pub.sock');
  };

  const clock = { at: start };
  const now = () => clock.at;

  // Site 1 Iroh endpoint (created first so policy pins its real nodeId).
  const site1Endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, ENROLL_ALPN] });
  const site1NodeId = site1Endpoint.id().toString();

  // Bootstrap Site 1 owner state to learn its publisher public key, then attach passkey policy.
  const site1Owners = { directory: path.join(root, 's1-owners'), checkpointDirectory: path.join(root, 's1-checkpoint') };
  const site1Socket = await ipc('ipc1');
  const bootstrapSite1 = await startOwnerServices({ owners: site1Owners, socketPath: site1Socket, uid: process.getuid(), now, log: () => {} });
  const site1Publisher = bootstrapSite1.ownerKeys.publisher;
  await bootstrapSite1.close();

  const policy = {
    publisher: site1Publisher,
    installationId: token(20),
    epoch: token(21),
    site: 'site-1',
    serverName: 'Home server',
    nodeId: site1NodeId,
    origin: 'https://auth.example.test',
    opensAt: start,
    closesAt: start + 900_000,
    provider: passkey,
  };
  const enrollment = { source: () => anchor(policy) };
  const gatekeeperKeys = new Map();

  const site1 = await startOwnerServices({
    owners: { ...site1Owners, enrollment, siteGatekeepers: async (slug) => gatekeeperKeys.get(slug) ?? null },
    socketPath: site1Socket,
    uid: process.getuid(),
    now,
    log: () => {},
  });
  clean.push(() => site1.close());
  await site1.ownerKeys.enrollment.arm();
  if (closedWindow) clock.at = policy.closesAt;

  // Site 2 ("Cyberchief"): uninitialized owner ring, connected repo mirror,
  // cloudflare-workers-assets configured, no Cloudflare token yet.
  const site2Owners = { directory: path.join(root, 's2-owners'), checkpointDirectory: path.join(root, 's2-checkpoint') };
  const site2Socket = await ipc('ipc2');
  const site2 = await startOwnerServices({
    owners: { ...site2Owners, admin: { ring: site1Owners, site: 'cyberchief' } },
    socketPath: site2Socket,
    uid: process.getuid(),
    now,
    log: () => {},
  });
  clean.push(() => site2.close());
  gatekeeperKeys.set('cyberchief', site2.ownerKeys.publisher);

  const mirrorDir = path.join(root, 'cyberchief-mirror.git');
  const sourceVault = path.join(root, 'cyberchief-source');
  await mkdir(path.join(sourceVault, 'pub'), { recursive: true });
  git(sourceVault, 'init', '-q', '-b', 'main');
  await writeFile(path.join(sourceVault, 'publish.yml'), 'allow:\n  - "pub/**"\n');
  await writeFile(path.join(sourceVault, 'pub', 'Welcome.md'), '# Cyberchief\n\nStarter post.\n');
  git(sourceVault, 'add', '-A');
  git(sourceVault, 'commit', '-q', '-m', 'Initial Cyberchief starter posts');
  const headCommit = git(sourceVault, 'rev-parse', 'HEAD');
  git(root, 'init', '-q', '--bare', mirrorDir);
  git(root, '--git-dir', mirrorDir, 'fetch', '-q', sourceVault, '+refs/heads/main:refs/heads/main');
  const mirror = {
    head: async () => ({ branch: 'main', head: git(root, '--git-dir', mirrorDir, 'rev-parse', 'refs/heads/main') }),
  };

  const site2Config = validateOwnerAlphaConfig({
    ...example,
    repository: { ...example.repository, remote: { name: 'origin', url: 'https://github.com/cybersader/cyberchief.git' }, branch: 'main' },
    workflow: { provider: 'private-site', branch: 'main' },
    live: { baseUrl: publicBaseUrl },
    publisher: { socketPath: site2Socket, mirror: mirrorDir },
    publicSite: { provider: 'cloudflare-workers-assets' },
  });

  const fakeCf = createFakeCloudflare({ publicBaseUrl, scripts: ['cyberchief'] });
  const deployService = await createPublicDeploy({
    directory: path.join(root, 's2-deploy'),
    providerName: 'cloudflare-workers-assets',
    http: fakeCf.http,
    sleep: async () => {},
    liveDelayMs: 0,
    now,
  });
  const deployJob = createPublicJobDeployer({
    config: site2Config,
    context: null,
    service: deployService,
    mirror,
    ownerKeys: site2.ownerKeys,
    workDirectory: path.join(root, 's2-public-build'),
    rendererPinFile: path.join(root, 'missing-renderer-pin.json'),
    ...(withRender ? { render: fakeRender } : {}),
  });
  const deployControl = await startDeployControl({
    socketPath: site2Socket,
    service: deployService,
    ownerKeys: site2.ownerKeys,
    site: 'cyberchief',
    deployJob,
    now,
  });
  clean.push(() => deployControl.close());

  // Site 2's own Iroh node (so an owner can claim Cyberchief if invited).
  const site2DeviceStore = await openDeviceStore({ directory: path.join(root, 's2-devices'), ownerId: site2Config.owner.identity, clock: now });
  const site2Pairing = nodePairing.createPairingManager({ ownerId: site2Config.owner.identity, store: site2DeviceStore });
  const site2Endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, PAIR_ALPN] });
  const site2Verifier = createDevicePrincipalAdapter({
    registry: site2DeviceStore.registry,
    now,
    audience: irohAudience(site2Endpoint.id().toString()),
    requireChannelBinding: true,
  });
  const site2PublisherClient = publisherSigningFromSocket({ socketPath: site2Socket, ownerRequest });
  const site2Commands = createOwnerCommands({
    config: site2Config,
    devicePrincipalAdapter: site2Verifier,
    approvals: createApprovalRelay({ publisher: site2PublisherClient }),
  });
  const site2Carrier = startIrohCarrier({ endpoint: site2Endpoint, commands: site2Commands, verifier: site2Verifier, pairing: site2Pairing, relay: 'none' });
  site2Pairing.attachNode({ nodeId: site2Carrier.nodeId, ticket: site2Carrier.ticket });
  clean.push(() => site2Carrier.close());

  // Site host + registry in the exact server state: Site 1 ready, Site 2 waiting-for-owner, owners [].
  const roots = fakeRoots(path.join(root, 'host'));
  for (const dir of [roots.appRoot, path.join(roots.appRoot, '.workspace'), roots.nodeHome, roots.nodeConfig, roots.notes]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const registry = openSiteRegistry({ file: path.join(roots.nodeConfig, 'sites.json'), clock: now });
  const startSite = async ({ site }) => {
    if (site.slug !== 'cyberchief') throw new Error(`unexpected site ${site.slug}`);
    return {
      mode: 'normal',
      origin: 'http://127.0.0.1:4521',
      readerOrigin: 'http://127.0.0.1:4522',
      issueOwnerInvitation: async () => {
        const started = site2Pairing.start({ kind: 'owner-device', access: 'full', label: 'Site owner', confirm: 'in-hand', ttlMs: nodePairing.OWNER_INVITATION_TTL_MS });
        return { code: started.code, expiresAt: started.expiresAt, enrollmentId: started.enrollmentId };
      },
      cancelOwnerInvitation: (id) => { try { site2Pairing.cancel(id); } catch { /* closed */ } },
      ownerRingState: async () => (await site2.ownerKeys.status()).ringState,
      openAdminClaim: (record) => ownerRequest({ socketPath: site2Socket, op: 'admin-claim-open', record }),
      closeAdminClaim: (record) => ownerRequest({ socketPath: site2Socket, op: 'admin-claim-close', record }),
      ownerRingFingerprint: async () => {
        const status = await site2.ownerKeys.status();
        return status.ringState === 'pinned' ? status.head.ringId : null;
      },
      publicDeploy: (op, fields = {}) => deployRequest({ socketPath: site2Socket, op, ...fields }),
      stop: async () => {},
    };
  };
  const hostService = await startSiteHost({ firstPort: 4517, firstRepository: 'cybersader/first-site', registry, startSite, roots });
  clean.push(() => hostService.stop());
  await hostService.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });

  // Verify exact pre-session server state for both sites.
  const preSites = await hostService.list();
  expect(preSites.find((s) => s.slug === 'site-1')).toMatchObject({ layout: 'legacy', state: 'ready', mode: 'normal' });
  expect(preSites.find((s) => s.slug === 'cyberchief')).toMatchObject({ layout: 'cell', state: 'waiting-for-owner', owners: [], mode: 'normal' });
  expect((await site2.ownerKeys.status()).ringState).toBe('uninitialized');

  // Site 1 node (Iroh carrier + admin console).
  const site1Config = validateOwnerAlphaConfig(example);
  const site1DeviceStore = await openDeviceStore({ directory: path.join(root, 's1-devices'), ownerId: site1Config.owner.identity, clock: now });
  const site1Verifier = createDevicePrincipalAdapter({
    registry: site1DeviceStore.registry,
    now,
    audience: irohAudience(site1NodeId),
    requireChannelBinding: true,
  });
  const site1PublisherClient = publisherSigningFromSocket({ socketPath: site1Socket, ownerRequest });
  const adminConsole = createAdminConsole({
    siteAdmin: () => hostService,
    readRing: gatekeeperRing({ gatekeeper: site1PublisherClient, now }),
    certifySite: (slug) => site1PublisherClient.siteCertificate(slug),
    now,
  });
  const site1Commands = createOwnerCommands({
    config: site1Config,
    devicePrincipalAdapter: site1Verifier,
    approvals: createApprovalRelay({ publisher: site1PublisherClient }),
    adminConsole,
  });
  const site1Carrier = startIrohCarrier({
    endpoint: site1Endpoint,
    commands: site1Commands,
    verifier: site1Verifier,
    relay: 'none',
    enrollment: {
      policy: { nodeId: site1NodeId, publisher: site1Publisher, installationId: policy.installationId, site: 'site-1' },
      store: site1DeviceStore,
      socketPath: site1Socket,
      now,
    },
  });
  clean.push(() => site1Carrier.close());

  // Host-admin call adapter matching `cyberbaser publisher admin-setup`.
  const hostExchange = publisherCall(path.join(site1Owners.checkpointDirectory, 'host-approval.sock'));
  const hostEnv = { CYBERBASER_ENROLLMENT_TICKET: site1Carrier.ticket, CYBERBASER_SETUP_POLICY_DIGEST: sha256Hex(canonicalJson(policy)) };
  const hostCall = async (op, request) => {
    if (!op.startsWith('enroll-')) return hostExchange(op, request);
    return publisherEnrollmentCommand({ ...site1Owners, now, enrollment }, op, undefined, hostEnv);
  };

  async function makeVault(scope) {
    const ringStore = memoryBackend();
    const pairingStore = createDeviceStore(memoryBackend(), scope);
    const unlockProvider = createLocalUnlockProvider({ device: createDeviceKeyUnlockProvider() });
    await unlockProvider.defaultMethod();
    const controller = createController({
      client: createNodeClient({ carrier: nodeBindingsCarrier(), now }),
      store: pairingStore,
      ringStore,
      ringScope: scope,
      now,
      tapGate: createTapGate((event) => event?.tap === true),
      unlockProvider,
    });
    return { controller, ringStore, pairingStore };
  }

  async function enrollSite1Admin(vault) {
    let output = '';
    let review = null;
    await runHostAdminSetup({
      policy,
      call: hostCall,
      now,
      loadHostKey: () => host.cryptoKey,
      write(text) { output += text; },
      async wait() {
        const code = output.match(/Setup code: (cyberbaser-setup:v1\.\S+)/u)[1];
        const fp = output.match(/Profile fingerprint: ([a-f0-9]{4}(?: [a-f0-9]{4}){3})/u)[1];
        // Decode setup code into canonical .json (exact text confirm-admin.py writes to --profile-out).
        const profileJson = Buffer.from(code.slice('cyberbaser-setup:v1.'.length), 'base64url').toString('utf8');
        const ref = await vault.controller.enrollment.install(profileJson, fp);
        const info = await vault.controller.enrollment.inspect(ref);
        const ticket = await vault.controller.enrollment.prepare({ ref: info.ref, deviceLabel: 'computer' }, { tap: true });
        review = await vault.controller.enrollment.saveKit(ticket, async () => true);
      },
      async question() { return review.display; },
    });
    expect(await vault.controller.enrollment.status(review.B)).toBe(true);
    await vault.controller.enrollment.pair({ tap: true });
    return review;
  }

  return { root, clock, now, policy, site1, site2, hostService, fakeCf, deployService, headCommit, hostCall, makeVault, enrollSite1Admin };
}

test('Question 1: closed passkey window refuses admin-setup and enroll-window before session can start', async () => {
  const f = await buildTwoSiteFixture({ closedWindow: true });
  const status = await f.site1.ownerKeys.enrollment.operatorStatus();
  expect(status).toEqual({ mode: 'passkey', armed: true, pinned: false, window: null, pending: 0 });
  await expectRejected(f.site1.ownerKeys.enrollment.openWindow(15));
  await expectRejected(f.hostCall('enroll-link', {}));
  await expectRejected(runHostAdminSetup({
    policy: f.policy,
    call: f.hostCall,
    now: f.now,
    loadHostKey: () => host.cryptoKey,
    write: () => {},
    question: async () => '',
  }));
}, 30_000);

test('Question 1: Site 1 admin connects Cloudflare, runs Check only and Publish while Cyberchief stays waiting-for-owner; same vault cannot also claim Cyberchief, second vault can', async () => {
  const f = await buildTwoSiteFixture();
  const adminVault = await f.makeVault('vault:admin');
  await f.enrollSite1Admin(adminVault);

  // 1. Manage server shows Cyberchief in waiting-for-owner with publicWebsite not-connected.
  const initialSites = await adminVault.controller.server.sites();
  const cyberchiefBefore = initialSites.find((s) => s.slug === 'cyberchief');
  expect(cyberchiefBefore).toMatchObject({
    slug: 'cyberchief',
    label: 'Cyberchief',
    first: false,
    state: 'waiting-for-owner',
    mode: 'normal',
    ownerFingerprint: null,
    publicWebsite: { provider: 'cloudflare-workers-assets', connection: 'not-connected' },
  });

  // 2. Connect Cloudflare token while Cyberchief is STILL waiting-for-owner.
  const connected = await adminVault.controller.server.connectPublicWebsite('cyberchief', {
    provider: 'cloudflare-workers-assets',
    target: f.fakeCf.target,
    publicBaseUrl: 'https://cyberchief.example/',
    token: f.fakeCf.token,
  }, { tap: true });
  expect(connected.publicWebsite).toMatchObject({ connection: 'connected', target: f.fakeCf.target, publicBaseUrl: 'https://cyberchief.example/' });
  expect((await f.site2.ownerKeys.status()).ringState).toBe('uninitialized');

  // 3. Publish current version -> Check only (dryRun: true) succeeds with zero uploads.
  const prepared = await adminVault.controller.server.prepareRedeploy('cyberchief');
  expect(prepared.display).toMatchObject({
    site: 'cyberchief',
    worker: 'cyberchief',
    address: 'https://cyberchief.example/',
    commit: f.headCommit.slice(0, 12),
    subject: 'Initial Cyberchief starter posts',
  });
  const checked = await adminVault.controller.server.confirmRedeploy(prepared, { dryRun: true }, { tap: true });
  expect(checked).toMatchObject({ site: 'cyberchief', state: 'checked', commit: f.headCommit, fileCount: 2 });
  expect(f.fakeCf.versionCount()).toBe(0);

  // Fault documented: ManageServerModal keeps the same `prepared` after Check only,
  // but Check only consumed its one-use challenge so reusing it fails with deploy-refused.
  await expectRejected(
    adminVault.controller.server.confirmRedeploy(prepared, { expectArtifactDigest: checked.artifactDigest }, { tap: true }),
    { reason: 'deploy-refused' },
  );

  // 4. Fresh prepareRedeploy + Publish goes live on fake Cloudflare while Cyberchief is STILL waiting-for-owner!
  const fresh = await adminVault.controller.server.prepareRedeploy('cyberchief');
  const live = await adminVault.controller.server.confirmRedeploy(fresh, { expectArtifactDigest: checked.artifactDigest }, { tap: true });
  expect(live).toMatchObject({ site: 'cyberchief', state: 'public-live', commit: f.headCommit, artifactDigest: checked.artifactDigest });
  expect(f.fakeCf.versionCount()).toBe(1);
  expect(f.fakeCf.deploymentCount()).toBe(1);
  expect(new TextDecoder().decode(f.fakeCf.serve('/pub/Welcome').body)).toContain('Starter post.');

  // Cyberchief STILL has no owner ring pinned and remains waiting-for-owner.
  expect((await f.site2.ownerKeys.status()).ringState).toBe('uninitialized');
  const afterPublish = (await adminVault.controller.server.sites()).find((s) => s.slug === 'cyberchief');
  expect(afterPublish).toMatchObject({ state: 'waiting-for-owner', ownerFingerprint: null });
  expect(afterPublish.publicWebsite).toMatchObject({ connection: 'connected', liveCommit: f.headCommit });

  // 5. Same Obsidian vault CANNOT also claim Cyberchief as owner (one ring per vault).
  const invite = await adminVault.controller.server.inviteOwner('cyberchief', { tap: true });
  const link = setupFromLink(Object.fromEntries(new URL(invite.links.app).searchParams), false);
  await expectRejected(adminVault.controller.ring.prepareClaim(link, null, { tap: true }), { reason: 'ring-already-configured' });

  // 6. A second vault in the same browser workspace CAN claim Cyberchief with its own ring + recovery kit.
  const ownerVault = await f.makeVault('vault:cyberchief');
  const ownerTicket = await ownerVault.controller.ring.prepareClaim(link, null, { tap: true });
  const ownerState = await ownerVault.controller.ring.bootstrapWithClaim(ownerTicket, async () => true);
  expect(ownerState.head.ringId).toMatch(/^[0-9a-f]{64}$/u);
  expect((await f.site2.ownerKeys.status()).ringState).toBe('pinned');

  // Manage server on Site 1 admin vault now shows Cyberchief's owner key ring fingerprint.
  const afterClaim = (await adminVault.controller.server.sites()).find((s) => s.slug === 'cyberchief');
  expect(afterClaim.ownerFingerprint).toBe(shortFingerprint(ownerState.head.ringId));
}, 30_000);

test('Faults: missing renderer-pin.json is masked as public-website-unavailable; publicBaseUrl mismatch passes Connect & Check only and fails on Publish', async () => {
  // Fault 1: missing renderer-pin.json
  const f1 = await buildTwoSiteFixture({ withRender: false });
  const admin1 = await f1.makeVault('vault:admin1');
  await f1.enrollSite1Admin(admin1);
  await admin1.controller.server.connectPublicWebsite('cyberchief', {
    provider: 'cloudflare-workers-assets',
    target: f1.fakeCf.target,
    publicBaseUrl: 'https://cyberchief.example/',
    token: f1.fakeCf.token,
  }, { tap: true });
  const prep1 = await admin1.controller.server.prepareRedeploy('cyberchief');
  // Publisher throws renderer-pin-missing, which admin-console.js maps to public-website-unavailable.
  await expectRejected(admin1.controller.server.confirmRedeploy(prep1, { dryRun: true }, { tap: true }), { reason: 'public-website-unavailable' });

  // Fault 2: publicBaseUrl mismatch vs config.live.baseUrl
  const f2 = await buildTwoSiteFixture({ publicBaseUrl: 'https://cyberchief.example/' });
  const admin2 = await f2.makeVault('vault:admin2');
  await f2.enrollSite1Admin(admin2);
  // Connect accepts a different https://... URL than config.live.baseUrl without warning.
  await admin2.controller.server.connectPublicWebsite('cyberchief', {
    provider: 'cloudflare-workers-assets',
    target: f2.fakeCf.target,
    publicBaseUrl: 'https://wrong-address.example/',
    token: f2.fakeCf.token,
  }, { tap: true });
  // Check only ALSO succeeds without checking config.live.baseUrl!
  const prep2 = await admin2.controller.server.prepareRedeploy('cyberchief');
  expect((await admin2.controller.server.confirmRedeploy(prep2, { dryRun: true }, { tap: true })).state).toBe('checked');
  // Only Publish catches public-deploy-address-mismatch.
  const prep2b = await admin2.controller.server.prepareRedeploy('cyberchief');
  await expectRejected(admin2.controller.server.confirmRedeploy(prep2b, {}, { tap: true }), { reason: 'public-deploy-address-mismatch' });
}, 30_000);
