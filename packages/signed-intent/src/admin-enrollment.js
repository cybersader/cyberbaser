// Admin enrollment v1. No I/O, implicit clock, key discovery or random source.
// Import the /admin-enrollment subpath on the device. Signers take CryptoKeys;
// verifiers take independent pins, not keys learned from a signed envelope.
import { canonicalJson } from './intent.js';
import { DEFAULT_RING_POLICY, validEd25519Point, validEd25519Signature, verifyRing } from './ring.js';
import { STATEMENT_DOMAIN } from './signing-wire.js';
import { b64url, fromB64url, hex, sha256, verifyPublisherStatement } from './webcrypto.js';

export const ADMIN_ENROLLMENT_HOST_CONFIRM_DOMAIN = 'cyberbaser.admin-enrollment.host-confirm.v1';
export const ENROLLMENT_DOMAINS = Object.freeze({
  transaction: 'cyberbaser.admin-enrollment.v1',
  binding: 'cyberbaser.admin-enrollment.binding.v1',
  ring: 'cyberbaser.admin-enrollment.ring.v1',
  pair: 'cyberbaser.admin-enrollment.pair.v1',
  review: 'cyberbaser.admin-enrollment.review.v1',
  deviceChallenge: 'cyberbaser.admin-enrollment.device-challenge.v1',
  oidcNonce: 'cyberbaser.admin-enrollment.oidc-nonce.v1',
  registration: 'cyberbaser.admin-enrollment.registration.v1',
  creation: 'cyberbaser.admin-enrollment.creation.v1',
  assertion: 'cyberbaser.admin-enrollment.assertion.v1',
  request: 'cyberbaser.site1-pair.v1',
  possession: 'cyberbaser.site1-pair.possession.v1',
  receipt: 'cyberbaser.site1-pair.receipt.v1',
  certificate: 'cyberbaser.console-read.certificate.v1',
  revoke: 'cyberbaser.console-read.revoke.v1',
  read: 'cyberbaser.console-read.v1',
});
const domains = ENROLLMENT_DOMAINS;
const encoder = new TextEncoder();
const no = (code) => Object.freeze({ ok: false, code });
const yes = (fields) => Object.freeze({ ok: true, ...fields });
const requireValid = (ok, field) => { if (!ok) throw new TypeError(`admin enrollment: invalid ${field}`); };
const hash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const u32 = (value) => fromB64url(value, 32) !== null;
const time = (value) => Number.isSafeInteger(value) && value > 0;
const live = (value, now) => time(now) && value.issuedAt <= now && now < value.expiresAt;
const label = (value) => typeof value === 'string' && value.trim() === value && value.length > 0
  && [...value].length <= 48 && !/[\p{Cc}\p{Cf}\p{Cs}<>]/u.test(value);
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));

// Do not call accessors or silently drop hidden fields, symbols or sparse array
// slots. Only the detached, frozen data below can survive an await.
function snapshot(value, depth = 0) {
  requireValid(depth <= 16, 'nesting');
  if (value === null || typeof value !== 'object') {
    canonicalJson(value); // Reject non-JSON primitives, unsafe numbers and invalid Unicode.
    return value;
  }
  const array = Array.isArray(value);
  requireValid(array ? Object.getPrototypeOf(value) === Array.prototype : plain(value), 'object');
  const copy = array ? [] : Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireValid(typeof key === 'string' && (!array || key === String(copy.length)) && field?.enumerable
      && Object.hasOwn(field, 'value'), 'member');
    copy[key] = snapshot(field.value, depth + 1);
  }
  requireValid(!array || copy.length === value.length, 'array');
  return Object.freeze(copy);
}

/** External signed JSON (JWT and WebAuthn) need not use our key order. */
export function parseUniqueJson(input) {
  const text = input instanceof Uint8Array ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input) : input;
  requireValid(typeof text === 'string', 'JSON');
  // Scan complete string tokens, not braces/quotes embedded in labels. Decode
  // each name separately so even an escaped spelling cannot shadow a member.
  const objects = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/gu)) {
    if (token[0] === '{') objects.push(new Set());
    else if (token[0] === '}') objects.pop();
    else if (token[0].endsWith(':')) {
      const name = JSON.parse(token[0].slice(0, -1));
      const names = objects.at(-1);
      requireValid(names && !names.has(name), 'duplicate JSON name');
      names.add(name);
    }
  }
  const value = snapshot(JSON.parse(text));
  requireValid(plain(value), 'JSON object');
  return value;
}

