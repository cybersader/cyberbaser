// One small, closed conversation per authenticated Iroh connection. The node
// supplies both endpoints, never a forwarded peer name or caller-chosen grant.
import { randomBytes } from 'node:crypto';
import { readPrivateKeyJson } from './core/device-key-files.js';
import { enrollmentBinding, SITE1_OWNER_GRANTS, verifySite1PairPossession, verifySite1PairReceipt } from '../../../packages/signed-intent/src/admin-enrollment.js';
import { fromB64url, verifyPublisherStatement } from '../../../packages/signed-intent/src/webcrypto.js';
import { plainData } from './core/device-keys.js';
import { ownerRequest } from './publisher/owner-control.js';

const fresh = () => randomBytes(32).toString('base64url');
const check = (ok) => { if (!ok) throw new Error('enrollment refused'); };
export async function readNodePins(file) {
  const pins = plainData(await readPrivateKeyJson(file, 1024), ['nodeId', 'publisher', 'site', 'installationId']);
  check(pins?.site === 'site-1' && fromB64url(pins.installationId, 32)
    && [pins.nodeId, pins.publisher].every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/u.test(key)));
  return Object.freeze(pins);
}

export function enrollmentSession({ policy, store, socketPath, now = Date.now }, { nodeId, clientEndpointId, audience }) {
  const { publisher, installationId } = policy;
  check(policy.nodeId === nodeId && policy.site === 'site-1');
  const peer = { nodeId, clientEndpointId };
  const relay = (op, record) => ownerRequest({ socketPath, op, record });
  let next = 'start';
  let challenge;
  let context;
  return async (message) => {
    const step = next;
    next = null; // spend even on failure, before awaiting I/O
    if (step === 'start' && message?.op === 'begin') {
      check(plainData(message, ['op', 'genesis', 'candidatePairingPublicKey', 'deviceLabel']));
      const { genesis, candidatePairingPublicKey, deviceLabel } = message;
      const reply = await relay('enrollment-begin', { ...peer, genesis, candidatePairingPublicKey, deviceLabel });
      context = await enrollmentBinding(reply.body.T, reply.body.C);
      check(context.C.nodeId === nodeId && context.C.clientEndpointId === clientEndpointId);
      next = 'submit';
      return reply;
    }
    if (step === 'submit' && message?.op === 'submit') {
      check(plainData(message, ['op', 'proofs']));
      check(message.proofs.B === context.B);
      return relay('enrollment-submit', message.proofs);
    }
    if (step === 'start' && plainData(message, ['op'])?.op === 'status-challenge') {
      challenge = fresh();
      next = 'status';
      return { challenge };
    }
    if (step === 'status' && message?.op === 'status') {
      check(plainData(message, ['op', 'B', 'signature']));
      return relay('enrollment-status', { ...message, ...peer, challenge });
    }
    if (step === 'start' && plainData(message, ['op'])?.op === 'site1-pair-challenge') {
      challenge = fresh();
      const reply = await relay('site1-pair-challenge', { ...peer, challenge });
      next = 'pair';
      return reply;
    }
    check(step === 'pair' && plainData(message, ['op', 'P', 'signature', 'possession'])?.op === 'site1-pair-submit');
    const { P, signature, possession } = message;
    check(P.nodeId === nodeId && P.clientEndpointId === clientEndpointId && P.challenge === challenge
      && P.publisher === publisher && P.installationId === installationId && await verifySite1PairPossession(P, possession));
    const receipt = await relay('site1-pair', { ...peer, challenge, P, signature, possession });
    const probe = fresh();
    const view = await ownerRequest({ socketPath, op: 'ring-view', challenge: probe, nonce: null });
    const body = view.body;
    check(body.v === 1 && body.kind === 'owner-ring-view' && body.publisher === publisher && body.challenge === probe
      && body.nonce === null && await verifyPublisherStatement(body, view.signature, publisher));
    check((await verifySite1PairReceipt({ receipt, P, possession, head: body.head, ...peer, publisher, installationId,
      challenge, now: now() })).ok);
    const { keyId } = await store.installSite1(P);
    return { receipt, keyId, audience, grants: SITE1_OWNER_GRANTS };
  };
}
