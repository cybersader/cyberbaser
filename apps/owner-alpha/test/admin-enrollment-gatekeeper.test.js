import { afterEach, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SignJWT } from 'jose';
import { canonicalJson, ed25519FromSeed, sha256, sha256Hex, verifyStatement } from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../packages/signed-intent/src/ring.js';
import * as wire from '../../../packages/signed-intent/src/admin-enrollment.js';
import { ENROLLMENT_FILES, loadBootstrapPolicy, validateBootstrapPolicy } from '../src/publisher/admin-enrollment.js';
import { createAuthSocket } from '../src/publisher/auth-socket.js';
import { createOwnerRing, RING_FILES } from '../src/publisher/owner-ring.js';
import { createOwnerKeys, issueEnrollmentCode, resetOwners } from '../src/publisher/owner-keys.js';
import { ownerRequest, startOwnerControl } from '../src/publisher/owner-control.js';
import { importOwnerRingCli } from '../bin/owner-alpha-publisher.js';
import { expectRejected } from './async-assert.js';

const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });
const token = (n) => Buffer.alloc(32, n).toString('base64url');
const start = 1_800_000_000_000;
const nodeId = 'a'.repeat(64);
const clientEndpointId = 'b'.repeat(64);
const origin = 'https://auth.example.test';
const digest = (obj) => sha256Hex(canonicalJson(obj));
const b64 = (value) => Buffer.from(value).toString('base64url');
async function key(n) {
  const { privateKey, publicKey } = ed25519FromSeed(Buffer.alloc(32, n));
  const cryptoKey = await crypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']);
  const record = { type: 'ed25519', publicKey: b64(publicKey) };
  return { privateKey, cryptoKey, record, keyId: await ringKeyId(record), hex: publicKey.toString('hex'), base64: publicKey.toString('base64') };
}
const [device, kit, pair, host, other] = await Promise.all([1, 2, 3, 4, 5].map(key));
async function entry(signer, kind, body, parent = null) {
  const prev = parent && await ringEntryHash(parent);
  const unsigned = { v: 1, ringId: parent?.ringId ?? prev, seq: parent ? parent.seq + 1 : 0, prev, kind, body, signer: signer.keyId };
  return { ...unsigned, signature: b64(sign(null, ringEntryBytes(unsigned), signer.privateKey)) };
}
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [ec, rsa].map(({ publicKey }, i) => ({ ...publicKey.export({ format: 'jwk' }), kid: i ? 'rsa' : 'ec' })) };
const oidc = { kind: 'oidc', id: 'oidc-bootstrap', iss: 'https://issuer.example.test', sub: 'subject-23', clientId: 'admin',
  authorization_endpoint: 'https://issuer.example.test/authorize', token_endpoint: 'https://issuer.example.test/token',
  redirectUri: `${origin}/callback`, algorithms: ['ES256', 'RS256'], jwks, amr: ['pwd', 'otp'], acr: 'strong' };
