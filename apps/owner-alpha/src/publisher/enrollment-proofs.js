import { randomBytes } from 'node:crypto';
import { fromB64url } from '../../../../packages/signed-intent/src/index.js';
import { assertionChallenge, creationChallenge, oidcNonce, parseUniqueJson, validateRegistrationGrant,
  verifyRegistrationGrant } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { createBootstrapAuth } from '../sites/bootstrap-auth.js';
import { exact, requireEnrollment as check, time, validateJwks } from './enrollment-policy.js';

export const randomToken = (size = 32) => randomBytes(size).toString('base64url');
const binding = ({ B, C, attempt }) => ({ D: C.digest, B, flow: attempt.flow });
const started = (publicOptions, privateState = {}) => ({ ok: true, publicOptions, privateState });
const verified = (notAfter) => ({ ok: true, facts: { notAfter } });

// Called outside the checkpoint lock. One exact operator-selected URL, one
// bounded cache entry, no implicit discovery or refresh for an unknown kid.
export function issuerKeys(fetchKeys) {
  let cached;
  return async ({ provider: p }, now) => {
    if (p.kind === 'passkey' || p.jwks) return p.jwks ?? null;
    const uri = p.jwksUri ?? p.jwks_uri;
    check(p.allowRotation === true && typeof fetchKeys === 'function');
    if (cached?.uri === uri && now < cached.until) return cached.keys;
    cached = { uri, until: now + 10_000, keys: null };
    const response = await fetchKeys(uri, { redirect: 'error', signal: AbortSignal.timeout(4000), credentials: 'omit' });
    check(response.status === 200 && !response.redirected && (!response.url || response.url === uri));
    const bytes = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      check(total <= 65536);
      bytes.push(chunk);
    }
    const keys = validateJwks(parseUniqueJson(Buffer.concat(bytes)), p.algorithms);
    cached = { uri, until: now + 60_000, keys };
    return keys;
  };
}

function milliseconds(seconds) {
  check(time(seconds) && time(seconds * 1000));
  return seconds * 1000;
}
function equalMethods(actual, required) {
  return Array.isArray(actual) && actual.length === required.length && required.every((item) => actual.includes(item));
}
// Device flow has no relay-supplied nonce. Only the publisher's private
// device-code exchange can reach this entry point, never submitEvidence.
export async function verifyOidcDeviceToken({ policy, pending, idToken, now, keys }) {
  try {
    check(policy.provider.kind === 'oidc-device');
    if (policy.provider.jwks) keys = policy.provider.jwks;
    else check(policy.provider.allowRotation === true && keys);
    return await verifyToken({ policy, pending, rawEvidence: { flow: pending.attempt.flow, idToken }, now, keys }, true);
  } catch { check(false); }
}
async function verifyToken({ policy: { provider: p }, pending, rawEvidence, now, keys }, device = false) {
  check(exact(rawEvidence, ['flow', 'idToken']) && typeof rawEvidence.idToken === 'string' && rawEvidence.idToken.length <= 32768);
  const parts = rawEvidence.idToken.split('.');
  check(parts.length === 3 && parts.every((part) => fromB64url(part, 1, 32768)));
  const header = parseUniqueJson(Buffer.from(parts[0], 'base64url'));
  parseUniqueJson(Buffer.from(parts[1], 'base64url')); // duplicates, including escaped names
  check(exact(header, ['kid', 'alg'], ['typ']) && p.algorithms.includes(header.alg)
    && (!('typ' in header) || header.typ === 'JWT'));
  const matches = keys.keys.filter((key) => key.kid === header.kid && (!key.alg || key.alg === header.alg));
  check(matches.length === 1 && (header.alg === 'ES256' ? matches[0].kty === 'EC' : matches[0].kty === 'RSA'));
  const { jwtVerify, importJWK } = await import('jose');
  const { payload: claims } = await jwtVerify(rawEvidence.idToken, await importJWK(matches[0], header.alg), {
    issuer: p.iss, subject: p.sub, audience: p.clientId, algorithms: p.algorithms, currentDate: new Date(now),
    requiredClaims: ['iat', 'exp', 'auth_time', ...(device ? [] : ['nonce'])],
  });
  const issued = milliseconds(claims.iat);
  const expires = milliseconds(claims.exp);
  const auth = milliseconds(claims.auth_time);
  check((claims.aud === p.clientId || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === p.clientId))
    && (!('azp' in claims) || claims.azp === p.clientId) && (!('nbf' in claims) || milliseconds(claims.nbf) <= now)
    && auth >= pending.T.issuedAt && auth >= pending.attempt.createdAt && auth <= issued && issued <= now && now < expires
    && now - auth <= 300_000 && (device || claims.nonce === await oidcNonce(binding(pending)))
    && (!p.amr || equalMethods(claims.amr, p.amr)) && (!p.acr || claims.acr === p.acr));
  return verified(Math.min(expires, auth + 300_001));
}

