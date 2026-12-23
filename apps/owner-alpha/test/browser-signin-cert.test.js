import { afterEach, expect, test } from 'bun:test';
import { consoleHandoff, sha256Hex, signConsoleCertificate, signConsoleRevocation, signRegistrationGrant } from '../../../packages/signed-intent/src/index.js';
import { expectRejected } from './async-assert.js';
import { authBrowser, connectPublisher, openStore, service } from './auth-fixture.js';
import { cleanup, device, entry, fixture, host, key, kit, origin, other, passkey, token } from './enrollment-fixture.js';
import { installation } from './iroh-enrollment-fixture.js';
import { authenticator } from './passkey-authenticator.js';

afterEach(cleanup);

async function bootstrap(f, review) {
  const publisher = await connectPublisher(f);
  const { store, restart, directory } = await openStore(f, publisher);
  const app = await service(f, { publisher, store });
  const { B, ref } = review;
  expect((await app.begin({ ref, B })).status).toBe(200);
  await app.request('register');
  const { G } = (await f.read('pending')).data.candidates[0].attempt;
  await f.gate.approve({ G, signature: await signRegistrationGrant(host.cryptoKey, G) });
  const auth = await authenticator(G.userHandle);
  const registration = auth.register((await app.post('register')).json());
  const authentication = auth.get((await app.post('assertion', { registration })).json());
  expect((await app.post('finish', { authentication })).status).toBe(200);
  await app.request('confirm');
  expect((await app.post('confirm')).json().browser).toBe(true);
  return { app, auth, store, restart, directory };
}

async function handoff(app, mode, auth, uv = true) {
  const page = await app.request('browser');
  if (mode === 'initial') expect(page.text).toContain('Use the passkey just created');
  let publicKey = (await app.post(mode)).json();
  if (mode === 'create') {
    auth = await authenticator(publicKey.user.id);
    publicKey = (await app.post('attest', { registration: auth.register(publicKey) })).json();
  }
  const proof = await app.post('prove', { authentication: auth.get(publicKey, uv) });
  if (!uv) { expect(proof.status).toBe(403); return; }
  expect(proof.status).toBe(200);
  const { request, csrf, comparison } = proof.json();
  app.csrf.certify = csrf;
  expect(request.binding).toMatchObject({ principal: auth.principal, origin, rpId: passkey.rpId, scope: 'console-read', authEpoch: token(17),
    credentialIdHash: sha256Hex(Buffer.from(auth.id, 'base64url')), cosePublicKeyHash: sha256Hex(Buffer.from(auth.publicKey, 'base64url')) });
  expect(JSON.stringify(request)).not.toContain(auth.publicKey);
  return { request, comparison, auth };
}
const finish = (app, reply, headers) => app.post('certify', { reply: JSON.stringify(reply) }, headers);
async function signIn(app, auth) {
  expect((await app.request('login')).text).toContain('Manage browser sign-in');
  const options = (await app.post('login')).json();
  expect((await app.post('signin', { authentication: auth.get(options) })).status).toBe(200);
  const consolePage = await app.request('console');
  expect(consolePage.status).toBe(200);
  expect(consolePage.text).toContain('Read-only access');
  expect(consolePage.text).not.toContain(auth.principal);
  return app.jar.get('__Host-session');
}