const passkey = { kind: 'passkey', id: 'better-auth-passkey', hostPublicKey: host.hex, rpId: 'auth.example.test' };
const anchor = (policy) => JSON.stringify({ mode: 'authenticated', policyDigest: digest(policy), policy });
async function fixture({ provider = oidc, arm = true, afterWrite, fetchKeys } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-enroll-'));
  const directory = path.join(root, 'owners');
  const checkpointDirectory = path.join(root, 'checkpoint');
  clean.push(async () => {
    for (const dir of [directory, checkpointDirectory]) {
      for (const file of await readdir(dir)) await unlink(path.join(dir, file));
      await rmdir(dir);
    }
    await rmdir(root);
  });
  const clock = { at: start };
  const options = { directory, checkpointDirectory, now: () => clock.at };
  const helper = await createOwnerRing(options);
  const publisher = helper.publisher;
  const policy = { publisher, installationId: token(20), epoch: token(21), site: 'site-1', serverName: 'Server', nodeId, origin,
    opensAt: start, closesAt: start + 60_000, provider };
  const enrollment = { source: () => anchor(policy), afterWrite, fetchKeys };
  const restart = () => createOwnerRing({ ...options, enrollment });
  const ring = await restart();
  const gate = ring.enrollment;
  if (arm) await gate.arm();
  const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey,
    policy: { ...DEFAULT_RING_POLICY, sites: [publisher] } });
  const tuple = { genesis, candidatePairingPublicKey: pair.base64, deviceLabel: 'Tablet', nodeId, clientEndpointId };
  const file = (name) => path.join(checkpointDirectory, ENROLLMENT_FILES[name] ?? name);
  const read = async (name) => JSON.parse(await readFile(file(name), 'utf8'));
  const disk = async () => {
    let text = '';
    for (const dir of [directory, checkpointDirectory]) for (const name of await readdir(dir)) text += await readFile(path.join(dir, name), 'utf8');
    return text;
  };
  async function prepare(input = tuple) {
    const { body: { T, C } } = await gate.begin(input);
    const proofs = await wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
    const { body: { ref } } = await gate.submit(proofs);
    return { B: proofs.B, ref };
  }
  return { root, options, file, read, disk, clock, policy, enrollment, helper, restart, ring, gate, tuple, prepare };
}
async function jwt(nonce, patch = {}, header = {}, issuer = ec) {
  const now = start / 1000;
  return new SignJWT({ iss: oidc.iss, sub: oidc.sub, aud: oidc.clientId, azp: oidc.clientId, iat: now, exp: now + 300,
    auth_time: now, nonce, amr: oidc.amr, acr: oidc.acr, ...patch })
    .setProtectedHeader({ alg: 'ES256', kid: 'ec', ...header }).sign(issuer.privateKey);
}
async function evidence(f, request) {
  const { flow, nonce } = await f.gate.startFlow(request ?? await f.prepare());
  return { flow, idToken: await jwt(nonce) };
}

test('policy is closed, operator-pinned, single-mode and requires verifiable identity and MFA', async () => {
  const { policy } = await fixture({ arm: false });
  expect(validateBootstrapPolicy(policy)).toEqual(policy);
  for (const provider of [{}, { ...oidc, sub: '', email: 'name@example.test' }, { ...oidc, algorithms: ['none'] },
    { ...oidc, algorithms: ['HS256'] }, { ...oidc, amr: [] }, { ...oidc, redirectUri: 'https://other.example.test/callback' },
    { ...oidc, jwks: { keys: [jwks.keys[0], jwks.keys[0]] } }, { ...oidc, jwks_uri: 'https://issuer.example.test/keys' },
    { ...oidc, jwks: null }, { ...passkey, rpId: 'example.test' }, { ...passkey, hostPublicKey: nodeId.slice(2) }]) {
    expect(() => validateBootstrapPolicy({ ...policy, provider })).toThrow();
  }
  for (const patch of [{ site: 'site-2' }, { origin: 'http://auth.example.test' }, { closesAt: start }, { epoch: 'bad' }]) {
    expect(() => validateBootstrapPolicy({ ...policy, ...patch })).toThrow();
  }
  for (const source of [null, () => '{}', () => anchor(policy).replace(digest(policy), nodeId),
    () => anchor(policy).replace('"mode":', '"mode":"legacy","mode":')]) await expectRejected(loadBootstrapPolicy(source, policy.publisher));
});

test('activation retires outstanding claims and blocks stale helper, code, reset and direct pin paths', async () => {
  const f = await fixture({ arm: false });
  const legacy = await createOwnerKeys(f.options);
  await issueEnrollmentCode(f.options);
  await f.helper.openClaim();
  await f.gate.arm();
  await expectRejected(f.read('first-device-claim.json'), { code: 'ENOENT' });
  const pin = await ringEntryHash(f.tuple.genesis);
  for (const run of [() => f.gate.arm(), () => f.ring.openClaim(), () => f.helper.openClaim(), () => f.ring.claimRing([f.tuple.genesis], pin),
    () => f.ring.importHistory([f.tuple.genesis], { pin }), () => f.helper.importHistory([f.tuple.genesis], { pin }),
    () => f.ring.enroll({}), () => legacy.ensureEnrollment(), () => issueEnrollmentCode(f.options), () => resetOwners(f.options),
    () => importOwnerRingCli({ ...f.options, enrollment: f.enrollment, pin, input: [JSON.stringify([f.tuple.genesis])] }),
    () => createOwnerRing(f.options)]) await expectRejected(run());
  expect((await f.ring.status()).ringState).toBe('uninitialized');
});

