// Manage server from the plugin: ring-signed admin intents, admitted by site
// 1's node against site 1's ring (read through its real gatekeeper), carried
// out by the same site functions the Sites page calls. The added site's real
// gatekeeper seals its first-device claim to the requesting device.
import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signAdminIntent } from '../../../packages/signed-intent/src/admin-intent.js';
import { ringClaimMac } from '../../../packages/signed-intent/src/ring-claim.js';
import { approvalFor, intentDigest } from '../../obsidian-cyberbaser/src/core/signing.js';
import { createFirstOwnerRing, createRingDevice, prepareRecoveryKit, signRingEntry } from '../../obsidian-cyberbaser/src/core/ring-bootstrap.js';
import { ringKeyId } from '../../../packages/signed-intent/src/ring.js';
import { readRingReadOnly, RING_FILES } from '../src/publisher/owner-ring.js';
import { writePrivate } from '../src/publisher/owner-keys.js';
import { readHashPayload } from '../../obsidian-cyberbaser/src/core/browser-runtime.js';
import { createServerAdmin, memoryPins, shortFingerprint } from '../../obsidian-cyberbaser/src/core/server-admin.js';
import { setupFromLink } from '../../obsidian-cyberbaser/src/core/setup-link.js';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { OwnerAlphaError } from '../src/errors.js';
import { publisherSigningFromSocket } from '../src/core/approvals.js';
import { createOwnerCommands } from '../src/core/commands.js';
import { createPairingManager, OWNER_INVITATION_TTL_MS } from '../src/core/pairing.js';
import { ownerRequest } from '../src/publisher/owner-control.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { removeTree } from '../src/safe-remove.js';
import { createAdminConsole, gatekeeperRing } from '../src/sites/admin-console.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { randomBytes } from 'node:crypto';
import { ed25519FromSeed, signStatement } from '../../../packages/signed-intent/src/index.js';
import { startSiteHost } from '../src/sites/host.js';
import { openSiteRegistry } from '../src/sites/registry.js';

const example = JSON.parse(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).text());
const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });

function fakeRoots(base) {
  return {
    appRoot: path.join(base, 'opt/cyberbaser'), nodeHome: path.join(base, 'var/lib/cyberbaser'),
    nodeConfig: path.join(base, 'var/lib/cyberbaser/config'), notes: path.join(base, 'shared/notes'),
    mirrorParent: path.join(base, 'shared/mirror'), nodeRun: path.join(base, 'run/cyberbaser'),
    publisherHome: path.join(base, 'publisher'), publisherRun: path.join(base, 'run/publisher'),
    publisherCheckpoint: path.join(base, 'publisher-checkpoint'), publisherConfig: path.join(base, 'publisher-config'),
  };
}

