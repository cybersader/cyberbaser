import { expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import * as wire from '../src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId, verifyRing } from '../src/ring.js';

const token = (n) => Buffer.alloc(32, n).toString('base64url');
const digest = (n) => Buffer.alloc(32, n).toString('hex');
async function key(n) {
  const { privateKey, publicKey } = wire.ed25519FromSeed(Buffer.alloc(32, n));
  const cryptoKey = await crypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']);
  const record = { type: 'ed25519', publicKey: publicKey.toString('base64url') };
  return { privateKey, cryptoKey, record, keyId: await ringKeyId(record), hex: publicKey.toString('hex') };
}
const [owner, recovery, chiefPublisher, basePublisher, auth, otherAuth, second] = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(key));
const rawSign = (key, bytes) => sign(null, bytes, key.privateKey).toString('base64url');
const issuedAt = 1_800_000_000_000;
const now = issuedAt + 1;
const deadline = issuedAt + 300_000;
const installationId = token(10);
const challenge = token(11);
const principal = token(12);
const policy = { ...DEFAULT_RING_POLICY, sites: [chiefPublisher.hex, basePublisher.hex].sort() };
async function entry(signer, kind, body, parent = null) {
  const prev = parent && await ringEntryHash(parent);
  const unsigned = { v: 1, ringId: parent?.ringId ?? prev, seq: parent ? parent.seq + 1 : 0, prev, kind, body, signer: signer.keyId };
  return { ...unsigned, signature: rawSign(signer, ringEntryBytes(unsigned)) };
}
const genesis = await entry(owner, 'genesis', { device: owner.record, recoveryKey: recovery.record.publicKey, policy });
const added = await entry(owner, 'add-device', { device: second.record }, genesis);
const { state: ringView } = await verifyRing([genesis, added], { anchor: null, now });
const { ringId, hash: head } = ringView.head;
const chief = { installationId, site: 'cyberchief', publisher: chiefPublisher.hex, ringId, authEpoch: token(13),
  origin: 'https://edit.chief.test', rpId: 'edit.chief.test', publicBaseUrl: 'https://chief.test' };
const base = { installationId, site: 'cyberbase', publisher: basePublisher.hex, ringId, authEpoch: token(14),
  origin: 'https://edit.base.test:9443', rpId: 'edit.base.test', publicBaseUrl: 'https://base.test/notes/' };

async function mustThrow(operation) {
  let error;
  try { await operation(); } catch (cause) { error = cause; }
  expect(error).toBeInstanceOf(TypeError);
}

const badSites = ['site-1', 'Site-1', '', 'A', '-a', 'a-', '1a', 'a.b', 'a_b', 'a/b', 'x'.repeat(33), 'a\n', 1, null];
const badOrigins = ['http://edit.test', 'https://edit.test/', 'https://edit.test/x', 'https://edit.test?', 'https://edit.test#',
  'https://me:pw@edit.test', 'https://@edit.test', 'https://edit.test:443', 'https://edit.test:0', 'https://Edit.test',
  'https://127.0.0.1', 'https://127.1', 'https://0x7f000001', 'https://[::1]', 'https://*.edit.test', 'https://edit.test.',
  'https://-edit.test', 'https://a..test', 'https://a_b.test', 'https://ｅdit.test', 'https://edit.test\n', 'not a URL'];

test('the wire module bundles directly for browsers without the server-side package barrel', async () => {
  const result = await Bun.build({ entrypoints: [`${import.meta.dir}/../src/public-site-editing.js`], target: 'browser' });
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBe(1);
  expect(await result.outputs[0].text()).not.toContain('node:');
});

test('one canonical link for a root, nested UTF-8 note or longest allowed path', () => {
  const pagePath = '/notes/caf%C3%A9/post-1';
  const link = wire.buildPublicEditLink({ ...base, pagePath });
  expect(link).toBe('https://edit.base.test:9443/edit?site=cyberbase&pagePath=%2Fnotes%2Fcaf%25C3%25A9%2Fpost-1');
  for (const path of ['/', '/some-post', pagePath, '/%E6%9D%B1%E4%BA%AC/a%20b', '/' + 'x'.repeat(511)]) {
    const url = new URL(wire.buildPublicEditLink({ ...chief, pagePath: path }));
    expect(url.origin).toBe(chief.origin);
    expect(url.pathname).toBe('/edit');
    expect(wire.parsePublicEditQuery(url.search)).toEqual({ site: chief.site, pagePath: path });
    expect(wire.parsePublicEditQuery(url.search.slice(1))).toEqual({ site: chief.site, pagePath: path });
  }
});

