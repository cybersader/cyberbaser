import { afterEach, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { canonicalJson, sha256, signConsoleCertificate, signSiteEditApply, signSiteEditCertificate, signSiteEditDecision,
  signSiteEditRevocation, siteEditCertificateDigest, siteEditDecisionDigest, validateSiteEditRegistry,
  verifySiteEditCertificate, verifySiteEditRequest } from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { countEditorsNeedingRenewal, createSiteEditPasskeyProvider, validateEditIdentityProvider } from '../src/auth/site-edit-provider.js';
import { createSiteEditIngress, validateIngressProxyConfig } from '../src/auth/site-edit-ingress.js';
import { buildSiteEditIndex } from '../src/site-edit/index-store.js';
import { createSiteEditDispatcher, verifySiteEditOwnerApply, verifySiteEditOwnerDecision } from '../src/site-edit/dispatcher.js';
import { expectRejected } from './async-assert.js';

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const token = () => b64(randomBytes(32));
const initial = 1_800_000_000_000;
const installationId = token();
async function key() {
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const raw = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey));
  const record = { type: 'ed25519', publicKey: b64(raw) };
  return { record, keyId: await ringKeyId(record), privateKey: pair.privateKey, hex: raw.toString('hex') };
}
const [owner, second, recovery, chief, base] = await Promise.all(Array.from({ length: 5 }, key));
const policy = { ...DEFAULT_RING_POLICY, sites: [chief.hex, base.hex].sort() };
async function entry(kind, body, parent = null) {
  const prev = parent && await ringEntryHash(parent);
  const unsigned = { v: 1, ringId: prev, seq: parent ? 1 : 0, prev, kind, body, signer: owner.keyId };
  return { ...unsigned, signature: b64(await crypto.subtle.sign('Ed25519', owner.privateKey, ringEntryBytes(unsigned))) };
}
const genesis = await entry('genesis', { device: owner.record, recoveryKey: recovery.record.publicKey, policy });
const added = await entry('add-device', { device: second.record }, genesis);
const { state: ring } = await verifyRing([genesis], { anchor: null, now: initial });
const { state: advanced } = await verifyRing([genesis, added], { anchor: ring.head, now: initial });
const pins = [ ['cyberchief', chief, 'cyberchief.me'], ['cyberbase', base, 'cybersader.com'] ].map(([site, publisher, host]) => ({
  site, publisher: publisher.hex, installationId, ringId: ring.head.ringId, authEpoch: token(), publicBaseUrl: 'https://' + host,
  origin: 'https://edit.' + host, rpId: 'edit.' + host,
}));
const registry = validateSiteEditRegistry(pins);
const stores = [];
const directories = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  }
});
async function fixture(pin = pins[0]) {
  const directory = mkdtempSync(join(tmpdir(), 'site-edit-'));
  directories.push(directory);
  const f = { pin, view: ring, at: initial, reads: 0 };
  const now = () => f.at;
  const config = { directory, sessionSecret: token(), requestSigningKey: (await key()).privateKey, now,
    getRingView({ challenge }) { expect(challenge.length).toBe(43); f.reads++; return f.view; } };
  async function restart(next = f.pin) {
    f.provider?.close();
    f.pin = next;
    f.provider = await createSiteEditPasskeyProvider({ ...config, pin: next });
    stores.push(f.provider);
  }
  await restart();
  return Object.assign(f, { config, restart, file: join(directory, 'site-edit.sqlite') });
}

