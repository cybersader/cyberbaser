import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, registrationCode } from '../../../packages/signed-intent/src/index.js';
import { takeHashPayload } from '../../obsidian-cyberbaser/src/core/browser-runtime.js';
import { createNodeClient } from '../../obsidian-cyberbaser/src/core/client.js';
import { createController } from '../../obsidian-cyberbaser/src/core/controller.js';
import { createDeviceStore, memoryBackend } from '../../obsidian-cyberbaser/src/core/device-store.js';
import { createDeviceKeyUnlockProvider } from '../../obsidian-cyberbaser/src/core/device-key.js';
import { createLocalUnlockProvider } from '../../obsidian-cyberbaser/src/core/local-unlock.js';
import { createTapGate } from '../../obsidian-cyberbaser/src/core/tap.js';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { createApprovalRelay, publisherSigningFromSocket } from '../src/core/approvals.js';
import { createOwnerCommands } from '../src/core/commands.js';
import { openDeviceStore } from '../src/core/device-store.js';
import { createDevicePrincipalAdapter } from '../src/core/principal.js';
import { bindEndpoint, CMD_ALPN, connectToNode, ENROLL_ALPN, irohAudience, startIrohCarrier } from '../src/iroh-carrier.js';
import { ownerRequest, startOwnerControl } from '../src/publisher/owner-control.js';
import { approveRegistration, enrollmentLinks, enrollmentProfile, startHostApproval } from '../src/publisher/enrollment-host.js';
import { createAdminConsole, gatekeeperRing } from '../src/sites/admin-console.js';
import { removeTree } from '../src/safe-remove.js';
import { expectRejected } from './async-assert.js';
import { clean, cleanup, fixture, host, jwt, oidc, passkey } from './enrollment-fixture.js';
import { service } from './auth-fixture.js';
import { authenticator } from './passkey-authenticator.js';

afterEach(cleanup);

// Same browser client and framing, native loopback QUIC instead of a relay.
function transport(fault) {
  return { ticketRelay: () => null, async open(secretKey, ticket, alpn) {
    const { connection, endpoint } = await connectToNode({ secretKey, ticket, alpn });
    return { nodeId: () => connection.remoteId().toString(), endpointId: () => endpoint.id().toString(),
      async exchange(bytes) {
        const message = JSON.parse(new TextDecoder().decode(bytes));
        if (message.op === 'site1-pair-submit') {
          if (fault.replay) bytes = fault.saved;
          else fault.saved = bytes;
          if (fault.patch) bytes = new TextEncoder().encode(canonicalJson(fault.patch(message)) + '\n');
        }
        const stream = await connection.openBi();
        await stream.send.writeAll([...bytes]);
        await stream.send.finish();
        const result = new Uint8Array(await stream.recv.readToEnd(65536));
        if (message.op === 'site1-pair-submit' && fault.drop) throw Error('delivery lost');
        if (message.op === 'site1-pair-submit' && fault.forge) {
          const reply = JSON.parse(new TextDecoder().decode(result));
          reply.result.receipt.body.digest = '0'.repeat(64);
          return new TextEncoder().encode(canonicalJson(reply) + '\n');
        }
        if (message.command === 'readOwnerRing' && fault.fake) {
          const reply = JSON.parse(new TextDecoder().decode(result));
          reply.receipt.body.challenge = 'wrong';
          return new TextEncoder().encode(JSON.stringify(reply));
        }
        return result;
      },
      async close() { connection.close(0n, []); await endpoint.close(); } };
  } };
}

