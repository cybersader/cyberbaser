import { createPublicKey } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { canonicalJson, fromB64url, sha256Hex } from '../../../../packages/signed-intent/src/index.js';
import { validEd25519Point } from '../../../../packages/signed-intent/src/ring.js';
import { parseEnrollmentJson, parseUniqueJson } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { OwnerAlphaError } from '../errors.js';

export function requireEnrollment(ok) {
  if (!ok) throw new OwnerAlphaError('owner-ring-refused', 'Administrator enrollment refused.');
}
export const exact = (value, required, optional = []) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && required.every((k) => Object.hasOwn(value, k)) && Object.keys(value).every((k) => required.includes(k) || optional.includes(k));
export const hash = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/u.test(x);
export const time = (x) => Number.isSafeInteger(x) && x > 0;
const key = (x) => hash(x) && validEd25519Point(Buffer.from(x, 'hex'));
const text = (x) => typeof x === 'string' && x.length > 0 && x.length <= 512 && x.trim() === x && !/[\p{Cc}\p{Cf}<>]/u.test(x);
const strings = (x) => Array.isArray(x) && x.length > 0 && x.length <= 16 && x.every(text) && new Set(x).size === x.length;
function https(x) {
  const url = new URL(x);
  requireEnrollment(text(x) && url.protocol === 'https:' && !url.username && !url.password && !x.includes('#')
    && !x.includes('?') && !isIP(url.hostname) && !url.hostname.includes(':') && !url.hostname.endsWith('.')
    && url.hostname.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))
    && (url.href === x || url.origin === x));
  return url;
}

// A deliberately narrow signing-key profile, no secrets, certificates, URLs
// or unrelated encryption keys. Also validate fetched keys before selection.
export function validateJwks(jwks, algorithms) {
  requireEnrollment(exact(jwks, ['keys']) && Array.isArray(jwks.keys) && jwks.keys.length > 0 && jwks.keys.length <= 32);
  const seen = new Set();
  for (const jwk of jwks.keys) {
    const rsa = jwk.kty === 'RSA';
    const allowed = algorithms.filter((alg) => rsa ? ['RS256', 'PS256'].includes(alg) : alg === 'ES256');
    requireEnrollment(exact(jwk, ['kid', 'kty', ...(rsa ? ['n', 'e'] : ['crv', 'x', 'y'])], ['alg', 'use', 'key_ops'])
      && text(jwk.kid) && !seen.has(jwk.kid) && allowed.length && (!('alg' in jwk) || allowed.includes(jwk.alg))
      && (!('use' in jwk) || jwk.use === 'sig') && (!('key_ops' in jwk) || canonicalJson(jwk.key_ops) === '["verify"]')
      && (rsa ? fromB64url(jwk.n, 256, 1024) && jwk.e === 'AQAB' : jwk.kty === 'EC' && jwk.crv === 'P-256'
        && fromB64url(jwk.x, 32) && fromB64url(jwk.y, 32)));
    const publicKey = createPublicKey({ format: 'jwk', key: jwk });
    requireEnrollment(!rsa || publicKey.asymmetricKeyDetails.modulusLength >= 2048);
    seen.add(jwk.kid);
  }
  return jwks;
}

export function validateBootstrapPolicy(input) {
  const policy = parseEnrollmentJson(canonicalJson(input));
  const p = policy.provider;
  requireEnrollment(exact(policy, ['installationId', 'publisher', 'site', 'serverName', 'nodeId', 'origin', 'epoch', 'opensAt', 'closesAt', 'provider'])
    && fromB64url(policy.installationId, 32) && key(policy.publisher) && policy.site === 'site-1' && text(policy.serverName)
    && hash(policy.nodeId) && https(policy.origin).origin === policy.origin && fromB64url(policy.epoch, 32)
    && time(policy.opensAt) && time(policy.closesAt) && policy.closesAt > policy.opensAt);
  if (p?.kind === 'oidc' || p?.kind === 'oidc-device') {
    const device = p.kind === 'oidc-device';
    const uri = device ? 'jwksUri' : 'jwks_uri';
    const endpoints = device ? ['deviceAuthorizationEndpoint', 'tokenEndpoint'] : ['redirectUri', 'authorization_endpoint', 'token_endpoint'];
    requireEnrollment(p.id === (device ? 'oidc-device' : 'oidc-bootstrap') && exact(p,
      ['id', 'kind', 'iss', 'sub', 'clientId', 'algorithms', ...endpoints],
      ['amr', 'acr', 'jwks', 'allowRotation', uri, ...(device ? ['clientSecret'] : [])]) && text(p.sub) && text(p.clientId)
      && https(p.iss) && endpoints.every((name) => https(p[name])) && (device || https(p.redirectUri).origin === policy.origin)
      && strings(p.algorithms) && p.algorithms.every((alg) => ['RS256', 'PS256', 'ES256'].includes(alg))
      && ('acr' in p || 'amr' in p) && (!('acr' in p) || text(p.acr)) && (!('amr' in p) || strings(p.amr)));
    if ('clientSecret' in p) {
      const ref = p.clientSecret;
      requireEnrollment((exact(ref, ['file']) && text(ref.file) && ref.file.startsWith('/'))
        || (exact(ref, ['env']) && text(ref.env) && /^CYBERBASER_OIDC_[A-Z0-9_]+$/u.test(ref.env)));
    }
    if ('jwks' in p) {
      requireEnrollment(!('allowRotation' in p) && !(uri in p));
      validateJwks(p.jwks, p.algorithms);
    } else requireEnrollment(p.allowRotation === true && https(p[uri]));
  } else {
    requireEnrollment(exact(p, ['id', 'kind', 'hostPublicKey', 'rpId']) && p.id === 'better-auth-passkey' && p.kind === 'passkey'
      && key(p.hostPublicKey) && p.hostPublicKey !== policy.publisher && p.rpId === https(policy.origin).hostname);
  }
  return policy;
}

// Operator provisioned file, not install.json or a request. Tests may supply
// an independent trusted reader instead of mounting a root-owned policy.
export async function loadHostAnchor(source) {
  try {
    let bytes;
    if (typeof source === 'function') bytes = await source();
    else {
      requireEnrollment(typeof source === 'string' && await realpath(source) === source);
      const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        requireEnrollment(stat.isFile() && stat.nlink === 1 && stat.uid === 0 && !(stat.mode & 0o022) && stat.size <= 65536);
        bytes = await handle.readFile();
      } finally { await handle.close(); }
    }
    requireEnrollment(Buffer.byteLength(bytes) <= 65536);
    const anchor = parseUniqueJson(bytes);
    requireEnrollment(exact(anchor, ['mode', 'policy', 'policyDigest']) && anchor.mode === 'authenticated');
    const policy = validateBootstrapPolicy(anchor.policy);
    requireEnrollment(anchor.policyDigest === sha256Hex(canonicalJson(policy)));
    return anchor;
  } catch { requireEnrollment(false); }
}

export async function loadBootstrapPolicy(source, publisher) {
  const anchor = await loadHostAnchor(source);
  requireEnrollment(anchor.policy.publisher === publisher);
  return anchor;
}
