import { capturePayload, NodeError } from './client.js';
import {
  approvalFor, ApprovalProblem, confirmMatches, createSigningKey, enrolIntent, enrollConfirm, intentDigest, keyFingerprint,
  parseEnrolCode, prepareApproval,
} from './signing.js';
import { statusFor, textDigests } from './status.js';
import { draftPublishPlan, newPageProblem, notePublicStatus, withDraftOff, withFirstPublishDates } from './new-page.js';
import { fromBase64, hex, sha256, toBase64 } from './wire.js';
import { createOwnerRingClient } from './owner-ring.js';
import { createServerAdmin } from './server-admin.js';
import { createSiteEditOwner } from './site-edit-owner.js';
import { createTapGate, LocalUnlockProblem, TapRequired } from './tap.js';

export const STAGE_CHUNK_BYTES = 256 * 1024;

// Everything the plugin does, without Obsidian: pair, unpair, status, send.
// The Obsidian glue (main.js) only shows what this returns.

const MESSAGES = Object.freeze({
  'capture-base-unavailable': 'Your vault has no committed copy of this note yet.',
  'capture-path-refused': 'This note is outside what your vault publishes.',
  'capture-too-large': 'This note is too large for your vault settings.',
  'delivery-not-round-trippable': "This note's text can't be matched to the vault exactly.",
  'publication-candidate-mismatch': "This note's text can't be matched to the vault exactly.",
  'workspace-diff-too-complex': 'The change is too spread out to send as one edit. Send smaller changes.',
  'proposal-budget-exhausted': 'Too many sends in the last minute. Try again shortly.',
  'publication-expected-source-mismatch': "Your node hasn't received this version yet. Wait for sync, then try again.",
  'workspace-unbound': "Your node hasn't linked this note to the vault yet.",
  'delivery-moved-since-baseline': 'The vault copy changed since your node last checked it.',
  'workspace-diverged': 'The vault copy changed since your node last checked it.',
  'publication-read-only': 'Your node cannot publish right now.',
  'publication-disabled': 'Publishing is turned off on your node.',
  'retired-material': 'This text contains material your vault has retired.',
  'workspace-text-repeated': 'This note repeats the vault text; check for a sync conflict.',
  'workspace-properties-invalid': "This note's properties block is broken.",
  'note-needs-linking': "Your node hasn't linked this note to your vault yet. On your node, open Devices and link it under Notes to link, then send again.",
  'recovery-in-progress': 'Your node is finishing an earlier publish. Try again in a moment.',
  'recovery-failed': 'Your node could not finish an earlier publish. Restart Cyberbaser on your node.',
  'signing-unavailable': "Your node can't reach the publisher's approvals yet. Nothing was signed.",
  'enroll-refused': 'The publisher did not accept this device. The code may be used or expired; ask for a new one.',
  'enroll-not-confirmed': 'The answer did not come from your publisher. This device was not set up to approve.',
  'enroll-publisher-mismatch': 'The answer did not come from your publisher. This device was not set up to approve.',
  'not-paired': 'Pair this device with your node first.',
  'not-enrolled': 'This device is not set up to approve publishing yet.',
  'ring-not-configured': 'Set up this device in Owner key ring first.',
  'ring-already-configured': 'This device already has a key for a ring. Open Owner key ring to continue.',
  'ring-pin-invalid': 'Enter the full gatekeeper identity and, when joining, the full key ring fingerprint.',
  'ring-unverified': "This device couldn't verify the current key ring. Nothing was signed.",
  'ring-unavailable': 'The key ring is not reachable. Nothing was signed.',
  'ring-approval-stale': 'The key ring changed or this approval expired. Open a new approval.',
  'ring-site-not-covered': 'Your key ring does not let this device publish to this site.',
  'ring-device-inactive': 'This device is not in the current key ring.',
  'ring-unlock-unavailable': 'Local unlock is not available on this device. Nothing was signed.',
  'ring-unlock-not-confirmed': 'Local unlock was not confirmed. Nothing was signed.',
  'ring-key-storage-invalid': 'This device’s key could not be opened. Use another ring device or your recovery kit.',
  'ring-pin-invalid': 'Use at least 8 digits or a passphrase of at least 12 characters.',
  'ring-unlock-method-unavailable': 'That unlock method is not available on this device. Nothing changed.',
  'ring-proven-unlock-required': 'Your key ring requires proven unlock. This app cannot provide it yet. Nothing was signed.',
  'ring-review-again': 'Your key ring changed. Open this approval again before signing.',
  'ring-code-invalid': 'Enter the complete code shown on the device you want to add.',
  'ring-words-mismatch': 'The four words did not match. No device was added.',
  'ring-code-wrong-ring': 'That code is for a different site or key ring.',
  'ring-device-already-added': 'That device is already in your key ring.',
  'ring-last-device': 'You cannot remove the last device from your key ring.',
  'ring-join-unavailable': 'The device invitation is no longer available. Open Add a phone again.',
  'ring-join-unverified': 'This device request did not match your QR code. Nothing was added.',
  'ring-claim-unconfirmed': "Couldn't confirm publishing setup with your server. Nothing can publish yet.",
  'ring-update-refused': 'The gatekeeper refused this key ring change. Refresh to see the current devices.',
  'ring-update-unconfirmed': 'This device could not confirm the key ring change. Refresh before trying again.',
  'admin-unavailable': "This node doesn't manage a server.",
  'admin-refused': 'Your server refused that. Nothing changed.',
  'admin-not-ring': 'Set up this device in Owner key ring first.',
  'admin-wrong-server': 'This device manages a different server. Nothing changed.',
  'admin-invalid': 'That request could not be signed. Nothing changed.',
  'site-exists': 'A site with that name already exists.',
  'repository-in-use': 'That repository already belongs to a site here.',
  'invalid-repository': 'Enter the repository as owner/name.',
  'invalid-site-name': 'Use letters, numbers and spaces for the name.',
  'site-limit': 'This server already has as many sites as it can run.',
  'site-has-owner': 'That site already has an owner. Ask them to add devices from their own app.',
  'site-not-running': 'That site is not running. Resume it, then try again.',
  'site-not-found': 'That site is no longer on this server.',
  'invitation-unavailable': "Couldn't make the invitation. Check that the site is running, then try again.",
  // Public website (Manage server).
  'public-website-unavailable': "Couldn't reach that site's public website settings. Check that the site is running, then try again.",
  'public-deploy-unauthorized': 'Cloudflare refused that token. Create a token with Workers Scripts: Edit for this account, then connect again.',
  'public-deploy-target-missing': "That Worker doesn't exist in this Cloudflare account. Check the Worker name.",
  'public-deploy-token-invalid': "That doesn't look like a Cloudflare API token.",
  'public-deploy-target-invalid': 'Check the account ID (32 letters and digits) and the Worker name.',
  'public-deploy-address-mismatch': "The public address must be the site's own address, starting with https:// and ending with /.",
  'public-deploy-no-previous': 'There is no earlier public version to restore.',
  'public-deploy-version-mismatch': 'The public website changed since this was shown. Open Public website again.',
  'public-deploy-withdrawn': 'That version was withdrawn by a restore. Publish a newer change, or use Publish current version.',
  'public-deploy-state-ambiguous': 'The public website is in a state this server did not record. Check it in Cloudflare before trying again.',
  'deploy-refused': 'The site refused that request. Look at the version again, then publish.',
  'public-redeploy-expired': 'That confirmation expired. Look at the version again, then publish.',
  'public-deploy-digest-invalid': 'An expected digest is "sha256:" followed by 64 letters and digits.',
  'public-deploy-superseded': 'A newer change arrived since this was shown. Look at the version again.',
  'renderer-pin-missing': 'No renderer is pinned on this server for the public site. Pin the site renderer on the server, then try again.',
  'renderer-digest-mismatch': 'The installed renderer on this server no longer matches its pinned digest. Reinstall or re-pin the renderer on the server, then try again.',
  'renderer-build-failed': 'The public site build failed on the server. Check the site notes and server logs, then try again.',
  'publication-evidence-missing': 'The publisher does not have a branch version ready to build yet. Wait for the site to sync its repository or resume it, then try again.',
  'deploy-busy': 'The publisher is already busy with another public website request. Wait a moment, then try again.',
  'public-deploy-busy': 'The publisher is already running a public website update. Wait for it to finish, then try again.',
  'public-deploy-live-mismatch': 'The upload finished, but the live website did not match the built version yet. Open Public website again in a moment to check what is live.',
  'leak-private-address': 'The built site contained a private network address, so nothing was uploaded. Remove that address from the site notes or settings, then try again.',
  'leak-localhost': 'The built site contained a localhost address, so nothing was uploaded. Remove that address from the site notes or settings, then try again.',
  'leak-tailnet-name': 'The built site contained a private tailnet name, so nothing was uploaded. Remove that name from the site notes or settings, then try again.',
  'leak-owner-origin': 'The built site contained the private owner server address, so nothing was uploaded. Check the site configuration and renderer, then try again.',
  'leak-owner-marker': 'The built site contained private owner-only content, so nothing was uploaded. Check the site renderer settings, then try again.',
  'leak-provenance-file': 'The built site contained a private provenance file, so nothing was uploaded. Check the site renderer settings, then try again.',
  'leak-markdown-source': 'The built site contained raw note source files, so nothing was uploaded. Check the site renderer output, then try again.',
  'leak-dotfile': 'The built site contained a hidden file, so nothing was uploaded. Remove hidden files from the public output, then try again.',
  'leak-file-type': 'The built site contained an unsupported file type, so nothing was uploaded. Remove or convert that file, then try again.',
  'leak-canonical-address': 'The built site had links pointing to the wrong public address, so nothing was uploaded. Check the configured public address and try again.',
  'leak-private-name': 'The built site contained a private server name, so nothing was uploaded. Remove that name from the site notes or settings, then try again.',
  'leak-unsafe-path': 'The built site contained an unsafe file path, so nothing was uploaded. Check the file names in the vault, then try again.',
  'leak-unsafe-markup': 'The built site contained unsafe markup, so nothing was uploaded. Remove that markup from the site notes or template, then try again.',
  'leak-invalid-public-edit-link': 'The built site contained an invalid public edit link, so nothing was uploaded. Check the site settings, then try again.',
  'public-website-unverified': "Your server could not prove which gatekeeper runs that site, so the token was not sent.",
  'public-website-key-changed': "That site's gatekeeper key changed since you last connected it, so the token was not sent. Check the server before trying again.",
  'approval-not-found': 'That approval is no longer waiting.',
  'approval-expired': 'That approval expired. Start the publish again.',
  'approval-invalid': "This request doesn't add up, so it was not signed.",
  'approval-bytes-mismatch': "The change sent with this request doesn't match what it asks you to sign. Nothing was signed.",
  'approval-wrong-publisher': 'This request is for a different publisher than the one this device approves for. Nothing was signed.',
  'approval-mismatch': "This request doesn't add up, so it was not signed.",
  'approval-too-large': 'This change is too large to approve from here. Approve it on a computer.',
  'tap-required': 'Tap the button yourself to approve. Nothing was signed.',
  // New pages and images.
  'note-is-draft': 'This note is a draft. Turn Draft off to publish it.',
  'draft-not-plain': "This note's Draft property could not be turned off here. Turn Draft off in its properties, then publish.",
  'create-outside-publication': 'This note would not be on your site, so it was not sent. Check its folder and properties.',
  'create-path-refused': 'This file name or folder cannot be published.',
  'selection-config-change-refused': 'publish.yml is changed on its own, not with a page.',
  'create-path-exists': 'Your vault already has a file at this path. Use Send instead.',
  'create-path-case-collision': 'Your vault has a file whose name differs only in capital letters.',
  'create-parent-is-file': 'A folder on this path is a file in your vault.',
  'create-address-collision': 'Another page already uses this address.',
  'capture-base-moved': 'Your vault changed while this was on its way. Send it again.',
  'asset-type-refused': 'Only PNG, JPEG, WebP and GIF images can be published.',
  'asset-type-mismatch': "An image's type does not match its file name.",
  'asset-too-large': 'An image is larger than 5 MB.',
  'bundle-too-large': 'The images together are larger than 12 MB.',
  'bundle-file-count': 'A page can bring at most 4 new images.',
  'asset-unreferenced': 'An image is not shown on the page.',
  'remote-image-refused': 'The page shows an image from another site. Save it into your vault first.',
  'image-has-location': 'A photo still records where it was taken and could not be cleaned. Re-export it without location metadata, then publish again.',
  'leak-file-metadata': 'A file still contains hidden metadata, so the public site was not updated. Remove its metadata or re-export it without metadata, then publish again.',
  'public-set-removal-refused': 'This change would take pages off your site.',
  'address-changed': 'This change would move a page to another address.',
  'address-style-unknown': "Your site's settings (.cyberbaser/site.yml) name an address style this version does not know.",
  'address-mismatch': 'Your site would put this page at a different address than shown, so it was not offered for approval.',
  'public-set-change-unlisted': 'This change would publish files it does not add.',
  'approval-public-unknown': "This device can't read your publish.yml, so it can't check what goes public. Nothing was signed.",
  'approval-private-note': 'This would publish a note your publish.yml keeps private. Nothing was signed.',
  'approval-public-mismatch': "The new pages your node listed don't match what this device found. Nothing was signed.",
  'approval-image-refused': 'An image in this change is not allowed. Nothing was signed.',
});

