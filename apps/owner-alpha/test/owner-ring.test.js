import { afterEach, expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { b64url, ed25519FromSeed, sha256Hex, verifyStatement } from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../packages/signed-intent/src/ring.js';
import { createFirstOwnerRing } from '../../obsidian-cyberbaser/src/core/ring-bootstrap.js';
import { importOwnerRingCli, runSetupForgeCli } from '../bin/owner-alpha-publisher.js';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { ownerRequest } from '../src/publisher/owner-control.js';
import { RING_FILES } from '../src/publisher/owner-ring.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { createDevice } from './signed-device.js';

const clean = [];
afterEach(async () => {
  for (const dispose of clean.splice(0).reverse()) await dispose();
});

const START = 1_800_000_000_000;
const TARGET = { remote: 'https://github.com/example/vault.git', branch: 'main' };
const BASE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);
const OLD_BLOB = 'c'.repeat(40);
const NEW_BLOB = 'd'.repeat(40);
const MESSAGE = 'Edit notes/a.md\n';
const AUTHOR = { name: 'Fixture', email: 'fixture@example.invalid', time: 1_800_000_000, tz: '+0000' };
const CHANGES = [{ path: 'notes/a.md', before: { mode: '100644', sha256: sha256Hex('old\n') },
  after: { mode: '100644', sha256: sha256Hex('new\n') } }];

async function fakeGit([op, arg, id]) {
  if (op === 'cat-file' && arg === 'commit' && id === COMMIT) {
    const person = 'Fixture <fixture@example.invalid> 1800000000 +0000';
    return `tree ${'e'.repeat(40)}\nparent ${BASE}\nauthor ${person}\ncommitter ${person}\n\n${MESSAGE}`;
  }
  if (op === 'cat-file' && arg === 'blob' && id === OLD_BLOB) return 'old\n';
  if (op === 'cat-file' && arg === 'blob' && id === NEW_BLOB) return 'new\n';
  if (op === 'diff-tree') return `:100644 100644 ${OLD_BLOB} ${NEW_BLOB} M\0notes/a.md\0`;
  throw new Error('unexpected fixture Git request');
}

async function device(byte) {
  const seed = Buffer.alloc(32, byte);
  const pair = ed25519FromSeed(seed);
  const key = { type: 'ed25519', publicKey: b64url(pair.publicKey) };
  const keyId = await ringKeyId(key);
  return { ...createDevice({ keyId, seed }), ringKey: key, ringSign: (bytes) => b64url(sign(null, bytes, pair.privateKey)) };
}

async function append(history, signer, kind, body) {
  const entry = { v: 1, ringId: history.length === 0 ? null : await ringEntryHash(history[0]), seq: history.length,
    prev: history.length === 0 ? null : await ringEntryHash(history.at(-1)), kind, body, signer: signer.keyId };
  return [...history, { ...entry, signature: signer.ringSign(ringEntryBytes(entry)) }];
}

async function fixture({ strength = DEFAULT_RING_POLICY.approvalStrength } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oa-ring-'));
  clean.push(() => rm(root, { recursive: true, force: true }));
  const ipc = path.join(root, 'ipc');
  await mkdir(ipc, { mode: 0o700 });
  const socketPath = path.join(ipc, 'pub.sock');
  const owners = { directory: path.join(root, 'owners'), checkpointDirectory: path.join(root, 'checkpoint') };
  const clock = { value: START };
  const logs = [];
  const start = async () => {
    const result = await startOwnerServices({ owners, socketPath, uid: process.getuid(), now: () => clock.value,
      log: (line) => logs.push(line) });
    clean.push(() => result.close());
    return result;
  };
  const service = await start();
  const publisher = service.ownerKeys.publisher;
  const phone = await device(1);
  const tablet = await device(2);
  const kit = await device(3);
  const policy = { ...DEFAULT_RING_POLICY, approvalStrength: strength, sites: [publisher] };
  const genesis = await append([], phone, 'genesis', { device: phone.ringKey, recoveryKey: kit.ringKey.publicKey, policy });
  const bootstrap = () => service.ownerKeys.importHistory(genesis, { pin: ringEntryHashValue });
  const ringEntryHashValue = await ringEntryHash(genesis[0]);
  const signPublish = async (signer = phone, mutate = (intent) => intent) => {
    const challenge = await ownerRequest({ socketPath, op: 'challenge' });
    const intent = mutate({ v: 1, kind: 'publish', ...challenge, keyId: signer.keyId, target: TARGET, base: BASE,
      commit: { author: AUTHOR, committer: AUTHOR, message: MESSAGE }, changes: CHANGES });
    return { intent, approval: signer.approve(intent) };
  };
  return { service, start, socketPath, owners, clock, logs, phone, tablet, kit, policy, genesis, bootstrap, signPublish };
}