export async function checkGrant(policy, pending, { G, signature }, now) {
  const result = await verifyRegistrationGrant({ G, signature, hostPublicKey: policy.provider.hostPublicKey,
    expected: pending.attempt.G, T: pending.T, C: pending.C, now });
  check(result.ok);
  return result.grantHash;
}
export const creation = (pending) => creationChallenge({ ...binding(pending), grantHash: pending.attempt.grantHash });
export const assertion = (pending) => assertionChallenge({ ...binding(pending), grantHash: pending.attempt.grantHash,
  credentialId: pending.attempt.credentialId, challenge: pending.attempt.challenge });

function clientData(credential, credentialId) {
  check(credential.id === credentialId && credential.rawId === credentialId && credential.type === 'public-key');
  const data = parseUniqueJson(fromB64url(credential.response.clientDataJSON, 1, 4096));
  check(!('topOrigin' in data) && (!('crossOrigin' in data) || data.crossOrigin === false));
}
// Both callers supply their own challenge. A verified registration alone
// never proves possession for sign-in or for a certification request.
export async function verifyRegistration(registration, credentialId, origin, rpId, expectedChallenge) {
  clientData(registration, credentialId);
  // The compiled CLI must initialize decorator metadata before either import.
  await import('reflect-metadata');
  const { verifyRegistrationResponse } = await import('@simplewebauthn/server');
  const { decodeAttestationObject } = await import('@simplewebauthn/server/helpers');
  // Do not let an untrusted attestation trigger metadata or certificate I/O.
  const attestation = fromB64url(registration.response.attestationObject, 1, 16384);
  check(attestation && decodeAttestationObject(attestation).get('fmt') === 'none');
  const expected = { expectedOrigin: origin, expectedRPID: rpId, requireUserVerification: true };
  const registered = await verifyRegistrationResponse({ ...expected, response: registration, expectedType: 'webauthn.create',
    expectedChallenge, requireUserPresence: true, supportedAlgorithmIDs: [-7, -257] });
  const credential = registered.registrationInfo?.credential;
  check(registered.verified === true && registered.registrationInfo.userVerified === true && credential.id === credentialId);
  return credential;
}
async function verifyPasskey({ policy, pending, rawEvidence, now }) {
  const { registration, authentication } = rawEvidence;
  const { G, grantHash, credentialId } = pending.attempt;
  check(exact(rawEvidence, ['flow', 'G', 'signature', 'registration', 'authentication']) && credentialId && grantHash
    && await checkGrant(policy, pending, rawEvidence, now) === grantHash);
  clientData(authentication, credentialId);
  const handle = authentication.response.userHandle;
  check(handle == null || handle === G.userHandle);
  const expected = { expectedOrigin: policy.origin, expectedRPID: policy.provider.rpId, requireUserVerification: true };
  const credential = await verifyRegistration(registration, credentialId, policy.origin, policy.provider.rpId, await creation(pending));
  const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
  const authenticated = await verifyAuthenticationResponse({ ...expected, response: authentication, credential,
    expectedType: 'webauthn.get', expectedChallenge: await assertion(pending) });
  check(authenticated.verified === true && authenticated.authenticationInfo.userVerified === true
    && authenticated.authenticationInfo.credentialID === credential.id);
  return verified(G.expiresAt);
}

// These providers are private to the publisher. Only the application layer
// below this boundary gets to see facts, and they convey no standing login.
export const bootstrapProofs = createBootstrapAuth({ providers: [
  { id: 'oidc-bootstrap', kind: 'oidc', isConfigured: ({ provider: p }) => !!p.jwks || p.allowRotation === true,
    start: async ({ pending }) => started({ nonce: await oidcNonce(binding(pending)) }), verify: (request) => verifyToken(request) },
  { id: 'better-auth-passkey', kind: 'passkey', isConfigured: ({ provider: p }) => !!p.hostPublicKey,
    async start({ policy, pending }) {
      const G = validateRegistrationGrant({ ...binding(pending), policyDigest: pending.C.policyDigest, salt: randomToken(),
        userHandle: randomToken(), origin: policy.origin, rpId: policy.provider.rpId, expiresAt: pending.T.expiresAt });
      return started({ G }, { G });
    }, verify: verifyPasskey },
] });