// Transport only. The plugin must still validate the profile and its pins.
const setupPrefix = 'cyberbaser-setup:v1.';
const setupLimit = 8192;
export function encodeSetupDescriptor(profile) {
  requireValid(plain(profile), 'setup profile');
  const bytes = encoder.encode(canonicalJson(snapshot(profile)));
  requireValid(bytes.length <= setupLimit, 'setup length');
  return setupPrefix + b64url(bytes);
}
export function decodeSetupDescriptor(text) {
  requireValid(typeof text === 'string', 'setup descriptor');
  const input = text.trim();
  if (input.startsWith(setupPrefix)) {
    const payload = input.slice(setupPrefix.length);
    requireValid(payload.length <= Math.ceil(setupLimit * 8 / 6), 'setup length');
    const bytes = fromB64url(payload);
    requireValid(bytes && bytes.length <= setupLimit, 'setup encoding');
    return parseUniqueJson(bytes);
  }
  // Continue to accept the original public JSON descriptor.
  requireValid(input.startsWith('{') && input.length <= setupLimit && encoder.encode(input).length <= setupLimit, 'setup profile');
  return parseUniqueJson(input);
}

/** Use on the raw canonical JSON frame, before a transport can discard duplicate names. */
export function parseEnrollmentJson(input) {
  const text = input instanceof Uint8Array ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input) : input;
  const value = parseUniqueJson(text);
  requireValid(canonicalJson(value) === text, 'canonical JSON');
  return value;
}

/** F and H in design/admin-enrollment. No prehash before Ed25519 signing. */
export function enrollmentFrame(domain, value) {
  requireValid(typeof domain === 'string' && /^[a-z0-9.-]+$/u.test(domain), 'domain');
  return encoder.encode(`${domain}\n${canonicalJson(value)}`);
}
export const enrollmentHash = async (bytes) => hex(await sha256(bytes));
const challengeHash = async (domain, body) => b64url(await sha256(enrollmentFrame(domain, body)));
const hexKey = (value) => hash(value) ? Uint8Array.from(value.match(/../gu), (byte) => Number.parseInt(byte, 16)) : null;
function pairingKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/u.test(value)) return null;
  return fromB64url(value.slice(0, -1).replaceAll('+', '-').replaceAll('/', '_'), 32);
}
async function sign(key, bytes) {
  return b64url(new Uint8Array(await globalThis.crypto.subtle.sign('Ed25519', key, bytes)));
}
async function verify(publicKey, signature, bytes) {
  const sig = fromB64url(signature, 64);
  if (!validEd25519Point(publicKey) || !validEd25519Signature(sig)) return false;
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
    return await globalThis.crypto.subtle.verify('Ed25519', key, sig, bytes);
  } catch { return false; }
}

// ---- One reviewed root ----
const lifetime = (kind) => ['oidc', 'oidc-device'].includes(kind) ? 300_000 : kind === 'passkey' ? 900_000 : null;
export function validateEnrollmentTransaction(input) {
  const T = snapshot(input);
  requireValid(exact(T, ['installationId', 'publisher', 'site', 'candidateDeviceId', 'candidatePairingPublicKey',
    'genesisDigest', 'genesisFingerprint', 'purpose', 'nonce', 'issuedAt', 'expiresAt'])
    && u32(T.installationId) && validEd25519Point(hexKey(T.publisher)) && T.site === 'site-1' && hash(T.candidateDeviceId)
    && validEd25519Point(pairingKey(T.candidatePairingPublicKey)) && hash(T.genesisDigest) && hash(T.genesisFingerprint)
    && T.purpose === 'pin-site-1-admin' && u32(T.nonce) && time(T.issuedAt) && time(T.expiresAt)
    && [lifetime('oidc'), lifetime('passkey')].includes(T.expiresAt - T.issuedAt), 'transaction');
  return T;
}
export function validateEnrollmentContext(input) {
  const C = snapshot(input);
  requireValid(exact(C, ['digest', 'policyDigest', 'nodeId', 'clientEndpointId', 'deviceLabel']) && hash(C.digest)
    && hash(C.policyDigest) && hash(C.nodeId) && hash(C.clientEndpointId) && label(C.deviceLabel), 'context');
  return C;
}
export const enrollmentTransactionBytes = (T) => enrollmentFrame(domains.transaction, validateEnrollmentTransaction(T));
export const enrollmentDigest = (T) => enrollmentHash(enrollmentTransactionBytes(T));
export const enrollmentContextBytes = (C) => enrollmentFrame(domains.binding, validateEnrollmentContext(C));
export async function enrollmentBinding(transaction, context) {
  const T = validateEnrollmentTransaction(transaction);
  const C = validateEnrollmentContext(context);
  const D = await enrollmentHash(enrollmentFrame(domains.transaction, T));
  requireValid(C.digest === D, 'transaction digest');
  const B = await enrollmentHash(enrollmentFrame(domains.binding, C));
  return Object.freeze({ T, C, D, B, display: B.slice(0, 16).match(/.{4}/gu).join(' ') });
}