const refuses = (task, reason) => expect(task).rejects.toMatchObject({ details: { reason } });

test('public client bootstrap pins one genesis and never sends a recovery secret', async () => {
  const f = await fixture();
  const [wrongPin, lines] = ['f'.repeat(64), []];
  const { publicHandoff, recoveryKit, device: signing } = await createFirstOwnerRing({ sites: [f.service.ownerKeys.publisher] });
  expect(signing.privateKey.extractable).toBe(false);
  const text = JSON.stringify(publicHandoff.history);
  expect(text).not.toContain(recoveryKit);
  const importCli = (pin) => importOwnerRingCli({ ...f.owners, pin, input: [text], out: (line) => lines.push(line) });
  await refuses(importCli(wrongPin), 'wrong-genesis-pin');
  await refuses(f.service.ownerKeys.importHistory(publicHandoff.history), 'genesis-pin-required');
  expect(await f.service.ownerKeys.enrollmentDisplay()).toBeNull();
  expect(await importCli(publicHandoff.fingerprint)).toMatchObject({ ringId: publicHandoff.fingerprint, seq: 0 });
  expect([...lines, ...f.logs].join('\n')).not.toContain(recoveryKit);
  expect(await ownerRequest({ socketPath: f.socketPath, op: 'status' })).toMatchObject({ identity: 'ring', devices: 1, enrollmentOpen: false });
  await refuses(importCli(publicHandoff.fingerprint), 'already-pinned');
});

test('the default ring policy accepts an active device signature on these Git bytes, once', async () => {
  const f = await fixture();
  await f.bootstrap();
  expect(f.policy).toMatchObject({ requireLocalUnlock: true, approvalStrength: 'device' });
  const record = await f.signPublish();
  const admission = await f.service.gate.authorize(record, TARGET);
  await admission.verifyCommit(fakeGit, COMMIT);
  const pushed = await admission.withPublish(() => ({ status: 'pushed', commit: COMMIT, remoteRef: COMMIT }));
  const receipt = admission.receipt(pushed);
  expect(verifyStatement(receipt.body, receipt.signature, f.service.ownerKeys.publisher)).toBe(true);
  expect(receipt.body.keyId).toBe(f.phone.keyId);
  await refuses(f.service.gate.authorize(record, TARGET), 'nonce-unknown-or-used');
  const wrong = await f.signPublish(f.phone, (intent) => ({ ...intent, commit: { ...intent.commit, message: 'Other change\n' } }));
  const unauthorized = await f.service.gate.authorize(wrong, TARGET);
  await refuses(unauthorized.verifyCommit(fakeGit, COMMIT), 'commit-message-mismatch');
});

test('site removed from the signed policy cannot publish even with a valid device signature for that site', async () => {
  const f = await fixture();
  await f.bootstrap();
  const changed = await append(f.genesis, f.phone, 'policy', { ...f.policy, sites: [] });
  await f.service.ownerKeys.importHistory(changed);
  await refuses(f.service.gate.authorize(await f.signPublish(), TARGET), 'ring-site-not-covered');
});

test('removal stops both new admissions and an already-admitted push before its write', async () => {
  const f = await fixture();
  await f.bootstrap();
  const both = await append(f.genesis, f.phone, 'add-device', { device: f.tablet.ringKey });
  await f.service.ownerKeys.importHistory(both);
  const admitted = await f.service.gate.authorize(await f.signPublish(), TARGET);
  const removed = await append(both, f.tablet, 'remove-device', { keyId: f.phone.keyId });
  await f.service.ownerKeys.importHistory(removed);
  await refuses(f.service.gate.authorize(await f.signPublish(), TARGET), 'unknown-key');
  await refuses(admitted.withPublish(() => { throw new Error('write must not run'); }), 'ring-head-changed');
  expect((await f.service.gate.authorize(await f.signPublish(f.tablet), TARGET)).admitted.keyId).toBe(f.tablet.keyId);
});

test('device proof cannot meet the proven-unlock floor even with an asserted flag', async () => {
  const f = await fixture({ strength: 'proven-unlock' });
  await f.bootstrap();
  const record = await f.signPublish();
  record.approval.userVerified = true;
  await refuses(f.service.gate.authorize(record, TARGET), 'ring-insufficient-strength');
});

