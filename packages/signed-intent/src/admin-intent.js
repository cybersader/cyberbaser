// Server administration intents, format v1.
//
// What the administrator's ring device signs to manage the server's sites
// (add, pause, resume, invite an owner). A separate domain from the publish
// intent: an admin signature can never verify as a publish approval, and a
// publish approval can never verify as an admin request. Nothing here can
// publish. The administrator is a device in the key ring of site 1, the
// server's own first site, named by site 1's gatekeeper identity (`admin`).
//
// Pure and environment-neutral (WebCrypto only), so the Obsidian plugin, a
// browser tab, the node and the gatekeeper all build and check the same bytes.
import { canonicalJson } from './intent.js';
import { b64url, fromB64url, hex, sha256 } from './webcrypto.js';

export const ADMIN_DOMAIN = 'cyberbaser.admin-intent.v1';
export const ADMIN_KINDS = Object.freeze(['site-add', 'site-pause', 'site-resume', 'owner-invite', 'owner-invite-revoke',
  // A site's public website (design/public-deployment.mdx): connect a deploy
  // credential sealed to that site's gatekeeper, disconnect it, or restore the
  // previous public version. None of them can change content or publish.
  'public-deploy-connect', 'public-deploy-disconnect', 'public-deploy-rollback', 'public-deploy-redeploy']);
export const ADMIN_LIMITS = Object.freeze({ maxLifetimeMs: 5 * 60_000, maxClockSkewMs: 60_000, maxLabel: 48, maxRepository: 140 });
export const SEAL_INFO = 'cyberbaser.admin-seal.v1';
export const PUBLIC_DEPLOY_SEAL_DOMAIN = 'cyberbaser.public-deploy-credential.v1';
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/u;
const TARGET_KEY = /^[A-Za-z][A-Za-z0-9]{0,31}$/u;
const TARGET_VALUE = /^[A-Za-z0-9._-]{1,128}$/u;
const VERSION = /^[0-9a-f-]{8,64}$/u;
const validTarget = (target) => plain(target) && Object.keys(target).length >= 1 && Object.keys(target).length <= 4
  && Object.entries(target).every(([key, value]) => TARGET_KEY.test(key) && typeof value === 'string' && TARGET_VALUE.test(value));