test('an interrupted activation cannot fall back to the helper or mint a second activation', async () => {
  const f = await fixture();
  await unlink(f.file('journal'));
  await expectRejected(f.restart());
  await expectRejected(f.helper.openClaim());
  await expectRejected(f.gate.arm());
});

test('persisted clock refuses rollback, corruption, disappearance and a substituted policy', async () => {
  const f = await fixture();
  f.clock.at += 1000;
  await f.gate.begin(f.tuple);
  f.clock.at--;
  await expectRejected(f.restart());
  f.clock.at++;
  f.policy.serverName = 'Swapped';
  await expectRejected(f.restart());
  f.policy.serverName = 'Server';
  await writeFile(f.file('clock'), '{}');
  await expectRejected(f.restart());
  await unlink(f.file('clock'));
  await expectRejected(f.restart());
});

test('same genesis cannot squat on another context; dual proofs, bounded starts and expiry', async () => {
  const f = await fixture({ arm: false });
  f.policy.opensAt += 1;
  f.policy.closesAt += 400_000;
  await f.gate.arm();
  await expectRejected(f.gate.begin(f.tuple));
  f.clock.at++;
  const stolen = await f.gate.begin({ ...f.tuple, clientEndpointId: 'd'.repeat(64) });
  const challenge = await f.gate.begin(f.tuple);
  expect(verifyStatement(challenge.body, challenge.signature, f.ring.publisher)).toBe(true);
  expect(challenge).toEqual(await f.gate.begin(f.tuple));
  expect(stolen.body.T.nonce).not.toBe(challenge.body.T.nonce);
  const { T, C } = challenge.body;
  const proofs = await wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
  for (const key of ['pairingSignature', 'ringSignature']) await expectRejected(f.gate.submit({ ...proofs, [key]: token(8) }));
  const { body: { ref } } = await f.gate.submit(proofs);
  await expectRejected(f.gate.review({ ref, B: nodeId }));
  await f.gate.begin({ ...f.tuple, deviceLabel: 'Tablet two' });
  await expectRejected(f.gate.begin({ ...f.tuple, deviceLabel: 'Tablet three' }));
  for (let i = 0; i < 13; i++) await f.gate.begin({ ...f.tuple, clientEndpointId: i.toString(16).padStart(64, '0') });
  await expectRejected(f.gate.begin({ ...f.tuple, clientEndpointId: 'e'.repeat(64) }));
  expect((await f.read('pending')).data.candidates.length).toBe(16);
  f.clock.at = T.expiresAt;
  await expectRejected(f.gate.review({ ref, B: proofs.B }));
  expect((await f.read('pending')).data.candidates).toHaveLength(0);
  await f.gate.begin(f.tuple);
  f.clock.at = f.policy.closesAt;
  await expectRejected(f.gate.begin(f.tuple));
});

test('the global rolling budget survives process replacement and does not extend a challenge', async () => {
  const f = await fixture({ arm: false });
  f.policy.closesAt += 60_000;
  await f.gate.arm();
  const first = await f.gate.begin(f.tuple);
  for (let i = 1; i < 30; i++) await f.gate.begin(f.tuple);
  const restarted = await f.restart();
  await expectRejected(restarted.enrollment.begin(f.tuple));
  f.clock.at += 60_000;
  expect(await restarted.enrollment.begin(f.tuple)).toEqual(first);
});

