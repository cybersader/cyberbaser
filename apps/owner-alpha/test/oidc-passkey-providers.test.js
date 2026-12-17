import { afterEach, expect, spyOn, test } from 'bun:test';
import { authenticator } from './passkey-authenticator.js';
import { readdir, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sha256, signConsoleCertificate, signRegistrationGrant } from '../../../packages/signed-intent/src/index.js';
import { createConsoleAccess } from '../src/sites/console-access.js';
import { createPasskeyStore } from '../src/auth/better-auth-passkey.js';
import { expectRejected } from './async-assert.js';
import { clean, cleanup, fixture, oidc, passkey, jwt, rsa, key, kit, device, entry, host, token, b64, other } from './enrollment-fixture.js';
import { connectPublisher, service } from './auth-fixture.js';

afterEach(cleanup);

// In-process HTTPS transport with real oauth4webapi processing, discovery,
// single-use code redemption, S256 and RSA signatures. No external requests.
async function issuer(mode = 'good') {
  const { jwks: pinned, ...base } = oidc;
  const provider = mode === 'rotation' ? { ...base, allowRotation: true, jwks_uri: oidc.iss + '/keys' } : oidc;
  let authorization, idToken, verifier, keys = 0;
  const fetcher = async (url, options) => {
    expect(options.redirect).toBe('error');
    expect(options.signal instanceof AbortSignal).toBe(true);
    if (url === oidc.iss + '/.well-known/openid-configuration') return Response.json({ issuer: oidc.iss,
      authorization_endpoint: oidc.authorization_endpoint, jwks_uri: oidc.iss + '/keys',
      token_endpoint: mode === 'endpoint' ? 'https://unexpected.test/token' : oidc.token_endpoint,
      authorization_response_iss_parameter_supported: true });
    if (url === oidc.iss + '/keys') { keys++; return Response.json(pinned); }
    expect(url).toBe(oidc.token_endpoint);
    const data = new URLSearchParams(options.body);
    expect(data.get('code')).toBe('one-time-code');
    expect(data.get('redirect_uri')).toBe(oidc.redirectUri);
    expect(data.get('client_id')).toBe(oidc.clientId);
    expect(data.get('grant_type')).toBe('authorization_code');
    expect(verifier).toBeUndefined();
    verifier = data.get('code_verifier');
    expect(b64(sha256(verifier))).toBe(authorization.get('code_challenge'));
    idToken = await jwt(authorization.get('nonce'), mode === 'subject' ? { sub: 'wrong' } : {},
      { alg: 'RS256', kid: mode === 'kid' ? 'unknown' : 'rsa' }, rsa);
    if (mode === 'tampered') {
      const parts = idToken.split('.');
      const bytes = Buffer.from(parts[2], 'base64url');
      bytes[0] ^= 1;
      idToken = `${parts[0]}.${parts[1]}.${b64(bytes)}`;
    }
    return Response.json({ token_type: 'Bearer', access_token: 'forbidden-access', refresh_token: 'forbidden-refresh', id_token: idToken });
  };
  const f = await fixture({ provider, fetchKeys: fetcher });
  const publisher = await connectPublisher(f);
  const { store, directory } = await openStore(f, publisher);
  const app = await service(f, { fetcher, publisher, store });
  const logs = [];
  if (mode !== 'endpoint') for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const spy = spyOn(console, method).mockImplementation((...args) => { logs.push(Bun.inspect(args)); });
    clean.push(() => spy.mockRestore());
  }
  const ref = await f.prepare();
  const reply = await app.begin(ref);
  if (mode === 'endpoint') return { reply };
  expect(reply.status).toBe(200);
  const url = new URL(reply.json().location);
  authorization = url.searchParams;
  expect(url.origin + url.pathname).toBe(oidc.authorization_endpoint);
  expect(Object.fromEntries(authorization)).toMatchObject({ scope: 'openid', response_type: 'code', code_challenge_method: 'S256',
    prompt: 'login', max_age: '0', client_id: oidc.clientId, redirect_uri: oidc.redirectUri });
  expect(reply.headers.getSetCookie().some((c) => /^__Host-oidc=[\w-]{43}; Secure; HttpOnly; Path=\/; SameSite=Lax;/u.test(c))).toBe(true);
  const callback = 'callback?' + new URLSearchParams({ code: 'one-time-code', state: authorization.get('state'), iss: oidc.iss });
  const flow = (await f.read('pending')).data.candidates[0].attempt.flow;
  return { app, f, callback, getKeys: () => keys, proof: () => ({ flow, idToken }),
    async redacted(responses) {
      const sqlite = await Promise.all((await readdir(directory)).map((file) => readFile(path.join(directory, file), 'utf8')));
      const output = [await f.disk(), ...sqlite, ...logs, ...responses.map((r) => r.text + r.headers.getSetCookie().join(' '))].join('\n');
      for (const value of [idToken, verifier, 'one-time-code', 'forbidden-access', 'forbidden-refresh']) if (value) expect(output).not.toContain(value);
    } };
}

