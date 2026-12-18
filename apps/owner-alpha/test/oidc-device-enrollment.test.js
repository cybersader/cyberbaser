import { afterEach, expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import { publisherEnrollmentCommand } from '../../../packaging/src/cli.js';
import { enrollmentBudget } from '../src/iroh-enrollment.js';
import { validateBootstrapPolicy } from '../src/publisher/enrollment-policy.js';
import { verifyOidcDeviceToken } from '../src/publisher/enrollment-proofs.js';
import { installedEnrollment } from '../src/publisher/owner-services.js';
import { ownerRequest } from '../src/publisher/owner-control.js';
import { expectRejected } from './async-assert.js';
import { b64, clean, cleanup, fixture, jwt, oidc, rsa, start } from './enrollment-fixture.js';
import { installation } from './iroh-enrollment-fixture.js';

afterEach(cleanup);
const { authorization_endpoint, token_endpoint, redirectUri, jwks, ...pins } = oidc;
const provider = { ...pins, kind: 'oidc-device', id: 'oidc-device', algorithms: ['RS256'],
  deviceAuthorizationEndpoint: oidc.iss + '/device', tokenEndpoint: token_endpoint, jwks: { keys: [jwks.keys[1]] } };
const token = (patch = {}, header = {}) => jwt(undefined, patch, { alg: 'RS256', kid: 'rsa', ...header }, rsa);
const success = (id_token) => Response.json({ token_type: 'Bearer', access_token: 'secret-access', refresh_token: 'secret-refresh', id_token });
const error = (error) => Response.json({ error }, { status: 400 });
const challenge = (i = 1) => Response.json({ device_code: `secret-device-${i}`, user_code: `TEST-${i}`,
  verification_uri: oidc.iss + '/approve', verification_uri_complete: `${oidc.iss}/approve?code=TEST-${i}`, interval: 2, expires_in: 180 });
const admin = (f, command, minutes, env) => publisherEnrollmentCommand({ ...f.options, enrollment: f.enrollment }, command, minutes, env);

// Only this injected transport maps exact pinned HTTPS URLs to the disposable
// loopback IdP. No insecure issuer or endpoint is valid in production policy.
function issuer() {
  const approvals = new Set();
  let starts = 0;
  let polls = 0;
  let reads = 0;
  const sent = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/keys' && request.method === 'GET') { reads++; return Response.json(provider.jwks); }
    const form = new URLSearchParams(await request.text());
    if (request.method !== 'POST' || form.get('client_id') !== pins.clientId) return error('invalid_client');
    if (path === '/device' && form.get('scope') === 'openid') return challenge(++starts);
    if (path !== '/token' || form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:device_code') return error('invalid_request');
    const code = form.get('device_code');
    sent.push(code);
    if (++polls === 2) return error('slow_down');
    if (!approvals.delete(code.replace('secret-device-', 'TEST-'))) return error('authorization_pending');
    const idToken = await token({ auth_time: start / 1000 + 4, iat: start / 1000 + 4 });
    sent.push(idToken);
    return success(idToken);
  } });
  clean.push(() => server.stop(true));
  return { approvals, sent, reads: () => reads, async transport(url, options) {
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeDefined();
    expect(new URL(url).origin).toBe(oidc.iss);
    const response = await fetch(new URL(new URL(url).pathname, server.url), options);
    return new Response(response.body, { status: response.status, headers: response.headers });
  } };
}

