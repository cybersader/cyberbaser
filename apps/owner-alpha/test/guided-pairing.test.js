import { expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ed25519FromSeed } from '../../../packages/signed-intent/src/index.js';
import { createPairingManager, pairingMac, pairingTranscript, parsePairingCode } from '../src/core/pairing.js';
import { openDeviceStore } from '../src/core/device-store.js';
import { createRingJoinRelay } from '../src/core/ring-join.js';
import { createOwnerAlphaHandler, handleDeviceRoutes } from '../src/server.js';
import { connectManagementSocket, PROOF_PATH, provisionSetupIdentity, startSetupManagement, token, verifySetupProof } from '../src/setup-management.js';
import { expectRejected, expectRejectedToThrow } from './async-assert.js';

const nodeId = 'a'.repeat(64);
const remote = 'b'.repeat(64);
const pairRequest = (code) => {
  const { enrollmentId, secret } = parsePairingCode(code);
  const key = ed25519FromSeed(Buffer.alloc(32, 7));
  const devicePublicKey = Buffer.from(key.publicKey).toString('base64');
  const transcript = pairingTranscript({ nodeId, clientEndpointId: remote, enrollmentId, devicePublicKey });
  return { enrollmentId, devicePublicKey, mac: pairingMac(secret, transcript), signature: sign(null, transcript, key.privateKey).toString('base64') };
};

function setupPairing() {
  let at = 1000, index = 0;
  const added = [];
  const pairing = createPairingManager({ ownerId: 'owner', clock: () => at, random: (n) => Buffer.alloc(n, ++index),
    store: { async enrol(input) { added.push(input); return { keyId: String(added.length) }; } } });
  pairing.attachNode({ nodeId, ticket: 'ticket123' });
  return { pairing, added, advance: (value) => { at = value; } };
}

const startOwner = (pairing, confirm) => pairing.start({ kind: 'owner-device', access: 'full', label: 'My phone', confirm });

test('Devices offers first setup only for a confirmed empty ring, never for unavailable state', async () => {
  const url = new URL('http://127.0.0.1/owner/devices');
  const devices = { store: { list: () => [] }, pairing: { available: () => true } };
  const page = async (publisherStatus) => (await handleDeviceRoutes({ request: new Request(url), url, csrfToken: token(),
    devices: { ...devices, publisherStatus } })).text();
  const empty = await page(async () => ({ identity: 'ring', ringState: 'uninitialized' }));
  expect(empty).toContain("Publishing isn't set up yet");
  expect(empty).toContain('id="publishing-setup-desktop" hidden');
  expect(empty).toContain('Open the Cyberbaser app on your computer');
  expect(empty).not.toContain('obsidian://');
  const pinned = await page(async () => ({ identity: 'ring', ringState: 'pinned' }));
  expect(pinned).toContain('href="obsidian://cyberbaser-add-phone"');
  expect(pinned).not.toContain('publishing-setup-heading');
  const unavailable = await page(async () => { throw new Error('fixture gatekeeper unreachable'); });
  expect(unavailable).toContain('Couldn’t check publishing setup');
  expect(unavailable).not.toMatch(/publishing-setup-heading|obsidian:\/\/|fixture gatekeeper/u);
  const legacy = await page(async () => ({ enrollmentOpen: true }));
  expect(legacy).toContain('id="pair-form"');
  expect(legacy).not.toContain('publishing-setup-heading');
});

test('an in-hand code enrolls once with the issued grants; expiry and wrong proof enroll nothing', async () => {
  const { pairing, added, advance } = setupPairing();
  const opened = startOwner(pairing);
  const request = pairRequest(opened.code);
  expect(await pairing.attempt(remote, request)).toEqual({ words: null });
  expect(await pairing.result(opened.enrollmentId, remote)).toMatchObject({ ok: true, keyId: '1' });
  expect(pairing.get(opened.enrollmentId)).toMatchObject({ state: 'enrolled', words: null });
  expect(added[0]).toMatchObject({ label: 'My phone' });
  expect(added[0].grants).toContain('publish');
  await expectRejected(pairing.attempt(remote, request), { code: 'pairing-refused' });
  const wrong = pairRequest(startOwner(pairing).code);
  await expectRejectedToThrow(pairing.attempt(remote, { ...wrong, mac: Buffer.alloc(32).toString('base64') }));
  await expectRejectedToThrow(pairing.attempt(remote, wrong));
  const expired = startOwner(pairing);
  advance(expired.expiresAt);
  await expectRejectedToThrow(pairing.attempt(remote, pairRequest(expired.code)));
  expect(added).toHaveLength(1);
});

