// No key or origin is learned from a launch link. This descriptor comes from
// an independent operator handoff; its fingerprint is checked before storage.
import { enrollmentBinding, enrollmentFrame, enrollmentHash, parseUniqueJson, signEnrollmentProofs,
  signSite1PairPossession, signSite1PairRequest, SITE1_OWNER_GRANTS, verifyEnrollmentGenesis,
  verifyDeviceChallenge, verifyEnrollmentStatement, verifySite1PairReceipt } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { b64url, fromB64url, verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { canonicalJson } from './wire.js';
import { ApprovalProblem } from './signing.js';

export const check = (ok) => { if (!ok) throw new ApprovalProblem('ring-unverified'); };
const hash = (input) => typeof input === 'string' && /^[a-f0-9]{64}$/u.test(input);
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const SETUP_PREFIX = 'cyberbaser-setup:v1.';
const PROFILE_LIMIT = 8192;
export async function serverProfile(text, fingerprint) {
  check(typeof text === 'string');
  const code = text.trim();
  let input = text;
  if (code.startsWith(SETUP_PREFIX)) {
    const payload = code.slice(SETUP_PREFIX.length);
    check(payload.length <= Math.ceil(PROFILE_LIMIT * 8 / 6));
    input = fromB64url(payload); // canonical, unpadded; parseUniqueJson decodes bytes with fatal UTF-8
    check(input && input.length <= PROFILE_LIMIT);
  } else check(text.length <= PROFILE_LIMIT && new TextEncoder().encode(text).length <= PROFILE_LIMIT);
  const profile = parseUniqueJson(input);
  const { origin, publisher, serverName, ticket, relay, ref, installationId, nodeId, kind, expiresAt, policyDigest } = profile;
  const url = new URL(origin);
  check(Object.keys(profile).length === 11 && url.origin === origin && url.protocol === 'https:'
    && fromB64url(ref, 16) && fromB64url(installationId, 32) && hash(publisher) && hash(policyDigest) && hash(nodeId)
    && ['oidc', 'oidc-device', 'passkey'].includes(kind) && Number.isSafeInteger(expiresAt) && expiresAt > 0
    && typeof serverName === 'string' && /^[^\p{Cc}\p{Cf}<>]{1,128}$/u.test(serverName)
    && typeof ticket === 'string' && /^endpoint[a-z0-9]+$/u.test(ticket)
    && (relay === null || (typeof relay === 'string' && new URL(relay).protocol === 'https:' && new URL(relay).href === relay)));
  const digest = await enrollmentHash(enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', profile));
  check(fingerprint.replaceAll(' ', '').toLowerCase() === digest.slice(0, 16));
  return profile;
}

export async function submitCandidate(client, pending, ringKey, now) {
  const { profile, genesis, privateKey, publicKey: candidatePairingPublicKey, deviceLabel } = pending;
  const result = await client.enrollment(pending, async (ask, clientEndpointId) => {
    const pins = { ...profile, clientEndpointId };
    const start = await ask({ op: 'begin', genesis, candidatePairingPublicKey, deviceLabel });
    const { T, C } = start.body;
    const { B, display } = await enrollmentBinding(T, C);
    const candidate = await verifyEnrollmentGenesis({ genesis, candidatePairingPublicKey, publisher: profile.publisher, now: now() });
    check(candidate.ok && T.genesisFingerprint === candidate.genesisFingerprint && T.genesisDigest === candidate.genesisDigest
      && T.candidateDeviceId === candidate.candidateDeviceId && T.candidatePairingPublicKey === candidatePairingPublicKey
      && C.deviceLabel === deviceLabel && (await verifyEnrollmentStatement({ ...pins, B, now: now(), body: start.body,
        signature: start.signature, statementKind: 'admin-enrollment-challenge' })).ok);
    const proofs = await signEnrollmentProofs(ringKey, privateKey, T, C);
    const review = await ask({ op: 'submit', proofs });
    const { ref } = review.body;
    check((await verifyEnrollmentStatement({ ...pins, B, ref, now: now(), body: review.body, signature: review.signature,
      statementKind: 'admin-enrollment-review' })).ok);
    const common = { B, display, ref, expiresAt: T.expiresAt, fingerprint: T.genesisFingerprint, deviceLabel, serverName: profile.serverName };
    return profile.kind === 'oidc-device' ? { ...common, C } : { ...common, url: `${profile.origin}/#ref=${ref}&b=${B}` };
  });
  if (profile.kind !== 'oidc-device') return result;
  // The provider code may expire earlier than the publisher's candidate.
  // A burned attempt cannot be retried until that candidate expires.
  return { ...result, retryAt: result.expiresAt, ...await startDeviceAuthorization(client, { ...pending, review: result }, now) };
}

export function startDeviceAuthorization(client, pending, now = Date.now) {
  const { profile, review: { C, B, expiresAt } } = pending;
  check(profile.kind === 'oidc-device' && C.policyDigest === profile.policyDigest && C.nodeId === profile.nodeId);
  return client.enrollment(pending, async (ask, clientEndpointId) => {
    check(C.clientEndpointId === clientEndpointId);
    const reply = await ask({ op: 'device-start', C, B });
    if (Object.keys(reply).join(',') === 'state' && reply.state === 'failed') return { state: 'failed' };
    check(Object.keys(reply).sort().join(',') === 'body,signature');
    const verified = await verifyDeviceChallenge({ ...profile, body: reply.body, signature: reply.signature, D: C.digest, B, now: now() });
    check(verified.ok && verified.body.expiresAt <= expiresAt);
    const { verificationUri, verificationUriComplete, userCode, flow, intervalSeconds } = verified.body;
    return { verificationUri, ...(verificationUriComplete ? { verificationUriComplete } : {}), userCode,
      groupedB: B.slice(0, 16).match(/.{4}/gu).join(' '), flow, intervalSeconds, expiresAt: verified.body.expiresAt };
  });
}

// A node-supplied state is a hint to attempt pairing, never proof of success.
export function pollDeviceAuthorization(client, pending) {
  const { profile, review: { C, B, flow } } = pending;
  check(profile.kind === 'oidc-device' && fromB64url(flow, 32));
  return client.enrollment(pending, async (ask, clientEndpointId) => {
    check(C.clientEndpointId === clientEndpointId && C.nodeId === profile.nodeId);
    const result = await ask({ op: 'device-poll', C, B, flow });
    check(Object.keys(result).join(',') === 'state' && ['pending', 'slow-down', 'pinned', 'expired', 'denied', 'failed'].includes(result.state));
    return result;
  });
}

export function enrollmentStatus(client, pending) {
  const { profile: { publisher, nodeId }, review: { B }, privateKey } = pending;
  return client.enrollment(pending, async (ask, clientEndpointId) => {
    const { challenge } = await ask({ op: 'status-challenge' });
    check(fromB64url(challenge, 32));
    const op = 'status';
    const bytes = enrollmentFrame('cyberbaser.admin-enrollment.poll.v1', { op, B, nodeId, clientEndpointId, challenge });
    const proof = b64url(new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, bytes)));
    const { body, signature } = await ask({ op, B, signature: proof });
    check(body.v === 1 && body.kind === 'admin-enrollment-status' && body.publisher === publisher && body.challenge === challenge
      && body.B === B && typeof body.pinned === 'boolean' && await verifyPublisherStatement(body, signature, publisher));
    return body.pinned;
  });
}

