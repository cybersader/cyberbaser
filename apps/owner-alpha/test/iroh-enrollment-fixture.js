import { expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { canonicalJson } from '../../../packages/signed-intent/src/index.js';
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
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { ownerRequest, startOwnerControl } from '../src/publisher/owner-control.js';
import { enrollmentLinks, enrollmentProfile } from '../src/publisher/enrollment-host.js';
import { createAdminConsole, gatekeeperRing } from '../src/sites/admin-console.js';
import { removeTree } from '../src/safe-remove.js';
import { expectRejected } from './async-assert.js';
import { clean, fixture } from './enrollment-fixture.js';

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
        fault.wire.push(new TextDecoder().decode(result));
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

export async function installation(provider, { setup, fetchKeys, authSocket } = {}) {
  const f = await fixture({ provider, arm: false, fetchKeys });
  if (authSocket) f.enrollment.authSocket = await authSocket(f);
  const now = () => f.clock.at;
  const socketPath = path.join(f.root, 'node.sock');
  const endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, ENROLL_ALPN] });
  const nodeId = endpoint.id().toString();
  f.policy.nodeId = nodeId;
  if (!setup) await f.gate.arm();
  else f.enrollment.deviceFetch = fetchKeys;
  const logs = [];
  const startControl = async (ring) => setup ? startOwnerServices({ socketPath, uid: process.getuid(), now,
    owners: { ...f.options, enrollment: f.enrollment }, log: (line) => logs.push(line) }) : startOwnerControl({ socketPath, ownerKeys: ring });
  let control = await startControl(f.ring);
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
  const { publisher: pin, installationId, site } = f.policy;
  const policy = { nodeId, publisher: pin, installationId, site };
  const carrier = startIrohCarrier({ endpoint, commands, verifier, relay: 'none', enrollment: { policy, store, socketPath, now } });
  clean.push(() => carrier.close());
  const { profile, fingerprint, link } = setup ? await setup(f, carrier.ticket) : await enrollmentProfile(f.policy, carrier.ticket);
  const restartPublisher = async () => {
    await control.close();
    f.gate.cancelDevices();
    control = await startControl(await f.restart());
  };
  const { origin } = profile;
  const links = enrollmentLinks(profile.ref);
  async function device({ blank = false } = {}) {
    const location = { hash: link ?? links.browser, pathname: '/workspace', search: '' };
    const { params } = takeHashPayload({ location, history: { replaceState: () => { location.hash = ''; } } });
    expect(location.hash).toBe('');
    const fault = { wire: [] };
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
    if (!setup) expect(review.url).toBe(`${origin}/#ref=${review.ref}&b=${review.B}`);
    await expectRejected(controller.server.sites());
    return { controller, restart, flow, review, fault, pairing, ringStore };
  }
  const reopen = () => openDeviceStore({ directory, ownerId: config.owner.identity, clock: now });
  return { ...f, device, store, now, profile, fingerprint, reopen, restartPublisher, socketPath, logs };
}