const PUBLIC_BASE = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[^\s?#<>"]*\/)?$/u;

const HEX32 = /^[0-9a-f]{64}$/u;
const B64URL32 = /^[A-Za-z0-9_-]{43}$/u;
const SLUG = /^[a-z][a-z0-9-]{0,31}$/u;
const CONTROL = /[\u0000-\u001f\u007f<>]/u;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const encoder = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;

export class AdminIntentError extends TypeError {
  constructor(message) {
    super(`admin intent: ${message}`);
    this.name = 'AdminIntentError';
    this.code = 'admin-intent-invalid';
  }
}

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exactKeys = (value, keys) => plain(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value
  && !CONTROL.test(value) && !LONE_SURROGATE.test(value);
const refuse = (where) => { throw new AdminIntentError(where); };

function validSubject(kind, subject) {
  switch (kind) {
    case 'site-add': return exactKeys(subject, ['label', 'repository', 'owner']) && text(subject.label, ADMIN_LIMITS.maxLabel)
      && text(subject.repository, ADMIN_LIMITS.maxRepository) && (subject.owner === null || text(subject.owner, ADMIN_LIMITS.maxLabel));
    case 'site-pause':
    case 'site-resume':
    case 'owner-invite-revoke': return exactKeys(subject, ['site']) && typeof subject.site === 'string' && SLUG.test(subject.site);
    // sealTo: the device's one-use P-256 public key (raw, uncompressed). The
    // gatekeeper seals the first-device claim to it, so the node relaying the
    // answer never sees the claim.
    case 'owner-invite': {
      if (!exactKeys(subject, ['site', 'sealTo']) || typeof subject.site !== 'string' || !SLUG.test(subject.site)) return false;
      const point = fromB64url(subject.sealTo, 65);
      return point !== null && point[0] === 4;
    }
    // The credential travels sealed to the site gatekeeper's one-use key
    // (sealTo, from its signed seal-key statement); only that process opens it.
    // target is provider-specific (for Cloudflare: accountId and script).
    case 'public-deploy-connect': {
      if (!exactKeys(subject, ['site', 'provider', 'target', 'publicBaseUrl', 'sealTo', 'sealed'])
        || typeof subject.site !== 'string' || !SLUG.test(subject.site)
        || typeof subject.provider !== 'string' || !PROVIDER.test(subject.provider)
        || !validTarget(subject.target)
        || typeof subject.publicBaseUrl !== 'string' || subject.publicBaseUrl.length > 200 || !PUBLIC_BASE.test(subject.publicBaseUrl)) return false;
      const point = fromB64url(subject.sealTo, 65);
      if (point === null || point[0] !== 4 || !exactKeys(subject.sealed, ['epk', 'iv', 'data'])) return false;
      const epk = fromB64url(subject.sealed.epk, 65);
      const data = fromB64url(subject.sealed.data);
      return epk !== null && fromB64url(subject.sealed.iv, 12) !== null && data !== null && data.length >= 17 && data.length <= 1024;
    }
    case 'public-deploy-disconnect': return exactKeys(subject, ['site']) && typeof subject.site === 'string' && SLUG.test(subject.site);
    // A restore names exactly what it changes: the target, the version that
    // must be live now, and the version to make live. If a deploy happened
    // since it was signed, the gatekeeper refuses it.
    // An explicit redeploy of the current head (for example the first public
    // upload of a site, or after a restore), bound to the target and commit.
    // generation: the site's restore generation the gatekeeper showed; a
    // restore since then makes the request stale.
    // challenge: the gatekeeper's one-use nonce from its signed redeploy
    // challenge, which the device checked against its pinned gatekeeper key.
    // expectArtifactDigest (optional): activate only if the built site has
    // exactly this digest. dryRun (optional, true only): build and report,
    // upload nothing.
    case 'public-deploy-redeploy': return plain(subject)
      && Object.keys(subject).every((key) => ['site', 'target', 'commit', 'generation', 'challenge', 'expectArtifactDigest', 'dryRun'].includes(key))
      && ['site', 'target', 'commit', 'generation', 'challenge'].every((key) => Object.hasOwn(subject, key))
      && (!Object.hasOwn(subject, 'expectArtifactDigest') || (typeof subject.expectArtifactDigest === 'string' && /^sha256:[0-9a-f]{64}$/u.test(subject.expectArtifactDigest)))
      && (!Object.hasOwn(subject, 'dryRun') || subject.dryRun === true)
      && !(subject.dryRun === true && Object.hasOwn(subject, 'expectArtifactDigest')) && typeof subject.site === 'string'
      && SLUG.test(subject.site) && validTarget(subject.target) && typeof subject.commit === 'string' && /^[0-9a-f]{40}$/u.test(subject.commit)
      && Number.isSafeInteger(subject.generation) && subject.generation >= 0 && typeof subject.challenge === 'string' && B64URL32.test(subject.challenge);
    case 'public-deploy-rollback': return exactKeys(subject, ['site', 'target', 'expectedActive', 'restore'])
      && typeof subject.site === 'string' && SLUG.test(subject.site) && validTarget(subject.target)
      && typeof subject.expectedActive === 'string' && VERSION.test(subject.expectedActive)
      && typeof subject.restore === 'string' && VERSION.test(subject.restore) && subject.restore !== subject.expectedActive;
    default: return false;
  }
}

/**
 * The context a public deploy credential is sealed under: everything the
 * administrator chose except the sealed bytes, so the gatekeeper cannot be
 * made to save the credential for another site, provider, target or address.
 */
export function publicDeploySealContext({ site, provider, target, publicBaseUrl, sealTo }) {
  return `${PUBLIC_DEPLOY_SEAL_DOMAIN}\n${canonicalJson({ site, provider, target, publicBaseUrl, sealTo })}`;
}

/** A deep-frozen canonical copy, or AdminIntentError. Unknown members are refused. */
export function validateAdminIntent(intent) {
  if (!plain(intent) || intent.v !== 1 || !ADMIN_KINDS.includes(intent.kind)) refuse('version or kind');
  if (!exactKeys(intent, ['v', 'kind', 'admin', 'keyId', 'nonce', 'issuedAt', 'expiresAt', 'subject'])) refuse('members');
  if (!validSubject(intent.kind, intent.subject)) refuse('subject');
  if (typeof intent.admin !== 'string' || !HEX32.test(intent.admin) || typeof intent.keyId !== 'string' || !HEX32.test(intent.keyId)
    || typeof intent.nonce !== 'string' || !B64URL32.test(intent.nonce)
    || !Number.isSafeInteger(intent.issuedAt) || intent.issuedAt <= 0 || !Number.isSafeInteger(intent.expiresAt)
    || intent.expiresAt <= intent.issuedAt || intent.expiresAt - intent.issuedAt > ADMIN_LIMITS.maxLifetimeMs) refuse('envelope');
  return freeze(JSON.parse(canonicalJson(intent)));
}

/** The exact bytes the ring device signs (Ed25519, no prehash): the domain line, then canonical JSON. */
export function adminIntentBytes(intent) {
  return encoder.encode(`${ADMIN_DOMAIN}\n${canonicalJson(validateAdminIntent(intent))}`);
}

export const adminIntentDigest = async (intent) => hex(await sha256(adminIntentBytes(intent)));

/** Sign with a ring device's Ed25519 CryptoKey. Returns unpadded base64url. */
export async function signAdminIntent(privateKey, intent) {
  return b64url(new Uint8Array(await subtle().sign('Ed25519', privateKey, adminIntentBytes(intent))));
}

async function verifySignature(publicKey, signature, bytes) {
  const pub = fromB64url(publicKey, 32);
  const sig = fromB64url(signature, 64);
  if (pub === null || sig === null) return false;
  let s = 0n;
  for (let i = 63; i >= 32; i -= 1) s = (s << 8n) | BigInt(sig[i]);
  if (s >= ORDER) return false;
  try {
    const key = await subtle().importKey('raw', pub, 'Ed25519', false, ['verify']);
    return await subtle().verify('Ed25519', key, sig, bytes);
  } catch { return false; }
}

const no = (code) => Object.freeze({ ok: false, code });

/**
 * Admit one admin request against a verified ring state (from verifyRing).
 * `consume(nonce)` is called only after a valid signature, so garbage cannot
 * burn real nonces; it returns true once for a live nonce. Pure: the clock and
 * the ring are passed in.
 * During a pending recovery, admission follows publish admission: the ring
 * is usable only when the caller holds a trusted observation of that recovery
 * start (the gatekeeper's checkpoint); pass `recoveryObserved: true` only then.
 * Codes: intent-invalid, wrong-admin, not-yet-valid, expired, ring-site-not-covered,
 * recovery-unobserved, insufficient-strength, unknown-key, bad-signature, nonce-unknown-or-used.
 */
export async function admitAdminIntent({ intent, signature, ring, admin, now, consume, recoveryObserved = false }) {
  let valid;
  try { valid = validateAdminIntent(intent); } catch { return no('intent-invalid'); }
  if (valid.admin !== admin) return no('wrong-admin');
  if (now < valid.issuedAt - ADMIN_LIMITS.maxClockSkewMs) return no('not-yet-valid');
  if (now >= valid.expiresAt) return no('expired');
  if (!Array.isArray(ring?.policy?.sites) || !ring.policy.sites.includes(admin)) return no('ring-site-not-covered');
  if (ring.pendingRecovery != null && recoveryObserved !== true) return no('recovery-unobserved');
  // Only an Ed25519 device signature is provable here; a ring that asks for
  // a stronger proof for ring-level changes asks the same for administration.
  if (ring.policy.ringChangeStrength !== 'device') return no('insufficient-strength');
  const device = Array.isArray(ring.devices) ? ring.devices.find((entry) => entry.keyId === valid.keyId && entry.type === 'ed25519') : undefined;
  if (!device) return no('unknown-key');
  const bytes = encoder.encode(`${ADMIN_DOMAIN}\n${canonicalJson(valid)}`);
  if (!await verifySignature(device.publicKey, signature, bytes)) return no('bad-signature');
  if (await consume(valid.nonce) !== true) return no('nonce-unknown-or-used');
  return Object.freeze({ ok: true, intent: valid, digest: hex(await sha256(bytes)), keyId: valid.keyId });
}

// ---- Sealing a secret to the requesting device ----
// ECDH P-256, HKDF-SHA256, AES-256-GCM. The context (the admitted intent's
// digest) is bound into both the key and the additional data.

export async function createSealKey() {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return { privateKey: pair.privateKey, sealTo: b64url(new Uint8Array(await subtle().exportKey('raw', pair.publicKey))) };
}

async function sealKey(privateKey, publicRaw, context, usage) {
  const peer = await subtle().importKey('raw', publicRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle().deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const base = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode(`${SEAL_INFO}\n${context}`) },
    base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function sealFor(sealTo, plaintext, context) {
  const recipient = fromB64url(sealTo, 65);
  if (recipient === null || recipient[0] !== 4 || !(plaintext instanceof Uint8Array) || typeof context !== 'string') {
    throw new AdminIntentError('seal');
  }
  const ephemeral = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const key = await sealKey(ephemeral.privateKey, recipient, context, 'encrypt');
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, plaintext));
  return { epk: b64url(new Uint8Array(await subtle().exportKey('raw', ephemeral.publicKey))), iv: b64url(iv), data: b64url(data) };
}

export async function openSealed(privateKey, sealed, context) {
  const epk = fromB64url(sealed?.epk, 65);
  const iv = fromB64url(sealed?.iv, 12);
  const data = fromB64url(sealed?.data);
  if (!exactKeys(sealed, ['epk', 'iv', 'data']) || epk === null || iv === null || data === null || data.length < 17 || data.length > 1024) {
    throw new AdminIntentError('sealed');
  }
  const key = await sealKey(privateKey, epk, context, 'decrypt');
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, data));
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}
