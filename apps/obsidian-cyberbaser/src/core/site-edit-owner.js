// Paired owner device controller for public-site editing (design/public-site-editing.mdx).
// Runs in desktop Obsidian or a browser workspace over pure WebCrypto. Each owner
// act (Decision, Apply, Publish, editor certification, editor revocation) checks
// the site pins and reviewed byte digests locally and requires its own fresh tap.
import { validateIntent } from '../../../../packages/signed-intent/src/intent.js';
import { canonicalPublicPagePath, siteEditDecisionDigest, validateSiteEditPin } from '../../../../packages/signed-intent/src/public-site-editing.js';
import { b64url, fromB64url, hex, sha256 } from '../../../../packages/signed-intent/src/webcrypto.js';
import { ApprovalProblem } from './signing.js';
import { utf8 } from './wire.js';

const HASH = /^[0-9a-f]{64}$/u;
const OID = /^[0-9a-f]{40}$/u;
const QUEUE_ID = /^Q-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const OWNER_LIFETIME_MS = 60_000;
const MAX_OWNER_LIFETIME_MS = 5 * 60_000;
const refuse = (reason) => { throw new ApprovalProblem(reason); };
const digestText = async (text) => hex(await sha256(utf8(text)));

function plainSnapshot(value) {
  if (value === null || typeof value !== 'object') return null;
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(value).length > 0) return null;
  const copy = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || desc.get || desc.set) return null;
    copy[key] = desc.value;
  }
  return Object.freeze(copy);
}

function freezeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(freezeValue));
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || Object.getOwnPropertySymbols(value).length > 0) refuse('approval-tampered');
  const copy = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || desc.get || desc.set) refuse('approval-tampered');
    copy[key] = freezeValue(desc.value);
  }
  return Object.freeze(copy);
}

function validAddress(address, publicBaseUrl, pagePath) {
  if (typeof address !== 'string') return false;
  try {
    const target = new URL(address);
    const base = new URL(publicBaseUrl);
    if (target.origin !== base.origin || target.username !== '' || target.password !== ''
      || target.search !== '' || target.hash !== '') return false;
    const prefix = base.pathname.replace(/\/$/u, '');
    const expectedPath = pagePath === '/' ? (prefix || '/')
      : (prefix && (pagePath === prefix || pagePath.startsWith(`${prefix}/`)) ? pagePath : `${prefix}${pagePath}`);
    const actualPath = target.pathname === '/' ? '/' : target.pathname.replace(/\/$/u, '');
    return actualPath === expectedPath;
  } catch { return false; }
}

/**
 * pin:     the validated site-edit pin for this paired site.
 * request: (command, input) => response over the paired site channel.
 * ring:    { siteEditReady(), signSiteEdit(kind, body, tap), approvalPolicy(intent), signApproval(intent, shown, tap) }.
 */