for (const mode of ['good', 'rotation']) test(`OIDC ${mode}: callback only stages evidence, separate confirmation pins Site 1`, async () => {
  const { app, f, callback, redacted, getKeys } = await issuer(mode);
  const correlation = app.jar.get('__Host-oidc');
  const result = await app.request(callback);
  expect(result.status).toBe(303);
  expect(result.headers.get('location')).toBe('/confirm');
  expect(result.headers.getSetCookie().some((v) => v.startsWith('__Host-oidc=;') && v.endsWith('Max-Age=0'))).toBe(true);
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  const page = await app.request('confirm');
  expect(page.text).toContain('Make this device administrator');
  expect((await app.request(callback, { headers: { cookie: '__Host-oidc=' + correlation } })).status).toBe(403);
  expect((await app.post('confirm', {}, { origin: null })).status).toBe(403);
  const approved = await app.post('confirm');
  expect(approved.status).toBe(200);
  expect((await f.ring.status()).head.seq).toBe(0);
  expect(getKeys()).toBe(mode === 'rotation' ? 2 : 0);
  expect((await app.post('confirm')).status).toBe(403);
  await redacted([result, page, approved]);
});
for (const mode of ['tampered', 'kid', 'subject']) test(`OIDC ${mode} refused independently at relay and publisher`, async () => {
  const { app, f, callback, proof, redacted } = await issuer(mode);
  const result = await app.request(callback);
  expect(result.status).toBe(403);
  expect(proof().idToken).toBeString();
  await expectRejected(f.gate.submitEvidence(proof()));
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  await redacted([result]);
});
test('OIDC refuses endpoint changes, missing initiating cookie, wrong state and replay after a failed callback', async () => {
  expect((await issuer('endpoint')).reply.status).toBe(403);
  const { app, callback, proof } = await issuer();
  const cookie = '__Host-oidc=' + app.jar.get('__Host-oidc');
  expect((await app.request(callback, { noCookies: true })).status).toBe(403);
  expect((await app.request(callback.replace('state=', 'state=wrong'), { headers: { cookie } })).status).toBe(403);
  expect((await app.request(callback, { headers: { cookie } })).status).toBe(403);
  expect(proof().idToken).toBeUndefined();
});
test('pending confirmation expires at 60 seconds even when the ID token is still live', async () => {
  const { app, f, callback } = await issuer();
  expect((await app.request(callback)).status).toBe(303);
  await app.request('confirm');
  f.clock.at += 60_000;
  expect((await app.post('confirm')).status).toBe(403);
  expect((await f.ring.status()).ringState).toBe('uninitialized');
});

async function bootstrap({ approved = true, uv = true } = {}) {
  const f = await fixture({ provider: passkey });
  const publisher = await connectPublisher(f);
  const app = await service(f, { publisher });
  expect((await app.begin(await f.prepare())).json().location).toBe('/register');
  const page = await app.request('register');
  expect(page.text).toContain('registration code');
  const { flow } = (await f.read('pending')).data.candidates[0].attempt;
  const { G } = await f.gate.grant({ flow });
  if (approved) await f.gate.approve({ G, signature: await signRegistrationGrant(host.cryptoKey, G) });
  const options = await app.post('register');
  if (!approved) { expect(options.status).toBe(403); return { f }; }
  const auth = await authenticator(G.userHandle);
  const registration = auth.register(options.json());
  const request = await app.post('assertion', { registration });
  const authentication = auth.get(request.json(), uv);
  expect((await app.post('finish', { authentication })).status).toBe(200);
  expect((await app.request('confirm')).text).toContain('Make this device administrator');
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  expect((await app.post('confirm')).status).toBe(uv ? 200 : 403);
  expect(app.jar.has('__Host-session')).toBe(false);
  return { f, auth, publisher };
}
test('passkey genesis requires operator approval and a new UV assertion, never grants a browser login', async () => {
  for (const options of [{ approved: false }, { uv: false }]) {
    const { f } = await bootstrap(options);
    expect((await f.ring.status()).ringState).toBe('uninitialized');
  }
  const { f } = await bootstrap();
  expect((await f.ring.status()).head.seq).toBe(0);
});

async function accounts() {
  const { f, auth, publisher } = await bootstrap();
  const { store, directory, restart } = await openStore(f, publisher);
  await expectRejected(store.beginLogin());
  const { id, publicKey, principal } = auth;
  const pending = await store.certificationOptions({ id, publicKey, principal, keyId: device.keyId, expiresAt: f.clock.at + 86400_000 });
  const certificate = pending.certificate;
  const signed = { certificate, signature: await signConsoleCertificate(device.cryptoKey, certificate), authentication: auth.get(pending.publicKey) };
  const digest = await store.certify(signed);
  await expectRejected(store.certify(signed));
  async function login(uv = true) {
    const begin = await store.beginLogin();
    return store.login(begin.state, auth.get(begin.publicKey, uv));
  }
  return { f, auth, store, directory, digest, login, restart, publisher };
}