async function server() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-admin-'));
  clean.push(() => removeTree(root));
  const ipc = async (name) => { const dir = path.join(root, name); await mkdir(dir, { mode: 0o700 }); return path.join(dir, 'pub.sock'); };
  const logs = [];
  const log = (line) => logs.push(String(line));
  // Site 1's gatekeeper and the administrator's ring (one device, as the plugin makes it).
  const site1Owners = { directory: path.join(root, 's1-owners'), checkpointDirectory: path.join(root, 's1-checkpoint') };
  const site1Socket = await ipc('ipc1');
  // Site 1's gatekeeper certifies the added site's gatekeeper key; the
  // publisher process supplies it from that gatekeeper's own state.
  const gatekeeperKeys = new Map();
  const site1 = await startOwnerServices({ owners: { ...site1Owners, siteGatekeepers: async (slug) => gatekeeperKeys.get(slug) ?? null },
    socketPath: site1Socket, uid: process.getuid(), log });
  clean.push(() => site1.close());
  const adminRing = await createFirstOwnerRing({ sites: [site1.ownerKeys.publisher] });
  await site1.ownerKeys.importHistory(adminRing.publicHandoff.history, { pin: adminRing.publicHandoff.fingerprint });
  // The added site's gatekeeper, launched with site 1's ring as its administrator.
  const siteBSocket = await ipc('ipc2');
  const siteBOptions = { owners: { directory: path.join(root, 'b-owners'), checkpointDirectory: path.join(root, 'b-checkpoint'),
    admin: { ring: site1Owners, site: 'cyberchief' } }, socketPath: siteBSocket, uid: process.getuid(), log };
  const siteB = await startOwnerServices(siteBOptions);
  clean.push(() => siteB.close());
  gatekeeperKeys.set('cyberchief', siteB.ownerKeys.publisher);
  const failNextInvite = { value: false };

  const roots = fakeRoots(path.join(root, 'host'));
  for (const dir of [roots.appRoot, path.join(roots.appRoot, '.workspace'), roots.nodeHome, roots.nodeConfig, roots.notes]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const pairings = new Map();
  const startSite = async ({ site }) => {
    const pairing = createPairingManager({ ownerId: `owner-${site.slug}`, store: { enrol: async () => ({ keyId: 'device-1' }) } });
    pairing.attachNode({ nodeId: 'b'.repeat(64), ticket: `ticket${site.slug.replaceAll('-', '')}` });
    pairings.set(site.slug, pairing);
    const socket = site.slug === 'cyberchief' ? siteBSocket : null;
    return { mode: 'setup', origin: 'http://127.0.0.1:9', readerOrigin: null, setupLink: () => 'http://127.0.0.1:9/setup',
      issueOwnerInvitation: async () => {
        if (failNextInvite.value) { failNextInvite.value = false; throw new Error('synthetic failure'); }
        const started = pairing.start({ kind: 'owner-device', access: 'full', label: 'Site owner', confirm: 'in-hand', ttlMs: OWNER_INVITATION_TTL_MS });
        return { code: started.code, expiresAt: started.expiresAt, enrollmentId: started.enrollmentId };
      },
      cancelOwnerInvitation: (id) => { try { pairing.cancel(id); } catch { /* closed */ } },
      ownerRingState: async () => (socket === null ? 'unavailable' : (await siteB.ownerKeys.status()).ringState),
      ...(socket === null ? {} : {
        openAdminClaim: (record) => ownerRequest({ socketPath: socket, op: 'admin-claim-open', record }),
        closeAdminClaim: (record) => ownerRequest({ socketPath: socket, op: 'admin-claim-close', record }),
        ownerRingFingerprint: async () => { const status = await siteB.ownerKeys.status(); return status.ringState === 'pinned' ? status.head.ringId : null; },
        publicDeploy: (op, fields = {}) => deployRequest({ socketPath: socket, op, ...fields }),
      }),
      stop: async () => {} };
  };
  const host = await startSiteHost({ firstPort: 4517, registry: openSiteRegistry({ file: path.join(roots.nodeConfig, 'sites.json'), clock: () => 5 }),
    startSite, roots, log });
  clean.push(() => host.stop());

  // Site 1's node: the console, behind the same device commands the carrier serves.
  const config = validateOwnerAlphaConfig(example);
  const site1Gatekeeper = publisherSigningFromSocket({ socketPath: site1Socket, ownerRequest });
  const adminConsole = createAdminConsole({ siteAdmin: () => host, readRing: gatekeeperRing({ gatekeeper: site1Gatekeeper }),
    certifySite: (slug) => site1Gatekeeper.siteCertificate(slug) });
  const adapter = { ownerId: config.owner.identity, isVerified: (p) => p?.verified === true, hasGrant: (p, g) => p.grants.includes(g),
    consumeRequest: () => true };
  const commandsFor = (consoleOrNull) => createOwnerCommands({ config, projectRoot: root, devicePrincipalAdapter: adapter,
    lookupJob: async () => null, adminConsole: consoleOrNull });
  const commands = commandsFor(adminConsole);
  const principal = (kind = 'owner-device', grants = ['read', 'publish']) => ({ method: 'device-key', actor: { kind }, id: config.owner.identity,
    keyId: 'paired-device', verified: true, grants });
  // A wire round trip: only JSON crosses, like the Iroh carrier.
  const wire = (value) => JSON.parse(JSON.stringify(value));
  const sent = [];
  const request = (cmds = commands, who = principal()) => async (name, input) => {
    sent.push({ name, input: wire(input) });
    const reply = wire(await cmds[name](wire(input), who));
    sent.push({ name, reply });
    return reply;
  };
  const adminIdentity = { joined: true, pendingClaim: false, publisher: site1.ownerKeys.publisher, keyId: adminRing.device.keyId };
  const client = (overrides = {}) => createServerAdmin({ request: request(), ring: { identity: async () => adminIdentity,
    signAdmin: (intent) => signAdminIntent(adminRing.device.privateKey, intent) }, ...overrides });
  return { root, siteBSocket, gatekeeperKeys, site1Owners, siteBOptions, failNextInvite, site1, siteB, host, commands, commandsFor, principal, request, client, adminRing, adminIdentity, logs, sent, wire };
}