test('reject path aliases, URL interpretation, traversal, malformed UTF-8 and nested escapes', () => {
  for (const path of ['', 'note', 'https://evil.test/', 'javascript:x', '/javascript:x', '/http%3Aevil', '//evil', '/a//b',
    '/a/', '/./x', '/..', '/x/../y', '/%2E', '/.%2e/x', '/a%2Fb', '/a%2fb', '/a%5Cb', '/a%5cb', '/a\\b', '/%252f',
    '/%252E%252E', '/%0A', '/a\0', '/a\r', '/%7F', '/%C2%85', '/%E2%80%AE', '/%EF%BB%BF', '/?to=x', '/%3Fq', '/#x',
    '/a%23b', '/a b', '/café', '/caf%c3%a9', '/%41', '/%7E', '/%', '/%FF', '/%C0%AF', '/%ED%A0%80', '/\uD800',
    '/' + 'a'.repeat(512), null, 2]) {
    expect(() => wire.canonicalPublicPagePath(path)).toThrow();
    expect(() => wire.buildPublicEditLink({ ...chief, pagePath: path })).toThrow();
    expect(() => wire.parsePublicEditQuery(new URLSearchParams({ site: chief.site, pagePath: path }).toString())).toThrow();
  }
});

test('query rejects extra, repeated, reordered, missing, aliased and double-decoded values', () => {
  const good = 'site=cyberchief&pagePath=%2Fpost';
  for (const query of ['', '?', 'site=cyberchief', 'pagePath=%2Fpost', `?${good}&`, `${good}#x`, `${good}&returnUrl=x`,
    `${good}&site=cyberchief`, `${good}&%73ite=cyberbase`, `${good}&pagePath=%2Fpost`, `??${good}`,
    'pagePath=%2Fpost&site=cyberchief', 'site=cyberchief&&pagePath=%2Fpost', 'site=cyberchief&pagePath=/post',
    'site=cyberchief&pagePath=%2fpost', 'site=cyberchief&pagePath=%252Fpost', 'site=%63yberchief&pagePath=%2Fpost',
    'site=cyberchief&pagePath=%2Fpost+name', 'site=cyberchief&pagePath=%2F%FF', new URLSearchParams(good)]) {
    expect(() => wire.parsePublicEditQuery(query)).toThrow();
  }
  for (const site of badSites) {
    expect(() => wire.buildPublicEditLink({ ...chief, site, pagePath: '/' })).toThrow();
    if (typeof site === 'string') expect(() => wire.parsePublicEditQuery(`site=${site}&pagePath=%2F`)).toThrow();
    expect(() => wire.validateSiteEditPin({ ...chief, site })).toThrow();
  }
});

test('editor origins and pins require exact DNS HTTPS, canonical keys, separate reader and exact RP ID', () => {
  for (const origin of badOrigins) {
    expect(() => wire.buildPublicEditLink({ origin, site: chief.site, pagePath: '/' })).toThrow();
    expect(() => wire.validateSiteEditPin({ ...chief, origin })).toThrow();
  }
  for (const patch of [{ rpId: 'chief.test' }, { rpId: '*.chief.test' }, { rpId: 'edit.chief.test:443' }, { extra: true },
    { installationId: token(1) + '=' }, { authEpoch: token(1).slice(1) }, { ringId: 'A'.repeat(64) }, { publisher: digest(0) },
    { publisher: 'a' }, { publicBaseUrl: chief.origin }, { publicBaseUrl: `${chief.origin}:9443/posts` },
    { publicBaseUrl: 'http://chief.test' }, { publicBaseUrl: 'https://user@chief.test' }, { publicBaseUrl: 'https://chief.test/?x' },
    { publicBaseUrl: 'https://chief.test/#x' }, { publicBaseUrl: 'https://chief.test/a/../b' }, { publicBaseUrl: 'https://chief.test//' }]) {
    expect(() => wire.validateSiteEditPin({ ...chief, ...patch })).toThrow();
  }
  for (const key of Object.keys(chief)) {
    const incomplete = { ...chief };
    delete incomplete[key];
    expect(() => wire.validateSiteEditPin(incomplete)).toThrow();
  }
});