for (const [alg, kid, signer] of [['RS256', 'rsa', rsa], ['ES256', 'ec', ec]]) {
  test(`${alg}: only the pinned subject and proof can finish after the begin window; no raw token retained`, async () => {
    const f = await fixture();
    const request = await f.prepare();
    const { flow, nonce } = await f.gate.startFlow(request);
    const idToken = await jwt(nonce, { aud: [oidc.clientId] }, { alg, kid }, signer);
    f.clock.at = f.policy.closesAt;
    expect(await f.gate.submitEvidence({ flow, idToken })).toEqual({ pinned: true, B: request.B });
    expect((await f.ring.status()).head.ringId).toBe(await ringEntryHash(f.tuple.genesis));
    expect((await f.read('journal')).data.phase).toBe('pinned');
    expect((await f.read('pending')).data.candidates).toHaveLength(0);
    await expectRejected(f.gate.submitEvidence({ flow, idToken }));
    await expectRejected(f.gate.startFlow(request));
    const disk = await f.disk();
    for (const value of [idToken, oidc.sub, nonce, flow]) expect(disk).not.toContain(value);
  });
}

test('NumericDate seconds cannot round down the start of a newer flow', async () => {
  const f = await fixture();
  const request = await f.prepare();
  f.clock.at++;
  const proof = await evidence(f, request);
  f.clock.at += 1000;
  await expectRejected(f.gate.submitEvidence(proof));
});

test('dishonest relay: refuse bad signature, unknown kid, none, substitutions, missing MFA and stale times; burn flows', async () => {
  const f = await fixture();
  const request = await f.prepare();
  for (const attack of [async (nonce) => {
    const parts = (await jwt(nonce)).split('.');
    const signature = Buffer.from(parts[2], 'base64url'); signature[0] ^= 1;
    return `${parts[0]}.${parts[1]}.${b64(signature)}`;
  }, (n) => jwt(n, {}, { kid: 'other' }), async (n) => `${b64('{"alg":"none","kid":"ec"}')}.${(await jwt(n)).split('.')[1]}.`,
  (n) => jwt(n, {}, { jku: 'https://other.example.test' }), ...[{ iss: 'wrong' }, { sub: 'wrong' }, { aud: 'other' },
    { aud: ['admin', 'other'] }, { azp: 'wrong' }, { auth_time: start / 1000 - 301 }, { auth_time: start / 1000 + 1 },
    { exp: start / 1000 }, { nbf: start / 1000 + 1 }, { nonce: token(6) }, { amr: undefined }, { amr: ['pwd'] }, { acr: 'weak' }]
    .map((patch) => (n) => jwt(n, patch))]) {
    const { flow, nonce } = await f.gate.startFlow(request);
    const idToken = await attack(nonce);
    const error = await expectRejected(f.gate.submitEvidence({ flow, idToken }));
    expect(error.message).not.toContain(idToken);
    await expectRejected(f.gate.submitEvidence({ flow, idToken: await jwt(nonce) }));
    expect(await f.disk()).not.toContain(idToken);
  }
  const old = await evidence(f, request);
  await expectRejected((await f.restart()).enrollment.submitEvidence(old));
  expect((await f.ring.status()).ringState).toBe('uninitialized');
});

for (const crash of ['decided', 'checkpoint']) {
  test(`crash after ${crash}: finish only decided genesis after expiry, never reopen or replace a later head`, async () => {
    const f = await fixture({ afterWrite(step) { if (step === crash) throw new Error('power cut'); } });
    const proof = await evidence(f);
    await expectRejected(f.gate.submitEvidence(proof));
    expect((await f.read('journal')).data.phase).toBe('decided');
    await expectRejected(readFile(path.join(f.options.directory, RING_FILES.history)), { code: 'ENOENT' });
    if (crash === 'decided') await expectRejected(f.read(RING_FILES.checkpoint), { code: 'ENOENT' });
    else expect((await f.read(RING_FILES.checkpoint)).head.seq).toBe(0);
    f.clock.at += 7 * 86400_000;
    const restarted = await f.restart();
    expect((await restarted.status()).head.hash).toBe(await ringEntryHash(f.tuple.genesis));
    await expectRejected(restarted.enrollment.arm());
    await expectRejected(restarted.enrollment.begin(f.tuple));
    await restarted.ringUpdate(await entry(device, 'add-device', { device: other.record }, f.tuple.genesis));
    expect((await (await f.restart()).status()).head.seq).toBe(1);
    await unlink(f.file(RING_FILES.checkpoint));
    await expectRejected(f.restart());
  });
}