// kind, policy and peer come from the local installation or a trusted pending
// snapshot. The publisher checks the claimed peer binding, not the Iroh socket.
function checkPins(T, C, { installationId, publisher, policyDigest, nodeId, clientEndpointId, kind, now }) {
  return T.installationId === installationId && T.publisher === publisher && C.policyDigest === policyDigest
    && C.nodeId === nodeId && C.clientEndpointId === clientEndpointId && T.expiresAt - T.issuedAt === lifetime(kind) && live(T, now);
}

export async function signEnrollmentProofs(ringPrivateKey, pairingPrivateKey, transaction, context) {
  const { C, B } = await enrollmentBinding(transaction, context);
  const ringSignature = await sign(ringPrivateKey, enrollmentFrame(domains.ring, C));
  const pairingSignature = await sign(pairingPrivateKey, enrollmentFrame(domains.pair, C));
  return Object.freeze({ B, ringSignature, pairingSignature });
}

/** Validate begin before issuing T. Recompute, never accept caller-supplied
 * hashes, a caller-selected anchor or a recovery observation. */
export async function verifyEnrollmentGenesis({ genesis, candidatePairingPublicKey, publisher, now }) {
  try {
    genesis = snapshot(genesis);
    const pair = pairingKey(candidatePairingPublicKey);
    if (!time(now) || !validEd25519Point(hexKey(publisher)) || !validEd25519Point(pair)) return no('invalid-candidate');
    const result = await verifyRing([genesis], { anchor: null, now });
    if (!result.ok) return no('invalid-genesis');
    const { devices, policy, head, recoveryKey } = result.state;
    const device = devices[0];
    if (device.type !== 'ed25519' || genesis.signer !== device.keyId || head.hash !== head.ringId
      || !same(policy, { ...DEFAULT_RING_POLICY, sites: [publisher] })
      || [device.publicKey, recoveryKey].includes(b64url(pair))) return no('wrong-genesis');
    return yes({ genesis, candidateDeviceId: device.keyId, genesisFingerprint: head.ringId,
      genesisDigest: await enrollmentHash(encoder.encode(canonicalJson(genesis))) });
  } catch { return no('invalid-genesis'); }
}

/** Re-run with the stored candidate at commit. Neither proof alone is sufficient. */
export async function verifyEnrollmentProofs({ T, C, genesis, proofs, ...pins }) {
  try {
    genesis = snapshot(genesis);
    proofs = snapshot(proofs);
    const binding = await enrollmentBinding(T, C);
    if (!checkPins(binding.T, binding.C, pins) || !exact(proofs, ['B', 'ringSignature', 'pairingSignature'])
      || proofs.B !== binding.B) return no('wrong-binding');
    const { candidateDeviceId, candidatePairingPublicKey, genesisDigest, genesisFingerprint } = binding.T;
    const result = await verifyEnrollmentGenesis({ genesis, candidatePairingPublicKey, publisher: pins.publisher, now: pins.now });
    if (!result.ok) return result;
    if (result.candidateDeviceId !== candidateDeviceId || result.genesisFingerprint !== genesisFingerprint
      || result.genesisDigest !== genesisDigest) return no('wrong-genesis');
    const device = fromB64url(genesis.body.device.publicKey, 32);
    if (!await verify(device, proofs.ringSignature, enrollmentFrame(domains.ring, binding.C))
      || !await verify(pairingKey(candidatePairingPublicKey), proofs.pairingSignature, enrollmentFrame(domains.pair, binding.C))) return no('bad-signature');
    return yes({ ...binding, genesis, proofs });
  } catch { return no('enrollment-invalid'); }
}

