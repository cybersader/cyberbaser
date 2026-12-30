// Manage server, end to end: this plugin's controller over a real Iroh
// carrier to site 1's node, which admits ring-signed admin intents against
// site 1's real gatekeeper, and an added site's real gatekeeper that seals
// its first-device claim to this device.
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateOwnerAlphaConfig } from '../../owner-alpha/src/config.js';
import { createApprovalRelay, publisherSigningFromSocket } from '../../owner-alpha/src/core/approvals.js';
import { createOwnerCommands } from '../../owner-alpha/src/core/commands.js';
import { openDeviceStore } from '../../owner-alpha/src/core/device-store.js';
import * as nodePairing from '../../owner-alpha/src/core/pairing.js';
import { createDevicePrincipalAdapter } from '../../owner-alpha/src/core/principal.js';
import { bindEndpoint, CMD_ALPN, connectToNode, irohAudience, PAIR_ALPN, startIrohCarrier } from '../../owner-alpha/src/iroh-carrier.js';
import { ownerRequest } from '../../owner-alpha/src/publisher/owner-control.js';
import { startOwnerServices } from '../../owner-alpha/src/publisher/owner-services.js';
import { removeTree } from '../../owner-alpha/src/safe-remove.js';
import { createAdminConsole, gatekeeperRing } from '../../owner-alpha/src/sites/admin-console.js';
import { startSiteHost } from '../../owner-alpha/src/sites/host.js';
import { openSiteRegistry } from '../../owner-alpha/src/sites/registry.js';
import { createNodeClient } from '../src/core/client.js';
import { createController, messageFor } from '../src/core/controller.js';
import { createDeviceStore, memoryBackend } from '../src/core/device-store.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { ownerInvitationLinks } from '../src/core/server-admin.js';
import { setupFromLink } from '../src/core/setup-link.js';
import { createTapGate } from '../src/core/tap.js';

const cleanup = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });
const fingerTaps = new WeakSet();
const finger = () => { const tap = { finger: true }; fingerTaps.add(tap); return tap; };

function nodeBindingsCarrier() {
  return {
    async open(secret, ticket, alpn) {
      const session = await connectToNode({ secretKey: Buffer.from(secret), ticket, alpn });
      return {
        nodeId: () => session.nodeId,
        endpointId: () => session.clientEndpointId,
        async exchange(bytes) {
          const stream = await session.connection.openBi();
          await stream.send.writeAll([...bytes]);
          await stream.send.finish();
          return new Uint8Array(await stream.recv.readToEnd(512 * 1024));
        },
        async close() { try { session.connection.close(0n, []); } catch { /* closed */ } await session.endpoint.close(); },
      };
    },
  };
}

test('invitation links refuse anything that is not a complete owner setup', () => {
  const code = `cb1.ticketabc.${'a'.repeat(32)}.${Buffer.alloc(32, 1).toString('base64url')}`;
  const good = ownerInvitationLinks({ code, publisher: 'b'.repeat(64), claim: 'c'.repeat(64), name: 'Cyberchief' });
  expect(good.browser.startsWith('#cyberbaser-setup=')).toBe(true);
  expect(setupFromLink(Object.fromEntries(new URL(good.app).searchParams), false)).toMatchObject({ claim: 'c'.repeat(64), siteName: 'Cyberchief' });
  for (const bad of [{ code: 'cb1.x' }, { publisher: 'B'.repeat(64) }, { claim: null }, { name: 'a\u0000b' }]) {
    expect(() => ownerInvitationLinks({ code, publisher: 'b'.repeat(64), claim: 'c'.repeat(64), name: 'Cyberchief', ...bad })).toThrow();
  }
});