test('the administrator adds, pauses and resumes a site from the plugin, through the same site functions', async () => {
  const s = await server();
  const admin = s.client();
  expect(await admin.sites()).toEqual([{ slug: 'site-1', label: 'First site', first: true, state: 'ready', mode: 'normal', repository: null, ownerFingerprint: null }]);
  expect(await admin.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: 'Dad' }, 'tap')).toEqual({ site: 'cyberchief' });
  expect((await s.host.list()).find((site) => site.slug === 'cyberchief')).toMatchObject({ state: 'setting-up', mode: 'setup', owners: ['Dad'] });
  // The same refusals the Sites page shows, by name.
  await expect(admin.addSite({ label: 'Cyberchief', repository: 'someone/else' }, 'tap')).rejects.toMatchObject({ code: 'site-exists' });
  expect(await admin.pause('cyberchief', 'tap')).toEqual({ site: 'cyberchief', state: 'paused' });
  expect((await s.host.list()).find((site) => site.slug === 'cyberchief').state).toBe('paused');
  expect(await admin.resume('cyberchief', 'tap')).toEqual({ site: 'cyberchief', state: 'ready' });
  // Site 1 is never paused from here.
  await expect(admin.pause('site-1', 'tap')).rejects.toMatchObject({ code: 'admin-refused' });
});

test('a non-admin device, a site B device and a site B node are refused', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  // Paired to site 1 but not an owner device that publishes: the generic refusal, before any console work.
  for (const who of [s.principal('agent', ['propose']), s.principal('owner-device', ['read'])]) {
    await expect(s.commands.readServerAdmin({ sites: true }, who)).rejects.toMatchObject({ code: 'invalid-session' });
    await expect(s.commands.readAdminChallenge({ admin: true }, who)).rejects.toMatchObject({ code: 'invalid-session' });
  }
  // Site B's own node has no admin console at all.
  await expect(s.commandsFor(null).readServerAdmin({ sites: true }, s.principal())).rejects.toMatchObject({ code: 'admin-unavailable' });
  // A device of site B's ring: its plugin sees a different server and signs nothing.
  const siteBRing = await createFirstOwnerRing({ sites: [s.siteB.ownerKeys.publisher] });
  const siteBIdentity = { joined: true, publisher: s.siteB.ownerKeys.publisher, keyId: siteBRing.device.keyId };
  let signedBy = 0;
  const wrongServer = s.client({ ring: { identity: async () => siteBIdentity, signAdmin: async () => { signedBy += 1; return 'x'; } } });
  await expect(wrongServer.pause('cyberchief', 'tap')).rejects.toMatchObject({ reason: 'admin-wrong-server' });
  expect(signedBy).toBe(0);
  // Even when it signs for site 1 deliberately, site 1's ring does not hold its key.
  const challenge = await s.commands.readAdminChallenge({ admin: true }, s.principal());
  const intent = { v: 1, kind: 'site-pause', admin: challenge.admin, keyId: siteBRing.device.keyId, nonce: challenge.nonce,
    issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, subject: { site: 'cyberchief' } };
  await expect(s.commands.submitAdminRequest({ intent, signature: await signAdminIntent(siteBRing.device.privateKey, intent) }, s.principal()))
    .rejects.toMatchObject({ code: 'admin-refused' });
  // No unsigned path: a request without a signature is refused too.
  await expect(s.commands.submitAdminRequest({ intent }, s.principal())).rejects.toMatchObject({ code: 'admin-refused' });
  expect((await s.host.list()).find((site) => site.slug === 'cyberchief').state).toBe('setting-up');
});

test('a replayed admin intent is refused by the node and by the added site gatekeeper', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  await s.client().pause('cyberchief', 'tap');
  const first = s.sent.find((entry) => entry.name === 'submitAdminRequest' && entry.input).input;
  await s.host.setPaused('cyberchief', false);
  await expect(s.commands.submitAdminRequest(first, s.principal())).rejects.toMatchObject({ code: 'admin-refused' });
  expect((await s.host.list()).find((site) => site.slug === 'cyberchief').state).toBe('ready');
  // The invitation request: the gatekeeper opens a claim once per signed request.
  await s.client().inviteOwner('cyberchief', 'tap');
  const invite = s.sent.filter((entry) => entry.name === 'submitAdminRequest' && entry.input).at(-1).input;
  await expect(s.commands.submitAdminRequest(invite, s.principal())).rejects.toMatchObject({ code: 'admin-refused' });
  await expect(s.siteB.ownerKeys.adminClaimOpen(invite)).rejects.toMatchObject({ details: { reason: 'admin-replay' } });
  // Signed for another site: this gatekeeper refuses it.
  const challenge = await s.commands.readAdminChallenge({ admin: true }, s.principal());
  const other = { ...invite.intent, nonce: challenge.nonce, issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt,
    subject: { ...invite.intent.subject, site: 'other-notes' } };
  await expect(s.siteB.ownerKeys.adminClaimOpen({ intent: other, signature: await signAdminIntent(s.adminRing.device.privateKey, other) }))
    .rejects.toMatchObject({ details: { reason: 'admin-wrong-site' } });
});

