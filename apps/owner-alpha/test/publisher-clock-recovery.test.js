// Item 4: confirms that a publisher whose system clock starts behind
// admin-clock.json after a power cut refuses startup cleanly without corrupting
// state, and comes back by itself through its restart policy as soon as the
// clock catches up (e.g., via NTP), with zero manual steps.
import { afterEach, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { canonicalJson, sha256Hex } from '../../../packages/signed-intent/src/index.js';
import { signHostConfirmation } from '../../../packages/signed-intent/src/admin-enrollment.js';
import { createOwnerRing } from '../src/publisher/owner-ring.js';
import { cleanup, fixture, host, passkey } from './enrollment-fixture.js';

afterEach(cleanup);

test('publisher started with clock behind recovers automatically via restart loop once clock catches up', async () => {
  const f = await fixture({ provider: passkey, arm: true });

  // Pin Site 1 at T0 via real host confirmation.
  const prepared = await f.prepare();
  const [candidate] = await f.gate.pending();
  const issuedAt = f.clock.at;
  const body = {
    installationId: f.policy.installationId,
    publisher: f.policy.publisher,
    site: 'site-1',
    policyDigest: sha256Hex(canonicalJson(f.policy)),
    B: candidate.B,
    genesisFingerprint: candidate.genesisFingerprint,
    genesisDigest: candidate.genesisDigest,
    candidateDeviceId: candidate.candidateDeviceId,
    candidatePairingPublicKey: candidate.candidatePairingPublicKey,
    issuedAt,
    expiresAt: Math.min(issuedAt + 300_000, candidate.expiresAt),
  };
  const signature = await signHostConfirmation(host.cryptoKey, body);
  expect((await f.gate.hostConfirm({ body, signature })).pinned).toBe(true);
  expect((await f.ring.status()).ringState).toBe('pinned');

  const clockBeforeReboot = await readFile(f.file('clock'), 'utf8');
  const pinnedAt = f.clock.at;

  // Simulate a restart-policy supervisor (mirroring Docker `restart: unless-stopped`):
  //   Attempt 1: clock is 120 s behind after power cut -> refuses startup
  //   Attempt 2: clock is still 5 s behind -> refuses startup
  //   Attempt 3: NTP advances clock past pinnedAt -> publisher starts automatically
  const timeline = [pinnedAt - 120_000, pinnedAt - 5_000, pinnedAt + 2_000];
  let restarts = 0;
  let recoveredRing = null;

  for (const simulatedWallClock of timeline) {
    f.clock.at = simulatedWallClock;
    try {
      recoveredRing = await createOwnerRing({ ...f.options, enrollment: f.enrollment });
      break;
    } catch {
      restarts += 1;
      // Failed restarts must leave admin-clock.json intact and uncorrupted.
      expect(await readFile(f.file('clock'), 'utf8')).toBe(clockBeforeReboot);
    }
  }

  expect(restarts).toBe(2);
  expect(recoveredRing).not.toBeNull();
  const status = await recoveredRing.status();
  expect(status.ringState).toBe('pinned');
  expect(status.head.ringId).toBe(candidate.genesisFingerprint);
  expect(status.publisher).toBe(f.policy.publisher);
  // Confirm the recovered publisher can immediately issue fresh signing challenges.
  const challenge = await recoveredRing.challenge();
  expect(challenge.publisher).toBe(f.policy.publisher);
  expect(typeof challenge.nonce).toBe('string');
});
