// The server admin console behind the Obsidian plugin's "Manage server".
//
// Runs only in site 1's node (the server administrator's own site). Each
// change is a ring-signed admin intent, admitted through console access
// (console-access.js) and then carried out by the same site functions the
// Sites page calls. Reads (the site list) need an owner device of site 1 that
// may publish; changes also need a fresh signature by a device in site 1's
// key ring, on a one-use challenge from this node.
//
// Nothing here publishes or approves. Inviting an owner returns the site's
// single-use pairing code and that site's first-device claim sealed to the
// requesting device by the site's own gatekeeper: this node never sees the
// claim, and nothing about an invitation is logged.
import { randomBytes } from 'node:crypto';
import { ADMIN_LIMITS } from '../../../../packages/signed-intent/src/admin-intent.js';
import { createNonceBook } from '../../../../packages/signed-intent/src/admit.js';
import { verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { b64url, verifyPublisherStatement } from '../../../../packages/signed-intent/src/webcrypto.js';
import { fail } from '../errors.js';
import { createConsoleAccess, ringIntentAccess } from './console-access.js';

const HASH = /^[0-9a-f]{64}$/u;
const MAX_ENTRIES = 1024;
// Site errors the plugin may name; anything else is one generic refusal.
export const ADMIN_SITE_CODES = Object.freeze(['site-exists', 'repository-in-use', 'invalid-repository', 'invalid-site-name',
  'site-limit', 'site-has-owner', 'site-not-running', 'site-not-found', 'invitation-unavailable',
  // Public website (design/public-deployment.mdx): safe, path-free reasons worth naming.
  'public-website-unavailable', 'public-deploy-unauthorized', 'public-deploy-target-missing', 'public-deploy-token-invalid',
  'public-deploy-target-invalid', 'public-deploy-address-mismatch', 'public-deploy-no-previous', 'public-deploy-version-mismatch',
  'public-deploy-withdrawn', 'public-deploy-state-ambiguous', 'public-deploy-superseded', 'deploy-refused',
  'renderer-pin-missing', 'renderer-digest-mismatch', 'renderer-build-failed', 'publication-evidence-missing',
  'deploy-busy', 'public-deploy-busy', 'public-deploy-live-mismatch',
  'leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin', 'leak-owner-marker',
  'leak-provenance-file', 'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address',
  'leak-private-name', 'leak-unsafe-path', 'leak-file-metadata', 'leak-unsafe-markup', 'leak-invalid-public-edit-link']);
const PUBLIC_STATUS_KEYS = ['provider', 'label', 'connection', 'target', 'publicBaseUrl', 'live', 'previous', 'activationUnconfirmed', 'withdrawnCommit', 'generation', 'queueFaults', 'warnings',
  'head', 'lastAttempt'];

const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

/**
 * Site 1's ring, read through its gatekeeper's signed view and folded here.
 * gatekeeper: { status(), ringView({ challenge, nonce }), ringPage({ head, offset }) }.
 */
export function gatekeeperRing({ gatekeeper, now = Date.now, random = randomBytes }) {
  const unavailable = () => fail('admin-unavailable', 'site 1 has no usable key ring');
  return async () => {
    let status;
    try { status = await gatekeeper.status(); } catch { unavailable(); }
    const admin = status?.publisher;
    if (typeof admin !== 'string' || !HASH.test(admin) || status.identity !== 'ring' || status.ringState !== 'pinned') unavailable();
    const challenge = b64url(new Uint8Array(random(32)));
    let view;
    try { view = await gatekeeper.ringView({ challenge, nonce: null }); } catch { unavailable(); }
    const head = view?.body?.head;
    if (view?.body?.v !== 1 || view.body.kind !== 'owner-ring-view' || view.body.publisher !== admin || view.body.challenge !== challenge
      || !HASH.test(head?.ringId ?? '') || !HASH.test(head?.hash ?? '') || !Number.isSafeInteger(head?.seq) || head.seq < 0
      || head.seq >= MAX_ENTRIES || !await verifyPublisherStatement(view.body, view.signature, admin)) unavailable();
    const entries = [];
    while (entries.length <= head.seq) {
      let page;
      try { page = await gatekeeper.ringPage({ head: head.hash, offset: entries.length }); } catch { unavailable(); }
      if (!Array.isArray(page?.entries) || page.entries.length === 0 || entries.length + page.entries.length > head.seq + 1) unavailable();
      entries.push(...page.entries);
    }
    const folded = await verifyRing(entries, { anchor: { ringId: head.ringId, seq: head.seq, hash: head.hash }, now: now() });
    if (!folded.ok) unavailable();
    // The signed view comes from the gatekeeper's current(), which refuses a
    // pending recovery it has no trusted observation of, as publishing does.
    return { admin, state: folded.state, recoveryObserved: true };
  };
}

// ownerFingerprint: the genesis fingerprint of the ring the site's owner
// pinned, so the administrator can compare it with the owner (trust on first
// use: until then, whoever opens the invitation link becomes the owner).
function siteView(site, ownerFingerprint = null) {
  return { slug: site.slug, label: site.label, first: site.layout === 'legacy', state: site.state,
    repository: site.repository ?? null, mode: site.mode, owners: [...site.owners], ownerFingerprint,
    ...(site.mode === 'failed' ? { problem: site.problem, reason: site.reason } : {}) };
}

/**
 * siteAdmin: () => the running site host (sites/host.js) or null.
 * readRing: as gatekeeperRing returns. access: optional console access with
 * extra providers; the ring-intent provider is always present.
 */
// certifySite(slug): site 1's gatekeeper's signed statement naming that added
// site's gatekeeper key (owner-control site-certificate). The device trusts
// site 1's gatekeeper already; this node only relays the statement.
export function createAdminConsole({ siteAdmin, readRing, now = Date.now, random = randomBytes, providers = [], certifySite = null }) {
  if (typeof siteAdmin !== 'function' || typeof readRing !== 'function') throw new TypeError('admin console needs its site host and ring');
  const nonces = createNonceBook({ random, ttlMs: ADMIN_LIMITS.maxLifetimeMs, max: 16 });
  const access = createConsoleAccess({ providers: [ringIntentAccess({ readRing, nonces, now }), ...providers] });
  const host = () => siteAdmin() ?? fail('admin-unavailable', 'this node manages no sites');
  const refused = () => fail('admin-refused', 'that admin request was refused');
  const rethrow = (error) => {
    if (ADMIN_SITE_CODES.includes(error?.code)) fail(error.code, 'the site refused that');
    refused();
  };

  async function site(slug) {
    const found = (await host().list()).find((entry) => entry.slug === slug);
    if (!found) fail('site-not-found', 'no such site');
    // Site 1 is the administrator's own site: it is never paused, invited or
    // changed from here.
    if (found.layout === 'legacy') refused();
    return found;
  }

  // One request to an added site's own gatekeeper about its public website.
  // The node only relays: the gatekeeper checks the signed request itself.
  async function publicWebsite(slug, op, record = undefined) {
    await site(slug);
    const running = host();
    if (typeof running.publicDeploy !== 'function') fail('public-website-unavailable', 'this server has no public websites');
    try { return await running.publicDeploy(slug, op, record === undefined ? {} : { record }); }
    catch (error) {
      if (ADMIN_SITE_CODES.includes(error?.code)) fail(error.code, 'the site refused that');
      fail('public-website-unavailable', 'the public website did not answer');
    }
  }
  const plainStatus = (status) => (status && typeof status === 'object'
    ? Object.fromEntries(PUBLIC_STATUS_KEYS.filter((key) => Object.hasOwn(status, key)).map((key) => [key, status[key]])) : null);

  const actions = Object.freeze({
    // The credential arrives sealed to the site gatekeeper's key; this node cannot open it.
    async 'public-deploy-connect'({ site: slug }, admitted) {
      return { site: slug, publicWebsite: plainStatus(await publicWebsite(slug, 'connect', admitted.record)) };
    },
    async 'public-deploy-disconnect'({ site: slug }, admitted) {
      await publicWebsite(slug, 'disconnect', admitted.record);
      return { site: slug, publicWebsite: null };
    },
    async 'public-deploy-rollback'({ site: slug }, admitted) {
      return { site: slug, publicWebsite: plainStatus(await publicWebsite(slug, 'rollback', admitted.record)) };
    },
    async 'public-deploy-redeploy'({ site: slug }, admitted) {
      const deployed = await publicWebsite(slug, 'redeploy', admitted.record);
      // The staged digest and file list come back for a check, or when the
      // built site was not the expected one (the live version is untouched).
      const keep = ['state', 'commit', 'versionId', 'artifactDigest', 'expected', 'fileCount', 'files', 'filesTruncated', 'stagedVersionId', 'liveVersionId'];
      return { site: slug, ...Object.fromEntries(keep.filter((key) => deployed && Object.hasOwn(deployed, key)).map((key) => [key, deployed[key]])) };
    },
    async 'site-add'({ label, repository, owner }) {
      const added = await host().addSite({ label, repository, owner }).catch(rethrow);
      return { site: added.slug };
    },
    async 'site-pause'({ site: slug }) {
      await site(slug);
      await host().setPaused(slug, true).catch(rethrow);
      return { site: slug, state: 'paused' };
    },
    async 'site-resume'({ site: slug }) {
      await site(slug);
      const resumed = await host().setPaused(slug, false).catch(rethrow);
      return { site: slug, state: resumed.state };
    },
    async 'owner-invite'({ site: slug }, admitted) {
      const target = await site(slug);
      // The claim first, as on the desktop: a site whose gatekeeper already
      // trusts an owner refuses it, and no pairing code is ever made.
      const opened = await host().openOwnerClaim(slug, admitted.record).catch(rethrow);
      if (!exact(opened, ['publisher', 'sealed', 'expiresAt']) || !HASH.test(opened.publisher ?? '')
        || !exact(opened.sealed, ['epk', 'iv', 'data']) || !Number.isSafeInteger(opened.expiresAt)) fail('invitation-unavailable', 'no claim');
      // A failed invitation never leaves the claim open: the node closes
      // exactly the claim it asked for, with the gatekeeper's one-use token.
      const invitation = await host().inviteOwner(slug).catch(async (error) => {
        await host().closeOwnerClaim(slug).catch(() => {});
        return rethrow(error);
      });
      return { site: slug, label: target.label, code: invitation.code, expiresAt: Math.min(invitation.expiresAt, opened.expiresAt),
        publisher: opened.publisher, sealed: opened.sealed };
    },
    async 'owner-invite-revoke'({ site: slug }, admitted) {
      await site(slug);
      // Cancel closes both halves: the node's pairing code and, by the same
      // signed request, the gatekeeper's first-device claim.
      const revoked = host().revokeInvitation(slug) === true;
      const closed = await host().closeOwnerClaim(slug, admitted.record).catch(rethrow);
      return { site: slug, revoked, claimClosed: closed === true };
    },
  });

  return Object.freeze({
    providers: access.providers,
    async list() {
      const running = host();
      const sites = await running.list();
      return { sites: await Promise.all(sites.map(async (entry) => {
        const view = siteView(entry, entry.layout === 'legacy' ? null
          : await running.ownerRingFingerprint?.(entry.slug).catch(() => null) ?? null);
        if (entry.layout === 'legacy' || typeof running.publicDeploy !== 'function') return view;
        const status = await running.publicDeploy(entry.slug, 'status', {}).catch(() => null);
        return status === null ? view : { ...view, publicWebsite: plainStatus(status) };
      })) };
    },
    /**
     * An added site's gatekeeper's signed, one-use redeploy challenge (site,
     * target, head, restore generation), with site 1's certificate for that
     * gatekeeper's key. This node only relays both; the device verifies them.
     */
    async publicRedeployChallenge(slug) {
      host();
      if (typeof certifySite !== 'function') fail('public-website-unavailable', 'site 1 cannot vouch for this site');
      const challenge = await publicWebsite(slug, 'redeploy-challenge');
      if (!exact(challenge, ['body', 'signature']) || challenge.body?.kind !== 'public-redeploy-challenge' || challenge.body.site !== slug) {
        fail('public-website-unavailable', 'no redeploy challenge');
      }
      let certificate;
      try { certificate = await certifySite(slug); } catch { fail('public-website-unavailable', 'site 1 did not vouch for this site'); }
      if (!exact(certificate, ['body', 'signature'])) fail('public-website-unavailable', 'site 1 did not vouch for this site');
      return { challenge, certificate };
    },
    /**
     * The one-use key an added site's gatekeeper offers for sealing a deploy
     * token, as its signed statement. The device checks the signature and
     * seals to it; only that gatekeeper can open the result.
     */
    async publicSealKey(slug) {
      host();
      if (typeof certifySite !== 'function') fail('public-website-unavailable', 'site 1 cannot vouch for this site');
      const statement = await publicWebsite(slug, 'seal-key');
      if (!exact(statement, ['body', 'signature']) || statement.body?.kind !== 'public-deploy-seal-key' || statement.body.site !== slug) {
        fail('public-website-unavailable', 'no sealing key');
      }
      let certificate;
      try { certificate = await certifySite(slug); } catch { fail('public-website-unavailable', 'site 1 did not vouch for this site'); }
      if (!exact(certificate, ['body', 'signature'])) fail('public-website-unavailable', 'site 1 did not vouch for this site');
      return { statement, certificate };
    },
    async challenge() {
      host();
      const { admin } = await readRing();
      const issued = nonces.issue(now());
      if (issued === null) fail('admin-refused', 'too many admin requests are waiting');
      return { admin, ...issued };
    },
    async act(proof) {
      host();
      const admitted = await access.admit(proof);
      if (!admitted.ok) refused();
      return actions[admitted.kind](admitted.subject, admitted);
    },
  });
}
