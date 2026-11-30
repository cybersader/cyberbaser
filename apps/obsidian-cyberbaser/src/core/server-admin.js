// Manage server: the server administrator's console, from this plugin, in
// desktop Obsidian or a browser workspace. Talks only to site 1's node over
// the paired Iroh connection. Every change is an admin intent signed by this
// device's ring key on a real tap, on a one-use challenge from the node.
//
// Invite owner: the node returns that site's one-use pairing code, and the
// site's gatekeeper returns its first-device claim sealed to a key made here
// for this one request. The claim is opened only on this device and the link
// is kept only in memory while it is shown; nothing is logged or saved.
import { adminIntentDigest, createSealKey, openSealed } from '../../../../packages/signed-intent/src/admin-intent.js';
import { parsePairingCode } from './pairing-code.js';
import { ApprovalProblem } from './signing.js';
import { SETUP_ACTION } from './setup-link.js';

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
    ownerFingerprint: shortFingerprint(entry.ownerFingerprint) });
}

/**
 * request(command, input): one signed request to the paired node.
 * ring: { identity(), signAdmin(intent, tap) } from the owner-ring client.
 */
export function createServerAdmin({ request, ring }) {
  async function signed(kind, subject, tap) {
    const identity = await ring.identity();
    if (!identity?.joined || identity.pendingClaim) refuse('admin-not-ring');
    const challenge = await request('readAdminChallenge', { admin: true });
    // The node's site 1 must be the site this device's ring was made for.
    if (challenge?.admin !== identity.publisher || typeof challenge.nonce !== 'string'
      || !Number.isSafeInteger(challenge.issuedAt) || !Number.isSafeInteger(challenge.expiresAt)) refuse('admin-wrong-server');
    // The node's own times, so a device clock that is off does not matter.
    const intent = { v: 1, kind, admin: challenge.admin, keyId: identity.keyId, nonce: challenge.nonce,
      issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt, subject };
    const signature = await ring.signAdmin(intent, tap);
    return { intent, reply: await request('submitAdminRequest', { intent, signature }) };
  }

  return Object.freeze({
    /** The server's sites, or null when this node is not a server's first site. */
    async sites() {
      const reply = await request('readServerAdmin', { sites: true });
      if (!Array.isArray(reply?.sites) || reply.sites.length > 64) refuse('admin-unavailable');
      return reply.sites.map(site).filter((entry) => entry !== null);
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
