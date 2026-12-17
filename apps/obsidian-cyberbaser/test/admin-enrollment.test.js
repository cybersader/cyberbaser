import { expect, test } from 'bun:test';
import { enrollmentFrame, enrollmentHash } from '../../../packages/signed-intent/src/admin-enrollment.js';
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { enrollmentLinks } from '../../owner-alpha/src/publisher/enrollment-host.js';
import { readHashPayload, takeHashPayload } from '../src/core/browser-runtime.js';
import { serverProfile } from '../src/core/admin-enrollment.js';
import { createNodeClient } from '../src/core/client.js';
import { createController } from '../src/core/controller.js';
import { memoryBackend, createDeviceStore } from '../src/core/device-store.js';
import { createServerAdmin } from '../src/core/server-admin.js';
import { enrollmentRef, ENROLL_ACTION } from '../src/core/setup-link.js';

const ref = Buffer.alloc(16, 9).toString('base64url');
const profile = { ref, serverName: 'Test', origin: 'https://admin.example.test', installationId: Buffer.alloc(32, 3).toString('base64url'),
  nodeId: 'a'.repeat(64), publisher: 'b'.repeat(64), kind: 'oidc', policyDigest: 'c'.repeat(64), relay: 'https://relay.example.test/',
  ticket: 'endpointabc', expiresAt: 1800000000000 };
const fingerprint = (await enrollmentHash(enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', profile))).slice(0, 16);

test('only one canonical non-secret enrollment reference is accepted; mixed links are cleared, not reinterpreted', () => {
  const { browser, app } = enrollmentLinks(ref);
  expect(browser).toBe(`#cyberbaser-enroll=${ref}`);
  expect(app).toBe(`obsidian://cyberbaser-enroll?ref=${ref}`);
  for (const value of [browser, app, ref, { ref }, { action: ENROLL_ACTION, ref }]) expect(enrollmentRef(value)).toBe(ref);
  expect(readHashPayload(browser)).toEqual({ action: ENROLL_ACTION, params: { action: ENROLL_ACTION, ref } });
  for (const field of ['p', 'k', 'g', 'j', 'cookie', 'token', 'ref', 'cyberbaser-setup']) {
    expect(enrollmentRef({ ref, [field]: 'bad' })).toBeNull();
    expect(enrollmentRef(`${app}&${field}=bad`)).toBeNull();
    expect(() => enrollmentLinks(`${ref}&${field}=bad`)).toThrow();
    const location = { hash: `${browser}&${field}=bad`, pathname: '/workspace', search: '' };
    const history = { replaceState: (_, __, url) => { expect(url).toBe('/workspace'); location.hash = ''; } };
    expect(takeHashPayload({ history, location })).toEqual({ action: ENROLL_ACTION, params: null });
    expect(location.hash).toBe('');
  }
  for (const hash of [`${browser}=`, `${browser}&${browser}`, `#cyberbaser-setup=p=x&cyberbaser-enroll=${ref}`,
    `#cyberbaser-enroll=%41${ref.slice(1)}`, `#cyberbaser-enroll=${ref.slice(0, -1)}B`]) {
    expect(readHashPayload(hash)).toEqual({ action: ENROLL_ACTION, params: null });
  }
});

test('a launch cannot substitute a server, relay or profile pin', async () => {
  expect(await serverProfile(JSON.stringify(profile), fingerprint)).toEqual(profile);
  for (const patch of [{ origin: 'https://other.example.test' }, { ticket: 'endpointevil' }, { token: 'no' }, { publisher: profile.nodeId }]) {
    await expectRejected(serverProfile(JSON.stringify({ ...profile, ...patch }), fingerprint));
  }
  let opens = 0;
  const client = createNodeClient({ carrier: { ticketRelay: () => 'https://other.example.test/', open: () => { opens++; } } });
  await expectRejected(client.enrollment({ profile }, () => {}));
  expect(opens).toBe(0);
});

test('a vault already paired elsewhere is not replaced, even with a verified public descriptor', async () => {
  const store = createDeviceStore(memoryBackend(), 'vault');
  const current = { version: 1, keyId: 'cyberchief', nodeId: 'f'.repeat(64), audience: 'other', ticket: 'other', grants: ['publish'],
    publicKey: 'old', privateKey: {}, irohSecret: new Uint8Array(32), pairedAt: 123 };
  await store.save(current);
  const { enrollment } = createController({ store, ringStore: memoryBackend(), ringScope: 'vault', now: () => 1 });
  await expectRejected(enrollment.install(JSON.stringify(profile), fingerprint), { reason: 'ring-already-configured' });
  await expectRejected(enrollment.inspect(ref));
  await expectRejected(enrollment.prepare({ ref, deviceLabel: 'Laptop' }, {}));
  expect(await store.load()).toEqual(current);
});

test('sites never requests an admin read from a cached identity or a pending claim', async () => {
  let requests = 0;
  const identity = async () => ({ joined: true, publisher: profile.publisher });
  for (const ring of [{ identity }, { adminReady: async () => null }, { adminReady: async () => ({ ...await identity(), pendingClaim: true }) }]) {
    const server = createServerAdmin({ ring, request: () => { requests++; return { sites: [] }; } });
    await expectRejected(server.sites(), { reason: 'admin-not-ring' });
    await expectRejected(server.pause('site-2', {}), { reason: 'admin-not-ring' });
  }
  expect(requests).toBe(0);
});
