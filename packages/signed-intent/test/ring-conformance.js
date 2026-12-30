// The same cases run in Bun, Node, and the browser-target bundle. No test runner or Node APIs here.
import vectors from './ring-vectors.json' with { type: 'json' };
import { canonicalJson } from '../src/intent.js';
import { createRingVerifier, DEFAULT_RING_POLICY, RING_DOMAIN, ringEntryBytes, ringEntryHash, ringKeyId, verifyRing } from '../src/ring.js';

function equal(actual, expected) {
  if (canonicalJson(actual) !== canonicalJson(expected)) throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// Test-only stand-in: it verifies a different signed message to demonstrate
// that policy uses the verified proof, not the key's provider name or a flag.
const fixtureVerifier = createRingVerifier({ authenticators: {
  'fixture-unlock': {
    validatePublicKey: (raw) => raw.length === 32,
    async verify({ publicKey, message, signature }) {
      const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
      const proven = new Uint8Array([...new TextEncoder().encode(vectors.unlockDomain), ...message]);
      if (await crypto.subtle.verify('Ed25519', key, signature, proven)) return 'proven-unlock';
      return await crypto.subtle.verify('Ed25519', key, signature, message) ? 'device' : null;
    },
  },
} });

const genesis = vectors.entries.genesis.entry;
const add = vectors.entries.add.entry;
export const ringCases = [
  ['domain and defaults', async () => {
    equal(RING_DOMAIN, vectors.domain);
    equal(DEFAULT_RING_POLICY, { ...genesis.body.policy, sites: [] });
    equal(await ringKeyId(genesis.body.device), genesis.signer);
  }],
  ...Object.entries(vectors.entries).filter(([, value]) => 'canonical' in value).map(([name, value]) => [
    `canonical bytes and hash: ${name}`, async () => {
      const { signature, ...unsigned } = value.entry;
      equal(new TextDecoder().decode(ringEntryBytes(unsigned)), value.canonical);
      equal(await ringEntryHash(value.entry), value.hash);
      equal(await ringEntryHash(Object.fromEntries(Object.entries(value.entry).reverse())), value.hash);
    },
  ]),
  ...vectors.cases.map(({ name, history, expected, anchor = null, now = vectors.now, observations = {}, authenticator }) => [
    name, async () => {
      const verify = authenticator ? fixtureVerifier : verifyRing;
      const candidate = history.map((entry) => vectors.entries[entry].entry);
      equal(await verify(candidate, { anchor, now, recoveryObservations: new Map(Object.entries(observations)) }), expected);
    },
  ]),
  ['no accidental unpinned bootstrap or implicit clock', async () => {
    equal(await verifyRing([genesis], { now: vectors.now }), { ok: false, code: 'invalid-context' });
    equal(await verifyRing([genesis], { anchor: null }), { ok: false, code: 'invalid-context' });
    equal(await verifyRing([genesis], { anchor: null, now: vectors.now, recoveryObservations: {} }), { ok: false, code: 'invalid-context' });
  }],
  ['verification snapshots its inputs and returns immutable state', async () => {
    const entries = structuredClone([genesis, add]);
    const folded = verifyRing(entries, { anchor: null, now: vectors.now });
    entries[1].signer = '0'.repeat(64);
    const result = await folded;
    equal(result.ok, true);
    equal(result.state.head.hash, vectors.entries.add.hash);
    equal(Object.isFrozen(result.state.devices[0]), true);
    equal(Object.isFrozen(result.state.policy.sites), true);
    equal((await verifyRing(entries, { anchor: null, now: vectors.now })).code, 'wrong-signer');
  }],
];
