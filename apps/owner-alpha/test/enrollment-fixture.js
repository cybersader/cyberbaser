import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SignJWT } from 'jose';
import { canonicalJson, ed25519FromSeed, sha256Hex } from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../packages/signed-intent/src/ring.js';
import * as wire from '../../../packages/signed-intent/src/admin-enrollment.js';
import { ENROLLMENT_FILES } from '../src/publisher/admin-enrollment.js';
import { createOwnerRing } from '../src/publisher/owner-ring.js';

const clean = [];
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

export async function cleanup() { for (const dispose of clean.splice(0).reverse()) await dispose(); }
export { clean, token, start, nodeId, clientEndpointId, origin, digest, b64, key, device, kit, pair, host, other, entry,
  ec, rsa, jwks, oidc, passkey, anchor, fixture, jwt };
