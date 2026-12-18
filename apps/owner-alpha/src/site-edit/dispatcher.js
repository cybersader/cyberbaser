import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  applyChangeSetProposal, classifyChangeSetProposal, createChangeSetProposal, serializeChangeSetProposal,
} from '@cyberbaser/proposal';
import {
  canonicalJson, canonicalPublicPagePath, parseEnrollmentJson, siteEditCertificateDigest, siteEditDecisionDigest,
  validateSiteEditPin, verifySiteEditApply, verifySiteEditCertificate, verifySiteEditDecision,
  verifySiteEditRequest, verifySiteEditRevocation,
} from '../../../../packages/signed-intent/src/index.js';
import { mapBlockOperationsToFileUtf8, resolveEditablePage, verifiedSource } from './index-store.js';

const requireValid = (ok) => { if (!ok) throw new TypeError('Site edit unavailable'); };
const unavailable = Object.freeze({ ok: false, code: 'unavailable' });
const sha = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const byteDigest = (bytes) => `sha-256=:${sha(bytes, 'base64')}:`;
const samePin = (a, b) => canonicalJson(a) === canonicalJson(b);
const exact = (value, keys) => Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
const reviewState = new WeakMap();

// Transport passes canonical bytes; in-process callers may pass records. Detach
// all records before the first await. The clock and peer are receiver metadata.
function readFrames(maxBytes, values) {
  let remaining = maxBytes;
  function charge(size) {
    remaining -= size;
    requireValid(remaining >= 0);
  }
  function snapshot(value, depth = 0) {
    requireValid(depth <= 16);
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'string') requireValid(value.length <= remaining);
      charge(Buffer.byteLength(canonicalJson(value)));
      return value;
    }
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    requireValid(array ? proto === Array.prototype : proto === Object.prototype || proto === null);
    const copy = array ? [] : Object.create(null);
    charge(2);
    let count = 0;
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue;
      const member = Object.getOwnPropertyDescriptor(value, key);
      requireValid(typeof key === 'string' && member.enumerable && Object.hasOwn(member, 'value')
        && (!array || key === String(count)));
      if (!array) charge(Buffer.byteLength(canonicalJson(key)) + 1);
      if (count++) charge(1);
      copy[key] = snapshot(member.value, depth + 1);
    }
    requireValid(!array || count === value.length);
    return Object.freeze(copy);
  }
  // Charge all wire bytes before calling even the first JSON parser.
  const raw = (v) => typeof v === 'string' || v instanceof Uint8Array;
  for (const value of values) if (raw(value)) charge(Buffer.byteLength(value));
  const frames = values.map((value) => raw(value) ? value : snapshot(value));
  return frames.map((value) => raw(value) ? parseEnrollmentJson(value) : value);
}

// A foreign token must fail before *any* handle, receipt or dedup lookup. The
// random key is local to one pinned dispatcher, and is not the auth signing key.
function tokens() {
  const key = randomBytes(32);
  const tag = (scope, id) => createHmac('sha256', key).update(canonicalJson([scope, id])).digest('base64url');
  return {
    issue(scope) {
      const id = randomBytes(24).toString('base64url');
      return `${id}.${tag(scope, id)}`;
    },
    check(scope, token) {
      requireValid(typeof token === 'string' && /^[\w-]{32}\.[\w-]{43}$/u.test(token));
      requireValid(timingSafeEqual(Buffer.from(token.slice(33)), Buffer.from(tag(scope, token.slice(0, 32)))));
    },
  };
}

const defaults = { maxRequestBytes: 160 * 1024, maxPeerAttempts: 240, maxAttempts: 60, windowMs: 60_000,
  maxPending: 100, maxHandles: 256, handleTtlMs: 300_000, maxInFlight: 16, maxBuckets: 2048 };

function makeLimiter(limits) {
  const buckets = new Map();
  return (key, now, cap = limits.maxAttempts) => {
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.end) {
      if (buckets.size >= limits.maxBuckets) {
        for (const [id, value] of buckets) if (now >= value.end) buckets.delete(id);
      }
      requireValid(buckets.size < limits.maxBuckets);
      bucket = { count: 0, end: now + limits.windowMs };
      buckets.set(key, bucket);
    }
    requireValid(++bucket.count <= cap);
  };
}

