// Site 1 only. All transitions, including recovery in ordinary owner-ring
// operations, run under the existing publisher checkpoint flock. The only
// network waits are between reservation and re-entry for verification.
import { createHmac, sign, verify } from 'node:crypto';
import path from 'node:path';
import { canonicalJson, ed25519FromSeed, ed25519PublicKeyObject, fromB64url, signStatement } from '../../../../packages/signed-intent/src/index.js';
import { validEd25519Signature } from '../../../../packages/signed-intent/src/ring.js';
import { ENROLLMENT_DOMAINS, admitSite1PairRequest, enrollmentBinding, enrollmentDigest, enrollmentFrame,
  parseEnrollmentJson, parseUniqueJson, registrationCode, signDeviceChallenge, site1PairReceiptBody, verifyEnrollmentGenesis,
  verifyEnrollmentProofs, verifyHostConfirmation } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { readPrivate, writePrivate } from './owner-keys.js';
import { exact, hash, loadBootstrapPolicy, requireEnrollment as check, time } from './enrollment-policy.js';
import { assertion, bootstrapProofs, checkGrant, creation, issuerKeys, randomToken, verifyOidcDeviceToken } from './enrollment-proofs.js';
import { deviceRequest } from './oidc-device.js';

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
  const devices = new Map(); // only this publisher process ever holds device codes
  function forget(flow) {
    const entry = devices.get(flow);
    if (entry) {
      clearTimeout(entry.timer);
      entry.deviceCode = null;
      devices.delete(flow);
    }
  }
  let cancellation = 0;
  function cancelDevices() {
    cancellation++;
    for (const flow of devices.keys()) forget(flow);
  }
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
  async function arm(expectedDigest) {
    return locked(async () => {
      const { policy, policyDigest } = await loadBootstrapPolicy(config?.source, publisher);
      if (expectedDigest !== undefined) check(expectedDigest === policyDigest && policy.provider.kind === 'passkey');
      check((policy.provider.kind === 'oidc-device' || bootstrapProofs.isConfigured(policy)) && (!policy.provider.allowRotation || typeof config.fetchKeys === 'function'));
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
    if (phase !== 'armed') cancelDevices();
    for (const [flow, entry] of devices) if (entry.expiresAt <= at) forget(flow);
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
  // Trusted CLI only. The operator window is an additional bound, not a
  // modification to the anchored policy or to previously issued challenges.
  function openWindow(minutes = 15) {
    check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 30);
    return transact(async (state) => {
      const { at, policy } = state;
      check(policy.provider.kind === 'oidc-device' && at >= policy.opensAt && at < policy.closesAt);
      const store = await pendingState(state);
      store.window = { opensAt: at, closesAt: Math.min(at + minutes * 60_000, policy.closesAt) };
      await save('pending', store);
      return store.window;
    });
  }
  function operatorStatus() {
    return locked(async () => {
      const state = await inspect();
      const policy = state?.policy ?? (await loadBootstrapPolicy(config?.source, publisher)).policy;
      const armed = state?.journal.phase === 'armed';
      const store = armed ? await pendingState(state) : empty();
      // Unlike Device Authorization, passkey starts use the operator's
      // anchored interval directly. Every grant still needs host approval.
      const window = armed && policy.provider.kind === 'passkey' && state.at >= policy.opensAt
        ? { opensAt: policy.opensAt, closesAt: policy.closesAt } : store.window;
      return { mode: policy.provider.kind, armed, pinned: state ? state.journal.phase === 'pinned' : (await readCheckpoint()) !== null,
        window: window?.closesAt > state?.at ? window : null, pending: store.candidates.length };
    });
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
      if (policy.provider.kind === 'oidc-device') check(store.window?.opensAt <= at && at < store.window.closesAt);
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
        expiresAt: at + (policy.provider.kind === 'passkey' ? 900_000 : 300_000) };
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
      check(state.policy.provider.kind !== 'oidc-device');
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
  // Host management only. These operations are absent from both relay allowlists.
  function pending() {
    return transact(async (state) => {
      check(state.policy.provider.kind === 'passkey');
      const result = [];
      for (const { ref, B, T, C } of (await pendingState(state)).candidates) {
        if (!ref) continue; // begin alone proves neither key
        const binding = await enrollmentBinding(T, C);
        check(binding.B === B && C.policyDigest === state.journal.marker.policyDigest);
        const { genesisFingerprint, genesisDigest, candidateDeviceId, candidatePairingPublicKey, expiresAt } = T;
        result.push({ ref, B, display: binding.display, deviceLabel: C.deviceLabel, genesisFingerprint,
          genesisDigest, candidateDeviceId, candidatePairingPublicKey, expiresAt });
      }
      return result;
    });
  }
  async function hostConfirm(input) {
    const request = copy(input);
    check(exact(request, ['body', 'signature']) && hash(request.body?.B));
    return transact(async (state) => {
      const { policy, journal, at } = state;
      check(policy.provider.kind === 'passkey');
      const item = (await pendingState(state)).candidates.find((x) => x.ref && x.B === request.body.B);
      check(item && item.C.policyDigest === journal.marker.policyDigest);
      const verified = await verifyHostConfirmation({ ...request, hostPublicKey: policy.provider.hostPublicKey,
        policy, T: item.T, C: item.C, B: item.B, now: at });
      check(verified.ok);
      // Recheck both key proofs and the deadline, then journal and install under this same lock.
      await decide(item, state, verified.body.expiresAt);
      return { pinned: true, B: item.B };
    });
  }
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
        check(policy.provider.kind !== 'oidc-device');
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
        await decide(item, { policy, journal, at }, result.facts.notAfter);
        return { pinned: true, B: item.B };
      }, true);
    } catch { check(false); } // No provider exception or raw evidence on the wire.
  }

  async function decide(item, { policy, journal, at }, notAfter) {
    const { B, T, C, genesis, proofs } = item;
    const candidate = { B, T, C, genesis, proofs };
    check((await bound(policy, candidate, at)).ok);
    await policyFor(journal.marker);
    const decidedAt = await advance(journal.marker);
    check(decidedAt < T.expiresAt && decidedAt < notAfter);
    journal.phase = 'decided';
    journal.decision = { B, candidate, decidedAt, nonce: T.nonce };
    await save('journal', journal);
    cancelDevices();
    config.afterWrite?.('decided');
    await finish(journal, policy, null, null);
  }

  async function startDeviceFlow(input) {
    const request = copy(input);
    check(exact(request, ['C', 'B']) && hash(request.B));
    const { C, B } = request;
    const reserved = await transact(async (state) => {
      const { policy, at } = state;
      check(policy.provider.kind === 'oidc-device');
      const store = await pendingState(state);
      const item = store.candidates.find((x) => x.B === B && x.ref);
      check(item && same(C, item.C) && (await bound(policy, item, at)).ok);
      if (item.attempt?.instance === instance) {
        const previous = devices.get(item.attempt.flow);
        check(previous && !item.attempt.reserved);
        return { previous: previous.statement };
      }
      const flow = randomToken();
      item.attempt = { flow, instance, createdAt: at, reserved: true };
      await save('pending', store);
      return { policy, flow, cancellation };
    });
    if (reserved.previous) return reserved.previous;
    const { flow } = reserved;
    try {
      const issued = await deviceRequest(reserved.policy, config.deviceFetch).catch(() => null);
      if (!issued) return { state: 'failed' };
      const { display, deviceCode, seconds } = issued;
      return await withFlow(flow, async (item, { policy, at }, persist) => {
        check(cancellation === reserved.cancellation && same(policy, reserved.policy) && item.B === B && same(item.C, C));
        const expiresAt = Math.min(item.T.expiresAt, item.attempt.createdAt + Math.min(seconds, 300) * 1000);
        check(at < expiresAt);
        const body = { installationId: policy.installationId, publisher, site: 'site-1', D: C.digest, B, flow, ...display, expiresAt };
        const der = ed25519FromSeed(owner.seed).privateKey.export({ type: 'pkcs8', format: 'der' });
        const key = await crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign']);
        const statement = copy({ body, signature: await signDeviceChallenge(key, body) });
        item.attempt.reserved = false;
        await persist();
        const interval = display.intervalSeconds * 1000;
        check(cancellation === reserved.cancellation);
        devices.set(flow, { deviceCode, statement, interval, expiresAt, next: at + interval,
          timer: setTimeout(() => forget(flow), expiresAt - at).unref() });
        return statement;
      }, true);
    } catch { check(false); }
  }

  async function pollDeviceFlow(input) {
    const request = copy(input);
    const { flow, B, C } = request;
    check(exact(request, ['flow', 'B', 'C']) && hash(B));
    const reserved = await withFlow(flow, async (item, { policy, at }, persist) => {
      check(policy.provider.kind === 'oidc-device' && item.B === B && same(item.C, C));
      const entry = devices.get(flow);
      if (!entry) return { state: 'expired' };
      if (at < entry.next) return { state: 'pending' };
      item.attempt.reserved = true;
      await persist();
      return { policy, at, entry };
    });
    if (reserved.state) return reserved;
    const { policy, at, entry } = reserved;
    let keep = false;
    try {
      // Only report provider failures, not a potentially committed decision
      // interrupted during journal recovery. The reserved attempt stays spent.
      const result = await deviceRequest(policy, config.deviceFetch, { at, deviceCode: entry.deviceCode,
        getKeys: () => getKeys(policy, at) }).catch(() => null);
      if (!result) return { state: 'failed' };
      return await withFlow(flow, async (item, state, persist) => {
        check(same(policy, state.policy) && item.B === B && same(item.C, C));
        if (entry !== devices.get(flow) || state.at >= entry.expiresAt) return { state: 'expired' };
        if (result.state) {
          if (result.state === 'pending' || result.state === 'slow-down') {
            if (result.state === 'slow-down') entry.interval += 5000;
            entry.next = state.at + entry.interval;
            item.attempt.reserved = false;
            await persist();
            keep = true;
          }
          return { state: result.state };
        }
        forget(flow);
        let proof;
        try { proof = await verifyOidcDeviceToken({ policy, pending: item, now: state.at, ...result }); }
        catch { return { state: 'failed' }; }
        finally { result.idToken = null; }
        await decide(item, state, Math.min(entry.expiresAt, proof.facts.notAfter));
        return { state: 'pinned' };
      }, true);
    } catch { check(false); }
    finally { if (!keep) forget(flow); }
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
    api: Object.freeze({ arm, openWindow, operatorStatus, startDeviceFlow, pollDeviceFlow, cancelDevices, begin, submit, status,
      review: (request) => reviewed(request, false), startFlow: (request) => reviewed(request, true),
      pending, hostConfirm, grant, grantForCode, approve, registrationOptions, assertionOptions, submitEvidence,
      requirePinned: () => transact(({ journal }) => check(journal.phase === 'pinned')),
      pairChallenge: (request) => pairing(request, false), pair: (request) => pairing(request, true) }) });
}