// The publisher socket uses the existing publisher-statement framing for both
// challenge and review. The detached review domain is a separate proof, never
// a fallback for a missing or invalid publisher statement (or conversely).
async function checkedStatement(input, kind) {
  const body = snapshot(input);
  const review = kind === 'admin-enrollment-review';
  requireValid((review || kind === 'admin-enrollment-challenge') && exact(body, review
    ? ['v', 'kind', 'publisher', 'T', 'C', 'ref'] : ['v', 'kind', 'publisher', 'T', 'C'])
    && body.v === 1 && body.kind === kind && body.publisher === body.T?.publisher
    && (!review || fromB64url(body.ref, 16) !== null), 'publisher statement');
  return { body, binding: await enrollmentBinding(body.T, body.C) };
}
export async function signEnrollmentStatement(privateKey, body) {
  const valid = snapshot(body);
  const checked = await checkedStatement(valid, valid?.kind);
  return sign(privateKey, enrollmentFrame(STATEMENT_DOMAIN, checked.body));
}
export async function signEnrollmentReview(privateKey, body) {
  const checked = await checkedStatement(body, 'admin-enrollment-review');
  return sign(privateKey, enrollmentFrame(domains.review, checked.body));
}
async function checkStatement({ body, signature, statementKind, B, ref, ...pins }, domain) {
  try {
    const { body: valid, binding } = await checkedStatement(body, statementKind);
    if (!checkPins(valid.T, valid.C, pins) || B !== binding.B
      || (statementKind === 'admin-enrollment-review' && ref !== valid.ref)) return no('wrong-binding');
    const verified = domain === STATEMENT_DOMAIN
      ? validEd25519Signature(fromB64url(signature, 64)) && await verifyPublisherStatement(valid, signature, pins.publisher)
      : await verify(hexKey(pins.publisher), signature, enrollmentFrame(domain, valid));
    return verified ? yes({ ...binding, body: valid }) : no('bad-signature');
  } catch { return no('statement-invalid'); }
}
export const verifyEnrollmentStatement = (options) => checkStatement(options, STATEMENT_DOMAIN);
export const verifyEnrollmentReview = (options) => checkStatement({ ...options, statementKind: 'admin-enrollment-review' }, domains.review);

