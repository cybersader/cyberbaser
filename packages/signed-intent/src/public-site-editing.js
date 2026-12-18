// Public-site editing v1. Pure wire checks, not admission: the caller owns the
// verified ring checkpoint, live certificate/revocation checks and one-use state.
import { enrollmentFrame, enrollmentHash, parseEnrollmentJson } from './admin-enrollment.js';
import { canonicalJson } from './intent.js';
import { ringKeyId, validEd25519Point, validEd25519Signature } from './ring.js';
import { b64url, fromB64url } from './webcrypto.js';

export const SITE_EDIT_CERTIFICATE_DOMAIN = 'cyberbaser.site-edit.certificate.v1';
export const SITE_EDIT_REVOKE_DOMAIN = 'cyberbaser.site-edit.revoke.v1';
export const SITE_EDIT_REQUEST_DOMAIN = 'cyberbaser.site-edit.request.v1';
export const SITE_EDIT_DECISION_DOMAIN = 'cyberbaser.site-edit.decision.v1';
export const SITE_EDIT_APPLY_DOMAIN = 'cyberbaser.site-edit.apply.v1';

const requireValid = (ok, field) => { if (!ok) throw new TypeError(`site edit: invalid ${field}`); };
const no = (code) => Object.freeze({ ok: false, code });
const hash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const hexKey = (value) => hash(value) ? Uint8Array.from(value.match(/../gu), (byte) => Number.parseInt(byte, 16)) : null;
const publisher = (value) => validEd25519Point(hexKey(value));
const u32 = (value) => fromB64url(value, 32) !== null;
const time = (value) => Number.isSafeInteger(value) && value > 0;
const siteSlug = (value) => typeof value === 'string' && value !== 'site-1' && /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u.test(value);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// Like enrollment, reject accessors, hidden members and sparse arrays rather
// than letting serialization drop them. Never retain mutable input over await.
function snapshot(value, depth = 0) {
  requireValid(depth <= 16, 'nesting');
  if (value === null || typeof value !== 'object') {
    canonicalJson(value);
    return value;
  }
  const array = Array.isArray(value);
  requireValid(array ? Object.getPrototypeOf(value) === Array.prototype : plain(value), 'object');
  const copy = array ? [] : Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const member = Object.getOwnPropertyDescriptor(value, key);
    requireValid(typeof key === 'string' && (!array || key === String(copy.length))
      && member?.enumerable && Object.hasOwn(member, 'value'), 'member');
    copy[key] = snapshot(member.value, depth + 1);
  }
  requireValid(!array || copy.length === value.length, 'array');
  return Object.freeze(copy);
}

// Raw canonical wire input goes through parseUniqueJson in parseEnrollmentJson
// before any transport can erase duplicate (including escaped) field names.
function record(input) {
  if (typeof input === 'string' || input instanceof Uint8Array) return parseEnrollmentJson(input);
  const value = snapshot(input);
  requireValid(plain(value), 'record');
  return value;
}

function fields(value, schema) {
  const entries = Object.entries(schema);
  requireValid(Object.keys(value).length === entries.length
    && entries.every(([key, check]) => Object.hasOwn(value, key) && check(value[key])), 'fields');
}

// A route is already a canonical URL pathname. Decode each segment only to
// validate its own spelling, never to derive a file path or a second URL.
export function canonicalPublicPagePath(path) {
  requireValid(typeof path === 'string' && path.startsWith('/') && path.length <= 512, 'page path');
  if (path === '/') return path;
  for (const segment of path.slice(1).split('/')) {
    let text;
    try { text = decodeURIComponent(segment); } catch { throw new TypeError('site edit: invalid path encoding'); }
    requireValid(text !== '' && text !== '.' && text !== '..' && !/[\\/%?#:\p{Cc}\p{Cf}\p{Cs}]/u.test(text)
      && encodeURIComponent(text) === segment, 'path segment');
  }
  return path;
}

function editQuery(site, pagePath) {
  requireValid(siteSlug(site), 'site');
  return new URLSearchParams({ site, pagePath: canonicalPublicPagePath(pagePath) }).toString();
}

/** Pass raw query text, with or without the leading question mark, never a parsed map. */
export function parsePublicEditQuery(input) {
  requireValid(typeof input === 'string' && input.length <= 1600, 'query');
  const raw = input.startsWith('?') ? input.slice(1) : input;
  const params = new URLSearchParams(raw);
  const site = params.get('site');
  const pagePath = params.get('pagePath');
  requireValid(raw === editQuery(site, pagePath), 'canonical query');
  return Object.freeze({ site, pagePath });
}

function httpsUrl(value) {
  requireValid(typeof value === 'string' && value.length <= 2048, 'URL');
  const url = new URL(value);
  const name = url.hostname;
  requireValid(url.protocol === 'https:' && url.port !== '0' && name.length <= 253 && /[a-z]/u.test(name)
    && name.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part)), 'HTTPS host');
  return url;
}