test('operator window, real Iroh and RFC 8628: approve only the owner, recover after pin and verify Manage server', async () => {
  const idp = issuer();
  const { jwks, ...rotating } = provider;
  const outputs = [];
  const f = await installation({ ...rotating, allowRotation: true, jwksUri: oidc.iss + '/keys' }, {
    fetchKeys: idp.transport, async setup(f, ticket) {
      await f.helper.openClaim();
      outputs.push(await admin(f, 'enroll-arm'));
      expect(await Bun.file(f.file('first-device-claim.json')).exists()).toBe(false);
      await expectRejected(admin(f, 'enroll-arm'));
      await expectRejected(f.gate.begin({ ...f.tuple, nodeId: f.policy.nodeId }));
      await expectRejected(admin(f, 'enroll-window', '31'));
      outputs.push(await admin(f, 'enroll-window'));
      const link = await admin(f, 'enroll-link', undefined, { CYBERBASER_ENROLLMENT_TICKET: ticket });
      expect(link.link).toBe(`#cyberbaser-enroll=${link.profile.ref}`);
      outputs.push(link);
      return link;
    } });
  const attacker = await f.device();
  const owner = await f.device();
  const { review, flow } = owner;
  expect(review.B).not.toBe(attacker.review.B);
  expect(review.userCode).toBe('TEST-2');
  expect(review.verificationUri).toBe(oidc.iss + '/approve');
  expect(review.groupedB).toBe(review.display);
  expect(JSON.stringify(await owner.ringStore.get('vault'))).not.toContain(review.userCode);
  expect(await flow.pollDevice()).toEqual({ state: 'pending' });
  expect(idp.sent).toHaveLength(0);
  f.clock.at += 2000;
  expect(await flow.pollDevice()).toEqual({ state: 'pending' });
  f.clock.at += 2000;
  expect(await flow.pollDevice()).toEqual({ state: 'slow-down' });
  idp.approvals.add(review.userCode);
  f.clock.at += 6000;
  expect(await flow.pollDevice()).toEqual({ state: 'pending' });
  expect(idp.sent).toHaveLength(2);
  expect(await attacker.flow.pollDevice()).toEqual({ state: 'pending' });
  outputs.push(await admin(f, 'enroll-status'));
  expect(outputs.at(-1).pending).toBe(2);
  f.clock.at += 1000;
  expect(await flow.pollDevice()).toEqual({ state: 'pinned' });
  expect(idp.reads()).toBe(1);
  expect((await f.read('journal')).data.decision.B).toBe(review.B);
  await expectRejected(flow.pollDevice());
  await expectRejected(ownerRequest({ socketPath: f.socketPath, op: 'enroll-device-start', record: { C: review.C, B: review.B } }));
  await expectRejected(attacker.flow.pair({ tap: true }));
  await f.restartPublisher();
  await expectRejected(flow.pollDevice());
  const resumed = await owner.restart();
  await resumed.enrollment.pair({ tap: true });
  expect((await resumed.server.sites())[0].slug).toBe('site-1');
  outputs.push(await admin(f, 'enroll-status'));
  expect(outputs.at(-1)).toEqual({ mode: 'oidc-device', armed: false, pinned: true, pending: 0, window: null });
  const disk = await f.disk();
  const operator = JSON.stringify(outputs);
  expect(operator).not.toMatch(/TEST-|claim|pairing|subject-23|issuer\.example/u);
  expect(disk).not.toContain(review.userCode);
  for (const text of [disk, operator, ...f.logs, ...owner.fault.wire, ...attacker.fault.wire]) {
    expect(text).not.toMatch(/device_code|access_token|id_token|refresh_token|secret-access|secret-refresh/u);
    for (const secret of idp.sent) expect(text).not.toContain(secret);
  }
}, 30000);

async function prepared(reply, options = {}) {
  const f = await fixture({ provider, ...options });
  await f.gate.openWindow();
  const { B } = await f.prepare();
  const { C } = (await f.read('pending')).data.candidates[0];
  f.enrollment.deviceFetch = async (url, init) => String(url) === provider.tokenEndpoint ? reply(init) : challenge();
  const { body: { flow } } = await f.gate.startDeviceFlow({ B, C });
  const record = { B, C, flow };
  f.clock.at += 2000;
  return { ...f, record, poll: () => f.gate.pollDeviceFlow(record) };
}