test('Site 1 plugin over Iroh: separate tap certifies a provisional passkey, read only, then revokes every session and pending proof', async () => {
  const f = await installation(passkey);
  const owner = await f.device();
  const { app, store, auth } = await bootstrap(f, owner.review);
  const otherBrowser = authBrowser(app.socket);
  await otherBrowser.request('login');
  expect((await otherBrowser.post('login')).status).toBe(403);
  expect((await app.request('console')).status).toBe(403);
  await owner.flow.pair({ tap: true });
  const server = owner.controller.server;
  expect(await server.browserOrigin()).toBe(origin);
  const { request, comparison } = await handoff(app, 'initial', auth);
  expect(request.binding.head.hash).toBe(owner.review.fingerprint);
  const prepare = () => server.prepareBrowserSignIn(JSON.stringify(request));
  owner.fault.fake = true;
  await expectRejected(prepare());
  owner.fault.fake = false;
  await expectRejected(server.confirmBrowserSignIn(await prepare(), { type: 'click', isTrusted: true }), { reason: 'tap-required' });
  const ticket = await prepare();
  expect(ticket.comparison.replaceAll(' ', '')).toBe(comparison);
  const reply = await server.confirmBrowserSignIn(ticket, { tap: true });
  expect(reply).toMatchObject({ kind: 'cyberbaser.console-cert.v1', action: 'allow', certificate: ticket.certificate });
  await expectRejected(server.confirmBrowserSignIn(ticket, { tap: true }));
  otherBrowser.csrf.certify = app.csrf.certify;
  expect((await finish(otherBrowser, reply)).status).toBe(403);
  expect((await finish(app, reply, { origin: 'https://wrong.example.test' })).status).toBe(403);
  expect((await finish(app, reply, { 'x-csrf-token': null })).status).toBe(403);
  const pre = app.jar.get('__Host-pre');
  expect((await finish(app, reply)).status).toBe(200);
  app.jar.set('__Host-pre', pre);
  expect((await finish(app, reply)).status).toBe(403);
  expect(app.jar.has('__Host-session')).toBe(false);
  const cookie = await signIn(app, auth);
  const second = await signIn(otherBrowser, auth);
  const proof = await store.issueRead(cookie);
  for (const route of ['console', 'publish', 'save', 'site-pause', 'site-add', 'submitAdminRequest', 'pair', 'confirm', 'certify', 'revoke']) {
    expect((await app.post(route, {}, { 'x-csrf-token': app.csrf.logout })).status).toBe(403);
  }
  const revoke = await handoff(app, 'revoke', auth);
  const checked = await server.prepareBrowserSignIn(JSON.stringify(revoke.request));
  expect(checked.action).toBe('revoke');
  const signed = await server.confirmBrowserSignIn(checked, { tap: true });
  expect((await finish(app, signed)).status).toBe(200);
  for (const token of [cookie, second]) await expectRejected(store.issueRead(token));
  expect((await store.access.admit(proof)).ok).toBe(false);
  expect((await otherBrowser.request('console')).status).toBe(403);
  await app.request('login');
  expect((await app.post('login')).status).toBe(403);
}, 30000);

async function pinned() {
  const f = await fixture({ provider: passkey });
  return { f, ...await bootstrap(f, await f.prepare()) };
}
async function signed(f, request, signer = device, patch = {}) {
  const certificate = { ...consoleHandoff(request, signer.keyId, f.clock.at), ...patch };
  return { kind: 'cyberbaser.console-cert.v1', action: request.action, certificate, signature: await signConsoleCertificate(signer.cryptoKey, certificate) };
}

const hashOf = auth => sha256Hex(Buffer.from(auth.id, 'base64url'));
async function lost(app, credentialIdHash) {
  expect((await app.request('browser')).text).toContain('Revoke lost passkey');
  const targets = (await app.post('targets')).json();
  expect(targets.some(row => row.credentialIdHash === credentialIdHash)).toBe(true);
  const { request, csrf } = (await app.post('lost', { credentialIdHash })).json();
  app.csrf.certify = csrf;
  expect(request.action).toBe('revoke-lost');
  expect(request.binding).toMatchObject({ credentialIdHash, origin, rpId: passkey.rpId, scope: 'console-read' });
  return request;
}
async function removal(f, request, signer = device, patch = {}) {
  const certificate = { ...consoleHandoff(request, signer.keyId, f.clock.at), ...patch };
  return { kind: 'cyberbaser.console-cert.v1', action: request.action, certificate,
    signature: await signConsoleRevocation(signer.cryptoKey, certificate) };
}