function prepareProposal(entry, { source, repository }, operations, now) {
  const proposal = createChangeSetProposal(source, {
    proposalId: `site-edit-${randomUUID()}`,
    source: { repository, revision: entry.commit, path: entry.repoPath },
    operations: mapBlockOperationsToFileUtf8({ entry, sourceBytes: source, operations }),
    submission: { submittedAt: new Date(now).toISOString().replace(/\.\d{3}Z$/u, 'Z'),
      rationale: 'Review this proposed page edit.', evidence: [], identityClaim: null },
  });
  const after = applyChangeSetProposal(source, proposal);
  const file = proposal.changeSet.files[0];
  requireValid(file.base.digest === byteDigest(source) && file.candidate.digest === byteDigest(after));
  // Never promote the auth-attested principal to a trusted author. Anonymous
  // classification still needs a config to actually run the integrity checks.
  const { checks, route } = classifyChangeSetProposal(source, proposal, {});
  requireValid(route === 'full-review' && checks.ofm.verdict === 'clean' && !checks.frontmatter.changed.length);
  return proposal;
}

/** One receiver instance per pin. getIndex({site,pagePath}) supplies the index
 * plus all four live publication witnesses for resolveEditablePage. readSourceBytes
 * reads the authoritative file named by an entry, never a browser path.
 * consumeNonce must atomically verify live auth state and spend the proof, returning
 * exactly true. ownerInbox is a receiver-private Map, not part of the editor API.
 * This contract fixture is in-memory: rotate the epoch on replacement. */