test('Invite owner from the plugin returns a usable link while logging nothing; the administrator cannot publish there', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const consoleLines = [];
  const originals = {};
  for (const name of ['log', 'error', 'warn', 'info', 'debug']) {
    originals[name] = console[name];
    console[name] = (...args) => consoleLines.push(args.map(String).join(' '));
  }
  let invite;
  try { invite = await s.client().inviteOwner('cyberchief', 'tap'); }
  finally { Object.assign(console, originals); }
  // The app link and the browser-workspace link name the same setup.
  const app = new URL(invite.links.app);
  expect(app.protocol).toBe('obsidian:');
  const params = Object.fromEntries(new URLSearchParams(app.search));
  const link = setupFromLink(params, false);
  expect(link).toMatchObject({ publisher: s.siteB.ownerKeys.publisher, siteName: 'Cyberchief' });
  expect(link.claim).toMatch(/^[0-9a-f]{64}$/u);
  const browser = readHashPayload(invite.links.browser);
  expect(browser.action).toBe('cyberbaser-setup');
  expect(browser.params).toEqual({ action: 'cyberbaser-setup', ...params });
  // Nothing logged anywhere: not the code, not the claim, not the link.
  for (const line of [...consoleLines, ...s.logs]) {
    for (const secret of [params.p, params.k, invite.links.app]) expect(line.includes(secret)).toBe(false);
  }
  // The node only ever carried the claim sealed: it is in no request or reply in the clear.
  expect(JSON.stringify(s.sent).includes(params.k)).toBe(false);
  // Usable: the new owner's device claims site B's gatekeeper with it.
  const owner = await createFirstOwnerRing({ sites: [link.publisher] });
  const mac = await ringClaimMac(link.claim, link.publisher, owner.publicHandoff.fingerprint);
  await s.siteB.ownerKeys.claimRing(owner.publicHandoff.history, mac);
  expect((await s.siteB.ownerKeys.status()).ringState).toBe('pinned');
  // Once the site has its owner, no further invitation is made.
  await expect(s.client().inviteOwner('cyberchief', 'tap')).rejects.toMatchObject({ code: 'site-has-owner' });

  // The administrator's ring key cannot publish to the added site: an admin
  // record is no publish approval, and the admin key is not in site B's ring.
  const adminRecord = s.sent.find((entry) => entry.name === 'submitAdminRequest' && entry.input).input;
  const target = { remote: 'https://github.com/cybersader/cyberchief.git', branch: 'main' };
  await expect(s.siteB.ownerKeys.admitPublish({ intent: adminRecord.intent, approval: { type: 'ed25519', signature: adminRecord.signature } }, target))
    .rejects.toMatchObject({ code: 'owner-approval-invalid' });
  const challenge = await s.siteB.ownerKeys.challenge();
  const person = { name: 'Admin', email: 'admin@example.invalid', time: 1_800_000_000, tz: '+0000' };
  const publish = { v: 1, kind: 'publish', publisher: s.siteB.ownerKeys.publisher, keyId: s.adminRing.device.keyId, nonce: challenge.nonce,
    issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, target, base: '1'.repeat(40),
    commit: { author: person, committer: person, message: 'Edit a.md\n' },
    changes: [{ path: 'a.md', before: null, after: { mode: '100644', sha256: 'c'.repeat(64) } }] };
  const approval = await approvalFor(s.adminRing.device.privateKey, await intentDigest(publish));
  await expect(s.siteB.ownerKeys.admitPublish({ intent: publish, approval }, target))
    .rejects.toMatchObject({ code: 'owner-approval-invalid', details: { reason: 'unknown-key' } });
});

const claimFile = (s) => path.join(s.siteBOptions.owners.checkpointDirectory, 'first-device-claim.json');
const exists = (file) => stat(file).then(() => true, () => false);