// Per-origin synthetic ES256 authenticator. The signed flags, rpIdHash,
// client data, COSE key and counter are all checked by SimpleWebAuthn.
async function authenticator(pin, principal, synced) {
  await import('reflect-metadata');
  const { isoCBOR } = await import('@simplewebauthn/server/helpers');
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = pair.publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const id = token();
  const credential = { type: 'public-key', id, rawId: id, clientExtensionResults: {} };
  let counter = 0;
  function data(flags, rpId = pin.rpId, value = synced ? 0 : ++counter) {
    const suffix = Buffer.alloc(5);
    suffix[0] = flags;
    suffix.writeUInt32BE(value, 1);
    return Buffer.concat([sha256(rpId), suffix]);
  }
  function client(type, challenge, patch) { return JSON.stringify({ type, challenge, origin: pin.origin, crossOrigin: false, ...patch }); }
  function register(options) {
    const authData = Buffer.concat([data(0x45), Buffer.alloc(16), Buffer.from([0, 32]), Buffer.from(id, 'base64url'), cose]);
    const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { ...credential, response: { attestationObject: b64(attestation), clientDataJSON: b64(client('webauthn.create', options.challenge)) } };
  }
  function get(options, { flags = 5, rpId, count, userHandle = principal, ...patch } = {}) {
    expect(options.userVerification).toBe('required');
    expect(options.allowCredentials).toBeUndefined();
    const text = client('webauthn.get', options.challenge, patch);
    const bytes = data(flags, rpId, count);
    const signature = sign('sha256', Buffer.concat([bytes, sha256(text)]), pair.privateKey);
    return { ...credential, response: { clientDataJSON: b64(text), authenticatorData: b64(bytes), signature: b64(signature), userHandle } };
  }
  return { register, get, principal, id };
}
async function provisional(f, synced = false, patch = {}) {
  const preSessionId = token();
  const start = await f.provider.beginCertification({ preSessionId, keyId: owner.keyId });
  expect(start.ok).toBe(true);
  expect(start.publicKey.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' });
  const auth = await authenticator(f.pin, start.publicKey.user.id, synced);
  const ref = { preSessionId, rendezvous: start.rendezvous };
  const options = await f.provider.finishCertification({ ...ref, registration: auth.register(start.publicKey) });
  expect(options.ok).toBe(true);
  expect(options.publicKey.challenge).not.toBe(start.publicKey.challenge);
  const result = await f.provider.finishCertification({ ...ref, authentication: auth.get(options.publicKey, patch) });
  return { ref, auth, result };
}
async function inspect(f, synced) {
  const { ref, auth, result } = await provisional(f, synced);
  expect(result.ok).toBe(true);
  const inspected = await f.provider.inspectPendingCertification({ rendezvous: ref.rendezvous });
  expect(inspected.ok).toBe(true);
  expect(inspected.comparison).toBe(result.comparison);
  const { body } = inspected;
  return { auth, reply: { ...ref, body, signature: await signSiteEditCertificate(owner.privateKey, body) } };
}
async function certify(f, synced) {
  const { auth, reply } = await inspect(f, synced);
  const delivered = await f.provider.deliverCertification(reply);
  const digest = await siteEditCertificateDigest(reply.body);
  expect(delivered).toEqual({ ok: true, certificateDigest: digest });
  expect((await f.provider.deliverCertification(reply)).ok).toBe(false);
  return Object.assign(f, { auth, reply, digest });
}
async function startLogin(f, patch = {}) {
  const preSessionId = token();
  const start = await f.provider.begin({ preSessionId });
  expect(start.ok).toBe(true);
  return { preSessionId, authentication: f.auth.get(start.publicKey, patch) };
}
async function login(f) {
  const result = await f.provider.finish(await startLogin(f));
  expect(result.ok).toBe(true);
  expect(result.identity).toEqual({ installationId, site: f.pin.site, publisher: f.pin.publisher, providerId: 'better-auth-passkey', principal: f.auth.principal });
  return result.sessionId;
}
const open = { action: 'open', body: { pagePath: '/post' } };
async function revocation(f) {
  const { publisher, site, ringId, authEpoch } = f.pin;
  const body = { installationId, site, publisher, ringId, head: f.view.head.hash, authEpoch, keyId: owner.keyId,
    certificateDigest: f.digest, issuedAt: f.at, deadline: f.at + 60_000, nonce: token() };
  return { body, signature: await signSiteEditRevocation(owner.privateKey, body) };
}

test('private site store rejects unsafe ACLs, symlinks, reused secrets, wrong pins, Site 1 and unpinned providers', async () => {
  const f = await fixture();
  const { directory } = f.config;
  expect(lstatSync(directory).mode & 0o777).toBe(0o700);
  for (const suffix of ['', '-wal', '-shm']) expect(lstatSync(f.file + suffix).mode & 0o777).toBe(0o600);
  const other = await fixture(pins[1]);
  other.provider.close();
  for (const field of ['requestSigningKey', 'sessionSecret']) {
    await expectRejected(createSiteEditPasskeyProvider({ ...other.config, pin: other.pin, [field]: f.config[field] }));
  }
  await expectRejected(createSiteEditPasskeyProvider({ ...other.config, pin: { ...other.pin, authEpoch: f.pin.authEpoch } }));
  expect(() => validateEditIdentityProvider({ ...f.provider, providerId: 'oidc' }, f.pin)).toThrow();
  expect(() => validateEditIdentityProvider(f.provider, pins[1])).toThrow();
  expect(() => validateSiteEditRegistry([{ ...pins[0], site: 'site-1' }])).toThrow();
  f.provider.close();
  const create = (pin = f.pin) => createSiteEditPasskeyProvider({ ...f.config, pin });
  await expectRejected(create({ ...f.pin, site: 'site-1' }));
  await expectRejected(create(pins[1]));
  chmodSync(directory, 0o750);
  await expectRejected(create());
  chmodSync(directory, 0o700);
  chmodSync(f.file, 0o640);
  await expectRejected(create());
  chmodSync(f.file, 0o600);
  symlinkSync(f.file, f.file + '-wal');
  await expectRejected(create());
});

test('post-genesis only: pending requests require fresh UV, same pre-session, exact signed binding and one-use inspection', async () => {
  const f = await fixture();
  for (const view of [null, { ...ring, pendingRecovery: {} }, { ...ring, head: { ...ring.head, ringId: base.hex } },
    { ...ring, devices: [] }, { ...ring, policy: { ...policy, sites: [base.hex] } }]) {
    f.view = view;
    expect((await f.provider.beginCertification({ preSessionId: token(), keyId: owner.keyId })).ok).toBe(false);
  }
  f.view = ring;
  expect((await provisional(f, false, { flags: 1 })).result.ok).toBe(false);
  const { reply } = await inspect(f);
  expect((await f.provider.inspectPendingCertification(reply)).ok).toBe(false);
  expect((await f.provider.deliverCertification({ ...reply, preSessionId: token() })).ok).toBe(false);
  f.at += 300_000;
  expect((await f.provider.deliverCertification(reply)).ok).toBe(false);
  const second = await inspect(f);
  await f.restart();
  expect((await f.provider.deliverCertification(second.reply)).ok).toBe(false);
  const third = await inspect(f);
  const { site, ringId, issuedAt, providerId, ...consoleBody } = third.reply.body;
  const body = { ...consoleBody, scope: 'console-read', head: ring.head };
  const signature = await signConsoleCertificate(owner.privateKey, body);
  expect((await f.provider.deliverCertification({ ...third.reply, body, signature })).ok).toBe(false);
  const fourth = await inspect(f);
  const changed = { ...fourth.reply.body, principal: token() };
  expect((await f.provider.deliverCertification({ ...fourth.reply, body: changed, signature: await signSiteEditCertificate(owner.privateKey, changed) })).ok).toBe(false);
});

test('login verifies signed type, flags, origin, RP, handle, counter, certified key hashes and burns challenges', async () => {
  const f = await certify(await fixture());
  expect((await f.provider.admit({ ...open, sessionId: f.reply.preSessionId })).ok).toBe(false);
  for (const patch of [{ flags: 1 }, { flags: 4 }, { type: 'webauthn.create' }, { challenge: token() }, { origin: pins[1].origin },
    { crossOrigin: true }, { topOrigin: f.pin.origin }, { rpId: pins[1].rpId }, { userHandle: null }, { userHandle: token() }, { count: 1 }]) {
    const login = await startLogin(f, patch);
    expect((await f.provider.finish(login)).ok).toBe(false);
  }
  const state = await startLogin(f);
  const results = await Promise.all([f.provider.finish(state), f.provider.finish(state)]);
  expect(results.map(result => result.ok)).toEqual([true, false]);
  expect(results[0].sessionId).not.toBe(state.preSessionId);
  const db = new Database(f.file);
  try {
    const session = db.query('SELECT * FROM session').get();
    expect(session.token).not.toBe(results[0].sessionId);
    expect(canonicalJson(session)).not.toContain(f.config.sessionSecret);
    db.query('UPDATE passkey SET publicKey=?').run(b64(randomBytes(64)));
    expect((await f.provider.admit({ ...open, sessionId: results[0].sessionId })).ok).toBe(false);
  } finally { db.close(); }
});

test('zero-counter passkeys, live ring checks, renewal count and epoch cutoff on restore', async () => {
  const f = await certify(await fixture(), true);
  const sessionId = await login(f);
  expect(await login(f)).not.toBe(sessionId);
  const state = await startLogin(f);
  const proof = await f.provider.admit({ ...open, sessionId });
  expect(proof.ok).toBe(true);
  expect(proof.request.expiresAt - f.at).toBe(30_000);
  expect((await f.provider.consumeNonce({ ...proof, ...open, body: { pagePath: '/other' } })).ok).toBe(false);
  await f.restart();
  expect((await f.provider.finish(state)).ok).toBe(false);
  expect((await f.provider.consumeNonce({ ...proof, ...open })).ok).toBe(false);
  for (const view of [null, { ...ring, devices: [{ ...second.record, keyId: second.keyId }] }, { ...ring, pendingRecovery: {} }]) {
    f.view = view;
    expect((await f.provider.admit({ ...open, sessionId })).ok).toBe(false);
  }
  f.view = advanced;
  expect(await f.provider.admit({ ...open, sessionId })).toEqual({ ok: false, code: 'renewal-required' });
  expect(countEditorsNeedingRenewal(f.provider, f.view)).toBe(1);
  await f.restart();
  f.at--;
  expect((await f.provider.begin({ preSessionId: token() })).ok).toBe(false);
  f.at++;
  f.view = ring;
  expect((await f.provider.admit({ ...open, sessionId })).ok).toBe(false);
  await f.restart({ ...f.pin, authEpoch: token() });
  expect((await f.provider.admit({ ...open, sessionId })).ok).toBe(false);
  expect((await f.provider.finish(await startLogin(f))).ok).toBe(false);
  expect(countEditorsNeedingRenewal(f.provider, advanced)).toBe(0);
});

test('session idle and absolute deadlines, certificate expiry and proof freshness are hard stops', async () => {
  const f = await certify(await fixture());
  const first = await login(f);
  const proof = await f.provider.admit({ ...open, sessionId: first });
  f.at += 30_000;
  expect((await f.provider.consumeNonce({ ...open, ...proof })).ok).toBe(false);
  f.at = initial + 900_000;
  expect((await f.provider.admit({ ...open, sessionId: first })).ok).toBe(false);
  const sessionId = await login(f);
  for (let i = 0; i < 48; i++) {
    f.at += 600_000;
    expect((await f.provider.admit({ ...open, sessionId })).ok).toBe(i < 47);
  }
  f.at = f.reply.body.expiresAt - 1000;
  const last = await login(f);
  const closing = await f.provider.admit({ ...open, sessionId: last });
  expect(closing.request.expiresAt).toBe(f.reply.body.expiresAt);
  f.at += 1000;
  expect((await f.provider.admit({ ...open, sessionId: last })).ok).toBe(false);
});

for (const revokeFirst of [true, false]) test(`serialized revocation ${revokeFirst ? 'before' : 'after'} final admission, without authenticator`, async () => {
  const f = await certify(await fixture());
  const sessionId = await login(f);
  const other = await login(f);
  const pendingLogin = await startLogin(f);
  const edit = { action: 'submit', body: { requestId: token(), handle: token(), operations: [{ text: 'new' }] } };
  const outstanding = await f.provider.admit({ ...open, sessionId: other });
  const proof = await f.provider.admit({ ...edit, sessionId });
  const revoke = await revocation(f);
  const receipts = [];
  const submit = async () => {
    const result = await f.provider.consumeNonce({ ...proof, ...edit });
    if (result.ok) receipts.push(Object.freeze({ digest: result.certificateDigest, requestId: edit.body.requestId }));
    return result;
  };
  const [cut, admitted] = revokeFirst ? await Promise.all([f.provider.revoke(revoke), submit()])
    : (await Promise.all([submit(), f.provider.revoke(revoke)])).reverse();
  expect(cut.ok).toBe(true);
  expect(admitted.ok).toBe(!revokeFirst);
  expect(receipts.length).toBe(revokeFirst ? 0 : 1);
  if (receipts.length) expect(f.provider.isRevoked(receipts[0].digest)).toBe(true);
  expect((await f.provider.revoke(revoke)).ok).toBe(false);
  expect((await f.provider.consumeNonce({ ...outstanding, ...open })).ok).toBe(false);
  for (const id of [sessionId, other]) expect((await f.provider.admit({ ...open, sessionId: id })).ok).toBe(false);
  expect((await f.provider.finish(pendingLogin)).ok).toBe(false);
  await f.restart();
  expect((await f.provider.finish(await startLogin(f))).ok).toBe(false);
});

const shell = pin => '/edit?site=' + pin.site + '&pagePath=%2Fpost';
const loginStart = '/auth/login/start';
const loginFinish = '/auth/login/finish';
const editOpen = '/edit/open';
const editSubmit = '/edit/submit';
const editStatus = '/edit/status';
const logout = '/auth/logout';
function ingress(fixtures) {
  const providersBySite = new Map();
  const dispatchersBySite = new Map();
  for (const f of fixtures) {
    const { pin, provider } = f;
    providersBySite.set(pin.site, provider);
    f.calls = [];
    const handles = new Map();
    const receipts = new Map();
    dispatchersBySite.set(pin.site, { pin, async dispatch(input) {
      const { action, body, request, signature, certificate, certificateSignature } = input;
      const checked = await verifySiteEditRequest({ body: request, signature, siteAuthPublicKey: provider.siteAuthPublicKey,
        pin, expectedAction: action, expectedBody: body, now: f.at });
      const cert = await verifySiteEditCertificate({ body: certificate, signature: certificateSignature, pin, ringView: f.view, now: f.at });
      if (!checked.ok || !cert.ok || cert.digest !== request.certificateDigest || certificate.principal !== request.principal) return { ok: false };
      const admitted = await provider.consumeNonce(input);
      if (!admitted.ok) return admitted;
      f.calls.push(input);
      if (action === 'open') {
        const handle = token();
        handles.set(handle, admitted.sessionBinding);
        return { ok: true, handle };
      }
      if (action === 'submit' && handles.get(body.handle) === admitted.sessionBinding) {
        const receiptId = token();
        receipts.set(receiptId, request.principal);
        return { ok: true, receiptId };
      }
      return { ok: action === 'status' && receipts.get(body.receiptId) === request.principal };
    } });
  }
  const config = { registry, providersBySite, dispatchersBySite, now: () => fixtures[0].at };
  return { ...config, handle: createSiteEditIngress(config) };
}

async function http(handle, pin, route, { method = 'POST', sni = pin.rpId, host = pin.rpId, origin = pin.origin,
  fetch = 'same-origin', csrf, cookie, body = {}, extra = [], length, remoteAddress } = {}) {
  const rawHeaders = ['Host', host, ...extra];
  if (method === 'POST') {
    rawHeaders.push('Content-Type', 'application/json');
    if (origin) rawHeaders.push('Origin', origin);
    if (fetch) rawHeaders.push('Sec-Fetch-Site', fetch);
    if (length) rawHeaders.push('Content-Length', length);
  }
  if (csrf) rawHeaders.push('X-CSRF-Token', csrf);
  if (cookie) rawHeaders.push('Cookie', cookie);
  const req = { method, rawHeaders, socket: { servername: sni, ...(remoteAddress ? { remoteAddress } : {}) }, url: route,
    async *[Symbol.asyncIterator]() { yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)); } };
  const res = { writeHead(status, headers) { Object.assign(res, { status, headers }); }, end(text) { res.text = text; } };
  await handle(req, res);
  expect(res.headers).toMatchObject({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'" });
  expect(Object.keys(res.headers).some(name => /^access-control-/iu.test(name))).toBe(false);
  if (res.headers['Content-Type'].startsWith('application/json')) res.json = JSON.parse(res.text);
  return res;
}
async function getShell(handle, pin, options) {
  const res = await http(handle, pin, shell(pin), { method: 'GET', ...options });
  expect(res.status).toBe(200);
  expect(res.text).not.toMatch(/<form|<style|webauthn|pagePath=/iu);
  expect(res.text.match(/<script[^>]*>[^<]*/gu)).toEqual(['<script defer src="/edit.js">']);
  expect(res.text).toContain(`<main data-site="${pin.site}" data-page-path="/post" data-signed-in="${/__Host-cb-site-edit=/u.test(options?.cookie ?? '')}">`);
  const csrf = Object.fromEntries([...res.text.matchAll(/name="csrf:([^"]+)" content="([^"]+)"/gu)].map(([, k, v]) => [k, v]));
  return { cookie: res.headers['Set-Cookie'][0].split(';')[0], csrf };
}
async function browserLogin(handle, f, old) {
  const { pin } = f;
  const pre = await getShell(handle, pin, { cookie: old?.cookie });
  const cookie = old ? old.cookie + '; ' + pre.cookie : pre.cookie;
  const start = await http(handle, pin, loginStart, { cookie, csrf: pre.csrf[loginStart] });
  expect(start.status).toBe(200);
  const body = { authentication: f.auth.get(start.json.publicKey) };
  const res = await http(handle, pin, loginFinish, { cookie, csrf: pre.csrf[loginFinish], body });
  expect(res.status).toBe(200);
  const issued = res.headers['Set-Cookie'][1];
  expect(issued).toMatch(/^__Host-cb-site-edit=[\w-]{43}; Secure; HttpOnly; Path=\/; SameSite=Strict$/u);
  expect(res.text).not.toContain(issued.split(';')[0].split('=')[1]);
  return { cookie: issued.split(';')[0], csrf: res.json.csrf };
}
const post = (app, f, s, route, body, patch = {}) => http(app.handle, f.pin, route, { body, cookie: s.cookie, csrf: s.csrf[route], ...patch });

test('inert GET, same-site hostile reader, action CSRF, duplicate fields and identity headers fail closed on every route', async () => {
  const f = await certify(await fixture());
  const app = ingress([f]);
  const { pin } = f;
  const before = f.reads;
  const pre = await getShell(app.handle, pin);
  expect(f.reads).toBe(before);
  expect((await http(app.handle, pin, '/.well-known/webauthn', { method: 'GET' })).status).toBe(404);
  for (const url of ['/edit', '/edit?site=site-1&pagePath=%2F', shell(pins[1]), shell(pin) + '&site=cyberchief',
    shell(pin) + '&return=https://example.org', shell(pin) + '%252F', shell(pin) + '%2F..', '/auth/login/start']) {
    expect((await http(app.handle, pin, url, { method: 'GET' })).status).toBe(403);
  }
  for (const patch of [{ sni: pins[1].rpId }, { host: pins[1].rpId }, { sni: null }, { host: 'unknown.invalid' },
    { host: pin.rpId + ':443' }, { extra: ['Host', pin.rpId] }, { cookie: 'reader=x; reader=y' }]) {
    expect((await http(app.handle, pin, shell(pin), { method: 'GET', ...patch })).status).toBe(403);
  }
  const other = await getShell(app.handle, pin);
  expect((await post(app, f, pre, loginStart, {}, { csrf: other.csrf[loginStart] })).status).toBe(403);
  expect((await post(app, f, pre, loginStart, {}, { csrf: pre.csrf[loginFinish] })).status).toBe(403);
  for (const name of ['X-Real-IP', 'X-Forwarded-For', 'X-Forwarded-Host', 'Tailscale-User-Login', 'Forwarded', 'CF-Connecting-IP', 'Authorization',
    'Cookie', 'ORIGIN', 'sEc-Fetch-site', 'X-Csrf-Token', 'Host']) {
    expect((await post(app, f, pre, loginStart, {}, { extra: [name, 'untrusted'] })).status).toBe(403);
  }
  for (const patch of [{ cookie: pre.cookie + '; ' + pre.cookie }, { body: '{"a":1,"a":2}' }, { body: ' '.repeat(49152) + '{}' },
    { length: '49153' }, { body: { site: 'site-1' } }]) expect((await post(app, f, pre, loginStart, {}, patch)).status).toBe(403);
  expect(f.reads).toBe(before);
  const session = await browserLogin(app.handle, f);
  const reads = f.reads;
  for (const [route, s, body] of [[loginStart, pre, {}], [loginFinish, pre, { authentication: {} }], [logout, session, {}], [editOpen, session, open.body],
    [editSubmit, session, { handle: token(), requestId: token(), operations: [{}] }], [editStatus, session, { receiptId: token() }]]) {
    for (const patch of [{ origin: pin.publicBaseUrl }, { origin: null }, { origin: 'null' }, { fetch: 'same-site' }, { fetch: null },
      { csrf: null }, { csrf: token() }, { csrf: route === editOpen ? session.csrf[editStatus] : session.csrf[editOpen] }]) {
      expect((await post(app, f, s, route, body, patch)).status).toBe(403);
    }
  }
  for (const route of ['/saveOwnerDirect', '/applyProposal', '/publish', '/redeploy', '/setup', '/auth/register', '/edit/open?site=cyberbase']) {
    expect((await post(app, f, session, route, {}, { csrf: session.csrf[editOpen] })).status).toBe(403);
  }
  expect(f.reads).toBe(reads);
  expect(f.calls).toHaveLength(0);
  expect((await post(app, f, session, editOpen, open.body)).status).toBe(200);
  const rotated = await browserLogin(app.handle, f, session);
  expect(rotated.cookie).not.toBe(session.cookie);
  expect((await post(app, f, session, editOpen, open.body)).status).toBe(403);
  expect((await post(app, f, rotated, logout, {})).status).toBe(200);
  expect((await post(app, f, rotated, editOpen, open.body)).status).toBe(403);
});

test('two publishers sharing a ring never share credentials, dispatchers, sessions, proofs, handles or receipts', async () => {
  const a = await certify(await fixture(pins[0]));
  const b = await certify(await fixture(pins[1]));
  const app = ingress([a, b]);
  expect(a.auth.principal).not.toBe(b.auth.principal);
  expect(a.provider.siteAuthPublicKey).not.toBe(b.provider.siteAuthPublicKey);
  const aSession = await browserLogin(app.handle, a);
  const bSession = await browserLogin(app.handle, b);
  const aId = aSession.cookie.split('=')[1];
  expect((await b.provider.admit({ sessionId: aId, ...open })).ok).toBe(false);
  expect((await b.provider.revoke(await revocation(a))).ok).toBe(false);
  const pending = await inspect(b);
  expect((await b.provider.deliverCertification({ ...pending.reply, body: a.reply.body, signature: a.reply.signature })).ok).toBe(false);
  const state = await startLogin(b, { userHandle: a.auth.principal });
  expect((await b.provider.finish(state)).ok).toBe(false);
  expect((await b.provider.consumeNonce({ ...open, ...await a.provider.admit({ sessionId: aId, ...open }) })).ok).toBe(false);
  for (const verb of ['publish', 'apply', 'console-read', 'saveOwnerDirect']) {
    expect((await a.provider.signDispatcherRequest({ ...open, sessionId: aId, action: verb })).ok).toBe(false);
  }
  const reads = a.reads;
  for (const mismatch of [{ publisher: b.pin.publisher }, { site: 'site-1' }, { principal: b.auth.principal }]) {
    expect((await a.provider.admit({ ...open, sessionId: aId, ...mismatch })).ok).toBe(false);
    expect((await a.provider.admit({ ...open, sessionId: aId, body: { ...open.body, ...mismatch } })).ok).toBe(false);
  }
  for (const patch of [{ cookie: bSession.cookie }, { host: b.pin.rpId }, { sni: b.pin.rpId }, { body: { ...open.body, publisher: b.pin.publisher } },
    { body: { ...open.body, principal: b.auth.principal } }, { body: { pagePath: '/%2F' } }]) {
    expect((await post(app, a, aSession, editOpen, open.body, patch)).status).toBe(403);
  }
  for (const table of ['providersBySite', 'dispatchersBySite']) {
    const swapped = createSiteEditIngress({ ...app, [table]: new Map([[a.pin.site, app[table].get(b.pin.site)]]) });
    expect((await http(swapped, a.pin, shell(a.pin), { method: 'GET' })).status).toBe(403);
  }
  expect(a.reads).toBe(reads);
  expect(a.calls.length + b.calls.length).toBe(0);
  const opened = await post(app, a, aSession, editOpen, open.body);
  expect(opened.status).toBe(200);
  expect((await a.provider.consumeNonce(a.calls[0])).ok).toBe(false);
  const submission = { handle: opened.json.handle, requestId: token(), operations: [{ text: 'Saturday' }] };
  const sent = await post(app, a, aSession, editSubmit, submission);
  expect(sent.status).toBe(200);
  const status = { receiptId: sent.json.receiptId };
  expect((await post(app, a, aSession, editStatus, status)).status).toBe(200);
  expect(a.calls.map(item => item.action)).toEqual(['open', 'submit', 'status']);
  expect(b.calls.length).toBe(0);
  expect((await post(app, b, bSession, editSubmit, submission)).status).toBe(403);
  expect((await post(app, b, bSession, editStatus, status)).status).toBe(403);
  expect((await post(app, b, bSession, editOpen, open.body)).status).toBe(200);
});

test('NPM preflight requires one exact TLS vhost, spoof rejection before allowlist and one stripped Unix upstream', () => {
  const { origin, rpId } = pins[0];
  const socketPath = '/run/edit/chief.sock';
  const config = `server {
    listen 443 ssl; server_name ${rpId}; access_log off;
    if ($ssl_server_name != "${rpId}") { return 421; }
    if ($http_host != ${rpId}) { return 421; }
    if ($http_x_real_ip != "") { return 403; }
    allow 10.0.0.0/8; deny all;
    location / {
      client_max_body_size 48k;
      limit_req zone=edit_req burst=10 nodelay;
      proxy_pass_request_headers off;
      proxy_set_header Host $http_host;
      proxy_set_header Cookie $http_cookie;
      proxy_set_header Origin $http_origin;
      proxy_set_header Sec-Fetch-Site $http_sec_fetch_site;
      proxy_set_header X-CSRF-Token $http_x_csrf_token;
      proxy_set_header Content-Type $http_content_type;
      proxy_pass http://unix:${socketPath};
    }
  }`;
  const valid = text => validateIngressProxyConfig(text, { origin, socketPath });
  expect(valid(config)).toBe(true);
  for (const [part, replacement] of [['listen 443 ssl;', 'listen 80;'], ['443 ssl;', '443 ssl; listen 80;'], ['access_log off;', 'access_log /tmp/log;'],
    ['limit_req zone=edit_req burst=10 nodelay;', ''],
    ['proxy_pass_request_headers off;', ''], ['proxy_pass_request_headers off;', '# proxy_pass_request_headers off;'], ['proxy_pass ', 'include proxy.conf; proxy_pass '],
    ['$ssl_server_name', '$host'], ['$http_host', '$host'], ['if ($http_x_real_ip != "") { return 403; }', ''], ['if ($http_x_real_ip', 'allow all; if ($http_x_real_ip'],
    ['limit_req zone=edit_req burst=10 nodelay;', 'limit_req zone=bad; proxy_pass http://127.0.0.1;'],
    ['Cookie $http_cookie', 'X-Real-IP $remote_addr'], ['proxy_pass ', 'proxy_pass http://localhost; proxy_pass '],
    ...['127.0.0.1:4000', 'localhost', 'app:1234', '[::1]:9090', 'unix:/another.sock'].map(host => ['unix:' + socketPath, host])]) {
    expect(valid(config.replace(part, replacement))).toBe(false);
  }
});

test('a single peer flooding GET /edit cannot fill the site pre-session table or lock out other editors', async () => {
  const f = await certify(await fixture(pins[0]));
  const app = ingress([f]);
  for (let i = 0; i < 150; i++) {
    expect((await http(app.handle, f.pin, shell(f.pin), { method: 'GET', remoteAddress: '10.0.0.5' })).status).toBe(200);
  }
  const cleanPre = await getShell(app.handle, f.pin, { remoteAddress: '10.0.0.6' });
  expect(cleanPre.cookie).toMatch(/^__Host-cb-site-edit-pre=/u);
});

test('editor assets are static, cookie-free and served only on an exact pinned host', async () => {
  const f = await certify(await fixture());
  const { handle } = ingress([f]);
  for (const [route, type] of [['/edit.css', 'text/css; charset=utf-8'], ['/edit.js', 'text/javascript; charset=utf-8']]) {
    // http() checks the full CSP and security headers on every response.
    const res = await http(handle, f.pin, route, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(res.headers['Content-Type']).toBe(type);
    expect(res.headers['Set-Cookie']).toBeUndefined();
    expect(res.text.length).toBeGreaterThan(1000);
    for (const patch of [{ sni: pins[1].rpId }, { host: pins[1].rpId }, { sni: null }, { host: 'unknown.invalid' }]) {
      expect((await http(handle, f.pin, route, { method: 'GET', ...patch })).status).toBe(403);
    }
    for (const url of [route + '?', route + '?v=1', route + '/', '/.' + route]) {
      expect((await http(handle, f.pin, url, { method: 'GET' })).status).toBe(403);
    }
    expect((await http(handle, f.pin, route)).status).toBe(403);
  }
});

// Whether a pre-session is still held, judged by its own login start.
const alive = async (handle, f, pre, options) =>
  (await http(handle, f.pin, loginStart, { cookie: pre.cookie, csrf: pre.csrf[loginStart], ...options })).status === 200;

test('unauthenticated visitors on a Unix socket cannot evict a login that has started', async () => {
  const f = await certify(await fixture());
  const { handle } = ingress([f]);
  const editor = await getShell(handle, f.pin);
  const start = await http(handle, f.pin, loginStart, { cookie: editor.cookie, csrf: editor.csrf[loginStart] });
  expect(start.status).toBe(200);
  const waiting = await getShell(handle, f.pin);
  for (let i = 0; i < 12; i++) await getShell(handle, f.pin);
  expect(await alive(handle, f, waiting)).toBe(true);
  // Far past every cap, newcomers still get in and started logins still stand.
  for (let i = 0; i < 200; i++) await getShell(handle, f.pin);
  expect(await alive(handle, f, waiting)).toBe(true);
  const finish = await http(handle, f.pin, loginFinish, { cookie: editor.cookie, csrf: editor.csrf[loginFinish],
    body: { authentication: f.auth.get((await http(handle, f.pin, loginStart, { cookie: editor.cookie, csrf: editor.csrf[loginStart] })).json.publicKey) } });
  expect(finish.status).toBe(200);
});

test('Unix visitors get exactly 64 unstarted slots, and a reload reuses its own', async () => {
  const f = await certify(await fixture());
  const { handle } = ingress([f]);
  const first = await getShell(handle, f.pin);
  let current = await getShell(handle, f.pin);
  for (let i = 0; i < 100; i++) {
    const next = await getShell(handle, f.pin, { cookie: current.cookie });
    expect(next.cookie).not.toBe(current.cookie);
    if (i === 0) expect(await alive(handle, f, current)).toBe(false);
    current = next;
  }
  // Two slots are used. Sixty-two more fill the pool without evicting.
  const later = [];
  for (let i = 0; i < 62; i++) later.push(await getShell(handle, f.pin));
  expect(await alive(handle, f, first)).toBe(true);
  // Starting the first login freed one unstarted slot. The second newcomer
  // after that evicts the oldest unstarted one.
  await getShell(handle, f.pin);
  await getShell(handle, f.pin);
  expect(await alive(handle, f, current)).toBe(false);
  expect(await alive(handle, f, later[0])).toBe(true);
  expect(await alive(handle, f, first)).toBe(true);
});

test('real peers keep a cap of eight, evict their own unstarted slot first and never touch another peer', async () => {
  const f = await certify(await fixture());
  const app = ingress([f]);
  const custom = createSiteEditIngress({ ...app, peerKey: req => req.socket.verifiedPeer ?? 'proxy:' + req.socket.remoteAddress });
  for (const handle of [app.handle, custom]) {
    const [a, b] = [{ remoteAddress: '10.0.0.5' }, { remoteAddress: '10.0.0.6' }];
    const other = await getShell(handle, f.pin, b);
    const started = await getShell(handle, f.pin, a);
    expect(await alive(handle, f, started, a)).toBe(true);
    const oldest = await getShell(handle, f.pin, a);
    const second = await getShell(handle, f.pin, a);
    for (let i = 0; i < 6; i++) await getShell(handle, f.pin, a);
    // Nine were opened: only the oldest unstarted one is gone.
    expect(await alive(handle, f, oldest, a)).toBe(false);
    for (const pre of [second, started]) expect(await alive(handle, f, pre, a)).toBe(true);
    for (let i = 0; i < 40; i++) await getShell(handle, f.pin, a);
    expect(await alive(handle, f, other, b)).toBe(true);
    // Another peer replaying the cookie cannot rotate the slot away.
    await getShell(handle, f.pin, { ...a, cookie: other.cookie });
    expect(await alive(handle, f, other, b)).toBe(true);
  }
  for (const peerKey of [() => '', () => undefined, () => 'x'.repeat(257)]) {
    const handle = createSiteEditIngress({ ...app, peerKey });
    expect((await http(handle, f.pin, shell(f.pin), { method: 'GET' })).status).toBe(403);
  }
});

test('end-to-end Wave 1 vertical slice wires ingress, passkey provider, real dispatcher, span index and owner guards across two sites', async () => {
  const a = await certify(await fixture(pins[0]));
  const b = await certify(await fixture(pins[1]));
  const sourceA = Buffer.from('---\ntitle: Chief Post\ndraft: false\n---\nOn Friday.\r\n', 'utf8');
  const sourceB = Buffer.from('---\ntitle: Base Note\n---\nOn Monday.\n', 'utf8');
  const gitBlob = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  const pageHash = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  const commitA = 'a'.repeat(40);
  const commitB = 'b'.repeat(40);
  const digestA = pageHash('On Friday.');
  const digestB = pageHash('On Monday.');
  const indexA = buildSiteEditIndex({
    pin: a.pin, deploymentVersion: 'dep-a1', commit: commitA, policyRevision: 'pol-a1', rendererPin: 'quartz-4.5.2',
    pages: [{ pagePath: '/some-post', repository: 'https://github.com/cybersader/cyberchief.git', repoPath: 'content/some-post.md', mode: '100644',
      blobSha: gitBlob(sourceA), pageDigest: digestA, sourceBytes: sourceA, publicText: 'On Friday.', hiddenRanges: [],
      blocks: [{ kind: 'paragraph', startByte: sourceA.indexOf('On Friday.'), endByte: sourceA.indexOf('On Friday.') + 10, text: 'On Friday.' }] }],
  });
  const indexB = buildSiteEditIndex({
    pin: b.pin, deploymentVersion: 'dep-b1', commit: commitB, policyRevision: 'pol-b1', rendererPin: 'quartz-4.5.2',
    pages: [{ pagePath: '/some-post', repository: 'https://github.com/cybersader/cyberbase.git', repoPath: 'content/some-post.md', mode: '100644',
      blobSha: gitBlob(sourceB), pageDigest: digestB, sourceBytes: sourceB, publicText: 'On Monday.', hiddenRanges: [],
      blocks: [{ kind: 'paragraph', startByte: sourceB.indexOf('On Monday.'), endByte: sourceB.indexOf('On Monday.') + 10, text: 'On Monday.' }] }],
  });
  const inboxA = new Map();
  const inboxB = new Map();
  const realA = createSiteEditDispatcher({
    pin: a.pin, siteAuthPublicKey: a.provider.siteAuthPublicKey, getRingView: () => a.view,
    getIndex: () => ({ index: indexA, currentCommit: commitA, currentPolicyRevision: 'pol-a1', confirmedDeploymentVersion: 'dep-a1', currentPageDigest: digestA }),
    readSourceBytes: () => sourceA, ownerInbox: inboxA,
    consumeNonce: async (call) => (await a.provider.consumeNonce({ request: call.request, signature: call.signature, action: call.action, body: call.body })).ok,
  });
  const realB = createSiteEditDispatcher({
    pin: b.pin, siteAuthPublicKey: b.provider.siteAuthPublicKey, getRingView: () => b.view,
    getIndex: () => ({ index: indexB, currentCommit: commitB, currentPolicyRevision: 'pol-b1', confirmedDeploymentVersion: 'dep-b1', currentPageDigest: digestB }),
    readSourceBytes: () => sourceB, ownerInbox: inboxB,
    consumeNonce: async (call) => (await b.provider.consumeNonce({ request: call.request, signature: call.signature, action: call.action, body: call.body })).ok,
  });
  const handle = createSiteEditIngress({
    registry, providersBySite: new Map([[a.pin.site, a.provider], [b.pin.site, b.provider]]),
    dispatchersBySite: new Map([[a.pin.site, realA], [b.pin.site, realB]]), now: () => a.at,
  });
  const app = { handle };
  const aSession = await browserLogin(handle, a);
  const bSession = await browserLogin(handle, b);

  // Open on Cyberchief via HTTPS ingress -> opaque block-relative text only, no frontmatter or file offsets.
  const opened = await post(app, a, aSession, editOpen, { pagePath: '/some-post' });
  expect(opened.status).toBe(200);
  expect(opened.json.ok).toBe(true);
  expect(opened.json.blocks).toHaveLength(1);
  expect(opened.json.blocks[0].text).toBe('On Friday.');
  expect(JSON.stringify(opened.json)).not.toContain('title: Chief Post');
  expect(JSON.stringify(opened.json)).not.toContain('content/some-post.md');

  // Submit exact block-relative UTF-8 edit ("Friday" -> "Saturday") and poll status.
  const reqId = token();
  const ops = [{ blockId: opened.json.blocks[0].blockId, startByte: 3, endByte: 9, expectedText: 'Friday', replacementText: 'Saturday' }];
  const sent = await post(app, a, aSession, editSubmit, { handle: opened.json.handle, requestId: reqId, operations: ops });
  expect(sent.status).toBe(200);
  expect(sent.json.status).toBe('waiting-for-owner');
  expect(inboxA.size).toBe(1);
  expect(inboxB.size).toBe(0);

  // Cross-site submit/status with Cyberchief handle/receipt against Cyberbase is refused closed.
  expect((await post(app, b, bSession, editSubmit, { handle: opened.json.handle, requestId: token(), operations: ops })).status).toBe(403);
  expect((await post(app, b, bSession, editStatus, { receiptId: sent.json.receiptId })).status).toBe(403);
  const polled = await post(app, a, aSession, editStatus, { receiptId: sent.json.receiptId });
  expect(polled.status).toBe(200);
  expect(polled.json).toEqual({ ok: true, receiptId: sent.json.receiptId, status: 'waiting-for-owner' });

  // Owner ring approves and applies strictly that exact revision.
  const [receipt] = [...inboxA.values()];
  const decisionChallenge = token();
  const decisionBody = { installationId: a.pin.installationId, site: a.pin.site, publisher: a.pin.publisher,
    ringId: a.pin.ringId, head: ring.head.hash, keyId: owner.keyId, action: 'approve', queueId: receipt.queueId,
    proposalDigest: receipt.proposalDigest, evidenceDigest: receipt.evidenceDigest, challenge: decisionChallenge,
    issuedAt: a.at, deadline: a.at + 60_000 };
  const decisionSig = await signSiteEditDecision(owner.privateKey, decisionBody);
  expect((await verifySiteEditOwnerDecision({ pin: a.pin, ringView: a.view, body: decisionBody, signature: decisionSig,
    expectedChallenge: decisionChallenge, receipt, now: a.at })).ok).toBe(true);
  const applyChallenge = token();
  const applyBody = { installationId: a.pin.installationId, site: a.pin.site, publisher: a.pin.publisher,
    ringId: a.pin.ringId, head: ring.head.hash, keyId: owner.keyId, action: 'apply', queueId: receipt.queueId,
    proposalDigest: receipt.proposalDigest, evidenceDigest: receipt.evidenceDigest,
    decisionDigest: await siteEditDecisionDigest(decisionBody), challenge: applyChallenge,
    issuedAt: a.at, deadline: a.at + 60_000 };
  const applySig = await signSiteEditApply(owner.privateKey, applyBody);
  expect((await verifySiteEditOwnerApply({ pin: a.pin, ringView: a.view, body: applyBody, signature: applySig,
    expectedChallenge: applyChallenge, receipt, decisionBody, now: a.at })).ok).toBe(true);
});

test('fault reproduction: a single peer restarting login cannot exhaust the shared challenge cap and lock out other peers', async () => {
  const f = await certify(await fixture(pins[0]));
  const app = ingress([f]);
  const attacker = { remoteAddress: '10.0.0.5' };
  const victim = { remoteAddress: '10.0.0.6' };
  let pre = await getShell(app.handle, f.pin, attacker);
  for (let i = 0; i < 128; i += 1) {
    const started = await http(app.handle, f.pin, loginStart, { cookie: pre.cookie, csrf: pre.csrf[loginStart], ...attacker });
    expect(started.status).toBe(200);
    pre = await getShell(app.handle, f.pin, { cookie: pre.cookie, ...attacker });
  }
  const cleanPre = await getShell(app.handle, f.pin, victim);
  const victimStart = await http(app.handle, f.pin, loginStart, { cookie: cleanPre.cookie, csrf: cleanPre.csrf[loginStart], ...victim });
  expect(victimStart.status).toBe(200);
});

test('a challenge that cannot be dropped refuses quietly instead of leaving a rejected promise behind', async () => {
  const f = await certify(await fixture(pins[0]));
  f.provider = { ...f.provider, dropChallenge: async () => { throw new Error('provider closed'); } };
  const app = ingress([f]);
  const rejected = [];
  const record = (error) => rejected.push(error);
  process.on('unhandledRejection', record);
  try {
    const pre = await getShell(app.handle, f.pin, {});
    const start = { cookie: pre.cookie, csrf: pre.csrf[loginStart] };
    expect((await http(app.handle, f.pin, loginStart, start)).status).toBe(200);
    f.at += 300_001;
    // The expired entry is dropped, then this request is refused before it awaits the drop.
    expect((await http(app.handle, f.pin, loginStart, start)).status).toBe(403);
    await Bun.sleep(20);
    expect(rejected).toEqual([]);
  } finally { process.off('unhandledRejection', record); }
});

test('dropping a pre-session by eviction, expiry, or during an in-flight begin clears its challenge row', async () => {
  // 1. Eviction: a peer opening fresh started logins without reloading evicts its own slots and clears their challenges.
  const f1 = await certify(await fixture(pins[0]));
  const app1 = ingress([f1]);
  const attacker = { remoteAddress: '10.0.0.5' };
  const victim = { remoteAddress: '10.0.0.6' };
  for (let i = 0; i < 140; i += 1) {
    const pre = await getShell(app1.handle, f1.pin, attacker);
    const started = await http(app1.handle, f1.pin, loginStart, { cookie: pre.cookie, csrf: pre.csrf[loginStart], ...attacker });
    expect(started.status).toBe(200);
  }
  const victimPre = await getShell(app1.handle, f1.pin, victim);
  const victimStart = await http(app1.handle, f1.pin, loginStart, { cookie: victimPre.cookie, csrf: victimPre.csrf[loginStart], ...victim });
  expect(victimStart.status).toBe(200);
  f1.provider.close();

  // 2. Expiry: when a started pre-session expires, ingress explicitly drops its challenge on the next request.
  const f2 = await certify(await fixture(pins[0]));
  const dropped = [];
  const spyProvider = Object.freeze({
    ...f2.provider,
    dropChallenge(input) {
      dropped.push(input.preSessionId);
      return f2.provider.dropChallenge(input);
    },
  });
  const app2 = ingress([f2]);
  const handle2 = createSiteEditIngress({
    registry,
    providersBySite: new Map([[f2.pin.site, spyProvider]]),
    dispatchersBySite: app2.dispatchersBySite,
    now: () => f2.at,
  });
  const expiring = await getShell(handle2, f2.pin, attacker);
  expect((await http(handle2, f2.pin, loginStart, { cookie: expiring.cookie, csrf: expiring.csrf[loginStart], ...attacker })).status).toBe(200);
  f2.at += 300_000;
  await getShell(handle2, f2.pin, victim);
  expect(dropped).toEqual([expiring.cookie.split('=')[1]]);
  f2.provider.close();

  // 3. In-flight begin race: a begin that completes after its pre-session was dropped leaves no challenge row behind.
  const f3 = await certify(await fixture(pins[0]));
  let gate = null;
  let held = null;
  const racedProvider = Object.freeze({
    ...f3.provider,
    async begin(input) {
      if (gate) {
        const wait = gate;
        gate = null;
        held.resolve();
        await wait.promise;
      }
      return f3.provider.begin(input);
    },
  });
  const app3 = ingress([f3]);
  const handle3 = createSiteEditIngress({
    registry,
    providersBySite: new Map([[f3.pin.site, racedProvider]]),
    dispatchersBySite: app3.dispatchersBySite,
    now: () => f3.at,
  });
  for (let i = 0; i < 127; i += 1) {
    const peer = { remoteAddress: `10.0.1.${i}` };
    const pre = await getShell(handle3, f3.pin, peer);
    expect((await http(handle3, f3.pin, loginStart, { cookie: pre.cookie, csrf: pre.csrf[loginStart], ...peer })).status).toBe(200);
  }
  const racer = { remoteAddress: '10.0.2.1' };
  const initialPre = await getShell(handle3, f3.pin, racer);
  const release = Promise.withResolvers();
  gate = release;
  held = Promise.withResolvers();
  const inFlight = http(handle3, f3.pin, loginStart, { cookie: initialPre.cookie, csrf: initialPre.csrf[loginStart], ...racer });
  await held.promise;
  // Drop the pre-session by reloading BEFORE provider.begin even writes the challenge row.
  const reloadedPre = await getShell(handle3, f3.pin, { cookie: initialPre.cookie, ...racer });
  release.resolve();
  expect((await inFlight).status).toBe(403);
  // All 127 other challenges remain live; slot 128 must still be free for the reloaded pre-session.
  const afterRace = await http(handle3, f3.pin, loginStart, { cookie: reloadedPre.cookie, csrf: reloadedPre.csrf[loginStart], ...racer });
  expect(afterRace.status).toBe(200);
}, 30_000);
