// A synthetic client for the appliance rehearsal. This file is bundled only
// into the lab fixture, never into the deployed image. The five private keys
// stay in the fixture's own scratch; only public history and approvals leave.
import { randomBytes, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { b64url, ed25519FromSeed } from '../../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../../packages/signed-intent/src/ring.js';
import { createDevice } from '../../../../apps/owner-alpha/test/signed-device.js';

const file = '/tmp/one-app-ring-device.json';
const state = () => JSON.parse(readFileSync(file, 'utf8'));
const seed = (encoded) => Buffer.from(encoded, 'base64');
const pair = (encoded) => ed25519FromSeed(seed(encoded));
const key = (encoded) => ({ type: 'ed25519', publicKey: b64url(pair(encoded).publicKey) });
const persist = (record, flag = 'w') => writeFileSync(file, JSON.stringify(record), { mode: 0o600, flag });

async function entry(kind, body, encoded, history) {
  const seq = history.length;
  const unsigned = { v: 1, ringId: seq === 0 ? null : await ringEntryHash(history[0]),
    seq, prev: seq === 0 ? null : await ringEntryHash(history.at(-1)), kind, body, signer: await ringKeyId(key(encoded)) };
  return { ...unsigned, signature: b64url(sign(null, ringEntryBytes(unsigned), pair(encoded).privateKey)) };
}

export async function genesis(publisher) {
  if (!/^[a-f0-9]{64}$/u.test(publisher)) throw new Error('invalid-publisher-identity');
  const seeds = Object.fromEntries(['first', 'second', 'recovery', 'replacement', 'replacementKit']
    .map((name) => [name, randomBytes(32).toString('base64')]));
  const history = [await entry('genesis', { device: key(seeds.first), recoveryKey: key(seeds.recovery).publicKey,
    policy: { ...DEFAULT_RING_POLICY, sites: [publisher] } }, seeds.first, [])];
  persist({ publisher, seeds, history }, 'wx');
  return { fingerprint: await ringEntryHash(history[0]), history };
}

export async function extendHistory(kind) {
  const record = state();
  const { seeds, history } = record;
  switch (kind) {
    case 'recovery-start':
      history.push(await entry(kind, { device: key(seeds.replacement), recoveryKey: key(seeds.replacementKit).publicKey }, seeds.recovery, history));
      break;
    case 'add-device':
      history.push(await entry(kind, { device: key(seeds.second) }, seeds.first, history));
      break;
    case 'remove-device':
      history.push(await entry(kind, { keyId: await ringKeyId(key(seeds.second)) }, seeds.first, history));
      break;
    default: throw new Error('bad-fixture-ring-step');
  }
  persist(record);
  return history;
}

export async function ringDevice(which) {
  if (which !== 'first' && which !== 'second') throw new Error('bad-fixture-ring-device');
  const { publisher, seeds } = state();
  const device = createDevice({ keyId: await ringKeyId(key(seeds[which])), seed: seed(seeds[which]) });
  device.publisher = publisher;
  return device;
}