// ---- Provider-specific bindings. Inputs come from the publisher's own flow. ----
const flowFields = ['D', 'B', 'flow'];
const validFlow = (value) => hash(value.D) && hash(value.B) && u32(value.flow);
// The verification page and human code are a single publisher-authenticated
// display instruction. No caller-controlled return URL or hidden fields.
function verificationUrl(value) {
  requireValid(typeof value === 'string' && value.length <= 2048 && !/[\s\\#<>\p{Cc}\p{Cf}]/u.test(value), 'verification URI');
  const url = new URL(value);
  requireValid(url.protocol === 'https:' && url.href === value && !url.username && !url.password
    && !url.hostname.endsWith('.') && !url.hostname.includes(':'), 'verification URI');
  return url;
}
function deviceChallenge(input) {
  const body = snapshot(input);
  const fields = ['installationId', 'publisher', 'site', ...flowFields, 'verificationUri', 'userCode', 'intervalSeconds', 'expiresAt'];
  if (Object.hasOwn(body, 'verificationUriComplete')) fields.push('verificationUriComplete');
  requireValid(exact(body, fields) && u32(body.installationId) && validEd25519Point(hexKey(body.publisher))
    && body.site === 'site-1' && validFlow(body)
    && typeof body.userCode === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(body.userCode)
    && time(body.intervalSeconds) && body.intervalSeconds <= 300 && time(body.expiresAt), 'device challenge');
  const url = verificationUrl(body.verificationUri);
  if ('verificationUriComplete' in body) requireValid(verificationUrl(body.verificationUriComplete).origin === url.origin, 'verification origin');
  return body;
}
export async function signDeviceChallenge(privateKey, input) {
  return sign(privateKey, enrollmentFrame(domains.deviceChallenge, deviceChallenge(input)));
}
export async function verifyDeviceChallenge({ body, signature, installationId, publisher, D, B, now }) {
  try {
    const value = deviceChallenge(body);
    if (value.installationId !== installationId || value.publisher !== publisher || value.D !== D || value.B !== B
      || !time(now) || now >= value.expiresAt || value.expiresAt - now > 300_000
      || !await verify(hexKey(publisher), signature, enrollmentFrame(domains.deviceChallenge, value))) return no('device-challenge');
    return yes({ body: value });
  } catch { return no('device-challenge'); }
}

export async function oidcNonce(input) {
  const value = snapshot(input);
  requireValid(exact(value, flowFields) && validFlow(value), 'OIDC flow');
  return challengeHash(domains.oidcNonce, value);
}
function validOrigin(origin, rpId) {
  if (typeof origin !== 'string' || typeof rpId !== 'string' || rpId.length > 253 || !/[a-z]/u.test(rpId)
    || !rpId.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && url.hostname === rpId && !/^[0-9.]+$/u.test(url.hostname);
  } catch { return false; }
}
// This authorizes genesis itself, never registration or a later ring act.
const hostPins = ['installationId', 'publisher', 'site', 'genesisDigest', 'genesisFingerprint',
  'candidateDeviceId', 'candidatePairingPublicKey'];
function hostConfirmation(input) {
  const body = snapshot(input);
  requireValid(exact(body, [...hostPins, 'policyDigest', 'B', 'issuedAt', 'expiresAt'])
    && u32(body.installationId) && validEd25519Point(hexKey(body.publisher)) && body.site === 'site-1'
    && hash(body.policyDigest) && hash(body.B) && hash(body.genesisDigest) && hash(body.genesisFingerprint)
    && hash(body.candidateDeviceId) && validEd25519Point(pairingKey(body.candidatePairingPublicKey))
    && time(body.issuedAt) && time(body.expiresAt) && body.expiresAt > body.issuedAt
    && body.expiresAt - body.issuedAt <= 300_000, 'host confirmation');
  return body;
}
export function signHostConfirmation(hostPrivateKey, body) {
  return sign(hostPrivateKey, enrollmentFrame(ADMIN_ENROLLMENT_HOST_CONFIRM_DOMAIN, hostConfirmation(body)));
}
export async function verifyHostConfirmation({ body, signature, hostPublicKey, policy, T, C, B, now }) {
  try {
    body = hostConfirmation(body);
    policy = snapshot(policy);
    if (policy.provider.kind !== 'passkey' || hostPublicKey !== policy.provider.hostPublicKey
      || hostPublicKey === policy.publisher || policy.site !== body.site || !live(body, now)) return no('wrong-grant');
    const binding = await enrollmentBinding(T, C);
    const policyDigest = await enrollmentHash(encoder.encode(canonicalJson(policy)));
    if (!checkPins(binding.T, binding.C, { ...policy, policyDigest, kind: 'passkey', clientEndpointId: binding.C.clientEndpointId, now })
      || body.policyDigest !== policyDigest || body.B !== B || B !== binding.B
      || !(policy.opensAt <= binding.T.issuedAt && binding.T.issuedAt < policy.closesAt)
      || hostPins.some((name) => body[name] !== binding.T[name])
      || body.issuedAt < binding.T.issuedAt || body.expiresAt > binding.T.expiresAt) return no('wrong-binding');
    const bytes = enrollmentFrame(ADMIN_ENROLLMENT_HOST_CONFIRM_DOMAIN, body);
    return await verify(hexKey(hostPublicKey), signature, bytes) ? yes({ body }) : no('bad-signature');
  } catch { return no('grant-invalid'); }
}

export function validateRegistrationGrant(input) {
  const G = snapshot(input);
  requireValid(exact(G, ['policyDigest', ...flowFields, 'salt', 'userHandle', 'origin', 'rpId', 'expiresAt'])
    && hash(G.policyDigest) && validFlow(G) && u32(G.salt) && u32(G.userHandle) && validOrigin(G.origin, G.rpId)
    && time(G.expiresAt), 'registration grant');
  return G;
}
export const registrationGrantBytes = (G) => enrollmentFrame(domains.registration, validateRegistrationGrant(G));
export const grantHash = (G) => enrollmentHash(registrationGrantBytes(G));
export const registrationCode = async (G) => (await grantHash(G)).slice(0, 16);
export const signRegistrationGrant = (hostPrivateKey, G) => sign(hostPrivateKey, registrationGrantBytes(G));

/** expected is the complete grant reconstructed from local policy and stored flow. */
export async function verifyRegistrationGrant({ G, signature, hostPublicKey, expected, T, C, now }) {
  try {
    const grant = validateRegistrationGrant(G);
    if (!same(grant, validateRegistrationGrant(expected)) || !time(now) || now >= grant.expiresAt) return no('wrong-grant');
    const binding = await enrollmentBinding(T, C);
    if (!live(binding.T, now) || binding.T.expiresAt - binding.T.issuedAt !== lifetime('passkey')
      || grant.expiresAt > binding.T.expiresAt || grant.D !== binding.D || grant.B !== binding.B
      || grant.policyDigest !== binding.C.policyDigest) return no('wrong-binding');
    const bytes = enrollmentFrame(domains.registration, grant);
    if (!await verify(hexKey(hostPublicKey), signature, bytes)) return no('bad-signature');
    return yes({ G: grant, grantHash: await enrollmentHash(bytes) });
  } catch { return no('grant-invalid'); }
}
export async function creationChallenge(input) {
  const value = snapshot(input);
  requireValid(exact(value, ['grantHash', ...flowFields]) && validFlow(value) && hash(value.grantHash), 'creation');
  return challengeHash(domains.creation, value);
}
export async function assertionChallenge(input) {
  const value = snapshot(input);
  requireValid(exact(value, ['grantHash', ...flowFields, 'credentialId', 'challenge']) && validFlow(value)
    && hash(value.grantHash) && u32(value.challenge) && typeof value.credentialId === 'string'
    && value.credentialId.length > 0 && value.credentialId.length <= 1364 && fromB64url(value.credentialId), 'assertion');
  return challengeHash(domains.assertion, value);
}

// ---- Detached acts of a current Site 1 ring device ----
// The ring ID travels inside the full verifyRing checkpoint, not as a second
// independently editable field. ring is trusted, freshly verified local state.
const validHead = (head) => exact(head, ['ringId', 'seq', 'hash']) && hash(head.ringId) && hash(head.hash)
  && Number.isSafeInteger(head.seq) && head.seq >= 0 && (head.seq !== 0 || head.hash === head.ringId);
const scoped = (value) => u32(value.installationId) && validEd25519Point(hexKey(value.publisher)) && validHead(value.head);
function currentSigner(value, ring, recoveryObserved) {
  if (!validHead(ring?.head) || !same(value.head, ring.head)) return no('stale-head');
  if (!Array.isArray(ring.policy?.sites) || !ring.policy.sites.includes(value.publisher)) return no('ring-site-not-covered');
  if (ring.pendingRecovery !== null && recoveryObserved !== true) return no('recovery-unobserved');
  if (ring.policy.ringChangeStrength !== 'device') return no('insufficient-strength');
  const device = ring.devices?.find((entry) => entry.type === 'ed25519' && entry.keyId === value.keyId);
  return device ? yes({ publicKey: fromB64url(device.publicKey, 32) }) : no('unknown-key');
}

// Frozen in wire order, matching owner-alpha/core/grants.js. Not negotiable.
export const SITE1_OWNER_GRANTS = Object.freeze(['read', 'save', 'review', 'apply', 'publication', 'publish', 'propose']);
export function validateSite1PairRequest(input) {
  const P = snapshot(input);
  requireValid(exact(P, ['installationId', 'publisher', 'site', 'head', 'keyId', 'pairingPublicKey', 'nodeId',
    'clientEndpointId', 'deviceLabel', 'kind', 'grants', 'challenge', 'nonce', 'issuedAt', 'expiresAt'])
    && scoped(P) && P.site === 'site-1' && hash(P.keyId) && validEd25519Point(pairingKey(P.pairingPublicKey))
    && hash(P.nodeId) && hash(P.clientEndpointId) && label(P.deviceLabel) && P.kind === 'owner-device'
    && same(P.grants, SITE1_OWNER_GRANTS) && u32(P.challenge) && u32(P.nonce) && time(P.issuedAt) && time(P.expiresAt)
    && P.expiresAt > P.issuedAt && P.expiresAt - P.issuedAt <= 60_000, 'pair request');
  return P;
}
export const site1PairRequestBytes = (P) => enrollmentFrame(domains.request, validateSite1PairRequest(P));
export const site1PairDigest = (P) => enrollmentHash(site1PairRequestBytes(P));
export const signSite1PairRequest = (privateKey, P) => sign(privateKey, site1PairRequestBytes(P));
export const signSite1PairPossession = (privateKey, P) => sign(privateKey, enrollmentFrame(domains.possession, validateSite1PairRequest(P)));
export async function verifySite1PairPossession(request, possession) {
  try {
    const P = validateSite1PairRequest(request);
    return await verify(pairingKey(P.pairingPublicKey), possession, enrollmentFrame(domains.possession, P));
  } catch { return false; }
}
function pairScope(P, { installationId, publisher, nodeId, clientEndpointId, challenge, now }) {
  if (P.installationId !== installationId || P.publisher !== publisher) return no('wrong-server');
  if (P.nodeId !== nodeId || P.clientEndpointId !== clientEndpointId || P.challenge !== challenge) return no('wrong-connection');
  if (!time(now) || now < P.issuedAt) return no('not-yet-valid');
  return now < P.expiresAt ? null : no('expired');
}

/** Under the checkpoint lock, consume(nonce, digest, P) must durably match and
 * spend the live publisher challenge and digest once. Never called on bad proofs. */
export async function admitSite1PairRequest({ P, signature, possession, ring, recoveryObserved, consume, ...pins }) {
  try {
    P = validateSite1PairRequest(P);
    const mismatch = pairScope(P, pins);
    if (mismatch) return mismatch;
    const signer = currentSigner(P, ring, recoveryObserved);
    if (!signer.ok) return signer;
    const pair = b64url(pairingKey(P.pairingPublicKey));
    if (pair === ring.recoveryKey || ring.devices.some((device) => device.publicKey === pair)) return no('key-reused');
    const bytes = enrollmentFrame(domains.request, P);
    if (!await verify(signer.publicKey, signature, bytes) || !await verifySite1PairPossession(P, possession)) return no('bad-signature');
    const digest = await enrollmentHash(bytes);
    if (await consume(P.nonce, digest, P) !== true) return no('nonce-unknown-or-used');
    return yes({ P, digest, keyId: P.keyId });
  } catch { return no('pair-invalid'); }
}

/** Construct only from the admitted request, after durable consumption. */
export async function site1PairReceiptBody(input) {
  const P = validateSite1PairRequest(input);
  return Object.freeze({ v: 1, kind: 'site1-pairing', publisher: P.publisher, digest: await site1PairDigest(P),
    nodeId: P.nodeId, clientEndpointId: P.clientEndpointId, challenge: P.challenge, expiresAt: P.expiresAt });
}
export async function signSite1PairReceipt(privateKey, P) {
  const body = await site1PairReceiptBody(P);
  return Object.freeze({ body, signature: await sign(privateKey, enrollmentFrame(domains.receipt, body)) });
}
export async function verifySite1PairReceipt({ receipt, P, possession, head, ...pins }) {
  try {
    P = validateSite1PairRequest(P);
    receipt = snapshot(receipt);
    const mismatch = pairScope(P, pins);
    if (mismatch) return mismatch;
    if (!same(snapshot(head), P.head)) return no('stale-head');
    if (!exact(receipt, ['body', 'signature']) || !same(receipt.body, await site1PairReceiptBody(P))) return no('wrong-receipt');
    if (!await verify(hexKey(pins.publisher), receipt.signature, enrollmentFrame(domains.receipt, receipt.body))
      || !await verifySite1PairPossession(P, possession)) return no('bad-signature');
    return yes({ P, digest: receipt.body.digest });
  } catch { return no('receipt-invalid'); }
}

// ---- Post-genesis: only a redacted Site 1 status read ----
export function validateConsoleCertificate(input) {
  const cert = snapshot(input);
  requireValid(exact(cert, ['installationId', 'publisher', 'head', 'keyId', 'principal', 'credentialIdHash', 'cosePublicKeyHash',
    'rpId', 'origin', 'scope', 'authEpoch', 'challenge', 'expiresAt']) && scoped(cert) && hash(cert.keyId) && u32(cert.principal)
    && hash(cert.credentialIdHash) && hash(cert.cosePublicKeyHash) && validOrigin(cert.origin, cert.rpId)
    && cert.scope === 'console-read' && u32(cert.authEpoch) && u32(cert.challenge) && time(cert.expiresAt), 'certificate');
  return cert;
}
export const consoleCertificateBytes = (cert) => enrollmentFrame(domains.certificate, validateConsoleCertificate(cert));
export const consoleCertificateDigest = (cert) => enrollmentHash(consoleCertificateBytes(cert));
export const signConsoleCertificate = (privateKey, cert) => sign(privateKey, consoleCertificateBytes(cert));

// Copyable browser handoff. The signer supplies its own key ID, never a
// browser-selected key. The challenge dies in five minutes even though an
// admitted credential lasts thirty days (or until a head/epoch change).
export const HANDOFF_MS = 300_000;
export const CONSOLE_CERT_MS = 30 * 86400_000;
export function consoleHandoff(input, keyId, now) {
  const request = snapshot(input);
  requireValid(exact(request, ['kind', 'action', 'expiresAt', 'binding']) && request.kind === 'cyberbaser.console-request.v1'
    && ['allow', 'revoke', 'revoke-lost'].includes(request.action) && time(now) && time(request.expiresAt)
    && now < request.expiresAt && request.expiresAt <= now + HANDOFF_MS && plain(request.binding)
    && !Object.hasOwn(request.binding, 'keyId'), 'console request');
  const certificate = validateConsoleCertificate({ ...request.binding, keyId });
  requireValid(certificate.expiresAt === request.expiresAt + (request.action === 'allow' ? CONSOLE_CERT_MS - HANDOFF_MS : 0), 'expiry');
  return certificate;
}
export const signConsoleRevocation = (privateKey, cert) => sign(privateKey, enrollmentFrame(domains.revoke, validateConsoleCertificate(cert)));
export const verifyConsoleRevocation = (options) => verifyConsoleBinding(options, domains.revoke);

/** Recheck on each read, without spending the issuance challenge again. The
 * service must separately match the live credential hashes and revocation state. */
export const verifyConsoleCertificate = (options) => verifyConsoleBinding(options, domains.certificate);
async function verifyConsoleBinding({ certificate, signature, ring, installationId, publisher, authEpoch, origin, rpId, now }, domain) {
  try {
    const cert = validateConsoleCertificate(certificate);
    if (cert.installationId !== installationId || cert.publisher !== publisher || cert.authEpoch !== authEpoch
      || cert.origin !== origin || cert.rpId !== rpId) return no('wrong-binding');
    if (!time(now) || now >= cert.expiresAt) return no('expired');
    if (ring?.pendingRecovery !== null) return no('recovery');
    const signer = currentSigner(cert, ring, false);
    if (!signer.ok) return signer;
    const bytes = enrollmentFrame(domain, cert);
    if (!await verify(signer.publicKey, signature, bytes)) return no('bad-signature');
    return yes({ certificate: cert, digest: await enrollmentHash(bytes) });
  } catch { return no('certificate-invalid'); }
}
export async function admitConsoleCertificate({ consume, ...options }) {
  const result = await verifyConsoleCertificate(options);
  if (!result.ok) return result;
  try {
    if (await consume(result.certificate.challenge, result.digest, result.certificate) === true) return result;
  } catch { /* No admission on an unavailable challenge store. */ }
  return no('challenge-unknown-or-used');
}
export function validateConsoleRead(input) {
  const request = snapshot(input);
  requireValid(exact(request, ['kind', 'subject', 'read', 'installationId', 'publisher', 'head', 'certificateDigest', 'nonce',
    'issuedAt', 'expiresAt']) && request.kind === 'console-read' && request.subject === 'site-1' && request.read === 'redacted-status'
    && scoped(request) && hash(request.certificateDigest) && u32(request.nonce) && time(request.issuedAt) && time(request.expiresAt)
    && request.expiresAt - request.issuedAt === 30_000, 'console read');
  return request;
}
export const consoleReadBytes = (request) => enrollmentFrame(domains.read, validateConsoleRead(request));
export const signConsoleRead = (authPrivateKey, request) => sign(authPrivateKey, consoleReadBytes(request));

/** certificate and certificateSignature are from the live certified record,
 * not supplied by the read request. No browser session can authorize a change. */
export async function admitConsoleRead({ request, signature, authPublicKey, certificateSignature, consume, ...pins }) {
  try {
    request = validateConsoleRead(request);
    if (!live(request, pins.now)) return no('not-live');
    const result = await verifyConsoleCertificate({ ...pins, signature: certificateSignature });
    if (!result.ok) return result;
    if (request.installationId !== pins.installationId || request.publisher !== pins.publisher
      || request.certificateDigest !== result.digest || !same(request.head, result.certificate.head)) return no('wrong-binding');
    const bytes = enrollmentFrame(domains.read, request);
    if (!await verify(hexKey(authPublicKey), signature, bytes)) return no('bad-signature');
    const digest = await enrollmentHash(bytes);
    if (await consume(request.nonce, digest, request) !== true) return no('nonce-unknown-or-used');
    const actor = Object.freeze({ principal: result.certificate.principal });
    return yes({ kind: request.kind, subject: request.subject, actor, digest, record: request });
  } catch { return no('read-invalid'); }
}
