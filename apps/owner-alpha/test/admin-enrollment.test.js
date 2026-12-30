import { afterEach, expect, test } from 'bun:test';
import { sign } from 'node:crypto';
import net from 'node:net';
import { verifyStatement } from '../../../packages/signed-intent/src/index.js';
import * as wire from '../../../packages/signed-intent/src/admin-enrollment.js';
import { publisherEnrollmentCommand } from '../../../packaging/src/cli.js';
import { runHostAdminSetup } from '../../../packaging/src/approve-registration.js';
import { createAuthSocket } from '../src/publisher/auth-socket.js';
import { enrollmentSession } from '../src/iroh-enrollment.js';
import { startHostApproval } from '../src/publisher/enrollment-host.js';
import { ownerRequest, startOwnerControl } from '../src/publisher/owner-control.js';
import { publisherCall } from '../src/publisher/socket-client.js';
import { serverProfile, submitCandidate, enrollmentStatus, pairSite1 } from '../../obsidian-cyberbaser/src/core/admin-enrollment.js';
import { expectRejected } from './async-assert.js';
import { clean, cleanup, fixture, passkey, host, other, device, pair, entry, key, token, b64, digest,
  nodeId, clientEndpointId } from './enrollment-fixture.js';

afterEach(cleanup);

async function setup(f) {
  const socket = await startHostApproval({ checkpointDirectory: f.options.checkpointDirectory, gate: f.gate });
  clean.push(() => socket.close());
  const exchange = publisherCall(socket.address);
  const env = { CYBERBASER_ENROLLMENT_TICKET: 'endpoint1', CYBERBASER_SETUP_POLICY_DIGEST: digest(f.policy) };
  const options = { ...f.options, enrollment: f.enrollment };
  const events = [];
  const call = async (op, request) => {
    events.push(op);
    if (!op.startsWith('enroll-')) return exchange(op, request);
    const result = await publisherEnrollmentCommand(options, op, undefined, env);
    if (op === 'enroll-link') expect(Object.keys(result).sort()).toEqual(['fingerprint', 'link', 'profile']);
    return result;
  };
  const run = (patch) => runHostAdminSetup({ call, policy: f.policy, now: f.options.now, write: () => {},
    question: async () => (await exchange('pending', {}))[0]?.display ?? '', loadHostKey() { events.push('key'); return host.cryptoKey; }, ...patch });
  return { run, exchange, events, call };
}

async function secondCandidate(f) {
  const pairing = await key(11);
  const genesis = await entry(other, 'genesis', { ...f.tuple.genesis.body, device: other.record });
  const { body: { T, C } } = await f.gate.begin({ ...f.tuple, genesis, candidatePairingPublicKey: pairing.base64,
    clientEndpointId: 'c'.repeat(64) });
  const proofs = await wire.signEnrollmentProofs(other.cryptoKey, pairing.cryptoKey, T, C);
  await f.gate.submit(proofs);
  return proofs.B;
}

async function checkPollAndPair(f, B) {
  const connection = { nodeId, clientEndpointId, challenge: token(6) };
  const poll = { op: 'status', B, ...connection };
  const signature = b64(sign(null, wire.enrollmentFrame('cyberbaser.admin-enrollment.poll.v1', poll), pair.privateKey));
  const status = await f.gate.status({ ...poll, signature });
  expect(verifyStatement(status.body, status.signature, f.policy.publisher)).toBe(true);
  expect(status.body).toMatchObject({ pinned: true, B });
  const { body: { head, nonce, installationId, publisher, issuedAt, expiresAt } } = await f.gate.pairChallenge(connection);
  const P = { head, nonce, installationId, publisher, issuedAt, expiresAt, ...connection, site: 'site-1', keyId: device.keyId,
    pairingPublicKey: pair.base64, deviceLabel: f.tuple.deviceLabel, kind: 'owner-device', grants: wire.SITE1_OWNER_GRANTS };
  const request = { ...connection, P, signature: await wire.signSite1PairRequest(device.cryptoKey, P),
    possession: await wire.signSite1PairPossession(pair.cryptoKey, P) };
  const receipt = await f.gate.pair(request);
  expect((await wire.verifySite1PairReceipt({ ...request, receipt, head, installationId, publisher, now: f.clock.at })).ok).toBe(true);
}