export function createSiteEditOwner({ pin, request, ring, now = Date.now,
  random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }) {
  pin = validateSiteEditPin(pin);
  if (typeof request !== 'function' || typeof ring?.siteEditReady !== 'function'
    || typeof ring?.signSiteEdit !== 'function' || typeof ring?.approvalPolicy !== 'function'
    || typeof ring?.signApproval !== 'function') refuse('approval-invalid');

  const reviews = new WeakMap();
  const approvals = new WeakMap();
  const publishTickets = new WeakMap();
  const inFlight = new WeakSet();
  const appliedByQueue = new Map();
  const randomNonce = () => b64url(random(32));

  async function ready() {
    const identity = await ring.siteEditReady();
    if (identity.publisher !== pin.publisher || identity.head.ringId !== pin.ringId
      || !identity.sites.includes(pin.publisher)) refuse('ring-wrong-site');
    return identity;
  }

  async function requestChallenge(queueId, act) {
    const issued = await request('readSiteEditChallenge', { queueId, act });
    if (issued?.ok !== true || issued.queueId !== queueId || issued.act !== act
      || typeof issued.challenge !== 'string' || fromB64url(issued.challenge, 32) === null
      || !Number.isSafeInteger(issued.issuedAt) || issued.issuedAt <= 0
      || !Number.isSafeInteger(issued.expiresAt) || issued.expiresAt <= issued.issuedAt
      || issued.expiresAt - issued.issuedAt > MAX_OWNER_LIFETIME_MS
      || issued.expiresAt <= now()) {
      refuse('approval-invalid');
    }
    return issued;
  }

  function ownerEnvelope(identity, reviewed, issued, extra) {
    const deadline = Math.min(issued.issuedAt + OWNER_LIFETIME_MS, issued.expiresAt);
    return {
      installationId: pin.installationId,
      site: pin.site,
      publisher: pin.publisher,
      ringId: pin.ringId,
      head: identity.head.hash,
      keyId: identity.keyId,
      queueId: reviewed.queueId,
      proposalDigest: reviewed.proposalDigest,
      evidenceDigest: reviewed.evidenceDigest,
      challenge: issued.challenge,
      issuedAt: issued.issuedAt,
      deadline,
      ...extra,
    };
  }

  return Object.freeze({
    pin,
    async listInbox() {
      await ready();
      const ids = await request('listSiteEditInbox', { site: pin.site });
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && QUEUE_ID.test(id))) refuse('approval-invalid');
      return Object.freeze([...ids]);
    },

    /** Inspect one queued public edit and verify its diff digests on this device. */
    async inspect(queueId) {
      await ready();
      if (typeof queueId !== 'string' || !QUEUE_ID.test(queueId)) refuse('approval-invalid');
      const seen = await request('inspectSiteEditProposal', { site: pin.site, queueId });
      let canonicalPath = null;
      try { canonicalPath = typeof seen?.pagePath === 'string' ? canonicalPublicPagePath(seen.pagePath) : null; } catch { canonicalPath = null; }
      if (seen?.ok !== true || seen.site !== pin.site || seen.authAttested !== true
        || canonicalPath === null || canonicalPath !== seen.pagePath
        || !validAddress(seen.publicAddress, pin.publicBaseUrl, canonicalPath)
        || !OID.test(seen.baseCommit ?? '')
        || !HASH.test(seen.proposalDigest ?? '') || !HASH.test(seen.evidenceDigest ?? '')
        || typeof seen.repoPath !== 'string' || seen.repoPath.length === 0
        || typeof seen.diff?.before !== 'string' || typeof seen.diff?.after !== 'string'
        || !HASH.test(seen.diff.beforeSha256 ?? '') || !HASH.test(seen.diff.afterSha256 ?? '')) {
        refuse('approval-invalid');
      }
      const [beforeHash, afterHash] = await Promise.all([digestText(seen.diff.before), digestText(seen.diff.after)]);
      if (beforeHash !== seen.diff.beforeSha256 || afterHash !== seen.diff.afterSha256) refuse('approval-tampered');

      const ticket = Object.freeze({
        queueId,
        site: seen.site,
        pagePath: seen.pagePath,
        publicAddress: seen.publicAddress,
        repoPath: seen.repoPath,
        baseCommit: seen.baseCommit,
        scopedPrincipal: seen.scopedPrincipal,
        authAttested: true,
        certificateDigest: seen.certificateDigest,
        revokedAfterSubmission: seen.revokedAfterSubmission === true,
        status: seen.status,
        diff: Object.freeze({
          before: seen.diff.before,
          after: seen.diff.after,
          beforeSha256: beforeHash,
          afterSha256: afterHash,
          changes: Object.freeze((seen.diff.changes ?? []).map((change) => Object.freeze({ ...change }))),
        }),
      });
      reviews.set(ticket, {
        queueId,
        proposalDigest: seen.proposalDigest,
        evidenceDigest: seen.evidenceDigest,
        repoPath: seen.repoPath,
        baseCommit: seen.baseCommit,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      });
      return ticket;
    },

    /** Act 1: record Approve or Reject only. Never applies or publishes. */
    async decide(ticket, action, tap) {
      if (action !== 'approve' && action !== 'reject') refuse('approval-invalid');
      const reviewed = reviews.get(ticket);
      if (!reviewed || inFlight.has(ticket)) refuse('approval-review-required');
      inFlight.add(ticket);
      try {
        const identity = await ready();
        const issued = await requestChallenge(reviewed.queueId, 'decision');
        const body = ownerEnvelope(identity, reviewed, issued, { action });
        const signature = await ring.signSiteEdit('decision', body, tap);
        reviews.delete(ticket);
        const result = await request('recordSiteEditDecision', {
          queueId: reviewed.queueId,
          body,
          signature,
        });
        if (result?.ok !== true) refuse('approval-refused');
        const record = Object.freeze({ queueId: reviewed.queueId, action, status: result.status, body });
        if (action === 'approve') approvals.set(record, { reviewed, decisionBody: body });
        return record;
      } finally {
        inFlight.delete(ticket);
      }
    },

    /** Act 2: apply an approved proposal locally on a separate real tap. Never pushes. */
    async apply(approval, tap) {
      const saved = approvals.get(approval);
      if (!saved || inFlight.has(approval)) refuse('approval-review-required');
      inFlight.add(approval);
      try {
        const identity = await ready();
        const decisionDigest = await siteEditDecisionDigest(saved.decisionBody);
        const issued = await requestChallenge(saved.reviewed.queueId, 'apply');
        const body = ownerEnvelope(identity, saved.reviewed, issued, { action: 'apply', decisionDigest });
        const signature = await ring.signSiteEdit('apply', body, tap);
        approvals.delete(approval);
        const result = await request('applySiteEditProposal', {
          queueId: saved.reviewed.queueId,
          body,
          decisionBody: saved.decisionBody,
          signature,
        });
        if (result?.ok !== true) refuse('approval-refused');
        appliedByQueue.set(saved.reviewed.queueId, { reviewed: saved.reviewed, commit: result.commit });
        return Object.freeze({ queueId: saved.reviewed.queueId, commit: result.commit, status: result.status });
      } finally {
        inFlight.delete(approval);
      }
    },

    /** Prepare Act 3: verify the publisher's unsigned publish intent against the reviewed diff. */
    async preparePublish(queueId) {
      const applied = appliedByQueue.get(queueId);
      if (!applied) refuse('approval-review-required');
      const identity = await ready();
      const prepared = await request('prepareSiteEditPublication', { queueId, keyId: identity.keyId });
      if (prepared?.ok !== true || !prepared.intent || typeof prepared.intent !== 'object') refuse('approval-tampered');
      const intent = freezeValue(prepared.intent);
      try { validateIntent(intent); } catch { refuse('approval-tampered'); }
      if (intent.v !== 1 || intent.kind !== 'publish'
        || intent.publisher !== pin.publisher || intent.keyId !== identity.keyId
        || intent.base !== applied.reviewed.baseCommit
        || intent.expiresAt <= now()
        || !Array.isArray(intent.changes) || intent.changes.length !== 1) {
        refuse('approval-tampered');
      }
      const [change] = intent.changes;
      if (change.path !== applied.reviewed.repoPath
        || change.before?.sha256 !== applied.reviewed.beforeSha256
        || change.after?.sha256 !== applied.reviewed.afterSha256) {
        refuse('approval-tampered');
      }
      const shown = await ring.approvalPolicy(intent);
      const ticket = Object.freeze({
        queueId,
        commit: applied.commit,
        target: intent.target,
        base: intent.base,
        changes: intent.changes,
        expiresAt: intent.expiresAt,
      });
      publishTickets.set(ticket, { queueId, intent, shown });
      return ticket;
    },

    /** Act 3: sign cyberbaser.publish-intent.v1 on a third separate tap and publish. */
    async publish(publishTicket, tap) {
      const staged = publishTickets.get(publishTicket);
      if (!staged || inFlight.has(publishTicket)) refuse('approval-review-required');
      inFlight.add(publishTicket);
      try {
        const approval = await ring.signApproval(staged.intent, staged.shown, tap);
        publishTickets.delete(publishTicket);
        const result = await request('publishSiteEditCommit', {
          queueId: staged.queueId,
          publishIntent: staged.intent,
          publishSignature: approval.signature,
        });
        if (result?.ok === true) appliedByQueue.delete(staged.queueId);
        return result;
      } finally {
        inFlight.delete(publishTicket);
      }
    },

    /** Certify one pending public-site editor passkey on a real tap. */
    async certifyEditor(pending, tap) {
      const outer = plainSnapshot(pending);
      const body = outer ? plainSnapshot(outer.body) : null;
      if (!outer || typeof outer.rendezvous !== 'string' || !body) refuse('approval-invalid');
      const identity = await ready();
      if (body.installationId !== pin.installationId || body.site !== pin.site || body.publisher !== pin.publisher
        || body.ringId !== pin.ringId || body.head !== identity.head.hash || body.keyId !== identity.keyId
        || body.origin !== pin.origin || body.rpId !== pin.rpId || body.authEpoch !== pin.authEpoch
        || body.scope !== 'site-edit-propose') {
        refuse('ring-wrong-site');
      }
      const signature = await ring.signSiteEdit('certificate', body, tap);
      return Object.freeze({ rendezvous: outer.rendezvous, body, signature });
    },

    /** Sign a ring-authorized revocation for an editor passkey without needing the editor device. */
    async revokeEditor(certificateDigest, tap) {
      if (typeof certificateDigest !== 'string' || !HASH.test(certificateDigest)) refuse('approval-invalid');
      const identity = await ready();
      const issuedAt = now();
      const body = {
        installationId: pin.installationId,
        site: pin.site,
        publisher: pin.publisher,
        ringId: pin.ringId,
        head: identity.head.hash,
        authEpoch: pin.authEpoch,
        keyId: identity.keyId,
        certificateDigest,
        nonce: randomNonce(),
        issuedAt,
        deadline: issuedAt + OWNER_LIFETIME_MS,
      };
      const signature = await ring.signSiteEdit('revoke', body, tap);
      return Object.freeze({ body, signature });
    },
  });
}