test('Cancel invitation and a failed invitation both close the gatekeeper claim', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const admin = s.client();
  const invite = await admin.inviteOwner('cyberchief', 'tap');
  expect(await exists(claimFile(s))).toBe(true);
  expect(await admin.revokeInvitation('cyberchief', 'tap')).toEqual({ site: 'cyberchief', revoked: true, claimClosed: true });
  expect(await exists(claimFile(s))).toBe(false);
  // The cancelled link cannot claim the site any more.
  const link = setupFromLink(Object.fromEntries(new URL(invite.links.app).searchParams), false);
  const owner = await createFirstOwnerRing({ sites: [link.publisher] });
  await expect(s.siteB.ownerKeys.claimRing(owner.publicHandoff.history,
    await ringClaimMac(link.claim, link.publisher, owner.publicHandoff.fingerprint))).rejects.toMatchObject({ details: { reason: 'claim-not-open' } });
  // The pairing code half fails after the claim opened: the claim is closed again.
  s.failNextInvite.value = true;
  await expect(admin.inviteOwner('cyberchief', 'tap')).rejects.toMatchObject({ code: 'admin-refused' });
  expect(await exists(claimFile(s))).toBe(false);
  // A close token or revoke for another claim closes nothing it should not.
  expect(await s.siteB.ownerKeys.adminClaimClose({ closeToken: 'a'.repeat(64) })).toEqual({ closed: false });
});

test('the added gatekeeper reads site 1 read only, keeps used requests across a restart, and follows publish admission in recovery', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const listing = async () => (await Promise.all([s.site1Owners.directory, s.site1Owners.checkpointDirectory].map(async (dir) =>
    (await readdir(dir)).sort().map((name) => `${dir}/${name}`)))).flat();
  const before = await listing();
  const beforeBytes = await Promise.all(before.map((file) => readFile(file).catch(() => null)));
  await s.client().inviteOwner('cyberchief', 'tap');
  expect(await listing()).toEqual(before);
  expect(await Promise.all(before.map((file) => readFile(file).catch(() => null)))).toEqual(beforeBytes);
  // A missing ring is refused without creating anything.
  const ghost = { directory: path.join(s.root, 'ghost-owners'), checkpointDirectory: path.join(s.root, 'ghost-checkpoint') };
  await expect(readRingReadOnly(ghost)).rejects.toMatchObject({ details: { reason: 'admin-ring-unavailable' } });
  expect(await exists(ghost.directory) || await exists(ghost.checkpointDirectory)).toBe(false);

  // Used requests survive a gatekeeper restart.
  const record = s.sent.filter((entry) => entry.name === 'submitAdminRequest' && entry.input).at(-1).input;
  await s.siteB.close();
  const restarted = await startOwnerServices(s.siteBOptions);
  clean.push(() => restarted.close());
  await expect(restarted.ownerKeys.adminClaimOpen(record)).rejects.toMatchObject({ details: { reason: 'admin-replay' } });

  // A pending recovery the checkpoint never observed: refused, as publishing is.
  const checkpointPath = path.join(s.site1Owners.checkpointDirectory, RING_FILES.checkpoint);
  const view = await readRingReadOnly(s.site1Owners);
  const kit = await crypto.subtle.importKey('pkcs8', Buffer.from(s.adminRing.recoveryKit, 'base64url'), 'Ed25519', false, ['sign']);
  const history = JSON.parse(await readFile(path.join(s.site1Owners.directory, RING_FILES.history), 'utf8'));
  const next = await createRingDevice();
  const { recoveryKey } = await prepareRecoveryKit();
  const recoveryKeyId = await ringKeyId({ type: 'ed25519', publicKey: history[0].body.recoveryKey });
  const start = await signRingEntry({ v: 1, ringId: view.state.head.ringId, seq: 1, prev: view.state.head.hash, kind: 'recovery-start',
    body: { device: { type: next.type, publicKey: next.publicKey }, recoveryKey }, signer: recoveryKeyId }, kit);
  await s.site1.ownerKeys.importHistory([...history, start]);
  expect((await readRingReadOnly(s.site1Owners)).state.pendingRecovery).not.toBeNull();
  const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
  await writePrivate(checkpointPath, { ...checkpoint, observations: [] });
  await expect(readRingReadOnly(s.site1Owners)).rejects.toMatchObject({ details: { reason: 'admin-ring-observation-missing' } });
  await expect(s.site1.ownerKeys.status()).resolves.toMatchObject({ ringState: 'unavailable' });
});