async function installation(provider) {
  const f = await fixture({ provider, arm: false });
  const now = () => f.clock.at;
  const socketPath = path.join(f.root, 'node.sock');
  const endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, ENROLL_ALPN] });
  const nodeId = endpoint.id().toString();
  f.policy.nodeId = nodeId;
  await f.gate.arm();
  const control = await startOwnerControl({ socketPath, ownerKeys: f.ring });
  clean.push(() => control.close());
  const config = validateOwnerAlphaConfig(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).json());
  const directory = path.join(f.root, 'devices');
  const store = await openDeviceStore({ directory, ownerId: config.owner.identity, clock: now });
  clean.push(() => removeTree(directory));
  const verifier = createDevicePrincipalAdapter({ registry: store.registry, now, audience: irohAudience(nodeId), requireChannelBinding: true });
  const publisher = publisherSigningFromSocket({ socketPath, ownerRequest });
  const siteAdmin = () => ({ list: async () => [{ slug: 'site-1', label: 'First site', layout: 'legacy', state: 'ready', mode: 'normal', owners: [] }] });
  const commands = createOwnerCommands({ config, devicePrincipalAdapter: verifier, approvals: createApprovalRelay({ publisher }),
    adminConsole: createAdminConsole({ siteAdmin, readRing: gatekeeperRing({ gatekeeper: publisher }) }) });
  const carrier = startIrohCarrier({ endpoint, commands, verifier, relay: 'none', enrollment: { policy: f.policy, store, socketPath, now } });
  clean.push(() => carrier.close());
  const { profile, fingerprint } = await enrollmentProfile(f.policy, carrier.ticket);
  const { origin } = profile;
  const links = enrollmentLinks(profile.ref);
  async function device({ blank = false } = {}) {
    const location = { hash: links.browser, pathname: '/workspace', search: '' };
    const { params } = takeHashPayload({ location, history: { replaceState: () => { location.hash = ''; } } });
    expect(location.hash).toBe('');
    const fault = {};
    const scope = 'vault';
    const ringStore = memoryBackend();
    const pairing = createDeviceStore(memoryBackend(), scope);
    const restart = async () => {
      const unlockProvider = createLocalUnlockProvider({ device: createDeviceKeyUnlockProvider() });
      await unlockProvider.defaultMethod();
      return createController({ client: createNodeClient({ carrier: transport(fault), now }), store: pairing,
        ringStore, ringScope: scope, now, tapGate: createTapGate((event) => event.tap === true), unlockProvider });
    };
    const controller = await restart();
    const flow = controller.enrollment;
    if (blank) return { controller, flow, fault, pairing, ringStore };
    await flow.install(JSON.stringify(profile), fingerprint);
    const { ref } = await flow.inspect(params.ref);
    const ticket = await flow.prepare({ ref, deviceLabel: 'Laptop' }, { tap: true });
    expect(await flow.saveKit(ticket, async () => false)).toBeNull();
    expect(await controller.ring.identity()).toBeNull();
    const review = await flow.saveKit(ticket, async (kit) => kit === ticket.recoveryKit);
    expect(JSON.stringify(await ringStore.get(scope))).not.toContain(ticket.recoveryKit);
    expect(review.url).toBe(`${origin}/#ref=${review.ref}&b=${review.B}`);
    await expectRejected(controller.server.sites());
    return { controller, restart, flow, review, fault, pairing, ringStore };
  }
  const reopen = () => openDeviceStore({ directory, ownerId: config.owner.identity, clock: now });
  return { ...f, device, store, now, profile, fingerprint, reopen };
}

async function approve(f, review) {
  let authorization;
  const fetcher = async (url) => {
    if (url === oidc.iss + '/.well-known/openid-configuration') return Response.json({ issuer: oidc.iss,
      authorization_endpoint: oidc.authorization_endpoint, jwks_uri: oidc.iss + '/keys', token_endpoint: oidc.token_endpoint,
      authorization_response_iss_parameter_supported: true });
    expect(url).toBe(oidc.token_endpoint);
    return Response.json({ token_type: 'Bearer', access_token: 'unused', id_token: await jwt(authorization.get('nonce')) });
  };
  const app = await service(f, { fetcher });
  const { ref, B } = review;
  expect((await app.begin({ ref, B: '0'.repeat(64) })).status).toBe(403);
  const start = await app.begin({ ref, B });
  expect(start.status).toBe(200);
  if (f.policy.provider.kind === 'oidc') {
    authorization = new URL(start.json().location).searchParams;
    const callback = 'callback?' + new URLSearchParams({ code: 'single-use', state: authorization.get('state'), iss: oidc.iss });
    expect((await app.request(callback)).status).toBe(303);
  } else {
    const management = await startHostApproval({ checkpointDirectory: f.options.checkpointDirectory, gate: f.gate });
    clean.push(() => management.close());
    const page = await app.request('register');
    const { G } = (await f.read('pending')).data.candidates.find((item) => item.B === B).attempt;
    const code = await registrationCode(G);
    expect(page.text).toContain(code.match(/.{4}/gu).join(' '));
    let loads = 0;
    const options = { address: management.address, policy: f.policy, code, now: f.now, loadHostKey: () => { loads++; return host.cryptoKey; } };
    await expectRejected(approveRegistration({ ...options, confirm: () => false }));
    await expectRejected(approveRegistration({ ...options, policy: { ...f.policy, publisher: host.hex }, confirm: () => true }));
    expect(loads).toBe(0);
    await approveRegistration({ ...options, confirm: (display) => display.binding === review.display && display.fingerprint === review.fingerprint });
    expect(loads).toBe(1);
    const auth = await authenticator(G.userHandle);
    const registration = auth.register((await app.post('register')).json());
    const authentication = auth.get((await app.post('assertion', { registration })).json());
    expect((await app.post('finish', { authentication })).status).toBe(200);
  }
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  expect((await app.request('confirm')).text).toContain(review.display);
  expect((await app.post('confirm')).status).toBe(200);
  expect((await f.ring.status()).head.hash).toBe(review.fingerprint);
}