function editorOrigin(value) {
  const url = httpsUrl(value);
  requireValid(url.origin === value, 'origin');
  return url;
}

export function buildPublicEditLink({ origin, site, pagePath }) {
  return `${editorOrigin(origin).origin}/edit?${editQuery(site, pagePath)}`;
}

const siteFields = { installationId: u32, site: siteSlug, publisher };
const originFields = { origin: (value) => typeof value === 'string', rpId: (value) => typeof value === 'string', authEpoch: u32 };
function checkOrigin(value) {
  requireValid(editorOrigin(value.origin).hostname === value.rpId, 'RP ID');
}

export function validateSiteEditPin(input) {
  const pin = record(input);
  fields(pin, { ...siteFields, ringId: hash, ...originFields, publicBaseUrl: (value) => typeof value === 'string' });
  checkOrigin(pin);
  const base = httpsUrl(pin.publicBaseUrl);
  requireValid(base.hostname !== pin.rpId && !base.pathname.includes('//') && (pin.publicBaseUrl === base.origin
    || pin.publicBaseUrl === base.origin + base.pathname), 'public base URL');
  if (base.pathname !== '/') canonicalPublicPagePath(base.pathname.replace(/\/$/u, ''));
  return pin;
}

// Object.freeze(new Map()) leaves set/delete/clear usable. Expose only lookups
// over a private map, and never dispatch on an arbitrary caller-provided map.
class SiteEditRegistry {
  #pins = new Map();
  constructor(inputs) {
    requireValid(Array.isArray(inputs) && inputs.length > 0, 'registry');
    const sites = new Set();
    const publishers = new Set();
    const names = new Set();
    for (const input of inputs) {
      const pin = validateSiteEditPin(input);
      const authority = new URL(pin.origin).host;
      requireValid(!sites.has(pin.site) && !publishers.has(pin.publisher)
        && !names.has(pin.rpId) && !this.#pins.has(authority), 'duplicate pin');
      sites.add(pin.site);
      publishers.add(pin.publisher);
      names.add(pin.rpId);
      this.#pins.set(authority, pin);
    }
    for (const pin of this.#pins.values()) {
      requireValid(!names.has(new URL(pin.publicBaseUrl).hostname), 'reader on editor host');
    }
    Object.freeze(this);
  }
  get size() { return this.#pins.size; }
  get(authority) { return this.#pins.get(authority); }
}
Object.freeze(SiteEditRegistry.prototype);

export const validateSiteEditRegistry = (inputs) => new SiteEditRegistry(inputs);

/** SNI carries only the hostname. HTTP Host must also match the pinned port. */
export function selectPinnedSite({ registry, sni, host, querySite }) {
  const pin = SiteEditRegistry.prototype.get.call(registry, host);
  requireValid(pin && pin.rpId === sni && (querySite === undefined || querySite === pin.site), 'site binding');
  return pin;
}

// The wire head is the hash in verifyRing(...).state.head. The ring ID is
// pinned separately, including when two publishers share the very same head.
const ownerFields = { ...siteFields, ringId: hash, head: hash, keyId: hash };
const queueId = (value) => typeof value === 'string'
  && /^Q-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const reviewFields = { ...ownerFields, queueId, proposalDigest: hash, evidenceDigest: hash, challenge: u32 };
const ownerDeadlineMs = 5 * 60_000;

function timed(input, schema, end, maxMs) {
  const value = record(input);
  fields(value, { ...schema, issuedAt: time, [end]: time });
  requireValid(value[end] > value.issuedAt && value[end] - value.issuedAt <= maxMs, 'lifetime');
  return value;
}
function certificate(input) {
  const body = timed(input, { ...ownerFields, ...originFields, principal: u32, credentialIdHash: hash,
    cosePublicKeyHash: hash, challenge: u32, scope: (scope) => scope === 'site-edit-propose',
    providerId: (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value),
  }, 'expiresAt', 30 * 86_400_000);
  checkOrigin(body);
  return body;
}
const revocation = (input) => timed(input, { ...ownerFields, certificateDigest: hash, authEpoch: u32, nonce: u32 },
  'deadline', ownerDeadlineMs);
const request = (input) => timed(input, { ...siteFields, principal: u32, certificateDigest: hash, head: hash,
  action: (value) => ['open', 'submit', 'status'].includes(value), bodyDigest: hash, nonce: u32 }, 'expiresAt', 30_000);
const decision = (input) => timed(input, { ...reviewFields, action: (value) => ['approve', 'reject'].includes(value) },
  'deadline', ownerDeadlineMs);
const apply = (input) => timed(input, { ...reviewFields, action: (value) => value === 'apply', decisionDigest: hash },
  'deadline', ownerDeadlineMs);

export const siteEditCertificateDigest = (body) => enrollmentHash(enrollmentFrame(SITE_EDIT_CERTIFICATE_DOMAIN, certificate(body)));
export const siteEditDecisionDigest = (body) => enrollmentHash(enrollmentFrame(SITE_EDIT_DECISION_DOMAIN, decision(body)));
export const siteEditRequestBodyDigest = (input) => enrollmentHash(new TextEncoder().encode(canonicalJson(record(input))));

async function sign(key, domain, body) {
  const signature = await globalThis.crypto.subtle.sign('Ed25519', key, enrollmentFrame(domain, body));
  return b64url(new Uint8Array(signature));
}
export const signSiteEditCertificate = (key, body) => sign(key, SITE_EDIT_CERTIFICATE_DOMAIN, certificate(body));
export const signSiteEditRevocation = (key, body) => sign(key, SITE_EDIT_REVOKE_DOMAIN, revocation(body));
export const signSiteEditRequest = (key, body) => sign(key, SITE_EDIT_REQUEST_DOMAIN, request(body));
export const signSiteEditDecision = (key, body) => sign(key, SITE_EDIT_DECISION_DOMAIN, decision(body));
export const signSiteEditApply = (key, body) => sign(key, SITE_EDIT_APPLY_DOMAIN, apply(body));

async function verifyProof(domain, body, publicKey, signature) {
  const sig = fromB64url(signature, 64);
  if (!validEd25519Point(publicKey) || !validEd25519Signature(sig)) return no('bad-signature');
  const bytes = enrollmentFrame(domain, body);
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify']);
  if (!await subtle.verify('Ed25519', key, sig, bytes)) return no('bad-signature');
  return Object.freeze({ ok: true, body, digest: await enrollmentHash(bytes) });
}

function matches(body, pin, now) {
  return time(now) && body.issuedAt <= now && (body.deadline !== undefined ? now <= body.deadline : now < body.expiresAt)
    && body.installationId === pin.installationId && body.site === pin.site && body.publisher === pin.publisher;
}

// ringView is fresh, independently verified local state, never envelope data.
// Challenge matching is optional only when rechecking an issued certificate.
async function verifyOwner({ body, signature, pin, ringView, now, expectedChallenge }, domain, validate) {
  try {
    body = validate(body);
    pin = validateSiteEditPin(pin);
    if (!matches(body, pin, now) || body.ringId !== pin.ringId
      || ('authEpoch' in body && body.authEpoch !== pin.authEpoch)
      || ('origin' in body && (body.origin !== pin.origin || body.rpId !== pin.rpId))) return no('wrong-binding');
    if ('challenge' in body && (domain !== SITE_EDIT_CERTIFICATE_DOMAIN || expectedChallenge !== undefined)
      && body.challenge !== expectedChallenge) return no('wrong-challenge');
    const head = ringView?.head;
    if (!plain(head) || Object.keys(head).length !== 3 || head.hash !== body.head || head.ringId !== pin.ringId
      || !Number.isSafeInteger(head.seq) || head.seq < 0 || Object.is(head.seq, -0)
      || (head.seq === 0 && head.hash !== head.ringId)) return no('stale-head');
    if (ringView.pendingRecovery !== null) return no('recovery');
    const policy = ringView.policy;
    if (!Array.isArray(policy?.sites) || !policy.sites.includes(pin.publisher)) return no('ring-site-not-covered');
    if (policy.ringChangeStrength !== 'device') return no('insufficient-strength');
    if (!Array.isArray(ringView.devices)) return no('unknown-key');
    const device = ringView.devices.find((entry) => entry.keyId === body.keyId);
    if (device?.type !== 'ed25519') return no('unknown-key');
    const { type, publicKey } = device;
    if (await ringKeyId({ type, publicKey }) !== body.keyId) return no('unknown-key');
    return await verifyProof(domain, body, fromB64url(publicKey, 32), signature);
  } catch { return no('invalid-proof'); }
}
export const verifySiteEditCertificate = (options) => verifyOwner(options, SITE_EDIT_CERTIFICATE_DOMAIN, certificate);
export const verifySiteEditRevocation = (options) => verifyOwner(options, SITE_EDIT_REVOKE_DOMAIN, revocation);
export const verifySiteEditDecision = (options) => verifyOwner(options, SITE_EDIT_DECISION_DOMAIN, decision);
export const verifySiteEditApply = (options) => verifyOwner(options, SITE_EDIT_APPLY_DOMAIN, apply);

/** Authenticate the dispatcher envelope only. The receiver must additionally
 * match head, principal and certificateDigest to the live verified certificate,
 * check revocation and consume the nonce at admission. The key is pinned hex. */
export async function verifySiteEditRequest({ body, signature, siteAuthPublicKey, pin, expectedAction, expectedBody, now }) {
  try {
    body = request(body);
    if (!matches(body, validateSiteEditPin(pin), now) || body.action !== expectedAction
      || body.bodyDigest !== await siteEditRequestBodyDigest(expectedBody)) return no('wrong-binding');
    return await verifyProof(SITE_EDIT_REQUEST_DOMAIN, body, hexKey(siteAuthPublicKey), signature);
  } catch { return no('invalid-request'); }
}