test('a signature for a nonce issued under a previous policy cannot authorize a push', async () => {
  const f = await fixture();
  await f.bootstrap();
  const unlocked = await append(f.genesis, f.phone, 'policy', { ...f.policy, requireLocalUnlock: false });
  await f.service.ownerKeys.importHistory(unlocked);
  const record = await f.signPublish();
  const challenge = b64url(Buffer.alloc(32, 9));
  const proof = await ownerRequest({ socketPath: f.socketPath, op: 'ring-view', challenge, nonce: record.intent.nonce });
  expect(verifyStatement(proof.body, proof.signature, f.service.ownerKeys.publisher)).toBe(true);
  expect(proof.body).toMatchObject({ kind: 'owner-ring-view', challenge, nonce: record.intent.nonce, head: { seq: 1 } });
  const changed = await append(unlocked, f.phone, 'policy', f.policy);
  await f.service.ownerKeys.importHistory(changed);
  await expect(ownerRequest({ socketPath: f.socketPath, op: 'ring-view', challenge, nonce: record.intent.nonce }))
    .rejects.toMatchObject({ code: 'owner-approval-expired' });
  await refuses(f.service.gate.authorize(record, TARGET), 'nonce-unknown-or-used');
  expect((await f.service.gate.authorize(await f.signPublish(), TARGET)).admitted.keyId).toBe(f.phone.keyId);
});

test('an older history restored before restart cannot publish or lower the retained checkpoint', async () => {
  const f = await fixture();
  await f.bootstrap();
  const historyFile = path.join(f.owners.directory, RING_FILES.history);
  const checkpointFile = path.join(f.owners.checkpointDirectory, RING_FILES.checkpoint);
  const old = await readFile(historyFile);
  const both = await append(f.genesis, f.phone, 'add-device', { device: f.tablet.ringKey });
  await f.service.ownerKeys.importHistory(both);
  const pinned = await readFile(checkpointFile, 'utf8');
  expect((await stat(checkpointFile)).mode & 0o777).toBe(0o600);
  const previouslySigned = await f.signPublish();
  await f.service.close();
  await writeFile(historyFile, old);
  const restarted = await f.start();
  await refuses(restarted.gate.authorize(previouslySigned, TARGET), 'ring-rollback');
  await refuses(restarted.ownerKeys.challenge(), 'ring-rollback');
  await refuses(restarted.ownerKeys.importHistory(f.genesis), 'rollback');
  expect(await readFile(checkpointFile, 'utf8')).toBe(pinned);
  const next = await append(both, f.tablet, 'remove-device', { keyId: f.phone.keyId });
  await restarted.ownerKeys.importHistory(next);
  await refuses(restarted.gate.authorize(await f.signPublish(), TARGET), 'unknown-key');
  expect((await restarted.gate.authorize(await f.signPublish(f.tablet), TARGET)).admitted.keyId).toBe(f.tablet.keyId);
});

test('only a gatekeeper-observed recovery start counts, across retry and restart', async () => {
  const f = await fixture();
  await f.bootstrap();
  const replacement = await device(4);
  const newKit = await device(5);
  const begin = await append(f.genesis, f.kit, 'recovery-start', { device: replacement.ringKey, recoveryKey: newKit.ringKey.publicKey });
  const start = await ringEntryHash(begin.at(-1));
  const done = await append(begin, replacement, 'recovery-complete', { start });
  const wait = f.policy.recoveryWaitMs;
  f.clock.value += wait * 2;
  const observedAt = f.clock.value;
  await refuses(f.service.ownerKeys.importHistory(done), 'recovery-wait');
  expect((await f.service.ownerKeys.importHistory(begin)).pendingRecovery).toEqual({ start, observedAt, notBefore: observedAt + wait });
  await f.service.close();
  const restarted = await f.start();
  f.clock.value = observedAt + wait - 1;
  expect((await restarted.ownerKeys.importHistory(begin)).pendingRecovery.observedAt).toBe(observedAt);
  await refuses(restarted.ownerKeys.importHistory(done), 'recovery-wait');
  f.clock.value += 1;
  expect((await restarted.ownerKeys.importHistory(done)).pendingRecovery).toBeNull();
  await refuses(restarted.gate.authorize(await f.signPublish(), TARGET), 'unknown-key');
  expect((await restarted.gate.authorize(await f.signPublish(replacement), TARGET)).admitted.keyId).toBe(replacement.keyId);
});

test('installed launch and copied config reject report-only approval', async () => {
  await expect(startOwnerServices({ owners: { mode: 'report' } })).rejects.toMatchObject({ code: 'invalid-config' });
  await expect(runSetupForgeCli({ owners: { mode: 'report' } })).rejects.toMatchObject({ code: 'invalid-config' });
  const config = JSON.parse(await readFile(path.resolve(import.meta.dir, '../owner-alpha.example.json'), 'utf8'));
  expect(() => validateOwnerAlphaConfig({ ...config, owners: { mode: 'report' } })).toThrow();
  expect(() => validateOwnerAlphaConfig({ ...config, publisher: { ...config.publisher, mode: 'report' } })).toThrow();
});