test('host setup arms once, waits for dual proof and pins only the chosen full binding despite identical labels', async () => {
  const f = await fixture({ provider: passkey, arm: false });
  const { run, exchange, events, call } = await setup(f);
  await expectRejected(f.gate.arm('f'.repeat(64)));
  await expectRejected(exchange('pending', {}));
  let first, second, grant, output = '';
  await run({
    write(text) { output += text; },
    async wait(ms) {
      expect(ms).toBe(1500);
      expect(wire.decodeSetupDescriptor(output.match(/cyberbaser-setup:v1\.\S+/u)[0])).toMatchObject({ publisher: f.policy.publisher,
        policyDigest: digest(f.policy), ticket: 'endpoint1' });
      expect(output).toMatch(/Profile fingerprint: [a-f0-9]{4}( [a-f0-9]{4}){3}/u);
      await f.gate.begin(f.tuple);
      expect(await exchange('pending', {})).toEqual([]);
      const target = await f.prepare();
      const competitor = await secondCandidate(f);
      [first, second] = await exchange('pending', {});
      expect(first).toMatchObject(target);
      expect(second.B).toBe(competitor);
      expect(second.deviceLabel).toBe(first.deviceLabel);
      expect(second.display).not.toBe(first.display);
      expect(Object.keys(first).sort()).toEqual(['B', 'candidateDeviceId', 'candidatePairingPublicKey', 'deviceLabel', 'display',
        'expiresAt', 'genesisDigest', 'genesisFingerprint', 'ref']);
    },
    async question(prompt) {
      expect(events).not.toContain('key');
      expect(prompt).toBe('Enter the exact Match code shown in your plugin to approve: ');
      expect(output).toContain(`Match code: ${first.display}\n\nGenesis fingerprint: ${first.genesisFingerprint}`);
      expect(output).toContain(`Match code: ${second.display}\n\nGenesis fingerprint: ${second.genesisFingerprint}`);
      return first.display;
    },
    async call(op, request) {
      if (op !== 'host-confirm') {
        const value = await call(op, request);
        return op === 'pending' ? [...value].reverse() : value;
      }
      grant = request;
      expect(grant.body.B).toBe(first.B);
      const swapped = { ...grant.body, B: second.B, genesisDigest: second.genesisDigest, genesisFingerprint: second.genesisFingerprint,
        candidateDeviceId: second.candidateDeviceId, candidatePairingPublicKey: second.candidatePairingPublicKey };
      const tampered = { ...grant.body, genesisFingerprint: second.genesisFingerprint };
      const cross = b64(sign(null, wire.enrollmentFrame(wire.ENROLLMENT_DOMAINS.registration, grant.body), host.privateKey));
      for (const bad of [{ ...grant, body: swapped }, { body: tampered, signature: await wire.signHostConfirmation(host.cryptoKey, tampered) },
        { ...grant, signature: cross }, { ...grant, ref: first.ref }, { ...grant, signature: await wire.signHostConfirmation(other.cryptoKey, grant.body) }]) {
        await expectRejected(exchange('host-confirm', bad));
      }
      expect((await f.ring.status()).ringState).toBe('uninitialized');
      return call(op, request);
    },
  });
  expect(events).toEqual(['enroll-status', 'enroll-arm', 'enroll-link', 'pending', 'pending', 'key', 'host-confirm']);
  expect(output).toContain('Approved. Return to your Cyberbaser plugin to finish setup.');
  expect(output).not.toContain(grant.signature);
  expect((await f.read('journal')).data.decision.B).toBe(first.B);
  expect((await f.read('pending')).data.candidates).toEqual([]);
  await expectRejected(exchange('host-confirm', grant));
  await checkPollAndPair(f, first.B);
  expect((await (await f.restart()).status()).head.ringId).toBe(first.genesisFingerprint);
  let rerunOutput = '';
  await expectRejected(run({ write(text) { rerunOutput += text; } }));
  expect(rerunOutput).toContain('Site 1 is already configured. Return to your Cyberbaser plugin to finish pairing.');
});

