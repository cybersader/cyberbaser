import { expect, test } from 'bun:test';
import { enrollmentFrame, enrollmentHash, signDeviceChallenge } from '../../../packages/signed-intent/src/admin-enrollment.js';
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { enrollmentLinks } from '../../owner-alpha/src/publisher/enrollment-host.js';
import { readHashPayload, takeHashPayload } from '../src/core/browser-runtime.js';
import { serverProfile, startDeviceAuthorization, pollDeviceAuthorization } from '../src/core/admin-enrollment.js';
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

const descriptor = json => `cyberbaser-setup:v1.${Buffer.from(json).toString('base64url')}`;

test('setup codes enforce the same unique JSON, schema, independent fingerprint and byte limit as files', async () => {
  const unicode = { ...profile, serverName: 'Étude' };
  const json = JSON.stringify(unicode);
  const pin = (await enrollmentHash(enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', unicode))).slice(0, 16);
  const exact = json + ' '.repeat(8192 - Buffer.byteLength(json));
  for (const value of [exact, descriptor(exact), `\n${descriptor(json)}\n`]) {
    expect(await serverProfile(value, pin.toUpperCase().match(/.{4}/gu).join(' '))).toEqual(unicode);
  }
  const invalid = Buffer.from(json);
  invalid[invalid.indexOf('É')] = 0xff;
  const code = descriptor(json);
  for (const value of [exact + ' ', descriptor(exact + ' '), descriptor(invalid), code + '=', code + '#', code + '\nabc',
    'cyberbaser-setup:v1.A', 'cyberbaser-setup:v2.' + code.split('.')[1], descriptor(json.replace('{', '{"ref":"duplicate",')),
    descriptor(JSON.stringify({ ...unicode, extra: true })), descriptor(JSON.stringify(profile))]) {
    await expectRejected(serverProfile(value, pin));
  }
  for (const bad of [pin.slice(0, 15), pin + '0', fingerprint]) await expectRejected(serverProfile(code, bad));
});

test('only an unexpired verified profile can resume setup before the first kit save', async () => {
  let now = profile.expiresAt - 1;
  const store = createDeviceStore(memoryBackend(), 'vault');
  const { enrollment } = createController({ store, ringStore: memoryBackend(), ringScope: 'vault', now: () => now });
  expect(await enrollment.connection()).toBeNull();
  await enrollment.install(descriptor(JSON.stringify(profile)), fingerprint);
  expect(await enrollment.connection()).toEqual({ serverName: profile.serverName, pending: true });
  now++;
  expect(await enrollment.connection()).toBeNull();
  await expectRejected(enrollment.inspect());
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

test('device authorization displays only the pinned publisher response for the exact local request', async () => {
  const signer = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const publisher = Buffer.from(await crypto.subtle.exportKey('raw', signer.publicKey)).toString('hex');
  const { installationId, nodeId, policyDigest, expiresAt } = profile;
  const C = { nodeId, policyDigest, clientEndpointId: 'd'.repeat(64), digest: 'e'.repeat(64) };
  const B = 'f'.repeat(64);
  const flow = Buffer.alloc(32, 7).toString('base64url');
  const pending = { profile: { ...profile, publisher, kind: 'oidc-device' }, review: { B, C, expiresAt, flow } };
  const body = { publisher, installationId, site: 'site-1', D: C.digest, B, flow, userCode: 'LOCAL-123',
    verificationUri: 'https://issuer.example.test/device', intervalSeconds: 5, expiresAt };
  const signature = await signDeviceChallenge(signer.privateKey, body);
  let response = { body, signature };
  const client = { enrollment: async (_, run) => run(async () => response, C.clientEndpointId) };
  const start = () => startDeviceAuthorization(client, pending, () => expiresAt - 1000);
  expect(await start()).toEqual({ verificationUri: body.verificationUri, userCode: body.userCode, flow,
    groupedB: 'ffff ffff ffff ffff', intervalSeconds: 5, expiresAt });
  for (const patch of [{ userCode: 'SWAP' }, { verificationUri: 'https://other.example.test/' },
    { verificationUriComplete: 'https://issuer.example.test/device?code=SWAP' }]) {
    response = { body: { ...body, ...patch }, signature };
    await expectRejected(start());
  }
  for (const patch of [{ D: B }, { B: C.digest }, { installationId: flow }]) {
    const other = { ...body, ...patch };
    response = { body: other, signature: await signDeviceChallenge(signer.privateKey, other) };
    await expectRejected(start());
  }
  const wrong = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  response = { body, signature: await signDeviceChallenge(wrong.privateKey, body) };
  await expectRejected(start());
  response = { state: 'failed' };
  expect(await start()).toEqual(response);
  expect(await pollDeviceAuthorization(client, pending)).toEqual(response);
  response = { state: 'failed', error: 'provider details' };
  await expectRejected(start());
  await expectRejected(pollDeviceAuthorization(client, pending));
  response = { state: 'pinned', grants: ['publish'] };
  await expectRejected(pollDeviceAuthorization(client, pending));
});