test('agent pairing cannot use in-hand and both agent and explicit words pairing require the actual words', async () => {
  const { pairing, added } = setupPairing();
  const agent = { kind: 'agent', access: 'propose', label: 'My agent' };
  expect(() => pairing.start({ ...agent, confirm: 'in-hand' })).toThrow('pairing-refused');
  const started = pairing.start(agent);
  const { words } = await pairing.attempt(remote, pairRequest(started.code));
  expect(added).toHaveLength(0);
  expect(words).toHaveLength(4);
  const wait = pairing.result(started.enrollmentId, remote);
  await pairing.confirm({ enrollmentId: started.enrollmentId, words });
  expect(await wait).toMatchObject({ ok: true, grants: ['propose'] });
  const phone = startOwner(pairing, 'words');
  const phoneWords = (await pairing.attempt(remote, pairRequest(phone.code))).words;
  await expectRejectedToThrow(pairing.confirm({ enrollmentId: phone.enrollmentId, words: ['wrong', ...phoneWords.slice(1)] }));
  await expectRejectedToThrow(pairing.confirm({ enrollmentId: phone.enrollmentId, words: phoneWords }));
  expect(await pairing.result(phone.enrollmentId, remote)).toEqual({ ok: false });
  expect(added).toHaveLength(1);
});

test('the phone rendezvous accepts one public request from the paired recipient and only lets the issuing device read it', async () => {
  const { pairing } = setupPairing();
  const relay = createRingJoinRelay({ pairing, now: () => 1000 });
  const invite = relay.start('host');
  const body = { publicKey: Buffer.alloc(32, 9).toString('base64url'), mac: 'c'.repeat(64) };
  expect(() => relay.submit(invite.enrollmentId, '1', body)).toThrow();
  await pairing.attempt(remote, pairRequest(invite.code));
  expect(() => relay.submit(invite.enrollmentId, 'unrelated-key', body)).toThrow();
  expect(relay.submit(invite.enrollmentId, '1', body)).toEqual({ ok: true });
  expect(() => relay.submit(invite.enrollmentId, '1', body)).toThrow();
  expect(() => relay.read(invite.enrollmentId, 'not-host')).toThrow();
  expect(relay.read(invite.enrollmentId, 'host')).toEqual({ request: body });
});


test('public comparisons are separate by publisher and ring, expire, and never echo back to the requester', () => {
  const { pairing } = setupPairing();
  let at = 1000;
  const relay = createRingJoinRelay({ pairing, now: () => at });
  const publisher = 'a'.repeat(64), fingerprint = 'b'.repeat(64);
  const code = `cb-ring1.${publisher}.${fingerprint}.${Buffer.alloc(32, 9).toString('base64url')}`;
  const query = { publisher, fingerprint };
  const { expiresAt } = relay.requestComparison('new', code);
  expect(relay.listComparisons('existing', query)).toEqual({ requests: [{ code, expiresAt }] });
  expect(relay.listComparisons('new', query)).toEqual({ requests: [] });
  expect(relay.listComparisons('existing', { ...query, fingerprint: 'e'.repeat(64) })).toEqual({ requests: [] });
  at = expiresAt;
  expect(relay.listComparisons('existing', query)).toEqual({ requests: [] });
});

async function admin(directory, body) {
  const socket = await connectManagementSocket(directory, 'admin');
  try {
    return await new Promise((resolve, reject) => {
      let reply = '';
      socket.on('data', (bytes) => { reply += bytes.toString('utf8'); });
      socket.once('error', reject);
      socket.once('end', () => { try { resolve(JSON.parse(reply)); } catch (error) { reject(error); } });
      socket.write(`${JSON.stringify(body)}\n`);
    });
  } finally { socket.destroy(); }
}

