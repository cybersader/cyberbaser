import { bootstrapConformance } from './bootstrap-conformance.js';
import { afterEach, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { createBootstrapAuth } from '../src/sites/bootstrap-auth.js';
import { startAuthService } from '../src/auth/server.js';
import { oidcBootstrap } from '../src/auth/oidc-bootstrap.js';
import { betterAuthPasskey } from '../src/auth/better-auth-passkey.js';
import { cleanup, device, fixture, nodeId, oidc, origin, passkey, start, token } from './enrollment-fixture.js';
import { authBrowser, service } from './auth-fixture.js';

afterEach(cleanup);

test('off by default, Unix-only by default when enabled, no-store HTML and host-only strict cookie', async () => {
  expect(await startAuthService()).toBeNull();
  const f = await fixture();
  const app = await service(f);
  expect((await stat(app.socket)).mode & 0o777).toBe(0o600);
  const home = await app.request('');
  expect(home.status).toBe(200);
  expect(home.headers.get('cache-control')).toBe('no-store');
  expect(home.headers.get('referrer-policy')).toBe('no-referrer');
  expect(home.headers.get('x-frame-options')).toBe('DENY');
  expect(home.headers.get('content-security-policy')).toContain("default-src 'self'; frame-ancestors 'none'");
  expect(home.headers.get('set-cookie')).toMatch(/^__Host-pre=[\w-]{43}; Secure; HttpOnly; Path=\/; SameSite=Strict; Max-Age=300$/u);
  for (const name of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'tailscale-user-login', 'x-auth-request-email',
    'remote-user', 'x-real-ip', 'x-user', 'cf-access-jwt-assertion', 'authorization', 'host']) {
    const response = await app.request('', { headers: { [name]: 'sibling.example.test' } });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  for (const route of ['api/auth/sign-up/email', 'sign-in', 'confirm', 'login', 'console', '?redirect=https://other.test']) {
    expect((await app.request(route)).status).toBe(403);
  }
});

test('POST requires the exact origin, same-origin context and a one-use synchronizer bound to action and pre-session', async () => {
  const f = await fixture({ provider: passkey });
  const app = await service(f);
  const review = await f.prepare();
  await app.request('');
  const old = app.csrf.review;
  await app.request('');
  for (const headers of [{ origin: null }, { origin: 'null' }, { origin: 'https://other.example.test' },
    { 'sec-fetch-site': 'same-site' }, { 'x-csrf-token': null }, { 'x-csrf-token': token(45) }, { 'x-csrf-token': old },
    { cookie: `__Host-pre=${app.jar.get('__Host-pre')}; __Host-pre=${token(32)}` }]) {
    expect((await app.post('review', review, headers)).status).toBe(403);
  }
  expect((await app.post('review', review)).status).toBe(200);
  const page = await app.request('review');
  expect(page.text).toContain('Tablet');
  expect(page.text).toContain('Site 1');
  expect(page.text).toContain(review.B.slice(0, 16).match(/.{4}/gu).join(' '));
  expect((await app.post('start', {}, { 'x-csrf-token': app.csrf.review })).status).toBe(403);
  expect((await app.post('start')).status).toBe(200);
  expect((await app.post('start')).status).toBe(403);
});

test('a mismatched fragment is cleared and never advances to authentication', async () => {
  const f = await fixture();
  const app = await service(f);
  const { ref, B } = await f.prepare();
  await app.request('');
  expect((await app.post('review', { ref, B: '0'.repeat(64) })).status).toBe(403);
  const code = (await app.request('auth.js')).text;
  const main = { dataset: { binding: B }, querySelector() { throw Error('unexpected button'); } };
  let cleared = false;
  const execute = new Function('document', 'location', 'history', code);
  execute({ querySelector: () => main }, { hash: '#b=' + '0'.repeat(64), pathname: '/confirm' },
    { replaceState: () => { cleared = true; } });
  await Promise.resolve();
  expect(cleared).toBe(true);
  expect(main.textContent).toContain('could not be verified');
  expect((await f.ring.status()).ringState).toBe('uninitialized');
});

for (const p of [oidc, passkey]) test(`${p.id} passes shared relay selection and refusal checks`, async () => {
  const f = await fixture({ provider: p });
  const providers = [oidcBootstrap({ fetcher: () => { throw Error('offline'); } }), betterAuthPasskey({ publisher: f.gate })];
  const registry = createBootstrapAuth({ providers });
  expect(registry.isConfigured(f.policy)).toBe(true);
  for (const policy of [null, {}, { ...f.policy, origin: 'http://auth.example.test' },
    { ...f.policy, provider: { ...p, id: 'unknown' } }, { ...f.policy, provider: { ...p, kind: 'other' } }]) {
    expect(registry.isConfigured(policy)).toBe(false);
    expect(await registry.start({ policy })).toEqual({ ok: false, code: 'bootstrap-refused' });
    expect(await registry.verify({ policy })).toEqual({ ok: false, code: 'bootstrap-refused' });
  }
  expect((await registry.verify({ policy: f.policy, rawEvidence: { ok: true } })).ok).toBe(false);
  expect((await registry.start({ policy: f.policy, flow: token(5) })).ok).toBe(false);
  expect(() => createBootstrapAuth({ providers: [...providers, ...providers] })).toThrow();
});

for (const provider of [oidcBootstrap(), betterAuthPasskey({})]) {
  bootstrapConformance(provider, { provider: provider.kind === 'oidc' ? oidc : passkey, installationId: token(20),
    epoch: token(21), publisher: device.hex, site: 'site-1', serverName: 'Server', nodeId, origin,
    opensAt: start, closesAt: start + 60_000 });
}

test('auth server refuses a concurrent POST on the same pre-session without killing the active request, and refuses logout with a mismatched session cookie', async () => {
  const f = await fixture({ provider: passkey });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const loggedOut = [];
  const liveSession = token(33);
  const store = {
    access: {
      id: 'passkey-session',
      accepts: (proof) => proof?.kind === 'passkey-session',
      admit: (proof) => proof.token === liveSession
        ? { ok: true, kind: 'console-read', subject: 'site-1', actor: { provider: 'passkey-session' }, digest: 'a'.repeat(64), record: {} }
        : { ok: false, code: 'refused' },
    },
    async browserTargets() {
      entered.resolve();
      await release.promise;
      return [];
    },
    async browserOptions() {
      return { state: { mode: 'create' }, publicKey: { challenge: token(34) } };
    },
    async issueRead(sessionToken) {
      return { kind: 'passkey-session', token: sessionToken };
    },
    logout(sessionToken) {
      loggedOut.push(sessionToken);
    },
  };
  const app = await service(f, { store });
  expect((await app.request('browser')).status).toBe(200);
  const first = app.post('targets');
  await entered.promise;
  // A second POST with its own valid CSRF action on the same pre-session fails closed while busy.
  const second = await app.post('create');
  expect(second.status).toBe(403);
  release.resolve();
  expect((await first).status).toBe(200);

  // Logout refuses when the session cookie differs from the console page's bound session token.
  app.jar.set('__Host-session', liveSession);
  expect((await app.request('console')).status).toBe(200);
  const mismatch = await app.post('logout', {}, {
    cookie: `__Host-pre=${app.jar.get('__Host-pre')}; __Host-session=${token(35)}`,
  });
  expect(mismatch.status).toBe(403);
  expect(loggedOut).toEqual([]);
});

test('fault reproduction: unauthenticated GET /login flood cannot lock out other visitors or an already signed-in console administrator', async () => {
  const f = await fixture({ provider: passkey });
  const liveSession = token(36);
  const store = {
    access: {
      id: 'passkey-session',
      accepts: (proof) => proof?.kind === 'passkey-session',
      admit: (proof) => proof.token === liveSession
        ? { ok: true, kind: 'console-read', subject: 'site-1', actor: { provider: 'passkey-session' }, digest: 'a'.repeat(64), record: {} }
        : { ok: false, code: 'refused' },
    },
    async issueRead(sessionToken) {
      return { kind: 'passkey-session', token: sessionToken };
    },
  };
  const app = await service(f, { store });
  const admin = authBrowser(app.socket, app.publisher);
  admin.jar.set('__Host-session', liveSession);
  const visitor = authBrowser(app.socket, app.publisher);
  for (let i = 0; i < 128; i += 1) {
    expect((await app.request('login', { noCookies: true })).status).toBe(200);
  }
  expect({
    visitorLogin: (await visitor.request('login')).status,
    adminConsole: (await admin.request('console')).status,
  }).toEqual({ visitorLogin: 200, adminConsole: 200 });
});

test('anonymous visitors who start sign-ins cannot lock out a signed-in administrator or a device enrollment', async () => {
  const f = await fixture({ provider: passkey });
  const liveSession = token(36);
  const store = {
    access: {
      id: 'passkey-session',
      accepts: (proof) => proof?.kind === 'passkey-session',
      admit: () => ({ ok: true, kind: 'console-read', subject: 'site-1', actor: { provider: 'passkey-session' }, digest: 'a'.repeat(64), record: {} }),
    },
    issueRead: async (sessionToken) => ({ kind: 'passkey-session', token: sessionToken }),
    beginLogin: async () => ({ state: { started: true }, publicKey: { challenge: token(38) } }),
  };
  const app = await service(f, { store });
  const started = [];
  for (let i = 0; i < 130; i += 1) {
    const stranger = authBrowser(app.socket, app.publisher);
    expect((await stranger.request('login')).status).toBe(200);
    started.push((await stranger.post('login')).status);
  }
  const admin = authBrowser(app.socket, app.publisher);
  admin.jar.set('__Host-session', liveSession);
  expect((await admin.request('console')).status).toBe(200);
  const enrolling = authBrowser(app.socket, app.publisher);
  expect((await enrolling.request('')).status).toBe(200);
  expect((await enrolling.post('review', await f.prepare())).status).toBe(200);
  // Starting sign-ins is bounded on its own.
  expect(started.filter((status) => status === 200)).toHaveLength(64);
  expect(started.slice(64).every((status) => status === 403)).toBe(true);
});

test('anonymous GET pool isolates signed-in console, started ceremonies, and enrollments while replacing reloads and capping total memory', async () => {
  const f = await fixture({ provider: passkey });
  const liveSession = token(36);
  const newSession = token(37);
  const loggedOut = [];
  const store = {
    access: {
      id: 'passkey-session',
      accepts: (proof) => proof?.kind === 'passkey-session',
      admit: (proof) => proof.token === liveSession
        ? { ok: true, kind: 'console-read', subject: 'site-1', actor: { provider: 'passkey-session' }, digest: 'a'.repeat(64), record: {} }
        : { ok: false, code: 'refused' },
    },
    async issueRead(sessionToken) {
      return { kind: 'passkey-session', token: sessionToken };
    },
    async beginLogin() {
      return { state: { started: true }, publicKey: { challenge: token(38) } };
    },
    async login(state) {
      if (!state?.started) throw new Error('missing login state');
      return newSession;
    },
    async browserTargets() {
      return [{ credentialIdHash: 'b'.repeat(64), createdAt: new Date(f.clock.at).toISOString() }];
    },
    async browserLost(credentialIdHash) {
      return {
        request: { kind: 'cyberbaser.console-request.v1', action: 'revoke-lost', binding: { credentialIdHash }, expiresAt: f.clock.at + 300_000 },
        grant: { digest: null },
      };
    },
    logout(sessionToken) {
      loggedOut.push(sessionToken);
    },
  };
  const app = await service(f, { store });

  // 1. Reloading in the same browser replaces its own anonymous slot without evicting another unstarted visitor.
  const waiting = authBrowser(app.socket, app.publisher);
  expect((await waiting.request('login')).status).toBe(200);
  const reloader = authBrowser(app.socket, app.publisher);
  expect((await reloader.request('login')).status).toBe(200);
  const firstPre = reloader.jar.get('__Host-pre');
  const firstCsrf = reloader.csrf.login;
  for (let i = 0; i < 80; i += 1) {
    expect((await reloader.request('login')).status).toBe(200);
  }
  expect(reloader.jar.get('__Host-pre')).not.toBe(firstPre);
  expect((await reloader.post('login', {}, { cookie: `__Host-pre=${firstPre}`, 'x-csrf-token': firstCsrf })).status).toBe(403);
  // Waiting visitor's unstarted slot is still intact, and starting login promotes it to protected.
  expect((await waiting.post('login')).status).toBe(200);

  // 2. Start a browser ceremony, a device enrollment, and open a signed-in /console page.
  const browserFlow = authBrowser(app.socket, app.publisher);
  expect((await browserFlow.request('browser')).status).toBe(200);
  expect((await browserFlow.post('targets')).status).toBe(200);

  const enrollFlow = authBrowser(app.socket, app.publisher);
  const review = await f.prepare();
  expect((await enrollFlow.request('')).status).toBe(200);
  expect((await enrollFlow.post('review', review)).status).toBe(200);

  const admin = authBrowser(app.socket, app.publisher);
  admin.jar.set('__Host-session', liveSession);
  expect((await admin.request('console')).status).toBe(200);

  // 3. Fill the 64-slot anonymous pool and verify oldest unstarted anonymous slot is evicted while the next survives.
  const oldestAnon = authBrowser(app.socket, app.publisher);
  expect((await oldestAnon.request('login')).status).toBe(200);
  const secondAnon = authBrowser(app.socket, app.publisher);
  expect((await secondAnon.request('login')).status).toBe(200);
  // 2 existing (reloader + oldestAnon + secondAnon = 3); 61 more fill to 64, 62nd evicts reloader, 63rd evicts oldestAnon.
  for (let i = 0; i < 63; i += 1) {
    expect((await app.request('login', { noCookies: true })).status).toBe(200);
  }
  expect((await oldestAnon.post('login')).status).toBe(403);
  expect((await secondAnon.post('login')).status).toBe(200);

  // 4. Heavy anonymous GET flood across /, /login, and /browser never evicts any protected state.
  for (let i = 0; i < 180; i += 1) {
    const route = i % 3 === 0 ? '' : i % 3 === 1 ? 'login' : 'browser';
    expect((await app.request(route, { noCookies: true })).status).toBe(200);
  }
  expect((await waiting.post('signin', { authentication: {} })).status).toBe(200);
  expect((await browserFlow.post('lost', { credentialIdHash: 'b'.repeat(64) })).status).toBe(200);
  expect((await enrollFlow.request('review')).status).toBe(200);
  expect((await enrollFlow.post('start')).status).toBe(200);
  // Signed-in admin can reload /console repeatedly (replacing its own slot) and still log out.
  for (let i = 0; i < 140; i += 1) {
    expect((await admin.request('console')).status).toBe(200);
  }
  expect((await admin.post('logout')).status).toBe(200);
  expect(loggedOut).toEqual([liveSession]);

  // 5. The signed-in and enrollment pool keeps its own hard cap of 64.
  // enrollFlow (register) holds one place; 63 separate /console pages fill the rest.
  for (let i = 0; i < 63; i += 1) {
    const res = await app.request('console', { noCookies: true, headers: { cookie: `__Host-session=${liveSession}` } });
    expect(res.status).toBe(200);
  }
  const overCap = await app.request('console', { noCookies: true, headers: { cookie: `__Host-session=${liveSession}` } });
  expect(overCap.status).toBe(403);
});