test('timeout, stale candidates, forged displays and inexact answers never load the key', async () => {
  const f = await fixture({ provider: passkey });
  const { run, exchange, events, call } = await setup(f);
  await expectRejected(run({ timeoutMs: 1000, wait(ms) { f.clock.at += ms; } }));
  await f.prepare();
  const [item] = await exchange('pending', {});
  await expectRejected(run({ question: () => 'APPROVE' }));
  await expectRejected(run({ question: () => `${item.display} ` }));
  await expectRejected(run({ call: (op, request) => op === 'pending' ? [{ ...item, display: '0000 0000 0000 0000' }] : call(op, request) }));
  await secondCandidate(f);
  await expectRejected(run({ question: () => item.display.replaceAll(' ', '') }));
  await expectRejected(run({ question: () => {
    f.clock.at = item.expiresAt;
    return item.display;
  } }));
  expect(events).not.toContain('key');
  expect(events).not.toContain('enroll-arm');
  expect(await exchange('pending', {})).toEqual([]);
});

test('deadline is exclusive at the publisher and an interrupted decision recovers only the chosen genesis', async () => {
  const f = await fixture({ provider: passkey, afterWrite(stage) { if (stage === 'decided') throw new Error('interrupted'); } });
  const { run, call } = await setup(f);
  const { B } = await f.prepare();
  await expectRejected(run({ call(op, request) {
    if (op === 'host-confirm') f.clock.at = request.body.expiresAt;
    return call(op, request);
  } }));
  expect((await f.read('journal')).data.phase).toBe('armed');
  // The operator window stops new starts but does not shorten this live transaction.
  const [item] = await f.gate.pending();
  const { candidateDeviceId, candidatePairingPublicKey, genesisDigest, genesisFingerprint } = item;
  const body = { installationId: f.policy.installationId, publisher: f.policy.publisher, site: 'site-1', policyDigest: digest(f.policy),
    B, candidateDeviceId, candidatePairingPublicKey, genesisDigest, genesisFingerprint, issuedAt: f.clock.at, expiresAt: f.clock.at + 1 };
  const request = { body, signature: await wire.signHostConfirmation(host.cryptoKey, body) };
  await expectRejected(call('host-confirm', request));
  expect((await f.read('journal')).data.phase).toBe('decided');
  f.clock.at = item.expiresAt;
  const restarted = await f.restart();
  expect((await restarted.status()).head.ringId).toBe(genesisFingerprint);
  await expectRejected(restarted.enrollment.hostConfirm(request));
});

test('host acts are absent from both relay sockets and cannot override an OIDC policy', async () => {
  const oidc = await fixture();
  const target = await oidc.prepare();
  await expectRejected(oidc.gate.pending());
  await expectRejected(oidc.gate.hostConfirm({ body: target, signature: token(1) }));
  const f = await fixture({ provider: passkey });
  await f.prepare();
  const auth = net.createServer(createAuthSocket({ ring: f.ring, authUid: 65531, peerUid: () => 65531 }));
  const address = f.file('auth.sock');
  await new Promise((resolve, reject) => auth.once('error', reject).listen(address, resolve));
  clean.push(() => new Promise((resolve) => auth.close(resolve)));
  const socketPath = `${f.root}/publisher`;
  const node = await startOwnerControl({ socketPath, ownerKeys: f.ring });
  clean.push(() => node.close());
  const { run, call } = await setup(f);
  await run({ async call(op, request) {
    if (op === 'pending' || op === 'host-confirm') {
      await expectRejected(publisherCall(address)(op, request));
      await expectRejected(ownerRequest({ socketPath, op, record: request }));
    }
    return call(op, request);
  } });
});

