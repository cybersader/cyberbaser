import { bootstrapConformance } from './bootstrap-conformance.js';
import { afterEach, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { createBootstrapAuth } from '../src/sites/bootstrap-auth.js';
import { startAuthService } from '../src/auth/server.js';
import { oidcBootstrap } from '../src/auth/oidc-bootstrap.js';
import { betterAuthPasskey } from '../src/auth/better-auth-passkey.js';
import { cleanup, device, fixture, nodeId, oidc, origin, passkey, start, token } from './enrollment-fixture.js';
import { service } from './auth-fixture.js';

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
