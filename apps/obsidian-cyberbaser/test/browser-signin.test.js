import { expect, test } from 'bun:test';
import { CONSOLE_CERT_MS, HANDOFF_MS, signStatement, verifyConsoleCertificate, verifyConsoleRevocation } from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { device, entry, host, key, kit, nodeId, origin, other, passkey, start, token } from '../../owner-alpha/test/enrollment-fixture.js';
import { createTapGate } from '../src/core/tap.js';
import { browserAdmin } from './browser-signin-fixture.js';

async function setup(tapGate) {
  const publisher = host.hex;
  const profile = { publisher, nodeId, installationId: token(20), origin, kind: 'passkey' };
  const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey,
    policy: { ...DEFAULT_RING_POLICY, sites: [publisher] } });
  const entries = [genesis];
  const fold = async () => (await verifyRing(entries, { anchor: null, now: start })).state;
  const ring = await fold();
  const { head } = ring;
  const sites = [{ slug: 'site-1', label: 'First', first: true }];
  const commands = [];
  const request = async (name, input) => {
    commands.push(name);
    if (name === 'readServerAdmin') return { sites };
    if (name === 'readOwnerRingPage') return { entries };
    if (name !== 'readOwnerRing') throw Error('unexpected mutation');
    const body = { v: 1, kind: 'owner-ring-view', publisher, ...input, head: (await fold()).head };
    return { body, signature: signStatement(body, Buffer.alloc(32, 4)) };
  };
  const { controller: { server }, ringStore } = await browserAdmin({ profile, anchor: head, at: start,
    device: { ...device.record, keyId: device.keyId }, pkcs8: device.privateKey.export({ format: 'der', type: 'pkcs8' }) }, request, tapGate);
  const pins = { publisher, origin, rpId: passkey.rpId, authEpoch: token(17), installationId: profile.installationId };
  const prepare = (patch = {}, action = 'allow') => server.prepareBrowserSignIn(JSON.stringify({ kind: 'cyberbaser.console-request.v1',
    action, expiresAt: start + HANDOFF_MS, binding: { ...pins, scope: 'console-read', principal: token(33), head,
      credentialIdHash: 'f'.repeat(64), cosePublicKeyHash: 'b'.repeat(64), challenge: token(34),
      expiresAt: start + (action === 'allow' ? CONSOLE_CERT_MS : HANDOFF_MS), ...patch } }));
  return { server, prepare, entries, head, ringStore, sites, commands, pins: { ...pins, ring, now: start } };
}

test('browser action stays unavailable without the pinned profile, Site 1, current membership or during recovery', async () => {
  for (const reason of ['missing pin', 'wrong site', 'not joined', 'recovery']) {
    const { server, prepare, ringStore, sites, entries } = await setup(createTapGate(() => true));
    expect(await server.browserOrigin()).toBe(origin);
    const reviewed = await prepare();
    if (reason === 'missing pin') await ringStore.delete('admin-profile:vault');
    if (reason === 'wrong site') sites[0].slug = 'site-2';
    if (reason === 'not joined') (await ringStore.get('vault')).joined = false;
    if (reason === 'recovery') entries.push(await entry(kit, 'recovery-start', { device: other.record,
      recoveryKey: (await key(8)).record.publicKey }, entries[0]));
    await expectRejected(server.browserOrigin());
    await expectRejected(prepare());
    await expectRejected(server.confirmBrowserSignIn(reviewed, {}));
  }
});

test('browser review rejects foreign or stale bindings and the production tap gate rejects forged and scripted clicks', async () => {
  const { server, prepare, head } = await setup();
  for (const patch of [{ installationId: token(12) }, { publisher: other.hex }, { origin: 'https://other.test', rpId: 'other.test' },
    { scope: 'publish' }, { kind: 'admin-intent' }, { keyId: device.keyId }, { head: { ...head, seq: 1 } }, { expiresAt: start }]) {
    await expectRejected(prepare(patch));
  }
  for (const tap of [{ isTrusted: true, type: 'click', button: 0 }, new Event('click')]) {
    await expectRejected(server.confirmBrowserSignIn(await prepare(), tap), { reason: 'tap-required' });
  }
});

test('one tap signs only the exact reviewed operation, never submits an admin intent or a publish approval', async () => {
  const taps = new WeakSet();
  const { server, prepare, commands, pins } = await setup(createTapGate(event => taps.has(event)));
  for (const action of ['allow', 'revoke', 'revoke-lost']) {
    const ticket = await prepare({}, action);
    expect(Object.isFrozen(ticket.certificate.head)).toBe(true);
    const tap = {};
    taps.add(tap);
    await expectRejected(server.confirmBrowserSignIn({ ...ticket }, tap));
    const signed = await server.confirmBrowserSignIn(ticket, tap);
    expect(Object.keys(signed).sort()).toEqual(['action', 'certificate', 'kind', 'signature']);
    expect(signed.certificate).toEqual(ticket.certificate);
    expect((await verifyConsoleCertificate({ ...pins, ...signed })).ok).toBe(action === 'allow');
    expect((await verifyConsoleRevocation({ ...pins, ...signed })).ok).toBe(action !== 'allow');
    await expectRejected(server.confirmBrowserSignIn(await prepare(), tap), { reason: 'tap-required' });
  }
  expect([...new Set(commands)].sort()).toEqual(['readOwnerRing', 'readOwnerRingPage', 'readServerAdmin']);
});

test('lost passkey review pins the exact target and requires a trusted tap and unchanged head', async () => {
  const { server, prepare, entries } = await setup();
  const credentialIdHash = '1'.repeat(64);
  const review = () => prepare({ credentialIdHash }, 'revoke-lost');
  const ticket = await review();
  expect(ticket.action).toBe('revoke-lost');
  expect(ticket.certificate).toMatchObject({ credentialIdHash, origin, rpId: passkey.rpId });
  await expectRejected(prepare({ credentialIdHash: 'invalid' }, 'revoke-lost'));
  await expectRejected(server.confirmBrowserSignIn(await review(), { isTrusted: true, type: 'click' }), { reason: 'tap-required' });
  entries.push(await entry(device, 'add-device', { device: other.record }, entries[0]));
  await expectRejected(server.confirmBrowserSignIn(ticket, new Event('click')));
});
