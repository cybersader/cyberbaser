// Site 1 only. All transitions, including recovery in ordinary owner-ring
// operations, run under the existing publisher checkpoint flock. The only
// network wait is between the two transactions in submitEvidence.
import { createHmac, sign, verify } from 'node:crypto';
import path from 'node:path';
import { canonicalJson, ed25519FromSeed, ed25519PublicKeyObject, fromB64url, signStatement } from '../../../../packages/signed-intent/src/index.js';
import { validEd25519Signature } from '../../../../packages/signed-intent/src/ring.js';
import { ENROLLMENT_DOMAINS, admitSite1PairRequest, enrollmentBinding, enrollmentDigest, enrollmentFrame,
  parseEnrollmentJson, parseUniqueJson, registrationCode, site1PairReceiptBody, verifyEnrollmentGenesis, verifyEnrollmentProofs } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { readPrivate, writePrivate } from './owner-keys.js';
import { exact, hash, loadBootstrapPolicy, requireEnrollment as check, time } from './enrollment-policy.js';
import { assertion, bootstrapProofs, checkGrant, creation, issuerKeys, randomToken } from './enrollment-proofs.js';

export { loadBootstrapPolicy, validateBootstrapPolicy } from './enrollment-policy.js';
export const ENROLLMENT_FILES = Object.freeze({ journal: 'admin-enrollment.json', clock: 'admin-clock.json',
  pending: 'admin-pending.json', pairing: 'site1-pairing.json' });
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const empty = () => ({ candidates: [], starts: [] });
const copy = (x) => parseEnrollmentJson(canonicalJson(x));
const statement = (owner, body) => ({ body, signature: signStatement(body, owner.seed) });
const pins = ({ installationId, publisher, nodeId }) => ({ installationId, publisher, nodeId });
const bound = (policy, candidate, now) => verifyEnrollmentProofs({ ...candidate, ...pins(policy), kind: policy.provider.kind,
  policyDigest: candidate.C.policyDigest, clientEndpointId: candidate.C.clientEndpointId, now });