test('immutable registry selects only by exact authority with matching SNI; slug is a check, not dispatch', () => {
  const input = { ...chief };
  const registry = wire.validateSiteEditRegistry([input, base]);
  input.site = 'site-1';
  expect(Object.isFrozen(registry)).toBe(true);
  expect(registry.size).toBe(2);
  expect(registry.get(chief.rpId)).toEqual(chief);
  expect(Object.isFrozen(registry.get(chief.rpId))).toBe(true);
  expect(() => Map.prototype.set.call(registry, 'evil.test', chief)).toThrow();
  const select = (patch) => wire.selectPinnedSite({ registry, sni: chief.rpId, host: chief.rpId, ...patch });
  expect(select({})).toEqual(chief);
  expect(select({ querySite: chief.site })).toEqual(chief);
  expect(select({ host: 'edit.base.test:9443', sni: base.rpId, querySite: base.site })).toEqual(base);
  for (const patch of [{ sni: '' }, { sni: base.rpId }, { host: 'edit.base.test:9443' }, { host: 'edit.chief.test:443' },
    { host: base.rpId, sni: base.rpId }, { host: 'edit.base.test:9443', sni: 'edit.base.test:9443' }, { querySite: 'site-1' },
    { host: 'unknown.test', sni: 'unknown.test', querySite: chief.site }, { host: 'EDIT.CHIEF.TEST' }, { sni: 'edit.chief.test.' },
    { querySite: null }, { querySite: base.site }, { registry: new Map([[chief.rpId, base]]) }]) expect(() => select(patch)).toThrow();
  for (const patch of [{ site: chief.site }, { publisher: chief.publisher }, { origin: chief.origin, rpId: chief.rpId },
    { rpId: chief.rpId, origin: `${chief.origin}:9443` }, { publicBaseUrl: chief.origin }]) {
    expect(() => wire.validateSiteEditRegistry([chief, { ...base, ...patch }])).toThrow();
  }
  expect(() => wire.validateSiteEditRegistry([])).toThrow();
});

const edit = { pagePath: '/notes/caf%C3%A9/post-1' };
async function fixtures(pin, siteAuth) {
  const { site, publisher, origin, rpId, authEpoch } = pin;
  const common = { installationId, site, publisher, head, issuedAt };
  const device = { ...common, ringId, keyId: owner.keyId };
  const cert = { ...device, origin, rpId, authEpoch, providerId: 'better-auth-passkey', principal, credentialIdHash: digest(17),
    cosePublicKeyHash: digest(18), scope: 'site-edit-propose', challenge, expiresAt: issuedAt + 30 * 86_400_000 };
  const certificateDigest = await wire.siteEditCertificateDigest(cert);
  const revoke = { ...device, certificateDigest, authEpoch, nonce: token(19), deadline };
  const request = { ...common, principal, certificateDigest, action: 'open', bodyDigest: wire.sha256Hex(wire.canonicalJson(edit)),
    nonce: token(20), expiresAt: issuedAt + 30_000 };
  const review = { ...device, queueId: 'Q-00000000-0000-4000-8000-000000000001', proposalDigest: digest(21),
    evidenceDigest: digest(22), deadline };
  const decision = { ...review, action: 'approve', challenge: token(23) };
  const apply = { ...review, action: 'apply', challenge: token(24), decisionDigest: await wire.siteEditDecisionDigest(decision) };
  const cases = [
    ['certificate', cert, wire.signSiteEditCertificate, wire.verifySiteEditCertificate],
    ['revoke', revoke, wire.signSiteEditRevocation, wire.verifySiteEditRevocation],
    ['request', request, wire.signSiteEditRequest, wire.verifySiteEditRequest],
    ['decision', decision, wire.signSiteEditDecision, wire.verifySiteEditDecision],
    ['apply', apply, wire.signSiteEditApply, wire.verifySiteEditApply],
  ];
  const proofs = {};
  for (const [name, body, signBody, verify] of cases) {
    const signer = body === request ? siteAuth : owner;
    const domain = `cyberbaser.site-edit.${name}.v1`;
    const sign = (value) => signBody(signer.cryptoKey, value);
    const signature = await sign(body);
    const context = body === request ? { siteAuthPublicKey: siteAuth.hex, expectedAction: 'open', expectedBody: edit }
      : { ringView, expectedChallenge: body.challenge };
    const check = (patch) => verify({ pin, now, body, signature, ...context, ...patch });
    proofs[name] = { name, body, domain, signer, signature, sign, check };
  }
  return proofs;
}
const a = await fixtures(chief, auth);
const b = await fixtures(base, otherAuth);
const all = Object.values(a);
const ownerProofs = all.filter((proof) => proof !== a.request);

