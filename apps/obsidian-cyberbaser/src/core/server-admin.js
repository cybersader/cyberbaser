// Manage server: the server administrator's console, from this plugin, in
// desktop Obsidian or a browser workspace. Talks only to site 1's node over
// the paired Iroh connection. Every change is an admin intent signed by this
// device's ring key on a real tap, on a one-use challenge from the node.
//
// Invite owner: the node returns that site's one-use pairing code, and the
// site's gatekeeper returns its first-device claim sealed to a key made here
// for this one request. The claim is opened only on this device and the link
// is kept only in memory while it is shown; nothing is logged or saved.
import { consoleHandoff, enrollmentHash, parseUniqueJson } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { adminIntentDigest, createSealKey, openSealed, publicDeploySealContext, sealFor } from '../../../../packages/signed-intent/src/admin-intent.js';
import { verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { REDEPLOY_TIMEOUT_MS } from './client.js';
import { parsePairingCode } from './pairing-code.js';
import { ApprovalProblem } from './signing.js';
import { SETUP_ACTION } from './setup-link.js';
import { canonicalJson, utf8 } from './wire.js';

const HASH = /^[0-9a-f]{64}$/u;
const SLUG = /^[a-z][a-z0-9-]{0,31}$/u;
const NAME = /^[^\p{Cc}\p{Cf}]{1,80}$/u;
const refuse = (reason) => { throw new ApprovalProblem(reason); };

/** A ring's genesis fingerprint, short enough to read aloud: the first 16 hex digits in four groups. */
export function shortFingerprint(value) {
  return typeof value === 'string' && HASH.test(value) ? value.slice(0, 16).match(/.{4}/gu).join(' ') : null;
}

/** The owner setup link, in the app form and the browser-workspace form (as Manage Cyberbaser makes it). */
export function ownerInvitationLinks({ code, publisher, claim, name }) {
  if (!parsePairingCode(code) || !HASH.test(publisher ?? '') || !HASH.test(claim ?? '') || typeof name !== 'string' || !NAME.test(name)) {
    refuse('invitation-unavailable');
  }
  const query = new URLSearchParams({ p: code, g: publisher, k: claim, n: name }).toString();
  return Object.freeze({ app: `obsidian://${SETUP_ACTION}?${query}`, browser: `#${SETUP_ACTION}=${query}` });
}

function site(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.slug !== 'string' || !SLUG.test(entry.slug)
    || typeof entry.label !== 'string' || !NAME.test(entry.label) || typeof entry.first !== 'boolean') return null;
  return Object.freeze({ slug: entry.slug, label: entry.label, first: entry.first, state: String(entry.state ?? ''),
    mode: String(entry.mode ?? ''), repository: typeof entry.repository === 'string' ? entry.repository : null,
    ownerFingerprint: shortFingerprint(entry.ownerFingerprint),
    ...(publicWebsite(entry.publicWebsite) === null ? {} : { publicWebsite: publicWebsite(entry.publicWebsite) }) });
}

// The public website's plain status, as the site's gatekeeper reports it.
const VERSION = /^[0-9a-f-]{8,64}$/u;
function publicWebsite(value) {
  if (value === null || typeof value !== 'object' || typeof value.provider !== 'string') return null;
  const text = (item) => (typeof item === 'string' && item.length <= 200 ? item : null);
  const version = (item) => (typeof item === 'string' && VERSION.test(item) ? item : null);
  const target = value.target !== null && typeof value.target === 'object' && !Array.isArray(value.target)
    && Object.values(value.target).every((item) => typeof item === 'string' && item.length <= 128) ? { ...value.target } : null;
  return Object.freeze({ provider: value.provider, label: text(value.label) ?? value.provider,
    connection: ['connected', 'needs-new-token', 'not-connected'].includes(value.connection) ? value.connection : 'not-connected',
    target, publicBaseUrl: text(value.publicBaseUrl), liveCommit: text(value.live?.commit), restored: value.live?.restored === true,
    liveVersionId: version(value.live?.versionId), previousVersionId: version(value.previous?.versionId),
    head: typeof value.head === 'string' && /^[0-9a-f]{40}$/u.test(value.head) ? value.head : null,
    withdrawnCommit: typeof value.withdrawnCommit === 'string' ? value.withdrawnCommit : null,
    generation: Number.isSafeInteger(value.generation) && value.generation >= 0 ? value.generation : null,
    queueFault: Array.isArray(value.queueFaults) && value.queueFaults.length > 0,
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((item) => typeof item === 'string' && /^[a-z-]{1,40}$/u.test(item)) : [],
    hasPrevious: version(value.previous?.versionId) !== null, lastProblem: value.lastAttempt?.state === 'public-deploy-failed'
      ? text(value.lastAttempt.code) : null });
}