export function createAdminEnrollment({ checkpointDirectory, owner, uid, now, locked, readCheckpoint, readHistory,
  current, removeClaim, install, config }) {
  const { publisher } = owner;
  const instance = randomToken(); // No interrupted ceremony is usable by a new process.
  const getKeys = issuerKeys(config?.fetchKeys);
  const file = (name) => path.join(checkpointDirectory, ENROLLMENT_FILES[name]);
  // Detect damaged or interchanged private files, including a decision whose
  // candidate is well formed but was not the one authorized. Not anti-rollback.
  const mac = (name, data) => createHmac('sha256', owner.seed).update(`admin-enrollment/v1/${name}\n${canonicalJson(data)}`).digest('hex');
  const save = (name, data) => writePrivate(file(name), { data, mac: mac(name, data) }, { durable: true });
  async function load(name) {
    const value = await readPrivate(file(name), uid, parseUniqueJson);
    if (value === null) return null;
    check(exact(value, ['data', 'mac']) && value.mac === mac(name, value.data));
    return structuredClone(value.data);
  }
  async function policyFor(marker) {
    const { policy, policyDigest } = await loadBootstrapPolicy(config?.source, publisher);
    check(marker.mode === 'authenticated' && marker.epoch === policy.epoch && marker.policyDigest === policyDigest && marker.publisher === publisher);
    return policy;
  }
  async function noLegacy() { check((await owner.owners()).keys.length === 0); }
  async function advance(marker) {
    const last = await load('clock');
    const at = now();
    check(last?.epoch === marker.epoch && time(last.at) && time(at) && at >= last.at);
    if (at !== last.at) await save('clock', { epoch: marker.epoch, at });
    return at;
  }
  async function arm() {
    return locked(async () => {
      const { policy, policyDigest } = await loadBootstrapPolicy(config?.source, publisher);
      check(bootstrapProofs.isConfigured(policy) && (!policy.provider.allowRotation || typeof config.fetchKeys === 'function'));
      for (const name of Object.keys(ENROLLMENT_FILES)) check(await load(name) === null);
      check(await readCheckpoint() === null && await readHistory() === null);
      const at = now();
      check(time(at) && at < policy.closesAt);
      const marker = { mode: 'authenticated', publisher, policyDigest, epoch: policy.epoch };
      await owner.disableLegacy(marker, noLegacy);
      // A partial activation is neither helper mode nor an open begin window.
      await save('journal', { marker, phase: 'activating', decision: null });
      await save('clock', { epoch: marker.epoch, at });
      await save('pending', empty());
      await save('pairing', { challenges: [] });
      await removeClaim();
      await save('journal', { marker, phase: 'armed', decision: null });
      return marker;
    });
  }

  async function finish(journal, policy, checkpoint, history) {
    const { marker, decision } = journal;
    const { candidate, decidedAt, nonce, B } = decision;
    check(candidate.C.policyDigest === marker.policyDigest && candidate.T.nonce === nonce && candidate.B === B
      && (await bound(policy, candidate, decidedAt)).ok);
    const pin = candidate.T.genesisFingerprint;
    check(checkpoint === null || (checkpoint.head.seq === 0 && checkpoint.head.hash === pin && checkpoint.head.ringId === pin));
    check(history === null || (checkpoint !== null && same(history, [candidate.genesis])));
    await install([candidate.genesis], checkpoint === null ? pin : null);
    await save('pending', empty());
    journal.phase = 'pinned';
    await save('journal', journal);
  }

  // This check also runs for a helper or CLI instance opened before activation.
  async function inspect() {
    const journal = await load('journal');
    const guard = await readPrivate(owner.guard, uid, parseUniqueJson);
    if (journal === null) {
      check(guard === null && await load('clock') === null);
      return null;
    }
    const { marker, phase, decision } = journal;
    check(same(guard, marker) && ['armed', 'decided', 'pinned'].includes(phase));
    const policy = await policyFor(marker);
    await noLegacy();
    const at = await advance(marker);
    const checkpoint = await readCheckpoint();
    if (phase === 'armed') check(decision === null && checkpoint === null && await readHistory() === null);
    if (phase === 'decided') await finish(journal, policy, checkpoint, await readHistory());
    if (phase === 'pinned') check(checkpoint && checkpoint.head.ringId === decision.candidate.T.genesisFingerprint);
    return { journal, policy, at };
  }
  const exclusive = (task) => locked(async () => {
    const state = await inspect();
    check(state || !config);
    return task();
  });
  async function helperOnly() {
    check(!config && await load('journal') === null);
    await owner.legacyOnly();
  }
  function transact(task) {
    return locked(async () => {
      const state = await inspect();
      check(state);
      return task(state);
    });
  }
  async function pendingState({ journal, at }) {
    check(journal.phase === 'armed');
    const store = await load('pending');
    check(store && store.candidates.length <= 16 && store.starts.length <= 30);
    const count = store.candidates.length;
    store.candidates = store.candidates.filter(({ T }) => T.expiresAt > at);
    store.starts = store.starts.filter((start) => start > at - 60_000);
    if (count !== store.candidates.length) await save('pending', store);
    return store;
  }
  const challenge = ({ T, C }) => statement(owner, { v: 1, kind: 'admin-enrollment-challenge', publisher, T, C });
  const review = ({ T, C, ref }) => statement(owner, { v: 1, kind: 'admin-enrollment-review', publisher, T, C, ref });
  async function begin(input) {
    const request = copy(input);
    check(exact(request, ['genesis', 'candidatePairingPublicKey', 'deviceLabel', 'nodeId', 'clientEndpointId']));
    return transact(async (state) => {
      const { at, journal: { marker }, policy } = state;
      const { genesis, candidatePairingPublicKey, deviceLabel, nodeId, clientEndpointId } = request;
      check(at >= policy.opensAt && at < policy.closesAt && policy.nodeId === nodeId);
      const store = await pendingState(state);
      check(store.starts.length < 30);
      store.starts.push(at);
      await save('pending', store);
      const existing = store.candidates.find((x) => same(x.genesis, genesis) && x.C.clientEndpointId === clientEndpointId
        && x.C.nodeId === nodeId && x.C.deviceLabel === deviceLabel && x.T.candidatePairingPublicKey === candidatePairingPublicKey
        && x.C.policyDigest === marker.policyDigest);
      if (existing) return challenge(existing);
      check(store.candidates.length < 16 && store.candidates.filter((x) => x.C.clientEndpointId === clientEndpointId).length < 2);
      const valid = await verifyEnrollmentGenesis({ genesis, candidatePairingPublicKey, publisher, now: at });
      check(valid.ok);
      const { candidateDeviceId, genesisDigest, genesisFingerprint } = valid;
      const T = { installationId: policy.installationId, publisher, site: 'site-1', candidateDeviceId, candidatePairingPublicKey,
        genesisDigest, genesisFingerprint, purpose: 'pin-site-1-admin', nonce: randomToken(), issuedAt: at,
        expiresAt: at + (policy.provider.kind === 'oidc' ? 300_000 : 900_000) };
      const C = { digest: await enrollmentDigest(T), policyDigest: marker.policyDigest, deviceLabel, nodeId, clientEndpointId };
      const { B } = await enrollmentBinding(T, C);
      store.candidates.push({ B, T, C, genesis });
      await save('pending', store);
      return challenge({ T, C });
    });
  }
  async function submit(input) {
    const proofs = copy(input);
    return transact(async (state) => {
      const store = await pendingState(state);
      const item = store.candidates.find((x) => x.B === proofs.B);
      check(item && item.C.policyDigest === state.journal.marker.policyDigest && (await bound(state.policy, { ...item, proofs }, state.at)).ok);
      if (!item.ref) {
        item.proofs = proofs;
        item.ref = randomToken(16);
        await save('pending', store);
      }
      return review(item);
    });
  }
  async function reviewed(input, start) {
    const request = copy(input);
    check(exact(request, ['ref', 'B']) && fromB64url(request.ref, 16) && hash(request.B));
    return transact(async (state) => {
      const store = await pendingState(state);
      const pending = store.candidates.find((x) => x.ref === request.ref && x.B === request.B);
      check(pending && pending.C.policyDigest === state.journal.marker.policyDigest);
      if (!start) return review(pending);
      const flow = randomToken();
      pending.attempt = { instance, flow, createdAt: state.at, reserved: false };
      const result = await bootstrapProofs.start({ policy: state.policy, pending });
      check(result.ok);
      Object.assign(pending.attempt, result.privateState);
      await save('pending', store);
      return { flow, ...result.publicOptions };
    });
  }
  function withFlow(flow, action, reserved = false) {
    check(fromB64url(flow, 32));
    return transact(async (state) => {
      const store = await pendingState(state);
      const item = store.candidates.find((x) => x.attempt?.flow === flow);
      check(item && item.attempt.instance === instance && item.attempt.reserved === reserved
        && item.C.policyDigest === state.journal.marker.policyDigest);
      return action(item, state, () => save('pending', store));
    });
  }
  // Host management only. Neither operation is in either relay's allowlist.
  async function grantForCode({ code }) {
    check(typeof code === 'string' && /^[a-f0-9]{16}$/u.test(code));
    return transact(async (state) => {
      const matches = [];
      for (const item of (await pendingState(state)).candidates) {
        const attempt = item.attempt;
        if (attempt?.G && attempt.instance === instance && !attempt.reserved && !attempt.grantHash
          && await registrationCode(attempt.G) === code) matches.push(item);
      }
      check(matches.length === 1);
      return { G: matches[0].attempt.G, review: review(matches[0]) };
    });
  }
  async function grant({ flow }) {
    return withFlow(flow, (item) => {
      check(item.attempt.G);
      return { G: item.attempt.G, review: review(item) };
    });
  }
  async function approve(input) {
    const request = copy(input);
    check(exact(request, ['G', 'signature']));
    return withFlow(request.G.flow, async (item, state, persist) => {
      check(item.attempt.G && !item.attempt.grantHash);
      item.attempt.grantHash = await checkGrant(state.policy, item, request, state.at);
      item.attempt.signature = request.signature;
      await persist();
      return { approved: true };
    });
  }
  async function registrationOptions(input) {
    check(exact(input, ['flow']));
    return withFlow(input.flow, async (item, { policy }) => {
      const { G, signature } = item.attempt;
      check(G && signature);
      return { G, signature, publicKey: { rp: { id: G.rpId, name: policy.serverName },
        user: { id: G.userHandle, name: 'administrator', displayName: 'Administrator' }, challenge: await creation(item),
        attestation: 'none', authenticatorSelection: { userVerification: 'required' },
        pubKeyCredParams: [-7, -257].map((alg) => ({ type: 'public-key', alg })) } };
    });
  }
  async function assertionOptions(input) {
    const { flow, credentialId } = input;
    check(exact(input, ['flow', 'credentialId']) && fromB64url(credentialId, 1, 1023));
    return withFlow(flow, async (item, state, persist) => {
      check(item.attempt.grantHash && !item.attempt.challenge);
      Object.assign(item.attempt, { credentialId, challenge: randomToken() });
      const challenge = await assertion(item);
      await persist();
      return { publicKey: { rpId: state.policy.provider.rpId, challenge, userVerification: 'required',
        allowCredentials: [{ type: 'public-key', id: credentialId }] } };
    });
  }
  async function submitEvidence(input) {
    try {
      let evidence = copy(input);
      input = null;
      const { flow } = evidence;
      const reservation = await withFlow(flow, async (item, { policy, at }, persist) => {
        item.attempt.reserved = true;
        await persist(); // Even refusal or a process death burns the attempt.
        return { policy, at, B: item.B };
      });
      const keys = await getKeys(reservation.policy, reservation.at);
      return await withFlow(flow, async (item, { policy, journal, at }) => {
        check(item.B === reservation.B && same(policy, reservation.policy));
        const result = await bootstrapProofs.verify({ policy, pending: item, rawEvidence: evidence, now: at, keys });
        evidence = null;
        check(result.ok);
        const { B, T, C, genesis, proofs } = item;
        const candidate = { B, T, C, genesis, proofs };
        check((await bound(policy, candidate, at)).ok);
        await policyFor(journal.marker);
        const decidedAt = await advance(journal.marker);
        check(decidedAt < T.expiresAt && decidedAt < result.facts.notAfter);
        journal.phase = 'decided';
        journal.decision = { B, candidate, decidedAt, nonce: T.nonce };
        await save('journal', journal);
        config.afterWrite?.('decided');
        await finish(journal, policy, null, null);
        return { pinned: true, B };
      }, true);
    } catch { check(false); } // No provider exception or raw evidence on the wire.
  }

  async function pairing(input, admit) {
    const request = copy(input);
    const fields = ['nodeId', 'clientEndpointId', 'challenge'];
    check(exact(request, admit ? [...fields, 'P', 'signature', 'possession'] : fields)
      && hash(request.clientEndpointId) && fromB64url(request.challenge, 32));
    return transact(async ({ journal, policy, at }) => {
      check(journal.phase === 'pinned' && request.nodeId === policy.nodeId);
      const ring = await current(); // includes the publisher's recovery observation
      const store = await load('pairing');
      store.challenges = store.challenges.filter((entry) => at < entry.expiresAt);
      const { nodeId, clientEndpointId, challenge } = request;
      if (!admit) {
        check(store.challenges.length < 128);
        const body = { v: 1, kind: 'site1-pair-challenge', ...pins(policy), site: 'site-1', clientEndpointId, challenge,
          head: ring.head, nonce: randomToken(), issuedAt: at, expiresAt: at + 60_000 };
        store.challenges.push(body);
        await save('pairing', store);
        return statement(owner, body);
      }
      const admitted = await admitSite1PairRequest({ ...pins(policy), clientEndpointId, challenge, now: at,
        ring, recoveryObserved: true, P: request.P, signature: request.signature, possession: request.possession,
        async consume(nonce, digest, P) {
          const entry = store.challenges.find((x) => x.nonce === nonce);
          if (!entry || entry.digest || entry.nodeId !== nodeId || entry.clientEndpointId !== clientEndpointId
            || entry.challenge !== challenge || !same(entry.head, P.head) || entry.issuedAt !== P.issuedAt
            || entry.expiresAt !== P.expiresAt || store.challenges.some((x) => x.digest === digest)
            || await advance(journal.marker) >= entry.expiresAt) return false;
          entry.digest = digest;
          await save('pairing', store);
          return true;
        } });
      check(admitted.ok);
      const body = await site1PairReceiptBody(admitted.P);
      const signature = sign(null, enrollmentFrame(ENROLLMENT_DOMAINS.receipt, body), ed25519FromSeed(owner.seed).privateKey);
      return { body, signature: signature.toString('base64url') };
    });
  }
  async function status(input) {
    const { signature, ...poll } = copy(input);
    check(exact(poll, ['op', 'B', 'nodeId', 'clientEndpointId', 'challenge']) && poll.op === 'status' && fromB64url(poll.challenge, 32));
    return transact(async (state) => {
      const pinned = state.journal.phase === 'pinned';
      const item = pinned ? state.journal.decision.candidate : (await pendingState(state)).candidates.find((x) => x.B === poll.B && x.ref);
      const sig = fromB64url(signature, 64);
      check(item && item.B === poll.B && item.C.nodeId === poll.nodeId && item.C.clientEndpointId === poll.clientEndpointId
        && validEd25519Signature(sig) && verify(null, enrollmentFrame('cyberbaser.admin-enrollment.poll.v1', poll),
          ed25519PublicKeyObject(Buffer.from(item.T.candidatePairingPublicKey, 'base64')), sig));
      return statement(owner, { v: 1, kind: 'admin-enrollment-status', publisher, B: poll.B, challenge: poll.challenge, pinned });
    });
  }
  return Object.freeze({ exclusive, helperOnly, initialize: () => locked(inspect),
    api: Object.freeze({ arm, begin, submit, status, review: (request) => reviewed(request, false), startFlow: (request) => reviewed(request, true),
      grant, grantForCode, approve, registrationOptions, assertionOptions, submitEvidence,
      requirePinned: () => transact(({ journal }) => check(journal.phase === 'pinned')),
      pairChallenge: (request) => pairing(request, false), pair: (request) => pairing(request, true) }) });
}