test('all five domains sign the exact enrollment frame, with separate certificate and decision digests', async () => {
  for (const proof of [...all, ...Object.values(b)]) {
    const { name, domain, body, signer, signature, check } = proof;
    expect(wire[`SITE_EDIT_${name.toUpperCase()}_DOMAIN`]).toBe(domain);
    const bytes = Buffer.from(`${domain}\n${JSON.stringify(body, Object.keys(body).sort())}`);
    expect(signature).toBe(rawSign(signer, bytes));
    const result = await check();
    expect(result).toEqual({ ok: true, body, digest: wire.sha256Hex(bytes) });
    expect(Object.isFrozen(result.body)).toBe(true);
    expect((await check({ body: new TextEncoder().encode(wire.canonicalJson(body)) })).ok).toBe(true);
  }
  expect((await a.certificate.check()).digest).toBe(a.revoke.body.certificateDigest);
  expect((await a.decision.check()).digest).toBe(a.apply.body.decisionDigest);
  expect((await a.certificate.check({ expectedChallenge: undefined })).ok).toBe(true);
  const reject = { ...a.decision.body, action: 'reject' };
  expect((await a.decision.check({ body: reject, signature: await a.decision.sign(reject) })).ok).toBe(true);
  expect(await wire.siteEditDecisionDigest(reject)).not.toBe(a.apply.body.decisionDigest);
});

test('no cross-domain fallback even with the right key and identical canonical payload', async () => {
  const domains = [...all.map(({ domain }) => domain), ...Object.values(wire.ENROLLMENT_DOMAINS), wire.INTENT_DOMAIN];
  for (const { check, body, signer, domain } of all) {
    for (const other of domains.filter((value) => value !== domain)) {
      const signature = rawSign(signer, wire.enrollmentFrame(other, body));
      expect((await check({ signature })).ok).toBe(false);
    }
    for (const other of all.filter((value) => value.domain !== domain)) {
      expect((await check({ body: other.body, signature: other.signature })).ok).toBe(false);
    }
    for (const signature of ['!', token(3), Buffer.alloc(64).toString('base64url'),
      Buffer.alloc(64, 255).toString('base64url'), rawSign(recovery, wire.enrollmentFrame(domain, body))]) {
      expect((await check({ signature })).ok).toBe(false);
    }
  }
  const consoleCert = { installationId, publisher: chief.publisher, head: ringView.head, keyId: owner.keyId, principal,
    credentialIdHash: digest(17), cosePublicKeyHash: digest(18), origin: chief.origin, rpId: chief.rpId, scope: 'console-read',
    authEpoch: chief.authEpoch, challenge, expiresAt: deadline };
  const signature = await wire.signConsoleCertificate(owner.cryptoKey, consoleCert);
  expect((await a.certificate.check({ body: consoleCert, signature })).ok).toBe(false);
  expect(() => wire.validateConsoleCertificate(a.certificate.body)).toThrow();
});