test('Better Auth requires certified UV, read-only proof is single-use, and revocation closes issued proofs and logins', async () => {
  const { store, directory, digest, login } = await accounts();
  await expectRejected(login(false));
  const cookie = await login();
  const proof = await store.issueRead(cookie);
  const reads = createConsoleAccess({ providers: [store.access] });
  for (const kind of ['pause', 'add-site', 'invite-owner', 'connect-public-website', 'owner-command', 'sign-in', 'pair']) {
    expect((await reads.admit({ ...proof, request: { ...proof.request, kind } })).ok).toBe(false);
  }
  expect((await reads.admit({ ...proof, request: { ...proof.request, subject: 'site-2' } })).ok).toBe(false);
  const result = await reads.admit(proof);
  expect(result).toMatchObject({ ok: true, kind: 'console-read', subject: 'site-1', actor: { provider: 'passkey-session' } });
  expect(JSON.stringify(result.record)).not.toContain(cookie);
  expect((await reads.admit(proof)).ok).toBe(false);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  for (const file of await readdir(directory)) {
    const name = path.join(directory, file);
    expect((await stat(name)).mode & 0o777).toBe(0o600);
    const bytes = await readFile(name);
    expect(bytes.includes(cookie)).toBe(false);
    expect(bytes.includes(token(16))).toBe(false);
  }
  const stale = await store.issueRead(cookie);
  store.revoke(digest);
  expect((await reads.admit(stale)).ok).toBe(false);
  await expectRejected(store.issueRead(cookie));
  await expectRejected(login());
});
for (const reason of ['new head', 'recovery', 'epoch change', 'idle', 'absolute']) test(`session fails closed on ${reason}`, async () => {
  const { f, store, login, restart } = await accounts();
  const token = await login();
  const proof = await store.issueRead(token);
  if (reason === 'new head') await f.ring.ringUpdate(await entry(device, 'add-device', { device: other.record }, f.tuple.genesis));
  if (reason === 'recovery') await f.ring.importHistory([f.tuple.genesis, await entry(kit, 'recovery-start', { device: other.record,
    recoveryKey: (await key(8)).record.publicKey }, f.tuple.genesis)]);
  if (reason === 'epoch change') { await expectRejected((await restart()).issueRead(token)); return; }
  if (reason === 'idle') f.clock.at += 900_000;
  if (reason === 'absolute') {
    for (let i = 0; i < 47; i++) { f.clock.at += 600_000; await store.issueRead(token); }
    f.clock.at += 600_000;
  }
  expect((await store.access.admit(proof)).ok).toBe(false);
  await expectRejected(store.issueRead(token));
}, 15_000);

test('HTTP sign-in rotates a Strict session, status is redacted and logout invalidates the cookie and outstanding reads', async () => {
  const { f, auth, publisher, store } = await accounts();
  const app = await service(f, { publisher, store });
  async function signIn() {
    expect((await app.request('login')).status).toBe(200);
    const options = await app.post('login');
    const result = await app.post('signin', { authentication: auth.get(options.json()) });
    expect(result.status).toBe(200);
    expect(result.headers.getSetCookie().some((item) => /^__Host-session=[\w-]{43}; Secure; HttpOnly; Path=\/; SameSite=Strict; Max-Age=28800$/u.test(item))).toBe(true);
    return app.jar.get('__Host-session');
  }
  const first = await signIn();
  const second = await signIn();
  expect(first).not.toBe(second);
  await expectRejected(store.issueRead(first));
  const page = await app.request('console');
  expect(page.text).toContain('Read-only access');
  expect(page.text).not.toContain(auth.principal);
  const proof = await store.issueRead(second);
  expect((await app.post('logout', {}, { 'x-csrf-token': null })).status).toBe(403);
  expect((await app.post('logout')).status).toBe(200);
  expect((await app.request('console')).status).toBe(403);
  expect((await store.access.admit(proof)).ok).toBe(false);
  await expectRejected(store.issueRead(second));
});

async function openStore(f, publisher) {
  const readKey = await key(9);
  const directory = path.join(f.root, 'accounts');
  const options = { policy: f.policy, publisher, directory, now: () => f.clock.at, secret: token(16),
    authEpoch: token(17), authPrivateKey: readKey.cryptoKey, authPublicKey: readKey.hex };
  let store = await createPasskeyStore(options);
  clean.push(async () => {
    store.close();
    for (const file of await readdir(directory)) await unlink(path.join(directory, file));
    await rmdir(directory);
  });
  async function restart() {
    store.close();
    store = await createPasskeyStore({ ...options, authEpoch: token(18) });
    return store;
  }
  return { store, directory, restart };
}