/** In-memory gatekeeper pins; the plugin passes a device-local store. */
export function memoryPins() {
  const pins = new Map();
  return { get: async (site) => pins.get(site) ?? null, set: async (site, key) => { pins.set(site, key); } };
}

/**
 * request(command, input): one signed request to the paired node.
 * ring: { adminReady(), signAdmin(intent, tap) } from the owner-ring client.
 */
// pins: { get(site), set(site, key) }, this device's record of each added
// site's gatekeeper key, set the first time a certified key is used.
export function createServerAdmin({ request, ring, pins = memoryPins(), now = Date.now }) {
  async function ready(options) {
    const identity = await ring?.adminReady?.(options);
    if (!identity?.joined || identity.pendingClaim || identity.pendingEnrollment || !HASH.test(identity.publisher ?? '')) refuse('admin-not-ring');
    return identity;
  }
  const handoffs = new WeakMap();
  async function browserAdmin() {
    const identity = await ready({ browser: true });
    if (!identity.browser || identity.browser.publisher !== identity.publisher) refuse('admin-wrong-server');
    const reply = await request('readServerAdmin', { sites: true });
    if (!Array.isArray(reply?.sites) || !reply.sites.some(entry => entry?.first === true && entry.slug === 'site-1')) refuse('admin-wrong-server');
    return identity;
  }
  async function signed(kind, subject, tap) {
    const identity = await ready();
    const challenge = await request('readAdminChallenge', { admin: true });
    // The node's site 1 must be the site this device's ring was made for.
    if (challenge?.admin !== identity.publisher || typeof challenge.nonce !== 'string'
      || !Number.isSafeInteger(challenge.issuedAt) || !Number.isSafeInteger(challenge.expiresAt)) refuse('admin-wrong-server');
    // The node's own times, so a device clock that is off does not matter.
    const intent = { v: 1, kind, admin: challenge.admin, keyId: identity.keyId, nonce: challenge.nonce,
      issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, subject };
    const signature = await ring.signAdmin(intent, tap);
    const reply = kind === 'public-deploy-redeploy'
      ? await request('submitAdminRequest', { intent, signature }, { timeoutMs: REDEPLOY_TIMEOUT_MS })
      : await request('submitAdminRequest', { intent, signature });
    return { intent, reply };
  }

  return Object.freeze({
    /** The server's sites, or null when this node is not a server's first site. */
    async sites() {
      await ready();
      const reply = await request('readServerAdmin', { sites: true });
      if (!Array.isArray(reply?.sites) || reply.sites.length > 64) refuse('admin-unavailable');
      return reply.sites.map(site).filter((entry) => entry !== null);
    },
    async browserOrigin() { return (await browserAdmin()).browser.origin; },
    async prepareBrowserSignIn(text) {
      if (typeof text !== 'string' || text.length > 8192) refuse('admin-invalid');
      const { browser, head, keyId } = await browserAdmin();
      const input = parseUniqueJson(text);
      const cert = consoleHandoff(input, keyId, now());
      if (cert.publisher !== browser.publisher || cert.installationId !== browser.installationId || cert.origin !== browser.origin
        || canonicalJson(cert.head) !== canonicalJson(head)) refuse('admin-wrong-server');
      const comparison = shortFingerprint(await enrollmentHash(utf8(canonicalJson(input))));
      const ticket = Object.freeze({ action: input.action, comparison, expiresAt: input.expiresAt, certificate: cert });
      handoffs.set(ticket, input);
      return ticket;
    },
    async confirmBrowserSignIn(ticket, tap) {
      const input = handoffs.get(ticket);
      if (!input || !handoffs.delete(ticket) || now() >= input.expiresAt) refuse('approval-expired');
      const current = await browserAdmin();
      if (current.keyId !== ticket.certificate.keyId) refuse('admin-wrong-server');
      return ring.signBrowser(input, tap);
    },
    async addSite({ label, repository, owner = null }, tap) {
      const clean = (value) => (typeof value === 'string' ? value.trim() : '');
      const subject = { label: clean(label), repository: clean(repository), owner: clean(owner) || null };
      if (!subject.label || !subject.repository) refuse('invalid-site-name');
      return (await signed('site-add', subject, tap)).reply;
    },
    pause: async (slug, tap) => (await signed('site-pause', { site: slug }, tap)).reply,
    resume: async (slug, tap) => (await signed('site-resume', { site: slug }, tap)).reply,
    revokeInvitation: async (slug, tap) => (await signed('owner-invite-revoke', { site: slug }, tap)).reply,
    /**
     * Connect a site's public website (design/public-deployment.mdx). The
     * token is sealed on this device to the site gatekeeper's one-use key,
     * after checking that key is signed by the gatekeeper; the node relays
     * bytes it cannot open. The token is never stored or logged here.
     */
    async connectPublicWebsite(slug, { provider, target, publicBaseUrl, token }, tap) {
      // Who may receive the token is decided here, not by the node: site 1's
      // gatekeeper (the key this device's ring was made for) must certify the
      // added site's gatekeeper key, and that key must sign the sealing key.
      const identity = await ready();
      const reply = await request('readPublicSealKey', { site: slug });
      const certificate = reply?.certificate?.body;
      const body = reply?.statement?.body;
      if (certificate?.v !== 1 || certificate.kind !== 'site-gatekeeper' || certificate.admin !== identity.publisher || certificate.site !== slug
        || !HASH.test(certificate.publisher ?? '') || !await verifyPublisherStatement(certificate, reply.certificate.signature, identity.publisher)) {
        refuse('public-website-unverified');
      }
      if (body?.kind !== 'public-deploy-seal-key' || body.site !== slug || body.provider !== provider || typeof body.sealTo !== 'string'
        || body.publisher !== certificate.publisher || !Number.isSafeInteger(body.expiresAt)
        || !await verifyPublisherStatement(body, reply.statement.signature, certificate.publisher)) {
        refuse('public-website-unverified');
      }
      // A site's gatekeeper key never changes silently: a different key than
      // the one this device used before is refused before anything is sealed.
      const pinned = await pins.get(slug);
      if (pinned !== null && pinned !== certificate.publisher) refuse('public-website-key-changed');
      const clean = typeof token === 'string' ? token.trim() : '';
      if (!clean) refuse('public-deploy-token-invalid');
      const chosen = { site: slug, provider, target, publicBaseUrl, sealTo: body.sealTo };
      const sealed = await sealFor(body.sealTo, new TextEncoder().encode(clean), publicDeploySealContext(chosen));
      if (pinned === null) await pins.set(slug, certificate.publisher);
      return (await signed('public-deploy-connect', { ...chosen, sealed }, tap)).reply;
    },
    disconnectPublicWebsite: async (slug, tap) => (await signed('public-deploy-disconnect', { site: slug }, tap)).reply,
    /** Publish the current version now (first upload, or after a restore): signed over the target and commit. */
    /**
     * Step 1 of Publish current version, before any tap: fetch the site
     * gatekeeper's one-use challenge (site, target, head commit and subject,
     * restore generation), and verify it against site 1's certificate and this
     * device's pin. Returns what the confirmation shows; nothing is signed.
     */
    async prepareRedeploy(slug) {
      const identity = await ready();
      const reply = await request('readPublicRedeployChallenge', { site: slug });
      const certificate = reply?.certificate?.body;
      if (certificate?.v !== 1 || certificate.kind !== 'site-gatekeeper' || certificate.admin !== identity.publisher || certificate.site !== slug
        || !HASH.test(certificate.publisher ?? '') || !await verifyPublisherStatement(certificate, reply.certificate.signature, identity.publisher)) {
        refuse('public-website-unverified');
      }
      const pinned = await pins.get(slug);
      if (pinned !== null && pinned !== certificate.publisher) refuse('public-website-key-changed');
      const body = reply?.challenge?.body;
      if (body?.v !== 1 || body.kind !== 'public-redeploy-challenge' || body.site !== slug || body.publisher !== certificate.publisher
        || typeof body.nonce !== 'string' || !/^[0-9a-f]{40}$/u.test(body.commit ?? '') || !Number.isSafeInteger(body.generation)
        || body.target === null || typeof body.target !== 'object' || !Number.isSafeInteger(body.expiresAt)
        || !(body.subject === null || body.subject === undefined || typeof body.subject === 'string')
        || !await verifyPublisherStatement(body, reply.challenge.signature, certificate.publisher)) {
        refuse('public-website-unverified');
      }
      if (pinned === null) await pins.set(slug, certificate.publisher);
      return Object.freeze({
        challenge: Object.freeze({ ...body }),
        display: Object.freeze({ site: slug, worker: typeof body.target.script === 'string' ? body.target.script : null,
          address: typeof body.publicBaseUrl === 'string' ? body.publicBaseUrl : null, commit: body.commit.slice(0, 12),
          subject: typeof body.subject === 'string' ? body.subject.slice(0, 200) : null, expiresAt: body.expiresAt }),
      });
    },
    /**
     * Step 2, on the administrator's tap: sign exactly the prepared challenge.
     * options: { expectArtifactDigest } to activate only that exact site, or
     * { dryRun: true } to build and report without uploading. An expired
     * challenge is refused here; prepare again.
     */
    async confirmRedeploy(prepared, { expectArtifactDigest = null, dryRun = false } = {}, tap, now = Date.now()) {
      const body = prepared?.challenge;
      if (!body || typeof body.nonce !== 'string') refuse('public-website-unverified');
      if (now >= body.expiresAt) refuse('public-redeploy-expired');
      if (expectArtifactDigest !== null && !/^sha256:[0-9a-f]{64}$/u.test(expectArtifactDigest)) refuse('public-deploy-digest-invalid');
      const subject = { site: body.site, target: body.target, commit: body.commit, generation: body.generation, challenge: body.nonce,
        ...(expectArtifactDigest !== null ? { expectArtifactDigest } : {}), ...(dryRun === true ? { dryRun: true } : {}) };
      return (await signed('public-deploy-redeploy', subject, tap)).reply;
    },
    /** Both steps at once (no confirmation in between); for callers that show none. */
    async publishCurrentVersion(slug, tap, options = {}) {
      return this.confirmRedeploy(await this.prepareRedeploy(slug), options, tap);
    },
    /** Restore exactly the version shown: the request names the target, the live version and the one to restore. */
    async restorePublicWebsite(slug, { target, liveVersionId, previousVersionId }, tap) {
      if (target === null || !VERSION.test(liveVersionId ?? '') || !VERSION.test(previousVersionId ?? '')) refuse('public-deploy-no-previous');
      return (await signed('public-deploy-rollback', { site: slug, target, expectedActive: liveVersionId, restore: previousVersionId }, tap)).reply;
    },
    /** { links: { app, browser }, siteName, expiresAt }. Show once; never store or log it. */
    async inviteOwner(slug, tap) {
      const { privateKey, sealTo } = await createSealKey();
      const { intent, reply } = await signed('owner-invite', { site: slug, sealTo }, tap);
      if (reply?.site !== slug || typeof reply.label !== 'string' || !Number.isSafeInteger(reply.expiresAt)) refuse('invitation-unavailable');
      let claim;
      try { claim = new TextDecoder('utf-8', { fatal: true }).decode(await openSealed(privateKey, reply.sealed, await adminIntentDigest(intent))); }
      catch { refuse('invitation-unavailable'); }
      const links = ownerInvitationLinks({ code: reply.code, publisher: reply.publisher, claim, name: reply.label });
      return Object.freeze({ links, siteName: reply.label, expiresAt: reply.expiresAt });
    },
  });
}
