import { expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import * as wire from '../src/admin-enrollment.js';
import { adminIntentBytes, admitAdminIntent, signAdminIntent } from '../src/admin-intent.js';
import { canonicalJson, ed25519FromSeed, sha256Hex, signStatement } from '../src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId, verifyRing } from '../src/ring.js';
import { verifyPublisherStatement } from '../src/webcrypto.js';

// Synthetic fixtures. Golden hashes and signatures independently calculated
// with sorted JSON, explicit literal domain lines and Node/OpenSSL.
const bytes = (n, length = 32) => Buffer.alloc(length, n);
const token = (n, length) => bytes(n, length).toString('base64url');
async function key(n) {
  const { privateKey, publicKey } = ed25519FromSeed(bytes(n));
  const cryptoKey = await crypto.subtle.importKey('pkcs8', privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']);
  const record = { type: 'ed25519', publicKey: publicKey.toString('base64url') };
  return { privateKey, cryptoKey, record, keyId: await ringKeyId(record), hex: publicKey.toString('hex'), base64: publicKey.toString('base64') };
}
const [device, kit, pair, publisherKey, host, auth, second] = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(key));
const publisher = publisherKey.hex;
const installationId = token(10);
const nodeId = 'a'.repeat(64);
const clientEndpointId = 'b'.repeat(64);
const policyDigest = 'c'.repeat(64);
const deviceLabel = 'Tablet 🔐';
const issuedAt = 1_800_000_000_000;
const now = issuedAt + 1;
const pins = { installationId, publisher, nodeId, clientEndpointId, policyDigest, kind: 'oidc', now };
const policy = { ...DEFAULT_RING_POLICY, sites: [publisher] };
const signRaw = (key, bytes) => sign(null, bytes, key.privateKey).toString('base64url');
async function entry(signer, kind, body, parent = null) {
  const prev = parent && await ringEntryHash(parent);
  const unsigned = { v: 1, ringId: parent?.ringId ?? prev, seq: parent ? parent.seq + 1 : 0, prev, kind, body, signer: signer.keyId };
  return { ...unsigned, signature: signRaw(signer, ringEntryBytes(unsigned)) };
}
const root = (policy) => entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey, policy });
const genesis = await root(policy);
const { state: ring } = await verifyRing([genesis], { anchor: null, now });
const T = { installationId, publisher, site: 'site-1', candidateDeviceId: device.keyId, candidatePairingPublicKey: pair.base64,
  genesisDigest: sha256Hex(canonicalJson(genesis)), genesisFingerprint: ring.head.ringId, purpose: 'pin-site-1-admin', nonce: token(11),
  issuedAt, expiresAt: issuedAt + 300_000 };
const C = { digest: await wire.enrollmentDigest(T), policyDigest, nodeId, clientEndpointId, deviceLabel };
const { D, B } = await wire.enrollmentBinding(T, C);
const proofs = await wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
const verifyProofs = (patch) => wire.verifyEnrollmentProofs({ T, C, genesis, proofs, ...pins, ...patch });
const flow = token(12);
const ref = token(1, 16);
const challenge = { v: 1, kind: 'admin-enrollment-challenge', publisher, T, C };
const review = { ...challenge, kind: 'admin-enrollment-review', ref };
const passkeyT = { ...T, expiresAt: issuedAt + 900_000 };
const passkeyC = { ...C, digest: await wire.enrollmentDigest(passkeyT) };
const passkey = await wire.enrollmentBinding(passkeyT, passkeyC);
const origin = 'https://auth.example.test:9443';
const rpId = 'auth.example.test';
const G = { policyDigest, D: passkey.D, B: passkey.B, flow, salt: token(13), userHandle: token(14), origin, rpId, expiresAt: passkeyT.expiresAt };
const grantHash = await wire.grantHash(G);
const creation = { grantHash, D: G.D, B: G.B, flow };
const assertion = { ...creation, credentialId: token(15), challenge: token(16) };
const P = { installationId, publisher, site: 'site-1', head: ring.head, keyId: device.keyId, pairingPublicKey: pair.base64,
  nodeId, clientEndpointId, deviceLabel, kind: 'owner-device', grants: wire.SITE1_OWNER_GRANTS, challenge: token(17), nonce: token(18),
  issuedAt, expiresAt: issuedAt + 60_000 };
const signature = await wire.signSite1PairRequest(device.cryptoKey, P);
const possession = await wire.signSite1PairPossession(pair.cryptoKey, P);
const connection = { installationId, publisher, nodeId, clientEndpointId, challenge: P.challenge, now };
const once = () => { const spent = new Set(); return (nonce) => spent.has(nonce) ? false : (spent.add(nonce), true); };
const admitPair = (patch) => wire.admitSite1PairRequest({ ...connection, P, signature, possession, ring, consume: once(), ...patch });
const certificate = { installationId, publisher, head: ring.head, keyId: device.keyId, principal: token(19),
  credentialIdHash: sha256Hex(bytes(15)), cosePublicKeyHash: sha256Hex(bytes(20)), rpId, origin, scope: 'console-read',
  authEpoch: token(21), challenge: token(22), expiresAt: issuedAt + 600_000 };