test('plugin setup code import, dual-proof submission, host confirmation and Site 1 pairing work end-to-end', async () => {
  const f = await fixture({ provider: passkey, arm: false });
  const { run } = await setup(f);
  const challenges = [];
  const client = {
    async enrollment(_pending, fn) {
      return fn(async ({ op, ...req }) => {
        if (op === 'begin') return f.gate.begin({ ...req, nodeId, clientEndpointId });
        if (op === 'submit') return f.gate.submit(req.proofs);
        if (op === 'status-challenge') {
          const challenge = token(challenges.length + 20);
          challenges.push(challenge);
          return { challenge };
        }
        if (op === 'status') return f.gate.status({ op: 'status', B: req.B, nodeId, clientEndpointId,
          challenge: challenges.at(-1), signature: req.signature });
        if (op === 'site1-pair-challenge') {
          const challenge = token(challenges.length + 40);
          challenges.push(challenge);
          return f.gate.pairChallenge({ nodeId, clientEndpointId, challenge });
        }
        if (op === 'site1-pair-submit') {
          const receipt = await f.gate.pair({ nodeId, clientEndpointId, challenge: challenges.at(-1), P: req.P,
            possession: req.possession, signature: req.signature });
          return { receipt, keyId: device.keyId, audience: `cyberbaser.owner.iroh.v1:${nodeId}`, grants: wire.SITE1_OWNER_GRANTS };
        }
        throw new Error(`unexpected op ${op}`);
      }, clientEndpointId);
    },
  };
  let output = '', pending = null, review = null;
  await run({
    write(text) { output += text; },
    async wait() {
      const code = output.match(/Setup code: (cyberbaser-setup:v1\.\S+)/u)[1];
      const fp = output.match(/Profile fingerprint: ([a-f0-9]{4}(?: [a-f0-9]{4}){3})/u)[1];
      const profile = await serverProfile(code, fp);
      pending = { profile, genesis: f.tuple.genesis, privateKey: pair.cryptoKey, publicKey: pair.base64,
        deviceLabel: f.tuple.deviceLabel, irohSecret: token(99) };
      review = await submitCandidate(client, pending, device.cryptoKey, f.options.now);
      expect(await enrollmentStatus(client, { ...pending, review })).toBe(false);
    },
    async question(prompt) {
      expect(prompt).toBe('Enter the exact Match code shown in your plugin to approve: ');
      expect(output).toContain(`Match code: ${review.display}`);
      return review.display;
    },
  });
  expect(await enrollmentStatus(client, { ...pending, review })).toBe(true);
  const { head, pairing } = await pairSite1(client, {
    enrollment: pending,
    anchor: { ringId: review.fingerprint, seq: 0, hash: review.fingerprint },
    device: { keyId: device.keyId },
  }, device.cryptoKey, f.options.now);
  expect(head.ringId).toBe(review.fingerprint);
  expect(pairing.grants).toEqual(wire.SITE1_OWNER_GRANTS);
});

test('iroh enrollmentSession refuses out-of-order steps, mismatched peer context, wrong submit binding and reuse after error', async () => {
  const f = await fixture({ provider: passkey });
  const socketPath = `${f.root}/enroll-session.sock`;
  const control = await startOwnerControl({ socketPath, ownerKeys: f.ring });
  clean.push(() => control.close());
  const policy = { nodeId, publisher: f.ring.publisher, installationId: f.policy.installationId, site: 'site-1' };
  const makeSession = () => enrollmentSession(
    { policy, store: {}, socketPath, now: f.options.now },
    { nodeId, clientEndpointId, audience: `cyberbaser.owner.iroh.v1:${nodeId}` },
  );

  // Out-of-order steps on a fresh session fail closed and burn the session.
  for (const bad of [
    { op: 'submit', proofs: { B: '0'.repeat(64) } },
    { op: 'status', B: '0'.repeat(64), signature: 'a'.repeat(86) },
    { op: 'site1-pair-submit', P: {}, signature: 'a'.repeat(86), possession: 'a'.repeat(86) },
    { op: 'device-start', C: { nodeId, clientEndpointId: 'f'.repeat(64) }, B: '0'.repeat(64) },
    { op: 'device-poll', C: { nodeId: 'f'.repeat(64), clientEndpointId }, B: '0'.repeat(64), flow: token(11) },
  ]) {
    const session = makeSession();
    await expectRejected(session(bad));
    // Once a step fails, the session cannot be reused even with a valid initial operation.
    await expectRejected(session({ op: 'status-challenge' }));
  }

  // A valid begin followed by a submit carrying a different B is refused and burns the session.
  const session = makeSession();
  const reply = await session({
    op: 'begin',
    genesis: f.tuple.genesis,
    candidatePairingPublicKey: f.tuple.candidatePairingPublicKey,
    deviceLabel: f.tuple.deviceLabel,
  });
  expect(reply.body.kind).toBe('admin-enrollment-challenge');
  await expectRejected(session({ op: 'submit', proofs: { B: '0'.repeat(64), ringSignature: 'a'.repeat(86), pairingSignature: 'a'.repeat(86) } }));
  await expectRejected(session({ op: 'status-challenge' }));
});