export function pairSite1(client, record, ringKey, now) {
  const { profile, publicKey, privateKey, deviceLabel, irohSecret } = record.enrollment;
  const { publisher, installationId, nodeId, ticket } = profile;
  return client.enrollment(record.enrollment, async (ask, clientEndpointId) => {
    const { body, signature } = await ask({ op: 'site1-pair-challenge' });
    const { head, challenge, nonce, issuedAt, expiresAt } = body;
    const scope = { installationId, publisher, site: 'site-1', nodeId, clientEndpointId, head, challenge, nonce, issuedAt, expiresAt };
    check(same(body, { v: 1, kind: 'site1-pair-challenge', ...scope }) && await verifyPublisherStatement(body, signature, publisher)
      && issuedAt <= now() && now() < expiresAt && head.ringId === record.anchor.ringId && head.seq >= record.anchor.seq
      && (head.seq !== record.anchor.seq || head.hash === record.anchor.hash));
    const P = { ...scope, keyId: record.device.keyId, pairingPublicKey: publicKey, deviceLabel,
      kind: 'owner-device', grants: SITE1_OWNER_GRANTS };
    const possession = await signSite1PairPossession(privateKey, P);
    const outcome = await ask({ op: 'site1-pair-submit', P, possession, signature: await signSite1PairRequest(ringKey, P) });
    const { receipt, keyId, audience, grants } = outcome;
    check(typeof keyId === 'string' && audience === `cyberbaser.owner.iroh.v1:${nodeId}` && same(grants, SITE1_OWNER_GRANTS)
      && (await verifySite1PairReceipt({ receipt, P, possession, ...scope, now: now() })).ok);
    return { head, pairing: { version: 1, keyId, audience, grants, ticket, nodeId, publicKey, privateKey, irohSecret, pairedAt: now() } };
  });
}