for (const warm of [false, true]) test(`${warm ? 'warm' : 'cold'} normal owner app: private socket and generation-bound expiring one-time sign-in`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-normal-'));
  const directory = path.join(root, 'management');
  const port = 4317, host = `127.0.0.1:${port}`, origin = `http://${host}`;
  let at = 10_000;
  let management;
  try {
    const { id, publicKey } = await provisionSetupIdentity(directory);
    const config = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
    const owner = createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null,
      managementClock: () => at, devices: { store: { list: () => [] }, pairing: setupPairing().pairing } });
    const runtime = { managementFetch: owner.managementFetch, issueManagedSignin: owner.issueManagedSignin, issuePairing: () => startOwner(setupPairing().pairing) };
    management = await startSetupManagement({ directory, port, setupFetch: () => new Response('switching'), links: {}, complete: () => true,
      ...(warm ? {} : { normalFetch: runtime.managementFetch, issueSignin: runtime.issueManagedSignin, issuePairing: runtime.issuePairing }) });
    const call = (route, headers = {}) => fetch(`${origin}${route}`, { unix: path.join(directory, 'service.sock'), headers: { Host: host, ...headers }, redirect: 'manual' });
    const proof = async () => {
      const nonce = token();
      return verifySetupProof(await (await call(`${PROOF_PATH}?${nonce}`)).json(), { id, port, publicKey }, nonce);
    };
    const before = await proof();
    const frame = (generation, action, requestId = token()) => ({ v: 1, action, id, port, generation, requestId });
    expect(before.mode).toBe('switching');
    expect(await admin(directory, frame(before.generation, 'issue-signin'))).toEqual({ ok: false });
    expect(await admin(directory, frame(before.generation, 'issue-pairing'))).toEqual({ ok: false });
    expect(await (await call('/owner/sign-in')).text()).toBe('switching');
    management.markNormal(warm ? runtime : null);
    const ready = await proof();
    expect(ready.mode).toBe('normal-ready');
    expect(ready.generation).toBe(before.generation);
    expect(await admin(directory, frame(token(), 'issue-signin'))).toEqual({ ok: false });
    expect(await admin(directory, frame(ready.generation, 'issue-setup'))).toEqual({ ok: false });
    expect(await admin(directory, frame(ready.generation, 'issue-pairing'))).toMatchObject({ ok: true, code: expect.stringMatching(/^cb1\./u) });
    expect(await (await call('/owner/sign-in')).text()).toContain('Sign in');
    expect((await call('/owner/sign-in', { Host: 'wrong.invalid' })).status).toBe(421);
    const request = frame(ready.generation, 'issue-signin');
    const opened = await admin(directory, request);
    expect(opened).toMatchObject({ ok: true, requestId: request.requestId, expiresAt: 70_000 });
    expect(await admin(directory, request)).toEqual({ ok: false });
    const url = `/owner/sign-in?token=${opened.token}`;
    expect((await owner(new Request(`${origin}${url}`, { headers: { Host: host } }))).status).toBe(400);
    expect((await call(url, { Origin: 'http://wrong.invalid' })).status).toBe(403);
    const signedIn = await call(url);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get('location')).toBe('/owner/devices');
    expect(signedIn.headers.get('cache-control')).toContain('no-store');
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];
    expect((await call('/owner/devices', { Cookie: cookie })).status).toBe(200);
    expect((await call(url)).status).toBe(403);
    const expiring = await admin(directory, frame(ready.generation, 'issue-signin'));
    at = expiring.expiresAt;
    expect((await call(`/owner/sign-in?token=${expiring.token}`)).status).toBe(403);
  } finally {
    await management?.close();
    await rm(root, { recursive: true, force: true });
  }
});


test.skipIf(process.env.CYBERBASER_GUIDED_DEVICES_BROWSER !== '1')('Devices shows wordless enrollment live and Undo revokes the enrolled device', async () => {
  const { chromium } = await import('../../../docs/node_modules/playwright/index.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-devices-page-'));
  let owner, browser, server;
  try {
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => owner(request) });
    const origin = server.url.origin;
    const host = new URL(origin).host;
    const config = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
    config.listen.port = server.port;
    config.listen.readerPort = server.port + 1;
    const store = await openDeviceStore({ directory: path.join(root, 'devices'), parentDirectory: root, ownerId: config.owner.identity });
    const pairing = createPairingManager({ ownerId: config.owner.identity, store });
    pairing.attachNode({ nodeId, ticket: 'ticket123' });
    owner = createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null, devices: { store, pairing } });
    const boot = await owner(new Request(`${origin}/owner/bootstrap`, { method: 'POST', headers: { Host: host, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: owner.bootstrapToken }) }));
    expect(boot.status).toBe(200);
    const cookie = boot.headers.get('set-cookie').split(';')[0];
    const split = cookie.indexOf('=');
    browser = await chromium.launch({ headless: true, timeout: 8_000 });
    const context = await browser.newContext();
    await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    expect((await page.goto(`${origin}/owner/devices`, { waitUntil: 'domcontentloaded', timeout: 5_000 })).status()).toBe(200);
    await page.locator('label.segment').filter({ has: page.locator('input[value="owner-device"]') }).click();
    const pending = page.waitForResponse((response) => new URL(response.url()).pathname === '/owner/devices/pair');
    await page.getByRole('button', { name: 'Show QR code' }).click();
    const issued = await (await pending).json();
    expect(issued.ok).toBe(true);
    expect(await pairing.attempt(remote, pairRequest(issued.code))).toEqual({ words: null });
    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await undo.waitFor({ timeout: 10_000 });
    expect(await page.locator('.pair-words').count()).toBe(0);
    expect(store.list()[0].revoked).toBe(false);
    const revoked = page.waitForResponse((response) => new URL(response.url()).pathname === '/owner/devices/revoke');
    await undo.click();
    expect((await revoked).ok()).toBe(true);
    expect(store.list()[0].revoked).toBe(true);
  } finally {
    await browser?.close();
    server?.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);