export function createSiteEditDispatcher({ pin, siteAuthPublicKey, getRingView, getIndex, readSourceBytes,
  consumeNonce, limits = {}, ownerInbox = new Map() }) {
  pin = validateSiteEditPin(pin);
  requireValid(typeof siteAuthPublicKey === 'string' && /^[0-9a-f]{64}$/u.test(siteAuthPublicKey));
  requireValid([getRingView, getIndex, readSourceBytes, consumeNonce].every((fn) => typeof fn === 'function'));
  requireValid(Object.keys(limits).every((k) => Object.hasOwn(defaults, k)) && ownerInbox instanceof Map && !ownerInbox.size);
  limits = Object.freeze({ ...defaults, ...limits });
  requireValid(Object.values(limits).every((n) => Number.isSafeInteger(n) && n > 0) && limits.handleTtlMs <= 300_000);
  const rate = makeLimiter(limits);
  const token = tokens();
  const handles = new Map();
  const receipts = new Map();
  const requests = new Map();
  const revoked = new Map();
  let inFlight = 0;
  let pendingCount = 0;

  async function registerRevocation({ body, signature, now }) {
    try {
      requireValid(typeof signature === 'string' && signature.length === 86);
      [body] = readFrames(limits.maxRequestBytes - signature.length, [body]);
      const proof = await verifySiteEditRevocation({ body, signature, now, pin, ringView: await getRingView(pin) });
      requireValid(proof.ok);
      const digest = proof.body.certificateDigest;
      revoked.set(digest, Object.freeze({ body: proof.body, signature }));
      for (const [id, handle] of handles) if (handle.certificateDigest === digest) handles.delete(id);
      return { ok: true };
    } catch { throw new TypeError('Site edit unavailable'); }
  }

  async function resolve(pagePath) {
    try { canonicalPublicPagePath(pagePath); } catch { return unavailable; }
    const view = await getIndex({ site: pin.site, pagePath });
    if (!view?.index || !samePin(pin, view.index.pin)) return unavailable;
    return resolveEditablePage({ ...view, pagePath });
  }

  async function currentSource(entry) {
    requireValid((await resolve(entry.pagePath)).entry === entry);
    const sourceBytes = await readSourceBytes(entry);
    // Index replacement (even a rebuild at the same commit), restore or a
    // policy/deployment change invalidates a handle. Never remap its operations.
    requireValid((await resolve(entry.pagePath)).entry === entry);
    return verifiedSource(entry, sourceBytes);
  }

  async function dispatch(action, { request, signature, certificate, certificateSignature, payload, now, peerId }) {
    requireValid(inFlight < limits.maxInFlight);
    inFlight++;
    try {
      requireValid(Number.isSafeInteger(now) && now > 0 && typeof peerId === 'string' && peerId.length && peerId.length <= 256);
      rate(`peer:${peerId}`, now, limits.maxPeerAttempts);
      requireValid([signature, certificateSignature].every((s) => typeof s === 'string' && s.length === 86));
      [request, certificate, payload] = readFrames(limits.maxRequestBytes - 172, [request, certificate, payload]);
      const envelope = await verifySiteEditRequest({ pin, siteAuthPublicKey, body: request, signature, now,
        expectedAction: action, expectedBody: payload });
      requireValid(envelope.ok && request.head === certificate.head && request.principal === certificate.principal
        && request.certificateDigest === await siteEditCertificateDigest(certificate));
      const proof = await verifySiteEditCertificate({ pin, ringView: await getRingView(pin), body: certificate,
        signature: certificateSignature, now });
      const { certificateDigest } = request;
      const live = () => requireValid(!revoked.has(certificateDigest));
      requireValid(proof.ok && proof.digest === certificateDigest);
      live();
      const scopedPrincipal = canonicalJson([pin.installationId, pin.site, pin.publisher, certificate.providerId, certificate.principal]);
      rate(canonicalJson([peerId, scopedPrincipal, pin.site]), now);
      requireValid(await consumeNonce({ ...request, request, signature, action, body: payload, scopedPrincipal, peerId, now }) === true);
      live();
      const handleScope = ['handle', scopedPrincipal, certificateDigest];
      const receiptScope = ['receipt', scopedPrincipal];
      if (action === 'status') {
        requireValid(exact(payload, ['receiptId']));
        token.check(receiptScope, payload.receiptId);
        const receipt = receipts.get(payload.receiptId);
        requireValid(receipt?.scopedPrincipal === scopedPrincipal && receipt.site === pin.site);
        return { receiptId: payload.receiptId, status: receipt.status };
      }
      if (action === 'open') {
        requireValid(exact(payload, ['pagePath']));
        const page = await resolve(payload.pagePath);
        live();
        if (!page.ok) return page;
        const { entry } = page;
        for (const [id, item] of handles) if (now >= item.expiresAt) handles.delete(id);
        requireValid(handles.size < limits.maxHandles && pendingCount < limits.maxPending);
        const handle = token.issue(handleScope);
        const expiresAt = Math.min(now + limits.handleTtlMs, certificate.expiresAt);
        handles.set(handle, { entry, scopedPrincipal, certificateDigest, expiresAt });
        const blocks = Object.entries(entry.blocks).map(([blockId, { kind, text }]) =>
          ({ blockId, kind, byteLength: Buffer.byteLength(text), text }));
        return { handle, expiresAt, pagePath: entry.pagePath, blocks };
      }
      requireValid(exact(payload, ['handle', 'requestId', 'operations']) && typeof payload.requestId === 'string'
        && /^[a-zA-Z0-9_-]{1,128}$/u.test(payload.requestId));
      token.check(handleScope, payload.handle);
      const key = canonicalJson([scopedPrincipal, payload.requestId]);
      const existing = () => {
        const prior = requests.get(key);
        if (!prior) return null;
        requireValid(prior.digest === request.bodyDigest);
        return prior.response;
      };
      const previous = existing();
      if (previous) return previous;
      const handle = handles.get(payload.handle);
      requireValid(handle?.scopedPrincipal === scopedPrincipal && handle.certificateDigest === certificateDigest
        && now < handle.expiresAt && pendingCount < limits.maxPending);
      const { entry } = handle;
      const source = await currentSource(entry);
      // Final admission is synchronous with receiver-side revocation, capacity
      // and idempotency. There is no await between these checks and recording.
      live();
      const raced = existing();
      if (raced) return raced;
      requireValid(pendingCount < limits.maxPending && handles.get(payload.handle) === handle);
      const proposal = prepareProposal(entry, source, payload.operations, now);
      const proposalDigest = sha(serializeChangeSetProposal(proposal));
      const evidence = Object.freeze({ authAttested: true, scopedPrincipal, certificateDigest, site: pin.site,
        pagePath: entry.pagePath, policyRevision: entry.policyRevision, proposalDigest, submittedAt: now });
      const receiptId = token.issue(receiptScope);
      let currentStatus = 'waiting-for-owner';
      const receipt = Object.freeze({ queueId: `Q-${randomUUID()}`, site: pin.site, publisher: pin.publisher,
        scopedPrincipal, proposal, proposalDigest, evidence, evidenceDigest: sha(canonicalJson(evidence)),
        get status() { return currentStatus; },
        get revokedAfterSubmission() { return revoked.has(certificateDigest); } });
      reviewState.set(receipt, { pin, currentSource: () => currentSource(entry), decision: null,
        attempted: new Set(), applied: false,
        onDecided(action) {
          if (currentStatus === 'waiting-for-owner') {
            currentStatus = action === 'approve' ? 'approved' : 'rejected';
            pendingCount--;
          }
        } });
      pendingCount++;
      ownerInbox.set(receipt.queueId, receipt);
      receipts.set(receiptId, receipt);
      const response = Object.freeze({ receiptId, status: currentStatus, proposalDigest });
      requests.set(key, { digest: request.bodyDigest, response });
      return response;
    } catch { throw new TypeError('Site edit unavailable'); }
    finally { inFlight--; }
  }
  async function ingressDispatch({ action, body, request, signature, certificate, certificateSignature, now, peerId }) {
    requireValid(action === 'open' || action === 'submit' || action === 'status');
    const result = await dispatch(action, { request, signature, certificate, certificateSignature, payload: body, now, peerId });
    return result?.ok === false ? result : Object.freeze({ ok: true, ...result });
  }
  return Object.freeze({ pin, registerRevocation, dispatch: ingressDispatch,
    open: (input) => dispatch('open', input), submit: (input) => dispatch('submit', input),
    status: (input) => dispatch('status', input) });
}