test('once the owner pins, Manage server shows their key ring fingerprint for the administrator to compare', async () => {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const admin = s.client();
  expect((await admin.sites()).find((site) => site.slug === 'cyberchief').ownerFingerprint).toBeNull();
  const invite = await admin.inviteOwner('cyberchief', 'tap');
  const link = setupFromLink(Object.fromEntries(new URL(invite.links.app).searchParams), false);
  const owner = await createFirstOwnerRing({ sites: [link.publisher] });
  await s.siteB.ownerKeys.claimRing(owner.publicHandoff.history, await ringClaimMac(link.claim, link.publisher, owner.publicHandoff.fingerprint));
  expect((await admin.sites()).find((site) => site.slug === 'cyberchief').ownerFingerprint)
    .toBe(shortFingerprint(owner.publicHandoff.fingerprint));
  expect(shortFingerprint(owner.publicHandoff.fingerprint)).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/u);
});

async function publicWebsiteFixture() {
  const s = await server();
  await s.host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const fake = createFakeCloudflare({ publicBaseUrl: 'https://cyberchief.example/' });
  const service = await createPublicDeploy({ directory: path.join(s.root, 'b-deploy'), providerName: 'cloudflare-workers-assets',
    http: fake.http, sleep: async () => {}, liveDelayMs: 0 });
  // A deployer stand-in: the head commit, and redeploys recorded as asked.
  const head = 'c'.repeat(40);
  const redeploys = [];
  const branch = { head, subject: 'Add the spring newsletter' };
  const deployJob = Object.assign(async () => { throw new Error('not in this test'); }, {
    head: async () => branch.head,
    headSubject: async () => branch.subject,
    redeploy: async (commit, target, generation, options) => {
      if (commit !== branch.head) throw new OwnerAlphaError('public-deploy-superseded', 'newer');
      redeploys.push({ commit, target, generation, ...(options?.dryRun || options?.expectArtifactDigest ? { options } : {}) });
      return options?.dryRun ? { state: 'checked', commit, artifactDigest: `sha256:${'d'.repeat(64)}`, fileCount: 3, files: [] } : { state: 'public-live', commit };
    },
  });
  const control = await startDeployControl({ socketPath: s.siteBSocket, service, ownerKeys: s.siteB.ownerKeys, site: 'cyberchief', deployJob });
  clean.push(() => control.close());
  const choice = { provider: 'cloudflare-workers-assets', target: fake.target, publicBaseUrl: 'https://cyberchief.example/', token: fake.token };
  return { s, fake, service, control, choice, head, redeploys, branch };
}

// A node that answers readPublicSealKey with its own key: the request goes
// through the real commands, then the reply is replaced.
function substituting(s, replace) {
  const real = s.request();
  return async (name, input) => {
    const reply = await real(name, input);
    return name === 'readPublicSealKey' ? replace(reply) : reply;
  };
}

function forgedStatement(reply, seed = randomBytes(32)) {
  const publisher = Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex');
  const body = { ...reply.statement.body, publisher };
  return { seed, publisher, statement: { body, signature: signStatement(body, seed) } };
}

test('the administrator connects a site\'s public website: the token is sealed to the certified gatekeeper and never crosses the node', async () => {
  const { s, fake, service, choice } = await publicWebsiteFixture();
  const admin = s.client();
  const before = (await admin.sites()).find((site) => site.slug === 'cyberchief');
  expect(before.publicWebsite).toMatchObject({ provider: 'cloudflare-workers-assets', connection: 'not-connected' });
  const reply = await admin.connectPublicWebsite('cyberchief', choice, 'tap');
  expect(reply.publicWebsite).toMatchObject({ connection: 'connected', target: fake.target });
  expect((await service.status()).connection).toBe('connected');
  expect(JSON.stringify(s.sent)).not.toContain(fake.token);
  const record = s.sent.filter((entry) => entry.name === 'submitAdminRequest' && entry.input).at(-1).input;
  await expect(s.commands.submitAdminRequest(record, s.principal())).rejects.toMatchObject({ code: 'admin-refused' });
  const outsider = await createFirstOwnerRing({ sites: [s.site1.ownerKeys.publisher] });
  const forged = { ...record.intent, keyId: outsider.device.keyId };
  await expect(deployRequest({ socketPath: s.siteBSocket, op: 'connect',
    record: { intent: forged, signature: await signAdminIntent(outsider.device.privateKey, forged) } })).rejects.toMatchObject({ code: 'deploy-refused' });
  await admin.disconnectPublicWebsite('cyberchief', 'tap');
  await expect(admin.connectPublicWebsite('cyberchief', { ...choice, token: 'W'.repeat(40) }, 'tap')).rejects.toMatchObject({ code: 'public-deploy-unauthorized' });
});