test('invalid signatures, keys, identity, times, MFA and duplicate claims fail both the exchange and independent verifier', async () => {
  const valid = await token();
  const [head, payload, sig] = valid.split('.');
  const duplicate = head + '.' + b64(Buffer.from(payload, 'base64url').toString().replace('{', '{"sub":"bad",'));
  const bad = [`${head}.${payload}.${sig[0] === 'a' ? 'b' : 'a'}${sig.slice(1)}`, await token({}, { kid: 'unknown' }),
    `${b64('{"alg":"none","kid":"rsa"}')}.${payload}.`, `${duplicate}.${b64(sign('sha256', Buffer.from(duplicate), rsa.privateKey))}`,
    ...await Promise.all([{ sub: 'other' }, { iss: 'https://other.example.test' }, { aud: 'other' }, { aud: ['admin', 'extra'] },
      { azp: 'other' }, { exp: start / 1000 }, { nbf: start / 1000 + 4 }, { auth_time: start / 1000 - 301 },
      { amr: undefined }, { acr: 'weak' }].map((patch) => token(patch)))];
  for (const idToken of bad) {
    const f = await prepared(() => success(idToken));
    const pending = (await f.read('pending')).data.candidates[0];
    await expectRejected(verifyOidcDeviceToken({ policy: f.policy, pending, idToken, now: f.clock.at }));
    expect(await f.poll()).toEqual({ state: 'failed' });
    await expectRejected(f.poll());
    expect((await f.read('journal')).data.phase).toBe('armed');
    expect(await f.disk()).not.toContain(idToken);
  }
}, 30000);

test('start and poll redact provider outages and timeouts, burn the attempt and leave enrollment unpinned', async () => {
  for (const failure of [() => new Response('secret-unavailable', { status: 503 }),
    () => new Response('secret-auth', { status: 401 }), () => { throw new DOMException('secret-timeout', 'TimeoutError'); }]) {
    const f = await fixture({ provider });
    await f.gate.openWindow();
    const { B } = await f.prepare();
    const { C } = (await f.read('pending')).data.candidates[0];
    f.enrollment.deviceFetch = failure;
    expect(await f.gate.startDeviceFlow({ C, B })).toEqual({ state: 'failed' });
    await expectRejected(f.gate.startDeviceFlow({ C, B }));
    const pending = await prepared(failure);
    expect(await pending.poll()).toEqual({ state: 'failed' });
    await expectRejected(pending.poll());
    for (const candidate of [f, pending]) {
      expect((await candidate.read('journal')).data.phase).toBe('armed');
      expect(await candidate.disk()).not.toContain('secret-');
    }
  }
});

test('plugin stops after a failed start or stale IdP session, even on reopen, without receiving any raw error or token', async () => {
  let starts = 0, polls = 0;
  const stale = await token({ auth_time: start / 1000 - 1 });
  const f = await installation(provider, {
    async fetchKeys(url) {
      if (String(url) === provider.deviceAuthorizationEndpoint) {
        if (++starts === 1) throw new Error('secret-start');
        return challenge();
      }
      polls++;
      return success(stale);
    },
    async setup(f, ticket) {
      await admin(f, 'enroll-arm');
      await admin(f, 'enroll-window');
      return admin(f, 'enroll-link', undefined, { CYBERBASER_ENROLLMENT_TICKET: ticket });
    },
  });
  const offline = await f.device();
  expect(offline.review.state).toBe('failed');
  expect(offline.review.flow).toBeUndefined();
  const owner = await f.device();
  f.clock.at += 2000;
  expect(await owner.flow.pollDevice()).toEqual({ state: 'failed' });
  for (const client of [offline, owner]) {
    const before = client.fault.wire.length;
    const resumed = (await client.restart()).enrollment;
    expect((await resumed.inspect()).review.state).toBe('failed');
    expect(await resumed.pollDevice()).toEqual({ state: 'failed' });
    expect(client.fault.wire.length).toBe(before);
    for (const text of [...client.fault.wire, ...f.logs, await f.disk()]) {
      expect(text).not.toMatch(/secret-|auth_time|access_token|refresh_token|id_token/u);
      expect(text).not.toContain(stale);
    }
  }
  expect(polls).toBe(1);
  expect((await f.read('journal')).data.phase).toBe('armed');
}, 30000);

test('one reservation across outbound I/O, no lock held, no winner after restart or expiration', async () => {
  let entered, finish;
  const ready = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { finish = resolve; });
  const f = await prepared(() => { entered(); return blocked; });
  const poll = f.poll();
  await ready;
  await expectRejected(f.poll());
  expect((await f.gate.operatorStatus()).pending).toBe(1);
  await expectRejected((await f.restart()).enrollment.pollDeviceFlow(f.record));
  f.clock.at += 180000;
  finish(success(await token()));
  expect(await poll).toEqual({ state: 'expired' });
  expect((await f.read('journal')).data.phase).toBe('armed');
});