const certificateSignature = await wire.signConsoleCertificate(device.cryptoKey, certificate);
const certPins = { certificate, installationId, publisher, ring, authEpoch: certificate.authEpoch, origin, rpId, now };
const request = { kind: 'console-read', subject: 'site-1', read: 'redacted-status', installationId, publisher, head: ring.head,
  certificateDigest: await wire.consoleCertificateDigest(certificate), nonce: token(23), issuedAt, expiresAt: issuedAt + 30_000 };
const readSignature = await wire.signConsoleRead(auth.cryptoKey, request);
const read = (patch) => wire.admitConsoleRead({ ...certPins, certificateSignature, request, signature: readSignature,
  authPublicKey: auth.hex, consume: once(), ...patch });
async function fails(run) {
  let refused = false;
  try { await run(); } catch { refused = true; }
  expect(refused).toBe(true);
}
const tamper = (sig) => { const raw = Buffer.from(sig, 'base64url'); raw[45] ^= 1; return raw.toString('base64url'); };

test('golden transaction, context, grouped binding, dual possession and OIDC nonce', async () => {
  expect(T.genesisFingerprint).toBe('3009ba9b2c9b261bbc74beca4c29dd1a66710995ceb244005d90888913135979');
  expect(T.genesisDigest).toBe('0be154cf328fe21821eddad1771fd2168953bcbb70c5c6570b4276cb98d7ad00');
  expect(D).toBe('bed7b30aa2006bdbe5715bad5fa74d60dbf10f04925fe6870bf530c234586b3a');
  expect(B).toBe('8e7da55b9ce027b465af0d953fa079d841787242926810aabf24b65623e99877');
  expect((await wire.enrollmentBinding(T, C)).display).toBe('8e7d a55b 9ce0 27b4');
  expect(proofs.ringSignature).toBe('ur-v4Y6ds8ZKvxUYsoAJ4hnTPdVCeAy2uzyH6k74aaW8hUkTQtKFp75QPVwdTN8L1604LVwEGmMiXb1IykdrCA');
  expect(proofs.pairingSignature).toBe('ncrV73G-RjkXQXBCDI9O8OqO50gMbvLWSTbyhBRAlY2YGHe7KD__H9LlPaF-sWTjr4Q8hF1hZl3ONbos3addBw');
  expect(await wire.oidcNonce({ D, B, flow })).toBe('-xuF4Joed_FcU4cFpCJYdZAG6tidg-6Cjf-kH869hT8');
  expect(await wire.oidcNonce({ D, B, flow: token(13) })).not.toBe(await wire.oidcNonce({ D, B, flow }));
  expect(await wire.verifyEnrollmentGenesis({ genesis, candidatePairingPublicKey: pair.base64, publisher, now }))
    .toMatchObject({ ok: true, candidateDeviceId: device.keyId, genesisDigest: T.genesisDigest, genesisFingerprint: T.genesisFingerprint });
  expect(await verifyProofs()).toMatchObject({ ok: true, D, B });
  expect(await verifyProofs({ T: passkeyT, C: passkeyC, kind: 'passkey',
    proofs: await wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, passkeyT, passkeyC) })).toMatchObject({ ok: true, B: passkey.B });
  expect(await wire.enrollmentDigest(Object.fromEntries(Object.entries(T).reverse()))).toBe(D);
});

test('setup codes are canonical, bounded, unique UTF-8 objects and still accept a JSON profile', () => {
  const prefix = 'cyberbaser-setup:v1.';
  const profile = { serverName: 'My 🔐 server', installationId, publisher, nodeId };
  const encode = (value) => prefix + Buffer.from(value).toString('base64url');
  const text = wire.encodeSetupDescriptor(profile);
  expect(text).toBe(encode(canonicalJson(profile)));
  expect(wire.decodeSetupDescriptor(` \n${text}\t`)).toEqual(profile);
  expect(wire.decodeSetupDescriptor(JSON.stringify(profile))).toEqual(profile);
  const big = { x: 'é'.repeat(4092) };
  expect(wire.decodeSetupDescriptor(wire.encodeSetupDescriptor(big))).toEqual(big);
  const tooBig = { x: big.x + 'a' };
  expect(() => wire.encodeSetupDescriptor(tooBig)).toThrow();
  for (const bad of [prefix, text + '=', prefix + 'e31', prefix + 'AA+', prefix + 'AA/', encode([255]), encode('[]'),
    encode('{"x":1,"\\u0078":2}'), encode(JSON.stringify(tooBig)), JSON.stringify(tooBig), '{"x":1,"x":2}', 'cyberbaser-setup:v2.e30']) {
    expect(() => wire.decodeSetupDescriptor(bad)).toThrow();
  }
});