// Paired command channel only. A caller cannot manufacture a receipt or a prior
// approval by copying fields. The channel supplies its own live ring view and
// outstanding challenge. These guards grant no writer or publication capability.
function matchesRevision(body, receipt) {
  return body.queueId === receipt.queueId && body.proposalDigest === receipt.proposalDigest
    && body.evidenceDigest === receipt.evidenceDigest;
}

export async function verifySiteEditOwnerDecision({ pin, ringView, body, signature, expectedChallenge, receipt, now }) {
  try {
    const state = reviewState.get(receipt);
    requireValid(state && samePin(state.pin, validateSiteEditPin(pin)));
    const proof = await verifySiteEditDecision({ pin: state.pin, ringView, body, signature, expectedChallenge, now });
    requireValid(proof.ok && matchesRevision(proof.body, receipt) && !state.decision);
    state.decision = proof;
    state.onDecided?.(proof.body.action);
    return proof;
  } catch { return unavailable; }
}

export async function verifySiteEditOwnerApply({ pin, ringView, body, signature, expectedChallenge, receipt, decisionBody, now }) {
  try {
    const state = reviewState.get(receipt);
    requireValid(state && samePin(state.pin, validateSiteEditPin(pin)) && state.decision?.body.action === 'approve');
    const digest = await siteEditDecisionDigest(decisionBody);
    requireValid(digest === state.decision.digest);
    const proof = await verifySiteEditApply({ pin: state.pin, ringView, body, signature, expectedChallenge, now });
    requireValid(proof.ok && matchesRevision(proof.body, receipt) && proof.body.decisionDigest === digest
      && proof.body.head === state.decision.body.head && proof.body.challenge !== state.decision.body.challenge);
    // Spend the verified challenge before I/O. A failed base check requires
    // a fresh owner act even if the original bytes later reappear.
    requireValid(!state.applied && !state.attempted.has(proof.body.challenge));
    state.attempted.add(proof.body.challenge);
    const { source } = await state.currentSource();
    applyChangeSetProposal(source, receipt.proposal);
    requireValid(!state.applied);
    state.applied = true;
    return proof;
  } catch { return unavailable; }
}