test('a conflicting checkpoint or corrupted decision cannot be repaired by pinning a replacement', async () => {
  const f = await fixture({ afterWrite(step) { if (step === 'checkpoint') throw new Error('power cut'); } });
  await expectRejected(f.gate.submitEvidence(await evidence(f)));
  const checkpoint = await f.read(RING_FILES.checkpoint);
  checkpoint.head.hash = nodeId;
  await writeFile(f.file(RING_FILES.checkpoint), JSON.stringify(checkpoint));
  await expectRejected(f.restart());
  await unlink(f.file(RING_FILES.checkpoint));
  const journal = await f.read('journal');
  journal.data.decision.nonce = token(3);
  await writeFile(f.file('journal'), JSON.stringify(journal));
  await expectRejected(f.restart());
});

// A synthetic authenticator: real ES256 COSE key, authenticator data, CBOR
// attestation and DER assertion. Neither publisher verifier is stubbed.
async function ceremony(f, request, patch = {}) {
  const { flow } = await f.gate.startFlow(request);
  const { G, review } = await f.gate.grant({ flow });
  expect(verifyStatement(review.body, review.signature, f.ring.publisher)).toBe(true);
  const signature = await wire.signRegistrationGrant(host.cryptoKey, G);
  await f.gate.approve({ G, signature });
  const registration = await f.gate.registrationOptions({ flow });
  const id = token(88);
  const assertion = await f.gate.assertionOptions({ flow, credentialId: id });
  expect(registration.publicKey.authenticatorSelection.userVerification).toBe('required');
  expect(assertion.publicKey.userVerification).toBe('required');
  await import('reflect-metadata');
  const { isoCBOR } = await import('@simplewebauthn/server/helpers');
  const { x, y } = ec.publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const authData = (flags, count) => Buffer.concat([sha256(patch.rpId ?? G.rpId), Buffer.from([flags, 0, 0, 0, count])]);
  const attested = Buffer.concat([authData(patch.registerFlags ?? 0x45, 1), Buffer.alloc(16), Buffer.from([0, 32]),
    Buffer.from(id, 'base64url'), cose]);
  const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', attested]]));
  const client = (type, challenge) => JSON.stringify({ type, challenge, origin: patch.origin ?? origin, crossOrigin: patch.crossOrigin ?? false });
  const clientAssertion = client('webauthn.get', patch.challenge ?? assertion.publicKey.challenge);
  const data = authData(patch.flags ?? 5, patch.count ?? 2);
  const signed = sign('sha256', Buffer.concat([data, sha256(clientAssertion)]), ec.privateKey);
  const credential = { id, rawId: id, type: 'public-key', clientExtensionResults: {} };
  return { flow, G, signature,
    registration: { ...credential, response: { attestationObject: b64(attestation),
      clientDataJSON: b64(client('webauthn.create', registration.publicKey.challenge)) } },
    authentication: { ...credential, response: { clientDataJSON: b64(clientAssertion), authenticatorData: b64(data),
      signature: b64(signed), userHandle: G.userHandle } } };
}