export function messageFor(error) {
  if (error instanceof LocalUnlockProblem) {
    if (error.reason === 'ring-pin-wrong' || error.reason === 'ring-pin-delayed') {
      const seconds = Math.ceil(error.retryMs / 1000);
      const wait = `Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
      return error.reason === 'ring-pin-wrong' ? `That PIN or passphrase did not unlock this device. ${wait}` : wait;
    }
    return MESSAGES[error.reason];
  }
  if (error instanceof ApprovalProblem || error instanceof TapRequired) return MESSAGES[error.reason];
  if (!(error instanceof NodeError)) return 'Something went wrong. Nothing was sent.';
  switch (error.kind) {
    case 'unreachable': return "Can't reach your node.";
    case 'invalid-code': return "That isn't a pairing code from your node.";
    case 'words-mismatch': return 'The words did not match. Nothing was paired.';
    case 'too-large': return 'This note is too large to send from here.';
    default: {
      if (error.reason === 'image-has-location' && typeof error.path === 'string' && error.path.length > 0) {
        return `The photo "${error.path}" still records where it was taken and could not be cleaned. Re-export it without location metadata, then publish again.`;
      }
      if (error.reason === 'leak-file-metadata' && typeof error.path === 'string' && error.path.length > 0) {
        return `The file "${error.path}" still contains hidden metadata, so the public site was not updated. Remove its metadata or re-export it without metadata, then publish again.`;
      }
      return MESSAGES[error.reason] ?? 'Your node refused this. This device may not be allowed to do it.';
    }
  }
}

// data.json syncs with the vault: only these display settings ever go there.
// showMark: a quiet mark when the open note has changes your site lacks.
// (Older versions stored the same choice as showStatus.)
export const DEFAULT_SETTINGS = Object.freeze({ showMark: true });
export function publicSettings(settings) {
  const value = settings?.showMark ?? settings?.showStatus;
  return { showMark: value !== false };
}

export function createController({ client, store, signingStore = null, ringStore = null, ringScope = null, unlockProvider = null, tapGate = createTapGate(), now = Date.now,
  gatekeeperPins = undefined,
  random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }) {
  let pairing;
  let signing;
  const waiting = new Map(); // note path -> bundleId, while its new page waits for approval
  const loaded = async () => {
    if (pairing === undefined) pairing = await store.load();
    return pairing;
  };
  const signingLoaded = async () => {
    if (signing === undefined) signing = signingStore === null ? null : await signingStore.load();
    return signing;
  };
  const requirePairing = async () => {
    const current = await loaded();
    if (current === null) throw new NodeError('refused', 'not-paired');
    return current;
  };
  const ring = ringStore === null ? null : createOwnerRingClient({ backend: ringStore, scope: ringScope, tapGate, unlockProvider, now, random,
    enrollmentClient: client, pairingStore: store, onPaired: (record) => { pairing = record; },
    request: async (name, payload) => client.request(await requirePairing(), name, payload) });
  const preparedRings = new WeakMap();
  const requireSigning = async () => {
    const ownerRing = await ring?.identity();
    if (ownerRing) return { ...ownerRing, ring: true };
    const current = await signingLoaded();
    if (current === null) throw new NodeError('refused', 'not-enrolled');
    return current;
  };

  const exposedRing = ring === null ? null : Object.freeze({ identity: ring.identity, bootstrap: ring.bootstrap,
    prepareClaim: (link, pin, tap) => ring.prepareClaim({ ...link, pin }, tap, () => pairInHand(link.code)),
    bootstrapWithClaim: ring.bootstrapWithClaim, resumeClaim: ring.resumeClaim,
    beginGuidedJoin: (link, pin, tap) => ring.beginGuidedJoin({ ...link, pin }, tap, () => pairInHand(link.code)),
    requestComparison: ring.requestComparison, pendingComparisons: ring.pendingComparisons,
    submitPhoneJoin: ring.submitPhoneJoin, openPhoneInvite: ring.openPhoneInvite, waitPhone: ring.waitPhone, addPhone: ring.addPhone,
    beginJoin: ring.beginJoin, joinCode: ring.joinCode, refresh: ring.refresh, changePin: ring.changePin,
    changeUnlock: ring.changeUnlock, add: ring.add,
    addScanned: ring.addScanned, remove: ring.remove });
  // Manage server: site 1's admin console, signed by this device's ring key.
  const server = ring === null ? null : createServerAdmin({ ring: { adminReady: ring.adminReady, signAdmin: ring.signAdmin, signBrowser: ring.signBrowser }, now,
    ...(gatekeeperPins === undefined ? {} : { pins: gatekeeperPins }),
    request: async (name, payload, options) => client.request(await requirePairing(), name, payload, options) });
  // Public-site editing: paired owner review, apply and publish over Iroh.
  const siteEditFor = ring === null ? null : (pin) => createSiteEditOwner({
    pin,
    ring: { siteEditReady: ring.siteEditReady, signSiteEdit: ring.signSiteEdit, approvalPolicy: ring.approvalPolicy, signApproval: ring.signApproval },
    now,
    ...(random === undefined ? {} : { random }),
    request: async (name, payload) => client.request(await requirePairing(), name, payload),
  });
  async function pairInHand(code) {
    const current = await client.pair(code, { requireInHand: true });
    if (!current.grants.includes('publish')) throw new NodeError('refused', 'not-paired');
    await store.save(current);
    pairing = current;
  }
  return Object.freeze({
    ring: exposedRing,
    enrollment: ring?.enrollment ?? null,
    server,
    siteEditFor,
    async paired() {
      const current = await loaded();
      return current === null ? null : { keyId: current.keyId, grants: [...current.grants], pairedAt: current.pairedAt };
    },

    async pair(code, options) {
      const record = await client.pair(code, options);
      await store.save(record);
      pairing = record;
      return { keyId: record.keyId, grants: [...record.grants] };
    },

    async unpair() {
      await store.clear();
      pairing = null;
    },

    // ---- Signing device ----

    async signingDevice() {
      const ownerRing = await ring?.identity();
      if (ownerRing) return ownerRing.joined ? { ...ownerRing, label: 'Key ring device' } : null;
      const current = await signingLoaded().catch(() => null);
      return current === null ? null : { keyId: current.keyId, label: current.label, fingerprint: current.fingerprint,
        enrolledAt: current.enrolledAt };
    },

    /**
     * Become a signing device with the publisher's one-time code. Creates a
     * new non-extractable key, signs one enroll intent (only on a real tap),
     * and keeps the key only once the publisher proves it holds the same code.
     */
    async enrol(codeInput, { label, tap } = {}) {
      const parsed = parseEnrolCode(codeInput);
      if (!parsed) throw new NodeError('invalid-code');
      try {
        if (await ring?.identity()) throw new ApprovalProblem('ring-already-configured');
        if (signingStore === null) throw new NodeError('refused', 'not-enrolled');
        const current = await requirePairing();
        tapGate.consume(tap);
        const clean = typeof label === 'string' ? [...label.trim()].filter((c) => c >= ' ' && c !== '\u007f' && c !== '<' && c !== '>').join('').slice(0, 64) : '';
        const created = await createSigningKey();
        const key = { keyId: `device-${hex(random(6))}`, type: 'ed25519', publicKey: created.publicKey, label: clean || 'Phone' };
        const challenge = await client.request(current, 'readSigningChallenge', { publisher: parsed.publisher });
        if (challenge?.publisher !== parsed.publisher || typeof challenge.nonce !== 'string') {
          throw new NodeError('refused', 'enroll-publisher-mismatch');
        }
        if (!Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= now()) throw new NodeError('refused', 'approval-expired');
        // The publisher's own times, so a phone clock that is off does not matter.
        const issuedAt = Number.isSafeInteger(challenge.issuedAt) ? challenge.issuedAt : now();
        const intent = await enrolIntent({ publisher: parsed.publisher, secret: parsed.secret, key, nonce: challenge.nonce,
          now: issuedAt, expiresAt: challenge.expiresAt });
        const digest = await intentDigest(intent);
        const approval = await approvalFor(created.privateKey, digest);
        const answer = await client.request(current, 'enrollSigningKey', { intent, approval });
        // Only the real publisher holds the code, so only it can answer this.
        const expected = await enrollConfirm(parsed.secret, parsed.publisher, hex(digest));
        if (!confirmMatches(expected, answer?.confirm)) throw new NodeError('refused', 'enroll-not-confirmed');
        const record = { version: 1, keyId: key.keyId, label: key.label, publicKey: key.publicKey, privateKey: created.privateKey,
          publisher: parsed.publisher, fingerprint: await keyFingerprint(key), enrolledAt: now() };
        await signingStore.save(record);
        signing = record;
        return { keyId: record.keyId, label: record.label, fingerprint: record.fingerprint };
      } finally {
        parsed.secret.fill(0);
      }
    },

    async forgetSigning() {
      if (await ring?.identity()) throw new ApprovalProblem('ring-already-configured');
      await signingStore?.clear();
      signing = null;
    },

    /** Requests waiting for this device: [{ requestId, expiresAt }]. */
    async waitingApprovals() {
      const current = await requirePairing();
      await requireSigning();
      const reply = await client.request(current, 'listApprovals', { waiting: true });
      return Array.isArray(reply?.waiting) ? reply.waiting.filter((entry) => typeof entry?.requestId === 'string')
        .map((entry) => ({ requestId: entry.requestId, expiresAt: entry.expiresAt })) : [];
    },

    /**
     * Fetch one request and check it; returns what the dialog shows.
     * publishYml: this vault's own publish.yml text, so the device can work
     * out new public pages itself. New images are fetched in chunks.
     */
    async readApproval(requestId, { publishYml = null, siteYml = null } = {}) {
      const current = await requirePairing();
      const key = await requireSigning();
      const request = await client.request(current, 'readApproval', { requestId });
      const readChunk = async (path) => {
        const parts = [];
        let offset = 0;
        let total = null;
        do {
          const part = await client.request(current, 'readApprovalChunk', { requestId, path, offset });
          if (typeof part?.data !== 'string' || !Number.isSafeInteger(part.total) || part.total > 5 * 1024 * 1024) return null;
          const bytes = fromBase64(part.data);
          if (bytes.length === 0 || (total !== null && total !== part.total)) return null;
          total = part.total;
          parts.push(bytes);
          offset += bytes.length;
        } while (offset < total);
        if (offset !== total) return null;
        const out = new Uint8Array(total);
        let at = 0;
        for (const part of parts) { out.set(part, at); at += part.length; }
        return out;
      };
      const prepared = await prepareApproval({ request, signing: key, now: now(), publishYml, siteYml, readChunk });
      if (!key.ring) return prepared;
      const policy = Object.freeze(await ring.approvalPolicy(prepared.template));
      const shown = Object.freeze({ ...prepared, ringPolicy: policy });
      preparedRings.set(shown, policy);
      return shown;
    },

    /** Sign exactly the checked intent, only on a real tap, and send it back. */
    async approve(prepared, tap) {
      const current = await requirePairing();
      const key = await requireSigning();
      if (prepared?.template?.keyId !== key.keyId || prepared.template.publisher !== key.publisher) throw new ApprovalProblem('approval-invalid');
      if (prepared.template.expiresAt <= now()) throw new ApprovalProblem('approval-expired');
      let approval;
      if (key.ring) {
        const policy = preparedRings.get(prepared);
        if (policy === undefined) throw new ApprovalProblem('approval-invalid');
        approval = await ring.signApproval(prepared.template, policy, tap);
      } else {
        tapGate.consume(tap);
        approval = await approvalFor(key.privateKey, await intentDigest(prepared.template));
      }
      await client.request(current, 'submitApproval', { requestId: prepared.requestId, intent: prepared.template, approval });
      return { approved: true };
    },

    async decline(requestId) {
      const current = await requirePairing();
      await client.request(current, 'declineApproval', { requestId });
      return { declined: true };
    },

    // The status line for this note. Never throws. publishYml (optional):
    // this vault's publish.yml, so a draft reads as Draft without asking.
    async status(file, text, { publishYml = null } = {}) {
      const current = await loaded().catch(() => null);
      if (current === null) return { status: statusFor({ paired: false }), reply: null };
      const local = typeof publishYml === 'string' ? notePublicStatus({ path: file.path, text, publishYml }) : null;
      if (local?.draft) return { status: statusFor({ draft: true }), reply: null };
      const digests = await textDigests(text);
      // Full access sees drafts and publishing; a device that may only
      // propose still sees what the public site shows: public, and live.
      if (!current.grants.includes('publication') && !current.grants.includes('propose')) {
        return { status: statusFor({ refused: true }), reply: null };
      }
      try {
        const reply = await client.request(current, 'readNoteStatus', { path: file.path });
        const status = statusFor({ reply, waiting: waiting.has(file.path) }, digests);
        if (status.key !== 'waiting') waiting.delete(file.path);
        return { status, reply };
      } catch (error) {
        const state = error instanceof NodeError && error.kind === 'refused' ? { refused: true } : { unreachable: true };
        return { status: statusFor(state), reply: null };
      }
    },

    // Publish only with the grant, on the node's configured page, when the
    // node can publish. Everything else is a proposal for review.
    canPublish(reply) {
      return Boolean(pairing?.grants.includes('publish') && reply?.selected === true && reply.publishAvailable === true);
    },

    async propose(file, text) {
      const current = await loaded();
      if (current === null) throw new NodeError('refused');
      const receipt = await client.request(current, 'submitCapture', capturePayload(file, text));
      if (receipt?.unchanged === true) return { kind: 'unchanged', text: 'Nothing changed compared with your vault.' };
      return { kind: 'proposed', queueId: receipt.queueId,
        text: 'Sent for review. It is waiting in your Proposals inbox.' };
    },

    /**
     * Publish a note the vault does not have yet, with its images.
     * images: prepareImages(...) output (already cleaned of location);
     * status: notePublicStatus(...) for this note; remote: remote embeds.
     * Images go in chunks first; then one bundle. Nothing publishes until
     * the owner signs on a signing device. stamps: first-publish dates to
     * fill in ({ date: 'YYYY-MM-DD' }); when one applies, the filled text is
     * what is sent and signed, and writeBack gets it once the node accepts.
     */
    async publishNewPage(file, original, { status, images = [], remote = [], stamps = {}, writeBack = async () => {} }) {
      const text = withFirstPublishDates(original, stamps);
      const current = await loaded();
      if (current === null) throw new NodeError('refused', 'not-paired');
      const problem = newPageProblem({ status, images, remote });
      if (problem !== null) {
        const refusedImage = images.find((image) => image.refused === problem);
        throw new NodeError('refused', problem, refusedImage?.path ?? null);
      }
      const sent = [];
      for (const image of images) {
        const sha = hex(await sha256(image.bytes));
        for (let offset = 0; offset < image.bytes.length; offset += STAGE_CHUNK_BYTES) {
          await client.request(current, 'stageAsset', { sha256: sha, size: image.bytes.length, offset,
            data: toBase64(image.bytes.subarray(offset, offset + STAGE_CHUNK_BYTES)) });
        }
        sent.push({ path: image.path, sha256: sha });
      }
      const receipt = await client.request(current, 'submitPageBundle', { main: { path: file.path, text }, assets: sent });
      if (receipt?.unchanged === true) return { kind: 'unchanged', text: 'Your site already has this text.' };
      if (text !== original) await writeBack(text);
      if (typeof receipt?.bundleId === 'string') waiting.set(file.path, receipt.bundleId);
      const address = Array.isArray(receipt?.publicAdditions) ? receipt.publicAdditions.find((entry) => entry.path === file.path)?.address : null;
      return receipt?.state === 'signing'
        ? { kind: 'publishing', bundleId: receipt.bundleId, address,
          text: 'Waiting for your approval. Approve it here or on your other paired device; it goes live after that.' }
        : { kind: 'proposed', bundleId: receipt?.bundleId, address, text: 'Sent for review. It waits for the owner.' };
    },

    /**
     * "Publish to your site" for a draft: Draft is turned off in the text
     * that is sent, so the owner's signature covers that change too. The
     * vault note is updated only after the node accepts it (writeBack gets
     * the published text). Same image rules as publishNewPage.
     */
    async publishDraft(file, text, { publishYml, siteYml = null, images = [], remote = [], stamps = {}, writeBack = async () => {} }) {
      const plan = draftPublishPlan({ path: file.path, text, publishYml, siteYml, stamps });
      if (plan === null) {
        const local = notePublicStatus({ path: file.path, text, publishYml, siteYml });
        if (local.rule === 'address-style-unknown') throw new NodeError('refused', 'address-style-unknown');
        throw new NodeError('refused', local.marker === 'draft' && withDraftOff(text) === null ? 'draft-not-plain' : 'create-outside-publication');
      }
      const outcome = await this.publishNewPage(file, plan.text, { status: plan.status, images, remote });
      if (outcome.kind !== 'unchanged') await writeBack(plan.text);
      return outcome;
    },

    /** Where a bundle this device sent is now: { step, reason, at, pages: [{ path, address, url }] }. */
    async bundleProgress(bundleId) {
      const current = await requirePairing();
      return client.request(current, 'readPageBundle', { bundleId });
    },

    /** Take back a bundle before it is signed; the node drops its waiting approval. */
    async withdraw(bundleId) {
      const current = await requirePairing();
      const result = await client.request(current, 'withdrawPageBundle', { bundleId });
      for (const [path, id] of waiting) if (id === bundleId) waiting.delete(path);
      return result;
    },

    async publish(file, text, reply) {
      const current = await loaded();
      if (current === null || !this.canPublish(reply)) throw new NodeError('refused');
      const digests = await textDigests(text);
      const expectedDigest = reply.workspace ? digests.folded : digests.exact;
      if (expectedDigest === null) throw new NodeError('refused', 'delivery-not-round-trippable');
      const prepared = await client.request(current, 'preparePublication', { mappingId: reply.mappingId, expectedDigest });
      if (prepared?.outcome === 'unchanged') return { kind: 'unchanged', text: 'Your site already has this text.' };
      const started = await client.request(current, 'publish', { draftId: prepared.draftId });
      return { kind: 'publishing', version: started.capturedVersion, jobId: started.jobId,
        text: 'Publishing. The status changes to Live once your site shows it.' };
    },
  });
}
