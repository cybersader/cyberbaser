// Fault 1: timeouts for Check only and Publish (redeploy).
// Verifies that deployRequest gives redeploy 15 minutes (matching deploy) while
// other deploy-control ops stay at 60 s, and that createServerAdmin +
// createNodeClient give ONLY public-deploy-redeploy REDEPLOY_TIMEOUT_MS (15 min)
// while all other commands stay at REQUEST_TIMEOUT_MS (20 s).
import { expect, test } from 'bun:test';
import { createNodeClient, NodeError, REDEPLOY_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from '../../obsidian-cyberbaser/src/core/client.js';
import { createServerAdmin } from '../../obsidian-cyberbaser/src/core/server-admin.js';
import { createDeviceKey } from '../../obsidian-cyberbaser/src/core/wire.js';
import { deployTimeoutMs } from '../src/publisher/public-deploy/deploy-control.js';

test('deploy control socket gives redeploy 15 minutes and keeps other ops at 60 seconds', () => {
  expect(deployTimeoutMs('deploy')).toBe(15 * 60_000);
  expect(deployTimeoutMs('redeploy')).toBe(15 * 60_000);
  for (const op of ['status', 'seal-key', 'redeploy-challenge', 'connect', 'disconnect', 'rollback']) {
    expect(deployTimeoutMs(op)).toBe(60_000);
  }
});

test('server-admin passes REDEPLOY_TIMEOUT_MS (15 min) only for public-deploy-redeploy', async () => {
  expect(REQUEST_TIMEOUT_MS).toBe(20_000);
  expect(REDEPLOY_TIMEOUT_MS).toBe(15 * 60_000);
  const calls = [];
  const publisher = 'a'.repeat(64);
  const keyId = 'b'.repeat(64);
  const admin = createServerAdmin({
    ring: {
      adminReady: async () => ({ joined: true, pendingClaim: false, publisher, keyId }),
      signAdmin: async () => 'sig',
    },
    request: async (name, input, options) => {
      calls.push({ name, input, options });
      if (name === 'readAdminChallenge') {
        return { admin: publisher, nonce: 'n'.repeat(43), issuedAt: 1000, expiresAt: 60_000 };
      }
      return { site: 'cyberchief', state: 'public-live' };
    },
  });

  await admin.pause('cyberchief', 'tap');
  const pauseSubmit = calls.find((c) => c.name === 'submitAdminRequest');
  expect(pauseSubmit.options).toBeUndefined();

  await admin.confirmRedeploy({
    challenge: { site: 'cyberchief', target: { accountId: 'c'.repeat(32), script: 'cyberchief' }, commit: 'd'.repeat(40), generation: 0, nonce: 'x', expiresAt: 99_999 },
  }, { dryRun: true }, 'tap', 5000);
  const dryRunSubmit = calls.filter((c) => c.name === 'submitAdminRequest').at(-1);
  expect(dryRunSubmit.options).toEqual({ timeoutMs: REDEPLOY_TIMEOUT_MS });

  await admin.confirmRedeploy({
    challenge: { site: 'cyberchief', target: { accountId: 'c'.repeat(32), script: 'cyberchief' }, commit: 'd'.repeat(40), generation: 0, nonce: 'y', expiresAt: 99_999 },
  }, {}, 'tap', 5000);
  const publishSubmit = calls.filter((c) => c.name === 'submitAdminRequest').at(-1);
  expect(publishSubmit.options).toEqual({ timeoutMs: REDEPLOY_TIMEOUT_MS });
});

test('createNodeClient.request honors per-call timeoutMs for slow redeploy without affecting fast calls', async () => {
  const key = await createDeviceKey();
  const pairing = {
    version: 1,
    keyId: 'dev-1',
    audience: `cyberbaser.owner.iroh.v1:${'a'.repeat(64)}`,
    grants: ['publish'],
    ticket: 'endpoint1',
    nodeId: 'a'.repeat(64),
    publicKey: key.publicKey,
    privateKey: key.privateKey,
    irohSecret: new Uint8Array(32),
  };
  let delayMs = 0;
  const encoder = new TextEncoder();
  const carrier = {
    async open() {
      return {
        nodeId: () => pairing.nodeId,
        endpointId: () => 'b'.repeat(64),
        async exchange(bytes) {
          const msg = JSON.parse(new TextDecoder().decode(bytes));
          if (msg.type === 'challenge') {
            return encoder.encode(`${JSON.stringify({ ok: true, challenge: Buffer.alloc(32, 1).toString('base64') })}\n`);
          }
          if (delayMs > 0) await Bun.sleep(delayMs);
          return encoder.encode(`${JSON.stringify({ ok: true, receipt: { state: 'public-live' } })}\n`);
        },
        async close() {},
      };
    },
  };
  const client = createNodeClient({ carrier });
  delayMs = 120;
  let err = null;
  try { await client.request(pairing, 'submitAdminRequest', { intent: {}, signature: '' }, { timeoutMs: 40 }); }
  catch (e) { err = e; }
  expect(err).toBeInstanceOf(NodeError);
  expect(err.kind).toBe('unreachable');

  const ok = await client.request(pairing, 'submitAdminRequest', { intent: {}, signature: '' }, { timeoutMs: 500 });
  expect(ok).toEqual({ state: 'public-live' });
});