for (const provider of [oidc, passkey]) test(`${provider.kind}: launch, review, confirm, pair and verify Site 1 over Iroh`, async () => {
  const f = await installation(provider);
  const attacker = await f.device();
  const owner = await f.device();
  expect(owner.review.B).not.toBe(attacker.review.B);
  expect(await owner.flow.status()).toBe(false);
  await expectRejected(owner.flow.pair({ tap: true }));
  await approve(f, owner.review);
  expect(await owner.flow.status()).toBe(true);
  await expectRejected(attacker.flow.pair({ tap: true }));
  await expectRejected(owner.flow.resubmit({ tap: true }));
  await expectRejected(owner.flow.pair({}));
  expect(f.store.list()).toEqual([]);
  await owner.flow.pair({ tap: true });
  expect((await owner.controller.server.sites())[0].slug).toBe('site-1');
  expect((await owner.ringStore.get('vault')).anchor.hash).toBe(owner.review.fingerprint);
  expect(f.store.list()[0].kind).toBe('owner-device');
  await expectRejected(owner.flow.install(JSON.stringify(f.profile), f.fingerprint));
  owner.fault.fake = true;
  await expectRejected(owner.controller.server.sites());
}, 30000);

test('lost receipt, expired bootstrap and forged view keep the sealed candidate; a fresh retry reuses one live binding', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  owner.fault.drop = true;
  await expectRejected(owner.flow.pair({ tap: true }));
  const [entry] = f.store.list();
  expect(entry).toBeDefined();
  f.clock.at += 3600000;
  owner.fault.drop = false;
  const resumed = await owner.restart();
  owner.fault.forge = true;
  await expectRejected(resumed.enrollment.pair({ tap: true }));
  expect(await resumed.paired()).toBeNull();
  owner.fault.forge = false;
  owner.fault.fake = true;
  await expectRejected(resumed.enrollment.pair({ tap: true }));
  expect(await resumed.paired()).toBeNull();
  expect((await resumed.ring.identity()).joined).toBe(false);
  await expectRejected(resumed.server.sites());
  owner.fault.fake = false;
  const head = await resumed.enrollment.pair({ tap: true });
  expect(head.ringId).toBe(owner.review.fingerprint);
  expect(f.store.list()).toEqual([entry]);
  expect((await resumed.server.sites())[0].first).toBe(true);
  await f.store.revoke(entry.keyId);
  await expectRejected(resumed.server.sites());
}, 30000);

test('a second active signer can pair after bootstrap expiry; removal locks Manage server again', async () => {
  const f = await installation(oidc);
  const first = await f.device();
  await approve(f, first.review);
  await first.flow.pair({ tap: true });
  const second = await f.device({ blank: true });
  const invitation = await second.controller.ring.beginJoin({ publisher: f.policy.publisher, fingerprint: first.review.fingerprint }, { tap: true });
  await first.controller.ring.add(invitation.code, invitation.words.join(' '), { tap: true });
  f.clock.at += 3600000;
  const ref = await second.flow.install(JSON.stringify(f.profile), f.fingerprint);
  await expectRejected(second.flow.inspect(ref)); // launch expired, manual pairing is independent
  expect((await second.flow.inspect()).member).toBe(true);
  await second.flow.pair({ tap: true }, { ref, deviceLabel: 'Phone' });
  expect((await second.controller.server.sites())[0].first).toBe(true);
  expect(f.store.list()).toHaveLength(2);
  await first.controller.ring.remove((await second.controller.ring.identity()).keyId, { tap: true });
  await expectRejected(second.controller.server.sites());
  expect((await second.controller.ring.identity()).joined).toBe(false);
}, 30000);

test('the node rejects replacement grants, endpoint substitution, replay, conflicts and revoked bindings', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  const retry = () => owner.flow.pair({ tap: true });
  for (const patch of [(m) => ({ ...m, grants: ['read'] }), (m) => ({ ...m, possession: m.signature }),
    (m) => ({ ...m, P: { ...m.P, clientEndpointId: 'a'.repeat(64) } })]) {
    owner.fault.patch = patch;
    await expectRejected(retry());
    expect(f.store.list()).toEqual([]);
  }
  owner.fault.patch = null;
  owner.fault.drop = true;
  await expectRejected(retry());
  const [entry] = f.store.list();
  expect((await f.reopen()).list()).toEqual([entry]);
  owner.fault.drop = false;
  owner.fault.replay = true;
  await expectRejected(retry());
  owner.fault.replay = false;
  const record = await owner.ringStore.get('vault');
  await owner.ringStore.put('vault', { ...record, enrollment: { ...record.enrollment, deviceLabel: 'Changed' } });
  await expectRejected(retry());
  await owner.ringStore.put('vault', record);
  await f.store.revoke(entry.keyId);
  await expectRejected(retry());
  expect((await f.reopen()).list()[0].revoked).toBe(true);
  expect(await owner.pairing.load()).toBeNull();
}, 30000);

test('an expired or lost node entry is not recreated by a fresh ceremony', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  owner.fault.drop = true;
  await expectRejected(owner.flow.pair({ tap: true }));
  owner.fault.drop = false;
  const [entry] = f.store.list();
  f.clock.at = entry.notAfter;
  await expectRejected(owner.flow.pair({ tap: true }));
  await unlink(path.join(f.store.directory, `${entry.keyId}.key.json`));
  const empty = await f.reopen();
  expect(empty.list()).toEqual([]);
  const { P } = JSON.parse(new TextDecoder().decode(owner.fault.saved));
  await expectRejected(empty.installSite1(P));
  expect(empty.list()).toEqual([]);
}, 30000);