test('passkey: host approval is flow-specific, registration and assertion require actual UP, UV, RP, origin and counters', async () => {
  const f = await fixture({ provider: passkey });
  const request = await f.prepare();
  const { flow, G } = await f.gate.startFlow(request);
  await expectRejected(f.gate.registrationOptions({ flow }));
  await expectRejected(f.gate.approve({ G, signature: await wire.signRegistrationGrant(other.cryptoKey, G) }));
  const forged = { ...G, B: nodeId };
  await expectRejected(f.gate.approve({ G: forged, signature: await wire.signRegistrationGrant(host.cryptoKey, forged) }));
  for (const patch of [{ flags: 1 }, { flags: 4 }, { registerFlags: 0x41 }, { registerFlags: 0x44 }, { count: 1 },
    { rpId: 'example.test' }, { origin: 'https://fake.example.test' }, { crossOrigin: true }, { challenge: token(5) }]) {
    await expectRejected(f.gate.submitEvidence(await ceremony(f, request, patch)));
  }
  for (const mutate of [(p) => { delete p.authentication; }, (p) => { delete p.signature; },
    async (p) => { p.signature = await wire.signRegistrationGrant(other.cryptoKey, p.G); },
    (p) => { p.G.B = nodeId; }, (p) => { p.authentication.response.userHandle = token(90); },
    (p) => { p.authentication.response.signature = token(3); }, (p) => { p.authentication.id = token(8); }]) {
    const proof = structuredClone(await ceremony(f, request));
    await mutate(proof);
    await expectRejected(f.gate.submitEvidence(proof));
  }
  const proof = await ceremony(f, request);
  await expectRejected((await f.restart()).enrollment.submitEvidence(proof));
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  const good = await ceremony(f, request);
  expect(await f.gate.submitEvidence(good)).toEqual({ pinned: true, B: request.B });
  const disk = await f.disk();
  for (const value of [good.authentication.response.signature, good.registration.response.attestationObject, good.signature]) {
    expect(disk).not.toContain(value);
  }
}, 15_000);

test('weeks after pinning, pairing needs both signatures, actual endpoints, one live nonce and the current active signer', async () => {
  const f = await fixture();
  await f.gate.submitEvidence(await evidence(f));
  f.clock.at += 21 * 86400_000;
  const connection = { nodeId, clientEndpointId, challenge: token(17) };
  async function request(signer = device) {
    const { body, signature } = await f.gate.pairChallenge(connection);
    expect(verifyStatement(body, signature, f.ring.publisher)).toBe(true);
    const { head, nonce, installationId, publisher, issuedAt, expiresAt } = body;
    const P = { head, nonce, installationId, publisher, issuedAt, expiresAt, site: 'site-1', ...connection,
      keyId: signer.keyId, pairingPublicKey: pair.base64, deviceLabel: 'Phone', kind: 'owner-device', grants: wire.SITE1_OWNER_GRANTS };
    return { ...connection, P, signature: await wire.signSite1PairRequest(signer.cryptoKey, P),
      possession: await wire.signSite1PairPossession(pair.cryptoKey, P) };
  }
  const valid = await request();
  for (const patch of [{ nodeId: clientEndpointId }, { clientEndpointId: nodeId }, { challenge: token(42) }, { possession: token(9) }]) {
    await expectRejected(f.gate.pair({ ...valid, ...patch }));
  }
  const receipt = await f.gate.pair(valid);
  expect((await wire.verifySite1PairReceipt({ ...valid, receipt, head: valid.P.head, installationId: f.policy.installationId,
    publisher: f.ring.publisher, now: f.clock.at })).ok).toBe(true);
  await expectRejected((await f.restart()).enrollment.pair(valid));
  const stale = await request();
  const added = await entry(device, 'add-device', { device: other.record }, f.tuple.genesis);
  await f.ring.ringUpdate(added);
  await expectRejected(f.gate.pair(stale));
  await f.ring.ringUpdate(await entry(other, 'remove-device', { keyId: device.keyId }, added));
  await expectRejected(f.gate.pair(await request()));
  expect((await f.gate.pair(await request(other))).body.kind).toBe('site1-pairing');
  const expired = await request(other);
  f.clock.at = expired.P.expiresAt;
  await expectRejected(f.gate.pair(expired));
});