test('shared owner and verified head cannot transfer any signature or substitute a site or publisher', async () => {
  for (const { name, check, body, sign } of all) {
    expect((await check({ pin: base })).ok).toBe(false);
    expect((await b[name].check({ signature: a[name].signature })).ok).toBe(false);
    for (const patch of [{ installationId: token(30) }, { site: base.site }, { publisher: base.publisher }]) {
      const swapped = { ...body, ...patch };
      expect((await check({ body: swapped, signature: await sign(swapped) })).ok).toBe(false);
    }
    const reserved = { ...body, site: 'site-1' };
    await mustThrow(() => sign(reserved));
    expect((await check({ body: reserved, pin: { ...chief, site: 'site-1' } })).ok).toBe(false);
  }
  for (const proof of [a.certificate, a.revoke]) {
    expect((await proof.check({ pin: { ...chief, authEpoch: token(31) } })).ok).toBe(false);
  }
  expect((await a.certificate.check({ pin: { ...chief, origin: base.origin, rpId: base.rpId } })).ok).toBe(false);
});

test('all owner proofs require current covered, strong, active devices and no recovery', async () => {
  const removed = await entry(second, 'remove-device', { keyId: owner.keyId }, added);
  const { state: advanced } = await verifyRing([genesis, added, removed], { anchor: ringView.head, now });
  for (const proof of ownerProofs) {
    for (const view of [null, advanced, { ...ringView, pendingRecovery: {} }, { ...ringView, devices: [] },
      { ...ringView, policy: { ...policy, sites: [base.publisher] } }, { ...ringView, policy: { ...policy, ringChangeStrength: 'proven-unlock' } },
      { ...ringView, head: { ...ringView.head, ringId: digest(35) } }, { ...ringView, head: { ...ringView.head, seq: 0 } },
      { ...ringView, devices: [{ ...owner.record, keyId: second.keyId }] }]) {
      expect((await proof.check({ ringView: view })).ok).toBe(false);
    }
    const body = { ...proof.body, head: advanced.head.hash };
    expect((await proof.check({ ringView: advanced, body, signature: await proof.sign(body) })).ok).toBe(false);
    expect((await proof.check({ pin: { ...chief, ringId: digest(36) } })).ok).toBe(false);
    if (proof !== a.revoke) expect((await proof.check({ expectedChallenge: token(32) })).ok).toBe(false);
    if ([a.decision, a.apply].includes(proof)) expect((await proof.check({ expectedChallenge: undefined })).ok).toBe(false);
  }
});

test('exact issuance, exclusive expiries, inclusive deadlines and strict maximum lifetimes', async () => {
  for (const { body, check, sign } of all) {
    const field = 'deadline' in body ? 'deadline' : 'expiresAt';
    const end = body[field];
    for (const invalid of [issuedAt - 1, end + 1, now + 0.5, undefined, NaN]) expect((await check({ now: invalid })).ok).toBe(false);
    expect((await check({ now: issuedAt })).ok).toBe(true);
    expect((await check({ now: end - 1 })).ok).toBe(true);
    expect((await check({ now: end })).ok).toBe(field === 'deadline');
    for (const invalid of [issuedAt - 1, issuedAt, end + 1, Number.MAX_SAFE_INTEGER + 1, end + 0.1]) {
      await mustThrow(() => sign({ ...body, [field]: invalid }));
    }
  }
});