test('Manage server over Iroh: a ring device adds, pauses and invites with real taps; another site’s device cannot', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-admin-plugin-')));
  await chmod(root, 0o700);
  cleanup.push(() => removeTree(root));
  const example = await Bun.file(new URL('../../owner-alpha/owner-alpha.example.json', import.meta.url)).json();
  const config = validateOwnerAlphaConfig(example);
  const ipc = async (name) => { const dir = path.join(root, name); await mkdir(dir, { mode: 0o700 }); return path.join(dir, 'pub.sock'); };
  const site1Owners = { directory: path.join(root, 's1-owners'), checkpointDirectory: path.join(root, 's1-checkpoint') };
  const site1Socket = await ipc('ipc1');
  const site1 = await startOwnerServices({ owners: site1Owners, socketPath: site1Socket, log: () => {} });
  cleanup.push(() => site1.close());
  const siteBSocket = await ipc('ipc2');
  const siteB = await startOwnerServices({ owners: { directory: path.join(root, 'b-owners'), checkpointDirectory: path.join(root, 'b-checkpoint'),
    admin: { ring: site1Owners, site: 'cyberchief' } }, socketPath: siteBSocket, log: () => {} });
  cleanup.push(() => siteB.close());

  // The added site, beside site 1, with a real pairing manager for its owner code.
  const hostRoot = path.join(root, 'host');
  const roots = { appRoot: path.join(hostRoot, 'app'), nodeHome: path.join(hostRoot, 'node'), nodeConfig: path.join(hostRoot, 'node/config'),
    notes: path.join(hostRoot, 'notes'), mirrorParent: path.join(hostRoot, 'mirror'), nodeRun: path.join(hostRoot, 'run'),
    publisherHome: path.join(hostRoot, 'pub'), publisherRun: path.join(hostRoot, 'pubrun'), publisherCheckpoint: path.join(hostRoot, 'pubck'),
    publisherConfig: path.join(hostRoot, 'pubconfig') };
  for (const dir of [roots.appRoot, path.join(roots.appRoot, '.workspace'), roots.nodeHome, roots.nodeConfig, roots.notes]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const startSite = async ({ site }) => {
    const pairing = nodePairing.createPairingManager({ ownerId: `owner-${site.slug}`, store: { enrol: async () => ({ keyId: 'device-1' }) } });
    pairing.attachNode({ nodeId: 'b'.repeat(64), ticket: 'ticketsiteb' });
    return { mode: 'setup', origin: 'http://127.0.0.1:9', readerOrigin: null, setupLink: () => 'http://127.0.0.1:9/setup',
      issueOwnerInvitation: async () => {
        const started = pairing.start({ kind: 'owner-device', access: 'full', label: 'Site owner', confirm: 'in-hand', ttlMs: nodePairing.OWNER_INVITATION_TTL_MS });
        return { code: started.code, expiresAt: started.expiresAt, enrollmentId: started.enrollmentId };
      },
      cancelOwnerInvitation: () => {}, ownerRingState: async () => (await siteB.ownerKeys.status()).ringState,
      openAdminClaim: (record) => ownerRequest({ socketPath: siteBSocket, op: 'admin-claim-open', record }),
      closeAdminClaim: (record) => ownerRequest({ socketPath: siteBSocket, op: 'admin-claim-close', record }),
      ownerRingFingerprint: async () => null, stop: async () => {} };
  };
  const host = await startSiteHost({ firstPort: 4517, registry: openSiteRegistry({ file: path.join(roots.nodeConfig, 'sites.json') }), startSite, roots });
  cleanup.push(() => host.stop());

  // Site 1's node: the same Iroh carrier and device commands a real node runs.
  const store = await openDeviceStore({ directory: path.join(root, 'devices'), ownerId: config.owner.identity, parentDirectory: root });
  const pairing = nodePairing.createPairingManager({ ownerId: config.owner.identity, store });
  const endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, PAIR_ALPN] });
  const verifier = createDevicePrincipalAdapter({ registry: store.registry, audience: irohAudience(endpoint.id().toString()), requireChannelBinding: true });
  const signingPublisher = publisherSigningFromSocket({ socketPath: site1Socket, ownerRequest });
  const commands = createOwnerCommands({ config, devicePrincipalAdapter: verifier, approvals: createApprovalRelay({ publisher: signingPublisher }),
    adminConsole: createAdminConsole({ siteAdmin: () => host, readRing: gatekeeperRing({ gatekeeper: signingPublisher }) }) });
  const carrier = startIrohCarrier({ endpoint, commands, verifier, pairing, relay: 'none' });
  pairing.attachNode({ nodeId: carrier.nodeId, ticket: carrier.ticket });
  cleanup.push(() => carrier.close());

  const make = (scope) => {
    const options = { client: createNodeClient({ carrier: nodeBindingsCarrier() }), store: createDeviceStore(memoryBackend(), scope),
      ringStore: memoryBackend(), ringScope: scope, tapGate: createTapGate((event) => fingerTaps.has(event)),
      unlockProvider: createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => '01234567' }) };
    return createController(options);
  };
  const admin = make('vault:admin');
  await admin.pair(pairing.start({ kind: 'owner-device', access: 'full', label: 'Laptop' }).code, { requireInHand: true });
  const { publicHandoff } = await admin.ring.bootstrap(site1.ownerKeys.publisher, finger());
  await site1.ownerKeys.importHistory(publicHandoff.history, { pin: publicHandoff.fingerprint });
  expect((await admin.ring.refresh()).active).toBe(true);

  expect((await admin.server.sites()).map((site) => site.slug)).toEqual(['site-1']);
  // A tap that is not real signs nothing and changes nothing.
  await expectRejected(admin.server.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' }, { isTrusted: true }), { reason: 'tap-required' });
  expect((await host.list()).length).toBe(1);
  await admin.server.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: 'Dad' }, finger());
  await admin.server.pause('cyberchief', finger());
  expect((await admin.server.sites()).find((site) => site.slug === 'cyberchief')).toMatchObject({ state: 'paused', first: false });
  await admin.server.resume('cyberchief', finger());
  // A site error comes back by name, through the carrier.
  const duplicate = await admin.server.addSite({ label: 'Cyberchief', repository: 'other/notes' }, finger()).catch((error) => error);
  expect(messageFor(duplicate)).toBe('A site with that name already exists.');

  const invite = await admin.server.inviteOwner('cyberchief', finger());
  const link = setupFromLink(Object.fromEntries(new URL(invite.links.app).searchParams), false);
  expect(link).toMatchObject({ publisher: siteB.ownerKeys.publisher, siteName: 'Cyberchief' });
  expect(link.claim).toMatch(/^[0-9a-f]{64}$/u);
  expect(invite.links.browser.startsWith('#cyberbaser-setup=')).toBe(true);
  // Cancel closes the gatekeeper claim too, by the same kind of signed request.
  expect(await admin.server.revokeInvitation('cyberchief', finger())).toEqual({ site: 'cyberchief', revoked: true, claimClosed: true });
  expect((await siteB.ownerKeys.status()).ringState).toBe('uninitialized');

  // A device of another site's ring, paired to site 1 for publishing, is refused.
  const other = make('vault:other');
  await other.pair(pairing.start({ kind: 'owner-device', access: 'full', label: 'Phone' }).code, { requireInHand: true });
  await other.ring.bootstrap(siteB.ownerKeys.publisher, finger());
  expect(await expectRejected(other.server.pause('cyberchief', finger()))).toBeDefined();
  expect((await host.list()).find((site) => site.slug === 'cyberchief').state).not.toBe('paused');
});