test('only the pinned JWKS URL is fetched, outside the lock; a competing decision wins exactly once', async () => {
  const { jwks: keys, ...rest } = oidc;
  const provider = { ...rest, allowRotation: true, jwks_uri: 'https://issuer.example.test/keys' };
  let release, started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const f = await fixture({ provider, fetchKeys: async (url, options) => {
    expect(url).toBe(provider.jwks_uri);
    expect(options.redirect).toBe('error');
    started();
    await blocked;
    return Response.json(keys);
  } });
  const first = await evidence(f);
  const second = await f.prepare({ ...f.tuple, clientEndpointId: 'e'.repeat(64) });
  const slow = expectRejected(f.gate.submitEvidence(first));
  await waiting;
  const competing = await createOwnerRing({ ...f.options, enrollment: { ...f.enrollment, fetchKeys: () => Response.json(keys) } });
  try {
    const { nonce, flow } = await competing.enrollment.startFlow(second);
    expect(await competing.enrollment.submitEvidence({ flow, idToken: await jwt(nonce) })).toEqual({ pinned: true, B: second.B });
  } finally { release(); }
  await slow;
  expect((await f.read('journal')).data.decision.B).toBe(second.B);
});

async function socketClient(f, peerUid) {
  const address = path.join(f.root, 'auth.sock');
  const server = net.createServer(createAuthSocket({ ring: f.ring, authUid: 65531, peerUid }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(address, resolve); });
  clean.push(async () => {
    await new Promise((resolve) => server.close(resolve));
    await unlink(address).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  });
  return (op, request = {}) => new Promise((resolve) => {
    const socket = net.createConnection(address);
    let text = '';
    socket.on('error', () => resolve(null));
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => socket.destroy());
    socket.on('close', () => resolve(text ? JSON.parse(text) : null));
    socket.on('connect', () => socket.write(`${canonicalJson({ v: 1, op, request })}\n`));
  });
}

test('dedicated auth socket checks credentials before frames, and separates review, proof, host management and ring reads', async () => {
  const f = await fixture();
  let uid = 65532;
  const auth = await socketClient(f, () => uid);
  const socketPath = path.join(f.root, 'publisher');
  const control = await startOwnerControl({ socketPath, ownerKeys: f.ring });
  clean.push(() => control.close());
  const node = (op, record) => ownerRequest({ socketPath, op, record });
  const { body: { T, C } } = await node('enrollment-begin', f.tuple);
  const proofs = await wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
  const { body: { ref } } = await node('enrollment-submit', proofs);
  const request = { ref, B: proofs.B };
  const poll = { op: 'status', B: proofs.B, nodeId, clientEndpointId, challenge: token(6) };
  const signature = b64(sign(null, wire.enrollmentFrame('cyberbaser.admin-enrollment.poll.v1', poll), pair.privateKey));
  const status = await node('enrollment-status', { ...poll, signature });
  expect(verifyStatement(status.body, status.signature, f.ring.publisher)).toBe(true);
  expect(status.body.pinned).toBe(false);
  await expectRejected(node('enrollment-status', { ...poll, signature, challenge: token(7) }));
  expect(await auth('review', request)).toBeNull();
  uid = 65531;
  expect((await auth('review', request)).result.body.ref).toBe(ref);
  const view = { challenge: token(2), nonce: null };
  expect((await auth('ringView', view)).ok).toBe(false);
  for (const op of ['openClaim', 'claimRing', 'ring-import', 'site1-pair', 'arm', 'grant', 'approve', 'ringUpdate', 'signStatement', 'constructor']) {
    expect(await auth(op)).toEqual({ ok: false, code: 'refused' });
  }
  const { flow, nonce } = (await auth('startFlow', request)).result;
  const proof = { flow, idToken: await jwt(nonce) };
  await expectRejected(node('submitEvidence', proof));
  expect((await auth('submitEvidence', proof)).result.pinned).toBe(true);
  expect((await auth('startFlow', request)).ok).toBe(false);
  const { head } = (await auth('ringView', view)).result.body;
  expect((await auth('ringPage', { head: head.hash, offset: 0 })).result.entries).toEqual([f.tuple.genesis]);
});