test('lost device: another browser revokes by hash without an assertion, ending all sessions, reads and renewals permanently', async () => {
  const { f, app, store, auth, restart, directory } = await pinned();
  const { request } = await handoff(app, 'initial', auth);
  expect((await finish(app, await signed(f, request))).status).toBe(200);
  const stolen = authBrowser(app.socket);
  const session = await signIn(stolen, auth);
  const second = await signIn(app, auth);
  const proof = await store.issueRead(session);
  const pending = await handoff(stolen, 'existing', auth);
  const renewal = await signed(f, pending.request);
  const owner = authBrowser(app.socket);
  const credentialIdHash = hashOf(auth);
  await owner.request('browser');
  expect((await owner.post('targets', {}, { 'x-csrf-token': null })).status).toBe(403);
  expect((await owner.post('targets', {}, { origin: 'https://wrong.example.test' })).status).toBe(403);
  expect((await owner.post('targets')).json()).toEqual([{ credentialIdHash, createdAt: new Date(f.clock.at).toISOString() }]);
  expect((await owner.post('lost', { credentialIdHash }, { 'x-csrf-token': null })).status).toBe(403);
  expect((await owner.post('lost', { credentialIdHash: 'f'.repeat(64) })).status).toBe(403);
  const target = await lost(owner, credentialIdHash);
  for (const raw of [auth.id, auth.publicKey]) expect(JSON.stringify(target)).not.toContain(raw);
  const reply = await removal(f, target);
  const pre = owner.jar.get('__Host-pre');
  expect((await finish(owner, reply)).status).toBe(200);
  owner.jar.set('__Host-pre', pre);
  expect((await finish(owner, reply)).status).toBe(403);
  const { Database } = await import('bun:sqlite');
  const db = new Database(directory + '/accounts.sqlite', { readonly: true });
  try {
    expect(db.query('SELECT revoked FROM certified').all()).toEqual([{ revoked: 1 }]);
    expect(db.query('SELECT 1 FROM session').all()).toEqual([]);
  } finally { db.close(); }
  for (const cookie of [session, second]) await expectRejected(store.issueRead(cookie));
  expect((await store.access.admit(proof)).ok).toBe(false);
  expect((await finish(stolen, renewal)).status).toBe(403);
  await stolen.request('browser');
  expect((await stolen.post('existing')).status).toBe(403);
  const restored = await restart();
  expect(await restored.browserTargets()).toEqual([]);
  await expectRejected(restored.browserOptions('existing'));
  await expectRejected(restored.certificationOptions({ ...auth, keyId: device.keyId, expiresAt: f.clock.at + 60000 }));
});

test('lost revocation targets one credential but invalidates all previously issued read nonces and grants', async () => {
  const { f, app, store, auth } = await pinned();
  const { request } = await handoff(app, 'initial', auth);
  expect((await finish(app, await signed(f, request))).status).toBe(200);
  const retained = await authenticator(token(30), token(31));
  const prepare = async () => {
    const { certificate, publicKey } = await store.certificationOptions({ ...retained, keyId: device.keyId, expiresAt: f.clock.at + 60000 });
    return { certificate, signature: await signConsoleCertificate(device.cryptoKey, certificate), authentication: retained.get(publicKey) };
  };
  await store.certify(await prepare());
  const cookie = await signIn(app, retained);
  const oldRead = await store.issueRead(cookie);
  const grant = await prepare();
  const target = await lost(app, hashOf(auth));
  expect((await finish(app, await removal(f, target))).status).toBe(200);
  await expectRejected(store.certify(grant));
  expect((await store.access.admit(oldRead)).ok).toBe(false);
  expect((await store.access.admit(await store.issueRead(cookie))).ok).toBe(true);
  await app.request('browser');
  const options = (await app.post('existing')).json();
  expect(options.allowCredentials).toEqual([{ type: 'public-key', id: retained.id }]);
  expect((await app.post('prove', { authentication: auth.get(options) })).status).toBe(403);
});

test('lost provisional bootstrap passkey can be revoked before certification, with no account or assertion', async () => {
  const { f, app, auth, store, restart } = await pinned();
  const owner = authBrowser(app.socket);
  const target = await lost(owner, hashOf(auth));
  expect((await finish(owner, await removal(f, target))).status).toBe(200);
  expect(await store.browserTargets()).toEqual([]);
  await app.request('browser');
  expect((await app.post('initial')).status).toBe(403);
  await expectRejected((await restart()).certificationOptions({ ...auth, keyId: device.keyId, expiresAt: f.clock.at + 60000 }));
});