test('first use: a node that substitutes its own sealing key, with or without a certificate, gets nothing sealed', async () => {
  const { s, choice } = await publicWebsiteFixture();
  let signs = 0;
  const ring = { identity: async () => s.adminIdentity, signAdmin: (intent) => { signs += 1; return signAdminIntent(s.adminRing.device.privateKey, intent); } };
  // Self-signed substitute, keeping site 1's real certificate for the real key.
  const keepCertificate = s.client({ ring, request: substituting(s, (reply) => ({ ...reply, statement: forgedStatement(reply).statement })) });
  await expect(keepCertificate.connectPublicWebsite('cyberchief', choice, 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  // Self-signed substitute with a matching self-made "certificate".
  const selfCertified = s.client({ ring, request: substituting(s, (reply) => {
    const forged = forgedStatement(reply);
    const certificate = { ...reply.certificate.body, publisher: forged.publisher };
    return { statement: forged.statement, certificate: { body: certificate, signature: signStatement(certificate, forged.seed) } };
  }) });
  await expect(selfCertified.connectPublicWebsite('cyberchief', choice, 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  // No certificate at all.
  const none = s.client({ ring, request: substituting(s, (reply) => ({ statement: reply.statement })) });
  await expect(none.connectPublicWebsite('cyberchief', choice, 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  expect(signs).toBe(0);
});

test('reconnect: a changed gatekeeper key is refused even when site 1 certifies it, and a substitute is refused too', async () => {
  const { s, choice } = await publicWebsiteFixture();
  const pins = memoryPins();
  let signs = 0;
  const ring = { identity: async () => s.adminIdentity, signAdmin: (intent) => { signs += 1; return signAdminIntent(s.adminRing.device.privateKey, intent); } };
  await s.client({ ring, pins }).connectPublicWebsite('cyberchief', choice, 'tap');
  const connected = signs;
  // The node offers a different, self-signed key on the next connect.
  const substitute = s.client({ ring, pins, request: substituting(s, (reply) => ({ ...reply, statement: forgedStatement(reply).statement })) });
  await expect(substitute.connectPublicWebsite('cyberchief', choice, 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  // Site 1 now certifies another key for the site (a replaced gatekeeper): this device still refuses until its pin is cleared.
  const changed = s.client({ ring, pins, request: substituting(s, (reply) => {
    const forged = forgedStatement(reply);
    const certificate = { ...reply.certificate.body, publisher: forged.publisher };
    return { statement: forged.statement, certificate: { body: certificate, signature: s.site1.ownerKeys.signStatement(certificate) } };
  }) });
  await expect(changed.connectPublicWebsite('cyberchief', choice, 'tap')).rejects.toMatchObject({ reason: 'public-website-key-changed' });
  expect(signs).toBe(connected);
});

test('Publish current version signs only a challenge from the certified, pinned gatekeeper, used once and only at its generation', async () => {
  const { s, fake, service, choice, head, redeploys } = await publicWebsiteFixture();
  const pins = memoryPins();
  let signs = 0;
  const ring = { identity: async () => s.adminIdentity, signAdmin: (intent) => { signs += 1; return signAdminIntent(s.adminRing.device.privateKey, intent); } };
  await s.client({ ring, pins }).connectPublicWebsite('cyberchief', choice, 'tap');
  const connected = signs;
  // A node that raises the generation in the challenge, keeping the real signature: refused before signing.
  const raised = s.client({ ring, pins, request: substitutingChallenge(s, (reply) => ({ ...reply,
    challenge: { ...reply.challenge, body: { ...reply.challenge.body, generation: reply.challenge.body.generation + 1 } } })) });
  await expect(raised.publishCurrentVersion('cyberchief', 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  // A node that forges the whole challenge with its own key: refused before signing.
  const forged = s.client({ ring, pins, request: substitutingChallenge(s, (reply) => {
    const seed = randomBytes(32);
    const body = { ...reply.challenge.body, publisher: Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex'), generation: 7 };
    return { ...reply, challenge: { body, signature: signStatement(body, seed) } };
  }) });
  await expect(forged.publishCurrentVersion('cyberchief', 'tap')).rejects.toMatchObject({ reason: 'public-website-unverified' });
  expect(signs).toBe(connected);
  // The genuine challenge: signed, used once.
  const reply = await s.client({ ring, pins }).publishCurrentVersion('cyberchief', 'tap');
  expect(reply).toMatchObject({ site: 'cyberchief', state: 'public-live', commit: head });
  expect(redeploys).toEqual([{ commit: head, target: { provider: 'cloudflare-workers-assets', target: fake.target,
    publicBaseUrl: 'https://cyberchief.example/' }, generation: 0 }]);
  const record = s.sent.filter((entry) => entry.name === 'submitAdminRequest' && entry.input).at(-1).input;
  await expect(deployRequest({ socketPath: s.siteBSocket, op: 'redeploy', record })).rejects.toMatchObject({ code: 'deploy-refused' });
  // A challenge issued before a restore is refused when it arrives after it.
  const stale = await deployRequest({ socketPath: s.siteBSocket, op: 'redeploy-challenge' });
  await service.deploy({ snapshot: [{ path: 'index.html', bytes: Buffer.from('<html>1</html>') }], commit: 'a'.repeat(40), expectedBaseUrl: choice.publicBaseUrl });
  const second = await service.deploy({ snapshot: [{ path: 'index.html', bytes: Buffer.from('<html>2</html>') }], commit: 'b'.repeat(40), expectedBaseUrl: choice.publicBaseUrl });
  await service.rollback({ target: fake.target, expectedActive: second.versionId, restore: (await service.status()).previous.versionId });
  const late = s.client({ ring, pins, request: substitutingChallenge(s, (current) => ({ ...current, challenge: stale })) });
  await expect(late.publishCurrentVersion('cyberchief', 'tap')).rejects.toMatchObject({ code: 'public-deploy-withdrawn' });
  expect(redeploys).toHaveLength(1);
});

function substitutingChallenge(s, replace) {
  const real = s.request();
  return async (name, input) => {
    const reply = await real(name, input);
    return name === 'readPublicRedeployChallenge' ? replace(reply) : reply;
  };
}

test('Publish current version: the certified version is fetched and shown before the tap, and the tap signs exactly that', async () => {
  const { s, choice, head, redeploys, branch } = await publicWebsiteFixture();
  const pins = memoryPins();
  let signs = 0;
  const ring = { identity: async () => s.adminIdentity, signAdmin: (intent) => { signs += 1; return signAdminIntent(s.adminRing.device.privateKey, intent); } };
  const admin = s.client({ ring, pins });
  await admin.connectPublicWebsite('cyberchief', choice, 'tap');
  const before = signs;
  // Prepare: verified and shown, nothing signed.
  const prepared = await admin.prepareRedeploy('cyberchief');
  expect(prepared.display).toMatchObject({ site: 'cyberchief', worker: 'cyberchief', address: 'https://cyberchief.example/',
    commit: head.slice(0, 12), subject: 'Add the spring newsletter' });
  expect(signs).toBe(before);
  // Check only, then an expected digest: both signed into exactly the prepared challenge (one use each).
  expect(await admin.confirmRedeploy(prepared, { dryRun: true }, 'tap')).toMatchObject({ state: 'checked', fileCount: 3 });
  expect(redeploys.at(-1).options).toEqual({ expectArtifactDigest: null, dryRun: true });
  await expect(admin.confirmRedeploy(prepared, {}, 'tap')).rejects.toMatchObject({ code: 'deploy-refused' });
  const again = await admin.prepareRedeploy('cyberchief');
  await admin.confirmRedeploy(again, { expectArtifactDigest: `sha256:${'e'.repeat(64)}` }, 'tap');
  expect(redeploys.at(-1).options).toEqual({ expectArtifactDigest: `sha256:${'e'.repeat(64)}`, dryRun: false });
  // The head moves after the version was shown: the tap signs the shown commit, which is refused; prepare again.
  const shown = await admin.prepareRedeploy('cyberchief');
  branch.head = 'f'.repeat(40);
  await expect(admin.confirmRedeploy(shown, {}, 'tap')).rejects.toMatchObject({ code: 'public-deploy-superseded' });
  expect((await admin.prepareRedeploy('cyberchief')).display.commit).toBe('f'.repeat(12));
  // An expired confirmation is refused before anything is signed.
  const old = await admin.prepareRedeploy('cyberchief');
  const signed = signs;
  await expect(admin.confirmRedeploy(old, {}, 'tap', old.challenge.expiresAt + 1)).rejects.toMatchObject({ reason: 'public-redeploy-expired' });
  await expect(admin.confirmRedeploy(old, { expectArtifactDigest: 'sha256:nope' }, 'tap')).rejects.toMatchObject({ reason: 'public-deploy-digest-invalid' });
  expect(signs).toBe(signed);
});