test('terminal IdP results burn the attempt; no raw device evidence accepted through the relay', async () => {
  for (const [code, state] of [['access_denied', 'denied'], ['expired_token', 'expired']]) {
    const f = await prepared(() => error(code));
    await expectRejected(f.gate.submitEvidence({ flow: f.record.flow, idToken: await token() }));
    expect(await f.poll()).toEqual({ state });
    await expectRejected(f.poll());
    expect(await f.disk()).not.toContain('secret-device');
  }
});

test('production endpoint, key, secret and transport restrictions; bounded per-peer admission', async () => {
  const f = await fixture({ provider });
  for (const patch of [{ deviceAuthorizationEndpoint: 'http://127.0.0.1:9000/device' }, { tokenEndpoint: 'http://issuer.test/token' },
    { allowRotation: true }, { clientSecret: 'plaintext' }, { algorithms: ['none'] }, { clientSecret: { env: 'HOME' } }]) {
    expect(() => validateBootstrapPolicy({ ...f.policy, provider: { ...provider, ...patch } })).toThrow();
  }
  for (const response of [Response.json({ error: 'x'.repeat(65537) }), Response.redirect(oidc.iss), new Response('{"a":1,"a":2}', { headers: { 'content-type': 'application/json' } })]) {
    const pending = await prepared(() => response);
    expect(await pending.poll()).toEqual({ state: 'failed' });
    await expectRejected(pending.poll());
  }
  let at = start;
  const spend = enrollmentBudget(() => at);
  for (let i = 0; i < 80; i++) spend('a');
  expect(() => spend('a')).toThrow();
  spend('b');
  at += 60000;
  spend('a');
});

test('device start is idempotent, cancellation erases the code, and a mismatched context cannot poll', async () => {
  let exchanges = 0;
  const f = await prepared(() => { exchanges++; return error('authorization_pending'); });
  const { C, B, flow } = f.record;
  expect((await f.gate.startDeviceFlow({ C, B })).body.flow).toBe(flow);
  await expectRejected(f.gate.pollDeviceFlow({ ...f.record, C: { ...C, deviceLabel: 'Changed' } }));
  f.gate.cancelDevices();
  expect(await f.poll()).toEqual({ state: 'expired' });
  expect(exchanges).toBe(0);
});

test('a crash just after device authorization recovers only the journaled candidate with no token or second exchange', async () => {
  let exchanges = 0;
  const f = await prepared(async () => { exchanges++; return success(await token()); }, {
    afterWrite: (phase) => { if (phase === 'decided') throw new Error('power loss'); },
  });
  await expectRejected(f.poll());
  expect((await f.read('journal')).data.phase).toBe('decided');
  f.clock.at += 600000;
  const restored = await f.restart();
  expect((await restored.enrollment.operatorStatus()).pinned).toBe(true);
  expect((await f.read('journal')).data.decision.B).toBe(f.record.B);
  await expectRejected(restored.enrollment.pollDeviceFlow(f.record));
  expect(exchanges).toBe(1);
  expect(await f.disk()).not.toMatch(/secret-device|secret-access|secret-refresh|id_token/u);
});

test('production is opt-in, limits the operator window independently of policy and keeps a live candidate across closure', async () => {
  expect(installedEnrollment('')).toBeNull();
  expect(() => installedEnrollment('node/config')).toThrow();
  expect(installedEnrollment('/etc/cyberbaser/enrollment/policy.json').source).toBe('/etc/cyberbaser/enrollment/policy.json');
  const f = await fixture({ provider, arm: false });
  f.policy.closesAt += 3600000;
  expect((await admin(f, 'enroll-status')).armed).toBe(false);
  await admin(f, 'enroll-arm');
  expect((await admin(f, 'enroll-window')).window).toEqual({ opensAt: start, closesAt: start + 900000 });
  f.clock.at += 899999;
  const { B } = await f.prepare();
  const { C } = (await f.read('pending')).data.candidates[0];
  f.clock.at++;
  await expectRejected(f.gate.begin(f.tuple));
  expect((await admin(f, 'enroll-status')).window).toBeNull();
  f.enrollment.deviceFetch = async () => challenge();
  expect((await f.gate.startDeviceFlow({ C, B })).body.B).toBe(B);
  f.gate.cancelDevices();
});