test('lost requests burn on outsider, substituted hash, wrong domain or challenge replay without killing a valid session', async () => {
  const { f, app, auth } = await pinned();
  const { request } = await handoff(app, 'initial', auth);
  expect((await finish(app, await signed(f, request))).status).toBe(200);
  await signIn(app, auth);
  const owner = authBrowser(app.socket);
  const previous = await removal(f, await lost(owner, hashOf(auth)));
  for (const sign of [r => removal(f, r, other), r => removal(f, r, device, { credentialIdHash: 'f'.repeat(64) }),
    r => signed(f, r), () => previous]) {
    const target = await lost(owner, hashOf(auth));
    expect((await finish(owner, await sign(target))).status).toBe(403);
    expect((await finish(owner, await removal(f, target))).status).toBe(403);
    expect((await app.request('console')).status).toBe(200);
  }
});

test('post-genesis creation requires UV; a corrupted or misbound response burns only its own grant', async () => {
  const { f, app, store } = await pinned();
  await app.request('browser');
  expect((await app.post('create', {}, { 'x-csrf-token': null })).status).toBe(403);
  expect((await app.post('create', {}, { origin: 'https://wrong.example.test' })).status).toBe(403);
  const options = (await app.post('create')).json();
  const invalid = (await authenticator(options.user.id)).register({ ...options, challenge: token(9) });
  expect((await app.post('attest', { registration: invalid })).status).toBe(403);
  await handoff(app, 'create', null, false);
  for (const patch of [{ origin: 'https://other.test', rpId: 'other.test' }, { credentialIdHash: 'f'.repeat(64) },
    { cosePublicKeyHash: 'a'.repeat(64) }, { authEpoch: token(7) }, { challenge: token(8) }, 'tampered', 'outsider']) {
    const { request } = await handoff(app, 'create');
    const valid = await signed(f, request);
    const bad = patch === 'tampered' ? { ...valid, signature: token(4) } : patch === 'outsider' ? await signed(f, request, other)
      : await signed(f, request, device, patch);
    expect((await finish(app, bad)).status).toBe(403);
    expect((await finish(app, valid)).status).toBe(403);
    await expectRejected(store.beginLogin());
  }
  const { request, auth } = await handoff(app, 'create');
  expect((await finish(app, await signed(f, request))).status).toBe(200);
  await signIn(app, auth);
  const revoke = await handoff(app, 'revoke', auth);
  // Even a genuine ring signature in the certificate domain cannot revoke.
  expect((await finish(app, await signed(f, revoke.request))).status).toBe(403);
  expect((await app.request('console')).status).toBe(200);
  const stale = authBrowser(app.socket);
  const previous = await handoff(stale, 'existing', auth);
  const renewed = await handoff(app, 'existing', auth);
  expect((await finish(app, await signed(f, renewed.request))).status).toBe(200);
  expect((await finish(stale, await signed(f, previous.request))).status).toBe(403);
  expect((await app.request('console')).status).toBe(403);
  await signIn(app, auth);
});

for (const reason of ['expired', 'stale head', 'recovery']) test(`fresh signed response is refused on ${reason}`, async () => {
  const { f, app, auth, store } = await pinned();
  const { request } = await handoff(app, 'initial', auth);
  const reply = await signed(f, request);
  const owner = authBrowser(app.socket);
  const revoke = await removal(f, await lost(owner, hashOf(auth)));
  if (reason === 'expired') f.clock.at += 300_000;
  if (reason === 'stale head') await f.ring.ringUpdate(await entry(device, 'add-device', { device: other.record }, f.tuple.genesis));
  if (reason === 'recovery') await f.ring.importHistory([f.tuple.genesis, await entry(kit, 'recovery-start', { device: other.record,
    recoveryKey: (await key(8)).record.publicKey }, f.tuple.genesis)]);
  expect((await finish(app, reply)).status).toBe(403);
  expect((await finish(owner, revoke)).status).toBe(403);
  await expectRejected(store.beginLogin());
});

// Requires the docs Playwright installation and its pinned Chromium.
test.skipIf(process.env.CYBERBASER_CERT_BROWSER !== '1')('real Chromium tap and virtual UV authenticator through both user interfaces', async () => {
  const { exerciseBrowser } = await import('./browser-signin-chromium.js');
  const { f, app } = await pinned();
  await exerciseBrowser(f, app);
}, 30000);
