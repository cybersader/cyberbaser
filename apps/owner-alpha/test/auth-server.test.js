import { afterEach, expect, test } from 'bun:test';
import { createAuthHandler } from '../src/auth/server.js';
import { page, script } from '../src/auth/pages.js';
import { cleanup, fixture, oidc, origin, passkey } from './enrollment-fixture.js';
import { service } from './auth-fixture.js';

afterEach(cleanup);

test('static assets retain ingress and CSP, reserve callback paths and never start a pre-session', async () => {
  const f = await fixture();
  const app = await service(f);
  const css = await app.request('auth.css');
  expect(css.status).toBe(200);
  expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
  expect(css.headers.get('cache-control')).toBe('no-store');
  expect(css.headers.get('x-content-type-options')).toBe('nosniff');
  expect(css.headers.get('content-security-policy')).toContain("default-src 'self'; frame-ancestors 'none'");
  expect(css.headers.get('content-security-policy')).not.toContain('unsafe-inline');
  expect(css.headers.get('set-cookie')).toBeNull();
  expect(css.text).toContain('prefers-color-scheme: dark');
  expect(css.text).toContain('summary::-webkit-details-marker { display: none; }');
  expect(css.text).not.toMatch(/@import|url\(/u);
  for (const route of ['auth.css?x=1', 'rendezvous/challenge']) expect((await app.request(route)).status).toBe(403);
  expect((await app.request('auth.css', { headers: { host: 'wrong.example.test' } })).status).toBe(403);
  for (const path of ['/auth.css', '/rendezvous/status', '/rendezvous/pending']) {
    const provider = { ...oidc, redirectUri: origin + path };
    expect(() => createAuthHandler({ policy: { ...f.policy, provider }, publisher: app.publisher })).toThrow();
  }
  const refused = await app.request('review', { headers: { accept: 'text/html' } });
  expect(refused.status).toBe(403);
  expect(refused.text).toContain('role="alert"');
  expect(refused.text).toContain('href="/auth.css"');
  expect(refused.text).not.toContain('<script');
});

test('enrollment shows one match code, a separate registration code and a collapsed fingerprint', async () => {
  const f = await fixture({ provider: passkey });
  const app = await service(f);
  const review = await f.prepare();
  await app.request('');
  expect((await app.post('review', review)).status).toBe(200);
  for (const route of ['review', 'register']) {
    if (route === 'register') expect((await app.post('start')).status).toBe(200);
    const { text } = await app.request(route);
    expect(text).toContain('<meta name="color-scheme" content="light dark">');
    expect(text).toContain('<link rel="stylesheet" href="/auth.css">');
    expect(text).not.toMatch(/<style|\sstyle=|\sonclick=/iu);
    expect(text).toContain(new URL(origin).host);
    for (const step of ['1 Compare', '2 Verify', '3 Done']) expect(text).toContain(step);
    expect(text.match(/class="primary"/gu)).toHaveLength(1);
    expect(text.match(/Match code/gu)).toHaveLength(1);
    expect(text).toContain(review.B.slice(0, 16).match(/.{4}/gu).join(' '));
    expect(text).toMatch(/<details class="details"><summary>Show technical details<\/summary>\s*<span class="label">Genesis fingerprint<\/span><div class="tile small"><code>([a-f0-9]{4} ){15}[a-f0-9]{4}<\/code><button>Copy<\/button><\/div><\/details>/u);
    expect(text.match(/>Copy<\/button>/gu)).toHaveLength(route === 'register' ? 3 : 2);
  }
  const unsafe = '<img src=x onerror="bad()">';
  const html = page({ ...f.policy, serverName: unsafe }, {}, 'login', unsafe);
  expect(html).not.toContain(unsafe);
  expect(html.match(/&lt;img src=x onerror=&quot;bad\(\)&quot;&gt;/gu)).toHaveLength(2);
});

test('client poll hands the signed reply to certify once, keeping the manual form collapsed', async () => {
  // Exercise the served script, including the race with a manual submit, without wall-clock waits.
  const nodes = [];
  function element(tag) {
    const node = { tag, dataset: {}, children: [], append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; }, focus() {}, setAttribute(key, value) { this[key] = value; }, querySelectorAll() { return []; } };
    nodes.push(node);
    return node;
  }
  const main = element('main');
  const content = element('section');
  const document = { querySelector: selector => selector === 'main' ? main : content, createElement: element };
  const timers = [];
  const calls = [];
  const reply = { signature: 'detached' };
  const fetch = async (url, options) => {
    calls.push([url, options.headers['X-CSRF-Token'], JSON.parse(options.body)]);
    if (url === '/certify' && calls.length === 2) await finish.onclick();
    return { ok: true, json: () => url === '/rendezvous/status' ? { ready: true, reply } : { ok: true } };
  };
  let copied;
  const navigator = { clipboard: { writeText(text) { copied = text; } } };
  const run = new Function('document', 'location', 'history', 'fetch', 'setTimeout', 'clearTimeout', 'navigator', script + '\nreturn review;');
  const review = run(document, { pathname: '/browser', hash: '' }, { replaceState() {} }, fetch, fn => timers.push(fn), () => {}, navigator);
  const binding = { credentialIdHash: 'a'.repeat(64), cosePublicKeyHash: 'b'.repeat(64) };
  review({ request: { action: 'allow', binding, expiresAt: Date.now() + 300000 }, comparison: '1234567890abcdef', csrf: 'csrf', rendezvousId: 'id' });
  const manual = nodes.find(node => node.tag === 'details' && node.children[0].textContent === 'Manual copy-paste fallback');
  expect(Boolean(manual.open)).toBe(false);
  const copy = nodes.find(node => node.textContent === 'Copy');
  await copy.onclick();
  expect(copied).toBe('1234567890abcdef');
  expect(copy.textContent).toBe('Copied');
  timers.pop()();
  expect(copy.textContent).toBe('Copy');
  const finish = nodes.find(node => node.textContent === 'Finish setup');
  nodes.find(node => node.tag === 'textarea' && !node.readOnly).value = 'manual';
  await timers.shift()();
  expect(calls).toEqual([['/rendezvous/status', 'csrf', { rendezvousId: 'id' }], ['/certify', 'csrf', { reply: JSON.stringify(reply) }]]);
  expect(finish.disabled).toBe(true);
  expect(content.children[0].textContent).toContain('Passkey allowed');
  expect(timers).toHaveLength(0);
});