test('closed schemas reject wrong types, missing or hidden fields, getters, invalid encodings and duplicate JSON', async () => {
  for (const { body, check, sign } of all) {
    for (const key of Object.keys(body)) {
      const incomplete = { ...body };
      delete incomplete[key];
      await mustThrow(() => sign(incomplete));
      await mustThrow(() => sign({ ...body, [key]: null }));
    }
    let called = false;
    const getter = Object.defineProperty({ ...body }, 'site', { enumerable: true, get() { called = true; return chief.site; } });
    const json = wire.canonicalJson(body);
    for (const invalid of [{ ...body, extra: false }, { ...body, head: ringView.head }, { ...body, head: 'F'.repeat(64) },
      { ...body, [Symbol('extra')]: 1 }, Object.defineProperty({ ...body }, 'extra', { value: 1 }), getter,
      `{"s\\u0069te":"cyberbase",${json.slice(1)}`, ` ${json}`, Uint8Array.of(0xff)]) {
      await mustThrow(() => sign(invalid));
      expect((await check({ body: invalid })).ok).toBe(false);
    }
    expect(called).toBe(false);
  }
  for (const patch of [{ scope: 'console-read' }, { providerId: '' }, { providerId: 'a'.repeat(65) }, { providerId: 'a/b' },
    { principal: token(1) + '=' }, { principal: 'A'.repeat(42) + 'B' }, { challenge: digest(1) }, { credentialIdHash: token(1) },
    { rpId: 'chief.test' }, { cosePublicKeyHash: 'a' }, { keyId: 'b' }]) {
    await mustThrow(() => a.certificate.sign({ ...a.certificate.body, ...patch }));
  }
  for (const proof of [a.decision, a.apply]) {
    for (const patch of [{ queueId: '../../x' }, { action: 'publish' }, { challenge: 'x' }, { proposalDigest: '' }, { evidenceDigest: '1' }]) {
      await mustThrow(() => proof.sign({ ...proof.body, ...patch }));
    }
  }
  await mustThrow(() => a.apply.sign({ ...a.apply.body, action: 'approve' }));
  await mustThrow(() => a.decision.sign({ ...a.decision.body, action: 'apply' }));
  await mustThrow(() => a.revoke.sign({ ...a.revoke.body, nonce: token(1) + '=' }));
});

test('dispatcher authenticates only the expected action, exact canonical body and independent site auth key', async () => {
  const { sign, check, body } = a.request;
  const submission = { requestId: token(42), handle: token(43), operations: [{ start: 0, end: 2, text: 'café' }] };
  for (const [action, expectedBody] of [['submit', submission], ['status', { receipt: token(44) }]]) {
    const bodyDigest = await wire.siteEditRequestBodyDigest(expectedBody);
    expect(bodyDigest).toBe(wire.sha256Hex(wire.canonicalJson(expectedBody)));
    const value = { ...body, action, bodyDigest };
    const signature = await sign(value);
    expect((await check({ body: value, signature, expectedAction: action, expectedBody })).ok).toBe(true);
    expect((await check({ body: value, signature, expectedAction: action, expectedBody: { ...expectedBody, extra: 1 } })).ok).toBe(false);
  }
  for (const patch of [{ expectedAction: 'submit' }, { expectedAction: undefined }, { expectedBody: { pagePath: '/else' } },
    { expectedBody: undefined }, { siteAuthPublicKey: otherAuth.hex }, { siteAuthPublicKey: digest(0) }, { siteAuthPublicKey: owner.hex }]) {
    expect((await check(patch)).ok).toBe(false);
  }
  for (const action of ['saveOwnerDirect', 'applyProposal', 'publish', 'approve', 'admin', 'deploy']) await mustThrow(() => sign({ ...body, action }));
  for (const invalid of ['{"ops":[{"a":1,"\\u0061":2}]}', { operations: Array(2) }, { text: '\uD800' }, { start: 0.5 }]) {
    await mustThrow(() => wire.siteEditRequestBodyDigest(invalid));
  }
});

test('revision, evidence, approval and request bindings cannot change after signing or during verification', async () => {
  for (const { check, body } of all) {
    for (const key of ['head', 'credentialIdHash', 'cosePublicKeyHash', 'proposalDigest', 'evidenceDigest', 'decisionDigest', 'certificateDigest']) {
      if (key in body) expect((await check({ body: { ...body, [key]: digest(99) } })).ok).toBe(false);
    }
    const mutable = { ...body };
    const pending = check({ body: mutable });
    mutable.site = base.site;
    const verified = await pending;
    expect(verified.ok).toBe(true);
    expect(verified.body.site).toBe(chief.site);
  }
  expect((await a.decision.check({ body: { ...a.decision.body, action: 'reject' } })).ok).toBe(false);
  expect((await a.apply.check({ body: { ...a.apply.body, queueId: 'Q-00000000-0000-4000-8000-000000000002' } })).ok).toBe(false);
  expect((await a.request.check({ body: { ...a.request.body, principal: token(66) } })).ok).toBe(false);
});