test('raw JSON rejects duplicates before collapse, encoding aliases, ill-formed Unicode and malformed UTF-8', () => {
  const value = { review, label: 'a } "name": { b' };
  const parsed = wire.parseEnrollmentJson(new TextEncoder().encode(canonicalJson(value)));
  expect(canonicalJson(parsed)).toBe(canonicalJson(value));
  expect(Object.isFrozen(parsed.review.C)).toBe(true);
  for (const bad of ['{"T":{"site":1,"site":2}}', '{"a":1,"\\u0061":1}', '{"x":1 }', '{"n":1.0}',
    '{"z":1,"a":2}', '{"x":"\\ud800"}', '\ufeff{}', new Uint8Array([0xff])]) expect(() => wire.parseEnrollmentJson(bad)).toThrow();
});

test('all signed objects are closed, data-only records with canonical encodings and valid points', () => {
  for (const [value, validate] of [[T, wire.validateEnrollmentTransaction], [C, wire.validateEnrollmentContext],
    [G, wire.validateRegistrationGrant], [P, wire.validateSite1PairRequest], [certificate, wire.validateConsoleCertificate],
    [request, wire.validateConsoleRead]]) {
    expect(Object.isFrozen(validate(value))).toBe(true);
    for (const name of Object.keys(value)) {
      const missing = { ...value };
      delete missing[name];
      expect(() => validate(missing)).toThrow();
    }
    expect(() => validate({ ...value, extra: true })).toThrow();
    expect(() => validate({ ...value, [Symbol()]: 'extra' })).toThrow();
    expect(() => validate(Object.defineProperty({ ...value }, 'hidden', { value: 1 }))).toThrow();
  }
  for (const patch of [{ site: 'site-2' }, { purpose: 'publish' }, { installationId: token(3, 31) }, { nonce: `${T.nonce}=` },
    { nonce: `${token(0).slice(0, -1)}B` }, { publisher: publisher.toUpperCase() }, { publisher: '0'.repeat(64) },
    { candidateDeviceId: device.keyId.slice(1) }, { genesisDigest: 'A'.repeat(64) }, { genesisFingerprint: '1234' },
    { candidatePairingPublicKey: pair.record.publicKey }, { candidatePairingPublicKey: bytes(0).toString('base64') },
    { candidatePairingPublicKey: Buffer.from([2, ...Array(31).fill(0)]).toString('base64') },
    { issuedAt: 0, expiresAt: 300_000 }, { expiresAt: T.expiresAt + 1 }, { issuedAt: 1.5 }, { expiresAt: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(() => wire.validateEnrollmentTransaction({ ...T, ...patch })).toThrow();
  }
  for (const bad of ['', ' a', 'a ', 'a\n', 'a\u0080', 'a\u202e', '<a>', '\ud800', '🔐'.repeat(49)]) {
    expect(() => wire.validateEnrollmentContext({ ...C, deviceLabel: bad })).toThrow();
  }
  expect(wire.validateEnrollmentContext({ ...C, deviceLabel: '🔐'.repeat(48) }).deviceLabel.length).toBe(96);
  expect(() => wire.validateEnrollmentContext({ ...C, nodeId: nodeId.toUpperCase() })).toThrow();
  expect(() => wire.validateEnrollmentContext({ ...C, clientEndpointId: 'x' })).toThrow();
  expect(() => wire.validateEnrollmentContext({ ...C, get digest() { return D; } })).toThrow();
});

test('both proofs cover the same T and C, independent pins, provider lifetime and strict signatures', async () => {
  for (const patch of [{ now: issuedAt - 1 }, { now: T.expiresAt }, { now: NaN }, { kind: 'passkey' }, { publisher: host.hex },
    { installationId: token(15) }, { nodeId: clientEndpointId }, { clientEndpointId: nodeId }, { policyDigest: nodeId },
    { C: { ...C, digest: nodeId } }, { C: { ...C, deviceLabel: 'Other' } }, { T: { ...T, candidatePairingPublicKey: second.base64 } },
    { genesis: { ...genesis, signature: tamper(genesis.signature) } }, { genesis: { ...genesis, body: { ...genesis.body, extra: 0 } } }]) {
    expect((await verifyProofs(patch)).ok).toBe(false);
  }
  for (const patch of [{ B: nodeId }, { extra: true }, { ringSignature: proofs.pairingSignature }, { pairingSignature: proofs.ringSignature },
    { ringSignature: tamper(proofs.ringSignature) }, { pairingSignature: tamper(proofs.pairingSignature) }, { pairingSignature: token(1, 63) },
    { pairingSignature: token(0, 64) }, { ringSignature: `${proofs.ringSignature}=` }, { ringSignature: token(255, 64) }]) {
    expect((await verifyProofs({ proofs: { ...proofs, ...patch } })).ok).toBe(false);
  }
  const changed = { ...C, clientEndpointId: host.hex };
  const retargeted = await wire.enrollmentBinding(T, changed);
  expect((await verifyProofs({ clientEndpointId: host.hex, C: changed, proofs: { ...proofs, B: retargeted.B } })).code).toBe('bad-signature');
  await fails(() => wire.signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, { ...C, digest: nodeId }));
});

test('even correctly re-signed proofs cannot substitute a genesis, weaken policy, or reuse a device or kit key', async () => {
  async function check(patch, entry = genesis, pairing = pair) {
    const transaction = { ...T, candidatePairingPublicKey: pairing.base64, genesisDigest: sha256Hex(canonicalJson(entry)),
      genesisFingerprint: await ringEntryHash(entry), ...patch };
    const context = { ...C, digest: await wire.enrollmentDigest(transaction) };
    const signed = await wire.signEnrollmentProofs(device.cryptoKey, pairing.cryptoKey, transaction, context);
    expect((await verifyProofs({ genesis: entry, T: transaction, C: context, proofs: signed })).code).toBe('wrong-genesis');
  }
  await check({ genesisFingerprint: T.genesisDigest });
  await check({ genesisDigest: T.genesisFingerprint });
  await check({ candidateDeviceId: second.keyId });
  await check({}, genesis, device);
  await check({}, genesis, kit);
  await check({}, await root({ ...policy, requireLocalUnlock: false }));
  await check({}, await root({ ...policy, sites: [publisher, host.hex].sort() }));
});

test('publisher statements match signStatement; detached review, challenge and review never substitute for each other', async () => {
  const statement = await wire.signEnrollmentStatement(publisherKey.cryptoKey, review);
  const detached = await wire.signEnrollmentReview(publisherKey.cryptoKey, review);
  const signedChallenge = await wire.signEnrollmentStatement(publisherKey.cryptoKey, challenge);
  expect(statement).toBe(signStatement(review, bytes(4)));
  expect(await verifyPublisherStatement(challenge, signedChallenge, publisher)).toBe(true);
  expect(detached).toBe(signRaw(publisherKey, Buffer.from(`cyberbaser.admin-enrollment.review.v1\n${canonicalJson(review)}`)));
  const verify = (patch) => wire.verifyEnrollmentStatement({ ...pins, statementKind: review.kind, B, ref, body: review, signature: statement, ...patch });
  expect((await verify()).ok).toBe(true);
  expect((await verify({ statementKind: challenge.kind, body: challenge, signature: signedChallenge })).ok).toBe(true);
  for (const patch of [{ signature: detached }, { signature: signedChallenge }, { signature: tamper(statement) }, { publisher: auth.hex },
    { ref: token(2, 16) }, { B: clientEndpointId }, { now: T.expiresAt }, { statementKind: challenge.kind },
    { body: { ...review, T: { ...T, extra: 'x' } } }, { body: { ...review, extra: true } }]) expect((await verify(patch)).ok).toBe(false);
  expect((await wire.verifyEnrollmentReview({ ...pins, body: review, B, ref, signature: detached })).ok).toBe(true);
  expect((await wire.verifyEnrollmentReview({ ...pins, body: review, B, ref, signature: statement })).ok).toBe(false);
  await fails(() => wire.signEnrollmentReview(publisherKey.cryptoKey, { ...review, ref: token(1, 15) }));
  await fails(() => wire.signEnrollmentStatement(publisherKey.cryptoKey, { ...challenge, ref }));
});

test('host confirmation is a separate Ed25519 act over one live, exact passkey-policy binding', async () => {
  const policy = { installationId, publisher, site: 'site-1', nodeId, serverName: 'Server', origin, epoch: token(8),
    opensAt: issuedAt, closesAt: issuedAt + 60_000, provider: { id: 'better-auth-passkey', kind: 'passkey', rpId, hostPublicKey: host.hex } };
  const policyDigest = sha256Hex(canonicalJson(policy));
  const binding = await wire.enrollmentBinding(passkeyT, { ...passkeyC, policyDigest });
  const { site, genesisDigest, genesisFingerprint, candidateDeviceId, candidatePairingPublicKey } = passkeyT;
  const body = { installationId, publisher, site, policyDigest, B: binding.B, genesisDigest, genesisFingerprint,
    candidateDeviceId, candidatePairingPublicKey, issuedAt, expiresAt: issuedAt + 300_000 };
  const sign = (body) => wire.signHostConfirmation(host.cryptoKey, body);
  const signature = await sign(body);
  expect(signature).toBe(signRaw(host, Buffer.from(`cyberbaser.admin-enrollment.host-confirm.v1\n${canonicalJson(body)}`)));
  const verify = (patch) => wire.verifyHostConfirmation({ ...binding, body, signature, policy, hostPublicKey: host.hex, now, ...patch });
  expect((await verify({ now: issuedAt })).ok).toBe(true);
  expect((await verify({ now: body.expiresAt - 1 })).ok).toBe(true);
  for (const patch of [{ now: issuedAt - 1 }, { now: body.expiresAt }, { now: NaN }, { B }, { T }, { C },
    { C: { ...binding.C, deviceLabel: 'Different' } }, { policy: { ...policy, serverName: 'Changed' } },
    { policy: { ...policy, provider: { ...policy.provider, kind: 'oidc' } } }, { hostPublicKey: auth.hex },
    { signature: tamper(signature) }, { signature: await wire.signRegistrationGrant(host.cryptoKey, G) },
    { signature: signRaw(host, wire.enrollmentFrame(wire.ENROLLMENT_DOMAINS.registration, body)) },
    { signature: await wire.signHostConfirmation(auth.cryptoKey, body), hostPublicKey: auth.hex }]) {
    expect((await verify(patch)).ok).toBe(false);
  }
  for (const patch of [{ installationId: token(17) }, { publisher: second.hex }, { B }, { policyDigest: nodeId },
    { candidateDeviceId: second.keyId }, { candidatePairingPublicKey: second.base64 }, { genesisFingerprint: genesisDigest },
    { genesisDigest: genesisFingerprint }, { issuedAt: issuedAt - 1, expiresAt: now + 1 }]) {
    const changed = { ...body, ...patch };
    expect((await verify({ body: changed, signature: await sign(changed) })).ok).toBe(false);
  }
  for (const patch of [{ extra: true }, { site: 'site-2' }, { issuedAt: 1.5 }, { expiresAt: issuedAt },
    { expiresAt: issuedAt + 300_001 }, { candidatePairingPublicKey: token(0) }, { B: 'invalid' }]) {
    await fails(() => sign({ ...body, ...patch }));
  }
  for (const field of Object.keys(body)) {
    const missing = { ...body };
    delete missing[field];
    await fails(() => sign(missing));
  }
});

test('golden host grant and both WebAuthn challenges bind the reviewed passkey flow', async () => {
  expect(G.D).toBe('88bebcf77e5961b03714f325a53f06962628e31a065cbd2721ceb2552bff0bc7');
  expect(G.B).toBe('acd9cbdcaba8698a9f700a153d413b9a46794546072ed507f842b16bf419107d');
  expect(grantHash).toBe('462c9f46a47b490d39d8ee24d44b3d21fac08881ca8e58903c1c8d72b11793bb');
  expect(await wire.registrationCode(G)).toBe('462c9f46a47b490d');
  expect(await wire.creationChallenge(creation)).toBe('W_5Nj765JEs6R62Xa4kV3ptfxcKvUjGgqUgU2gzaX9c');
  expect(await wire.assertionChallenge(assertion)).toBe('JXVaElscQX8iDIlp7yKZ9OHqVItds5uhhBbjp3eRLKI');
  expect(await wire.assertionChallenge({ ...assertion, credentialId: token(17) })).not.toBe(await wire.assertionChallenge(assertion));
  const signed = await wire.signRegistrationGrant(host.cryptoKey, G);
  expect(signed).toBe('oiYYcL4Tya4V0tlWy_PH3Z4zM-DQ5eZincjOA9BDOY9yNKXmCT8AoaVTtrhZ9U4IJdPwRAIzw7dWw0zWsXbEBA');
  const verify = (patch) => wire.verifyRegistrationGrant({ G, signature: signed, expected: G, T: passkeyT, C: passkeyC,
    hostPublicKey: host.hex, now, ...patch });
  expect(await verify()).toMatchObject({ ok: true, grantHash });
  for (const patch of [{ now: G.expiresAt }, { expected: { ...G, flow: token(13) } }, { hostPublicKey: publisher },
    { signature: tamper(signed) }, { T, C }, { C: { ...passkeyC, deviceLabel: 'Other' } }]) expect((await verify(patch)).ok).toBe(false);
  for (const patch of [{ D }, { B }, { expiresAt: G.expiresAt + 1 }, { policyDigest: nodeId }]) {
    const other = { ...G, ...patch };
    expect((await verify({ G: other, expected: other, signature: await wire.signRegistrationGrant(host.cryptoKey, other) })).ok).toBe(false);
  }
});

test('challenge schemas and HTTPS RP scope are closed and canonical', async () => {
  for (const patch of [{ origin: `${origin}/` }, { origin: 'http://auth.example.test' }, { rpId: 'example.test' },
    { origin: 'https://127.0.0.1', rpId: '127.0.0.1' }, { origin: 'https://*.test', rpId: '*.test' },
    { origin: 'https://auth.example.test:443' }, { salt: token(1, 33) }, { userHandle: 'abc' }, { flow: token(1, 31) }]) {
    expect(() => wire.validateRegistrationGrant({ ...G, ...patch })).toThrow();
  }
  await fails(() => wire.oidcNonce({ ...creation }));
  await fails(() => wire.creationChallenge(assertion));
  for (const patch of [{ credentialId: '' }, { credentialId: token(1, 1024) }, { credentialId: 'A=' }, { challenge: token(2, 31) },
    { extra: true }]) await fails(() => wire.assertionChallenge({ ...assertion, ...patch }));
});

test('golden Site 1 pairing admits once, only after both valid proofs and durable consumption', async () => {
  const digest = 'ef39e7cc7b0a107bf8b7959bb5b8960788fec50dc94d8c1706ff40eab5cfc373';
  expect(signature).toBe('oH9f8Bmo5O7jtG7m1NsXn8HQSRFVfEGVK1OTWlDfQ9JFcCEk5wrutA18ClmWhAm-3Sis1TO1tKCnjwfW0-AiBg');
  expect(possession).toBe('2LqU1oyO2tppjCUhitGFF6MzwIHzk0oTsJs4MfvT1D7c39wEOA6GJPszCOZEe5AjLq1zlWYKdJF0oG4TiZfdBA');
  const spend = once();
  const calls = [];
  const consume = async (nonce, hash, body) => { calls.push([nonce, hash, Object.isFrozen(body.head)]); return spend(nonce); };
  for (const patch of [{ signature: tamper(signature) }, { possession: tamper(possession) }, { possession: signature },
    { signature: possession }, { possession: proofs.pairingSignature }, { signature: proofs.ringSignature }]) {
    expect((await admitPair({ ...patch, consume })).code).toBe('bad-signature');
  }
  expect(calls).toHaveLength(0);
  expect(await admitPair({ consume })).toMatchObject({ ok: true, digest, keyId: device.keyId });
  expect(calls).toEqual([[P.nonce, digest, true]]);
  expect((await admitPair({ consume })).code).toBe('nonce-unknown-or-used');
  expect((await admitPair({ consume: () => 'true' })).ok).toBe(false);
  expect((await admitPair({ consume: () => { throw new Error('unavailable'); } })).ok).toBe(false);
});

test('pairing requires the current head, active Site 1 signer, policy strength and observed recovery', async () => {
  const add = await entry(device, 'add-device', { device: second.record }, genesis);
  const remove = await entry(second, 'remove-device', { keyId: device.keyId }, add);
  const { state: current } = await verifyRing([genesis, add, remove], { anchor: ring.head, now });
  expect((await admitPair({ ring: current })).code).toBe('stale-head');
  async function forHead(signer, state) {
    const body = { ...P, head: state.head, keyId: signer.keyId };
    return admitPair({ P: body, ring: state, signature: await wire.signSite1PairRequest(signer.cryptoKey, body),
      possession: await wire.signSite1PairPossession(pair.cryptoKey, body) });
  }
  expect((await forHead(device, current)).code).toBe('unknown-key');
  expect((await forHead(second, current)).ok).toBe(true);
  const otherRoot = await root({ ...policy, sites: [host.hex] });
  const { state: other } = await verifyRing([otherRoot], { anchor: null, now });
  expect((await forHead(device, other)).code).toBe('ring-site-not-covered');
  expect((await admitPair({ ring: { ...ring, policy: { ...policy, ringChangeStrength: 'proven-unlock' } } })).code).toBe('insufficient-strength');
  const pending = { ...ring, pendingRecovery: { start: nodeId, observedAt: now, notBefore: now + 1 } };
  expect((await admitPair({ ring: pending })).code).toBe('recovery-unobserved');
  expect((await admitPair({ ring: pending, recoveryObserved: true })).ok).toBe(true);
});

test('pairing never accepts a swapped key, peer, installation, grant, deadline or connection', async () => {
  for (const patch of [{ site: 'site-2' }, { grants: ['publish'] }, { grants: [...P.grants].reverse() }, { kind: 'agent' },
    { expiresAt: issuedAt + 60_001 }, { expiresAt: issuedAt }, { challenge: token(3, 31) }, { pairingPublicKey: pair.record.publicKey },
    { head: { ...P.head, extra: 1 } }, { head: { ...P.head, ringId: nodeId } }]) {
    expect(() => wire.validateSite1PairRequest({ ...P, ...patch })).toThrow();
  }
  for (const patch of [{ publisher: host.hex }, { installationId: token(16) }, { now: P.expiresAt }, { now: issuedAt - 1 },
    { now: undefined }, { nodeId: clientEndpointId }, { clientEndpointId: nodeId }, { challenge: token(19) },
    { P: { ...P, pairingPublicKey: second.base64 } }, { P: { ...P, clientEndpointId: host.hex }, clientEndpointId: host.hex },
    { P: { ...P, deviceLabel: 'Other' } }]) expect((await admitPair(patch)).ok).toBe(false);
  for (const reused of [device, kit]) {
    const body = { ...P, pairingPublicKey: reused.base64 };
    expect((await admitPair({ P: body, signature: await wire.signSite1PairRequest(device.cryptoKey, body),
      possession: await wire.signSite1PairPossession(reused.cryptoKey, body) })).code).toBe('key-reused');
  }
});

test('a publisher receipt binds the entire request and the live peer and possession on this connection', async () => {
  const receipt = await wire.signSite1PairReceipt(publisherKey.cryptoKey, P);
  expect(receipt.signature).toBe(signRaw(publisherKey, Buffer.from(`cyberbaser.site1-pair.receipt.v1\n${canonicalJson(receipt.body)}`)));
  const verify = (patch) => wire.verifySite1PairReceipt({ receipt, ...connection, P, possession, head: ring.head, ...patch });
  expect((await verify()).ok).toBe(true);
  for (const patch of [{ receipt: { ...receipt, signature: tamper(receipt.signature) } },
    { receipt: { ...receipt, body: { ...receipt.body, extra: true } } }, { receipt: { ...receipt, extra: true } },
    { P: { ...P, nonce: token(22) } }, { possession: signature }, { clientEndpointId: nodeId }, { challenge: token(22) },
    { publisher: host.hex }, { now: P.expiresAt }, { head: { ...ring.head, seq: 1 } }]) expect((await verify(patch)).ok).toBe(false);
});

test('browser handoff fixes the lease, excludes supplied signer IDs and separates revocation from certification', async () => {
  const { keyId, ...fields } = certificate;
  const binding = { ...fields, expiresAt: now + wire.CONSOLE_CERT_MS };
  const request = { kind: 'cyberbaser.console-request.v1', action: 'allow', binding, expiresAt: now + wire.HANDOFF_MS };
  expect(wire.consoleHandoff(request, keyId, now)).toEqual({ ...binding, keyId });
  for (const patch of [{ kind: 'admin-intent' }, { action: 'revoke' }, { action: 'publish' }, { keyId },
    { binding: { ...binding, keyId } }, { binding: { ...binding, expiresAt: binding.expiresAt + 1 } }]) {
    expect(() => wire.consoleHandoff({ ...request, ...patch }, keyId, now)).toThrow();
  }
  expect(() => wire.consoleHandoff(request, keyId, request.expiresAt)).toThrow();
  const revoke = wire.consoleHandoff({ ...request, action: 'revoke', binding: { ...fields, expiresAt: request.expiresAt } }, keyId, now);
  expect(wire.consoleHandoff({ ...request, action: 'revoke-lost', binding: { ...fields, expiresAt: request.expiresAt } }, keyId, now)).toEqual(revoke);
  expect(() => wire.consoleHandoff({ ...request, action: 'revoke-lost' }, keyId, now)).toThrow();
  const signed = { ...certPins, certificate: revoke, signature: await wire.signConsoleRevocation(device.cryptoKey, revoke) };
  expect((await wire.verifyConsoleRevocation(signed)).ok).toBe(true);
  expect((await wire.verifyConsoleCertificate(signed)).ok).toBe(false);
  expect((await wire.verifyConsoleRevocation({ ...certPins, signature: certificateSignature })).ok).toBe(false);
});

test('only explicit ring certification admits a browser credential, with a one-use challenge', async () => {
  const consume = once();
  const admit = (patch) => wire.admitConsoleCertificate({ ...certPins, signature: certificateSignature, consume, ...patch });
  for (const patch of [{ signature: readSignature }, { signature: tamper(certificateSignature) }, { publisher: host.hex },
    { authEpoch: token(20) }, { rpId: 'example.test' }, { origin: 'https://auth.example.test' }, { now: certificate.expiresAt },
    { certificate: { ...certificate, credentialIdHash: nodeId } }, { certificate: { ...certificate, cosePublicKeyHash: nodeId } },
    { certificate: { ...certificate, principal: token(20) } }, { certificate: { ...certificate, scope: 'publish' } },
    { ring: { ...ring, devices: [] } }, { ring: { ...ring, policy: { ...policy, sites: [] } } },
    { ring: { ...ring, policy: { ...policy, ringChangeStrength: 'proven-unlock' } } }]) expect((await admit(patch)).ok).toBe(false);
  expect(await admit()).toMatchObject({ ok: true, digest: request.certificateDigest });
  expect((await admit()).code).toBe('challenge-unknown-or-used');
});

test('an auth key signs one redacted status read, never a change, a cookie or a standing login', async () => {
  const consume = once();
  for (const patch of [{ kind: 'site-add' }, { subject: 'site-2' }, { read: 'publish' }, { cookie: 'secret' },
    { expiresAt: issuedAt + 30_001 }, { expiresAt: issuedAt + 29_999 }, { nonce: token(4, 31) }]) {
    expect(() => wire.validateConsoleRead({ ...request, ...patch })).toThrow();
  }
  for (const patch of [{ signature: certificateSignature }, { signature: tamper(readSignature) }, { authPublicKey: host.hex },
    { now: request.expiresAt }, { now: issuedAt - 1 }, { certificateSignature: tamper(certificateSignature) },
    { authEpoch: token(3) }, { ring: { ...ring, pendingRecovery: {} } }, { ring: { ...ring, devices: [] } },
    { ring: { ...ring, head: { ...ring.head, seq: 1, hash: nodeId } } }]) expect((await read({ consume, ...patch })).ok).toBe(false);
  const swapped = { ...request, certificateDigest: nodeId };
  expect((await read({ request: swapped, signature: await wire.signConsoleRead(auth.cryptoKey, swapped), consume })).code).toBe('wrong-binding');
  expect(await read({ consume })).toMatchObject({ ok: true, kind: 'console-read', subject: 'site-1', actor: { principal: certificate.principal }, record: request });
  expect((await read({ consume })).code).toBe('nonce-unknown-or-used');
});

test('even the same Ed25519 signer cannot replay a signature across any protocol domain', async () => {
  const intent = { v: 1, kind: 'site-pause', subject: { site: 'site-1' }, admin: publisher, keyId: device.keyId,
    nonce: P.nonce, issuedAt, expiresAt: P.expiresAt };
  const messages = [adminIntentBytes(intent), wire.enrollmentTransactionBytes(T), wire.enrollmentContextBytes(C),
    wire.enrollmentFrame('cyberbaser.admin-enrollment.ring.v1', C), wire.enrollmentFrame('cyberbaser.admin-enrollment.pair.v1', C),
    wire.registrationGrantBytes(G), wire.site1PairRequestBytes(P), wire.enrollmentFrame('cyberbaser.site1-pair.possession.v1', P),
    wire.consoleCertificateBytes(certificate), wire.consoleReadBytes(request)];
  const publicKey = await crypto.subtle.importKey('raw', Buffer.from(device.hex, 'hex'), 'Ed25519', false, ['verify']);
  for (const message of messages) {
    const sig = signRaw(device, message);
    for (const other of messages) expect(await crypto.subtle.verify('Ed25519', publicKey, Buffer.from(sig, 'base64url'), other)).toBe(message === other);
    const result = await admitAdminIntent({ intent, signature: sig, ring, admin: publisher, now, consume: once() });
    expect(result.ok).toBe(message === messages[0]);
  }
  expect((await admitPair({ signature: await signAdminIntent(device.cryptoKey, intent) })).code).toBe('bad-signature');
});

test('no asynchronous verifier follows mutable caller references across an await', async () => {
  const input = structuredClone({ T, C, genesis, proofs });
  const pending = verifyProofs(input);
  input.T.candidateDeviceId = second.keyId;
  input.C.deviceLabel = 'Other';
  input.genesis.body.policy.sites.length = 0;
  input.proofs.B = nodeId;
  const result = await pending;
  expect(result).toMatchObject({ ok: true, D, B, T, C, genesis });
  expect(Object.isFrozen(result.genesis.body.policy.sites)).toBe(true);
  expect((await verifyProofs(input)).ok).toBe(false);
  const mutable = structuredClone(P);
  const pairing = admitPair({ P: mutable });
  mutable.grants.length = 0;
  mutable.head.seq = 1;
  const admitted = await pairing;
  expect(admitted).toMatchObject({ ok: true, P });
  expect(Object.isFrozen(admitted.P.grants)).toBe(true);
});

test('device challenge: golden domain, closed display fields and independent pins', async () => {
  const body = { installationId, publisher, site: 'site-1', D, B, flow, verificationUri: 'https://issuer.example.test/device',
    verificationUriComplete: 'https://issuer.example.test/device?code=AB-CD', userCode: 'AB-CD', intervalSeconds: 5, expiresAt: T.expiresAt };
  const signature = await wire.signDeviceChallenge(publisherKey.cryptoKey, body);
  expect(signature).toBe(signRaw(publisherKey, Buffer.from(`cyberbaser.admin-enrollment.device-challenge.v1\n${canonicalJson(body)}`)));
  expect(signature).toBe('av0SEPmYDLyaLtUG9e4_eBySqPf7hgk0k0X8zgZDj5HzfOyHb-wVbJhEs_JAACks3_uTDkZxo6zG1EYB0BnQCg');
  const verify = (patch) => wire.verifyDeviceChallenge({ body, signature, installationId, publisher, D, B, now, ...patch });
  expect((await verify()).ok).toBe(true);
  for (const patch of [{ publisher: host.hex }, { D: B }, { B: D }, { installationId: flow }, { now: T.expiresAt },
    { signature: signStatement(body, bytes(4)) }, ...Object.keys(body).map((k) => ({ body: { ...body, [k]: null } }))]) {
    expect((await verify(patch)).ok).toBe(false);
  }
  for (const patch of [{ deviceCode: 'no' }, { verificationUri: 'http://issuer.example.test/device' },
    { verificationUri: 'https://user@issuer.example.test/device' }, { verificationUriComplete: 'https://evil.test/' },
    { userCode: 'x'.repeat(65) }, { userCode: 'a\nb' }, { intervalSeconds: 0 }]) {
    expect(await wire.signDeviceChallenge(publisherKey.cryptoKey, { ...body, ...patch }).catch(() => false)).toBe(false);
  }
});
