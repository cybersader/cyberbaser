// I1: the publisher's ring authority. Candidate histories never supply a
// trust anchor, a clock, or recovery observations. The checkpoint is kept out
// of restores of the ordinary history directory.
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, unlink } from 'node:fs/promises';
import { ringClaimText } from '../../../../packages/signed-intent/src/ring-claim.js';
import path from 'node:path';
import { admitApproval, createNonceBook, signStatement } from '../../../../packages/signed-intent/src/index.js';
import { ringEntryHash, verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { admitAdminIntent, sealFor } from '../../../../packages/signed-intent/src/admin-intent.js';
import { OwnerAlphaError } from '../errors.js';
import { APPROVAL_PROBLEMS, ensureOwnerDirectory, openOwnerState, readPrivate, writePrivate } from './owner-keys.js';

export const RING_FILES = Object.freeze({ history: 'ring-history.json', checkpoint: 'ring-checkpoint.json' });
const HASH = /^[0-9a-f]{64}$/u;
const MAX_ENTRIES = 1024;
const RING_PAGE_BYTES = 48 * 1024;
const MAX_HISTORY_BYTES = 1024 * 1024;
const EXPIRED = new Set(['expired', 'not-yet-valid', 'nonce-unknown-or-used']);
const encloses = (parent, child) => child === parent || child.startsWith(`${parent}${path.sep}`);
const isHash = (value) => typeof value === 'string' && HASH.test(value);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const approvalError = (code, reason) => new OwnerAlphaError(code, APPROVAL_PROBLEMS[code], { reason });
const invalid = (reason) => approvalError('owner-approval-invalid', reason);
const ringRefusal = (reason) => new OwnerAlphaError('owner-ring-refused', 'The gatekeeper did not accept that key ring.', { reason });
const sameHead = (a, b) => a.ringId === b.ringId && a.hash === b.hash && a.seq === b.seq;

function unsafe() {
  throw new OwnerAlphaError('publisher-unsafe-owner-state', 'the ring requires separate, private history and checkpoint directories');
}

async function lock(file, uid, task) {
  // The inherited file description owns the lock after flock exits. Closing
  // the handle (including on process death) releases it, with no stale lock.
  const handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== uid || (info.mode & 0o7777) !== 0o600) unsafe();
    const status = await new Promise((resolve, reject) => {
      const child = spawn('flock', ['--exclusive', '--timeout', '10', '--conflict-exit-code', '75', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', handle.fd],
      });
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (status !== 0) throw approvalError('owner-busy', 'ring-lock');
    return await task();
  } finally { await handle.close(); }
}

function validHistory(entries) {
  return Array.isArray(entries) && entries.length > 0 && entries.length <= MAX_ENTRIES;
}

function parseCheckpoint(value, publisher) {
  if (value?.v !== 1 || (publisher !== null && value.publisher !== publisher) || !isHash(value.publisher)
    || !isHash(value.head?.ringId) || !isHash(value.head?.hash)
    || !isTime(value.head?.seq) || !Array.isArray(value.observations) || value.observations.length > MAX_ENTRIES) unsafe();
  const observations = new Map();
  for (const entry of value.observations) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isHash(entry[0]) || !isTime(entry[1]) || observations.has(entry[0])) unsafe();
    observations.set(...entry);
  }
  return { publisher: value.publisher, head: value.head, observations };
}

/**
 * Another gatekeeper's ring, read only: its checkpoint and history files are
 * read and folded exactly as that gatekeeper's own current() does, including
 * the trusted recovery observations. No seed, no lock file, no directory or
 * key is created, and nothing is written. The gatekeeper identity comes from
 * the checkpoint that gatekeeper wrote when it pinned the ring.
 */
export async function readRingReadOnly({ directory, checkpointDirectory, uid = process.getuid(), now = Date.now }) {
  const unavailable = (reason) => { throw ringRefusal(`admin-ring-${reason}`); };
  const raw = await readPrivate(path.join(checkpointDirectory, RING_FILES.checkpoint), uid);
  const entries = await readPrivate(path.join(directory, RING_FILES.history), uid);
  if (raw === null || entries === null) unavailable('unavailable');
  const checkpoint = parseCheckpoint(raw, null);
  if (!validHistory(entries)) unavailable('invalid');
  const folded = await verifyRing(entries, { anchor: checkpoint.head, now: now(), recoveryObservations: checkpoint.observations });
  if (!folded.ok || !sameHead(checkpoint.head, folded.state.head)) unavailable('invalid');
  const pending = folded.state.pendingRecovery;
  if (pending !== null && !checkpoint.observations.has(pending.start)) unavailable('observation-missing');
  return { publisher: checkpoint.publisher, state: folded.state };
}

/**
 * Used by the service and the administrator's signed-history import, not by the site app.
 * `admin` (an added site's gatekeeper on a server with several sites, a
 * trusted launch option): { ring: site 1's { directory, checkpointDirectory },
 * site: this site's slug }. It lets the server administrator, a device in
 * site 1's ring, open this site's first-device claim sealed to their device.
 */
// siteGatekeepers (site 1's gatekeeper only, a trusted launch option):
// async (slug) -> that added site's gatekeeper key (hex) or null, read by the
// publisher process from the added gatekeeper's own state, never from the
// node. With it this gatekeeper certifies each added site's key, so the
// administrator's device can trust it before sealing a deploy token to it.
export async function createOwnerRing({ directory, checkpointDirectory, uid = process.getuid(), now = Date.now, random = randomBytes,
  admin = null, siteGatekeepers = null }) {
  if (admin !== null && (typeof admin?.site !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(admin.site)
    || typeof admin.ring?.directory !== 'string' || typeof admin.ring.checkpointDirectory !== 'string'
    || [admin.ring.directory, admin.ring.checkpointDirectory].some((dir) => encloses(dir, directory) || encloses(directory, dir)
      || encloses(dir, checkpointDirectory) || encloses(checkpointDirectory, dir)))) unsafe();
  if (typeof directory !== 'string' || typeof checkpointDirectory !== 'string'
    || encloses(directory, checkpointDirectory) || encloses(checkpointDirectory, directory)) unsafe();
  await ensureOwnerDirectory(directory, uid);
  await ensureOwnerDirectory(checkpointDirectory, uid);
  if (await realpath(directory) !== directory || await realpath(checkpointDirectory) !== checkpointDirectory) unsafe();
  const exclusive = (task) => lock(path.join(checkpointDirectory, 'lock'), uid, task);
  const owner = await exclusive(async () => {
    const state = await openOwnerState({ directory, uid, random });
    // The publisher key must survive before we durably pin a ring to it.
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
    return state;
  });
  const publisher = owner.publisher;
  const historyFile = path.join(directory, RING_FILES.history);
  const checkpointFile = path.join(checkpointDirectory, RING_FILES.checkpoint);
  const claimFile = path.join(checkpointDirectory, 'first-device-claim.json');
  const nonces = createNonceBook({ random });

  async function readCheckpoint() {
    const value = await readPrivate(checkpointFile, uid);
    return value === null ? null : parseCheckpoint(value, publisher);
  }

  async function current(withHistory = false) {
    const checkpoint = await readCheckpoint();
    const entries = await readPrivate(historyFile, uid);
    if (checkpoint === null) throw invalid(entries === null ? 'ring-not-enrolled' : 'ring-checkpoint-missing');
    if (entries === null) throw invalid('ring-history-missing');
    if (!validHistory(entries)) throw invalid('ring-invalid-history');
    const folded = await verifyRing(entries, { anchor: checkpoint.head, now: now(), recoveryObservations: checkpoint.observations });
    if (!folded.ok) throw invalid(`ring-${folded.code}`);
    if (!sameHead(checkpoint.head, folded.state.head)) throw invalid('ring-uncheckpointed');
    const pending = folded.state.pendingRecovery;
    if (pending !== null && !checkpoint.observations.has(pending.start)) throw invalid('ring-observation-missing');
    return withHistory ? { state: folded.state, entries } : folded.state;
  }

  async function removeClaim() {
    await unlink(claimFile).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    const parent = await open(checkpointDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
  }

  // `closeKey`: the SHA-256 of a one-use token that lets whoever asked for
  // the claim (the node, for the administrator) close exactly this claim.
  const openClaim = () => exclusive(() => openClaimLocked());
  async function openClaimLocked(closeKey = null) {
    if (await readCheckpoint() !== null) throw ringRefusal('genesis-already-pinned');
    if (await readPrivate(historyFile, uid) !== null) throw ringRefusal('ring-checkpoint-missing');
    if ((await owner.owners()).keys.length !== 0) throw ringRefusal('legacy-keys-present');
    const secret = Buffer.from(random(32));
    if (secret.length !== 32) unsafe();
    const claim = secret.toString('hex');
    const key = createHash('sha256').update(secret).digest('hex');
    secret.fill(0);
    const expiresAt = now() + 30 * 60_000;
    if (!isTime(expiresAt)) unsafe();
    await writePrivate(claimFile, { v: 1, publisher, key, expiresAt, failures: 0, ...(closeKey === null ? {} : { closeKey }) },
      { durable: true });
    return { publisher, claim, expiresAt };
  }

  async function claimRing(history, mac) {
    return exclusive(async () => {
      const checkpoint = await readCheckpoint();
      if (checkpoint !== null) throw ringRefusal('genesis-already-pinned');
      const claim = await readPrivate(claimFile, uid);
      if (claim === null) throw ringRefusal('claim-not-open');
      if (claim.v !== 1 || claim.publisher !== publisher || !isHash(claim.key) || !isTime(claim.expiresAt)
        || !isTime(claim.failures) || claim.failures >= 5) unsafe();
      if (now() >= claim.expiresAt) {
        await removeClaim();
        throw ringRefusal('claim-expired');
      }
      const genesis = history?.length === 1 && history[0]?.kind === 'genesis' ? history[0] : null;
      let pin = null;
      try { if (genesis !== null) pin = await ringEntryHash(genesis); } catch { /* malformed proof */ }
      const expected = pin === null ? null : createHmac('sha256', Buffer.from(claim.key, 'hex'))
        .update(ringClaimText(publisher, pin)).digest();
      if (!isHash(mac) || expected === null || !timingSafeEqual(Buffer.from(mac, 'hex'), expected)) {
        if (++claim.failures >= 5) await removeClaim();
        else await writePrivate(claimFile, claim, { durable: true });
        throw ringRefusal('claim-invalid-proof');
      }
      if (!Array.isArray(genesis.body?.policy?.sites) || !genesis.body.policy.sites.includes(publisher)) throw ringRefusal('claim-wrong-site');
      return installHistory(history, pin);
    });
  }

  async function installHistory(history, pin) {
    if (!validHistory(history)) throw ringRefusal('invalid-history');
    const source = JSON.stringify(history, null, 2);
    if (Buffer.byteLength(source) + 1 > MAX_HISTORY_BYTES) throw ringRefusal('history-too-large');
    const entries = JSON.parse(source);
    const checkpoint = await readCheckpoint();
    if (checkpoint === null) {
      if (!isHash(pin) || entries.length !== 1 || await readPrivate(historyFile, uid) !== null) throw ringRefusal('genesis-pin-required');
      const legacy = await owner.owners();
      if (legacy.keys.length !== 0) throw ringRefusal('legacy-keys-present');
    } else if (pin !== null) throw ringRefusal('already-pinned');
    const observedAt = now();
    const observations = checkpoint?.observations ?? new Map();
    const folded = await verifyRing(entries, { anchor: checkpoint?.head ?? null, now: observedAt, recoveryObservations: observations });
    if (!folded.ok) throw ringRefusal(folded.code);
    const { head, pendingRecovery } = folded.state;
    if (checkpoint === null && head.ringId !== pin) throw ringRefusal('wrong-genesis-pin');
    for (const entry of entries.slice((checkpoint?.head.seq ?? -1) + 1)) {
      if (entry.kind === 'recovery-start') observations.set(await ringEntryHash(entry), observedAt);
    }
    // Durably advance the watermark first. A crash before updating the
    // history pauses publishing; resubmitting the pinned history repairs it.
    if (checkpoint === null || !sameHead(checkpoint.head, head)) {
      await writePrivate(checkpointFile, { v: 1, publisher, head, observations: [...observations] }, { durable: true });
    }
    await writePrivate(historyFile, entries, { durable: true });
    await removeClaim();
    return { head, pendingRecovery };
  }

  // The administrator's invitation: site 1's ring, read only, admits the
  // signed request; the claim leaves this process only sealed to the
  // requesting device, so the node relaying the answer never learns it.
  // Each admitted request is used once, recorded on disk until it expires,
  // so a restart does not make a used request usable again.
  const adminUsedFile = path.join(checkpointDirectory, 'admin-used.json');
  async function admitAdmin(record, kind) {
    if (admin === null) throw new OwnerAlphaError('owner-unsupported', 'this gatekeeper takes no administrator requests');
    if (record === null || typeof record !== 'object' || Object.keys(record).sort().join(',') !== 'intent,signature') {
      throw ringRefusal('admin-invalid');
    }
    const { publisher: adminId, state } = await readRingReadOnly({ ...admin.ring, uid, now });
    const at = now();
    // readRingReadOnly refused an unobserved recovery start, as current() does.
    const result = await admitAdminIntent({ intent: record.intent, signature: record.signature, ring: state, admin: adminId, now: at,
      consume: () => true, recoveryObserved: true });
    if (!result.ok) throw ringRefusal(`admin-${result.code}`);
    if (result.intent.kind !== kind || result.intent.subject.site !== admin.site) throw ringRefusal('admin-wrong-site');
    const stored = await readPrivate(adminUsedFile, uid);
    if (stored !== null && (stored?.v !== 1 || !Array.isArray(stored.used) || stored.used.length > 256)) unsafe();
    const used = new Map((stored?.used ?? []).filter((entry) => Array.isArray(entry) && isHash(entry[0]) && isTime(entry[1]) && entry[1] > at));
    if (used.has(result.digest) || used.size >= 256) throw ringRefusal('admin-replay');
    used.set(result.digest, result.intent.expiresAt);
    await writePrivate(adminUsedFile, { v: 1, used: [...used] }, { durable: true });
    return result;
  }

  async function adminClaimOpen(record) {
    return exclusive(async () => {
      const result = await admitAdmin(record, 'owner-invite');
      const token = Buffer.from(random(32));
      if (token.length !== 32) unsafe();
      const closeToken = token.toString('hex');
      const opened = await openClaimLocked(createHash('sha256').update(token).digest('hex'));
      token.fill(0);
      const sealed = await sealFor(result.intent.subject.sealTo, new TextEncoder().encode(opened.claim), result.digest);
      return { publisher: opened.publisher, sealed, expiresAt: opened.expiresAt, closeToken };
    });
  }

  /**
   * Close the open first-device claim: by the administrator's signed
   * owner-invite-revoke, or by the one-use close token issued with the claim
   * (the node uses it when an invitation fails after the claim opened). A
   * claim only ever grants; closing one grants nothing.
   */
  async function adminClaimClose(record) {
    return exclusive(async () => {
      if (admin === null) throw new OwnerAlphaError('owner-unsupported', 'this gatekeeper takes no administrator requests');
      const claim = await readPrivate(claimFile, uid);
      if (record !== null && typeof record === 'object' && Object.keys(record).join(',') === 'closeToken') {
        if (typeof record.closeToken !== 'string' || !HASH.test(record.closeToken)) throw ringRefusal('admin-invalid');
        const key = createHash('sha256').update(Buffer.from(record.closeToken, 'hex')).digest();
        if (claim === null || !isHash(claim.closeKey) || !timingSafeEqual(key, Buffer.from(claim.closeKey, 'hex'))) return { closed: false };
      } else {
        await admitAdmin(record, 'owner-invite-revoke');
        if (claim === null) return { closed: false };
      }
      await removeClaim();
      return { closed: true };
    });
  }

  // An approval signed under one policy cannot be replayed under another,
  // even if the intervening ring change did not remove its signer.
  const nonceHeads = new Map();
  const consume = (nonce, clock) => {
    nonceHeads.delete(nonce);
    return nonces.consume(nonce, clock);
  };

  return Object.freeze({
    publisher,
    openClaim,
    claimRing,
    adminClaimOpen,
    adminClaimClose,
    // Other administrator requests about this site (its public website): the
    // same admission against site 1's ring, once per request, for this site only.
    admitAdminRequest: (record, kind) => exclusive(() => admitAdmin(record, kind)),
    async siteCertificate(site) {
      if (typeof siteGatekeepers !== 'function') throw new OwnerAlphaError('owner-unsupported', 'this gatekeeper certifies no sites');
      if (typeof site !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(site)) throw new OwnerAlphaError('owner-invalid-request', 'no such site');
      const key = await siteGatekeepers(site);
      if (!isHash(key) || key === publisher) throw new OwnerAlphaError('owner-unsupported', 'no such site gatekeeper');
      const body = { v: 1, kind: 'site-gatekeeper', admin: publisher, site, publisher: key };
      return { body, signature: signStatement(body, owner.seed) };
    },
    async ringClaim({ history, mac }) {
      try {
        return await claimRing(history, mac);
      } catch (error) {
        const reason = error?.details?.reason;
        if (!['claim-not-open', 'claim-expired', 'claim-invalid-proof', 'claim-wrong-site', 'genesis-already-pinned'].includes(reason)) throw error;
        // The relay cannot invent a refusal and make the device discard its
        // pending key. Replays are bound to this candidate's proof.
        const genesis = await ringEntryHash(history[0]).catch(() => null);
        const body = { v: 1, kind: 'owner-ring-claim-refusal', publisher, genesis, mac, reason };
        return { body, signature: signStatement(body, owner.seed) };
      }
    },
    challenge: () => exclusive(async () => {
      const { head } = await current();
      const clock = now();
      for (const nonce of nonceHeads.keys()) if (!nonces.live(nonce, clock)) nonceHeads.delete(nonce);
      const issued = nonces.issue(clock);
      if (issued === null) throw approvalError('owner-busy', 'too-many-pending');
      nonceHeads.set(issued.nonce, head.hash);
      return { publisher, ...issued };
    }),
    ringView: ({ challenge, nonce }) => exclusive(async () => {
      const { head } = await current();
      if (nonce !== null && (nonceHeads.get(nonce) !== head.hash || !nonces.live(nonce, now()))) {
        throw approvalError('owner-approval-expired', 'ring-challenge-stale');
      }
      const body = { v: 1, kind: 'owner-ring-view', publisher, challenge, nonce, head };
      return { body, signature: signStatement(body, owner.seed) };
    }),
    ringPage: ({ head, offset }) => exclusive(async () => {
      // The client folds the full public history against the signed head. A
      // page is just transport, not an assertion about policy or membership.
      const checkpoint = await readCheckpoint();
      const entries = await readPrivate(historyFile, uid);
      if (checkpoint?.head.hash !== head || !validHistory(entries) || offset >= entries.length) throw ringRefusal('ring-head-changed');
      const page = [];
      let size = 0;
      for (let index = offset; index < entries.length; index += 1) {
        size += Buffer.byteLength(JSON.stringify(entries[index])) + 1;
        if (size > RING_PAGE_BYTES) break;
        page.push(entries[index]);
      }
      if (page.length === 0) throw ringRefusal('history-entry-too-large');
      return { entries: page };
    }),
    status: () => exclusive(async () => {
      let ringState = 'pinned';
      const state = await current().catch((error) => {
        if (error.code !== 'owner-approval-invalid') throw error;
        ringState = error.details?.reason === 'ring-not-enrolled' ? 'uninitialized' : 'unavailable';
        return null;
      });
      return { publisher, identity: 'ring', ringState, devices: state?.devices.length ?? 0, recovery: state !== null,
        enrollmentOpen: false, ...(state === null ? {} : { head: state.head, pendingRecovery: state.pendingRecovery }) };
    }),
    async list() {
      const state = await exclusive(current);
      const body = { v: 1, kind: 'owner-keys', publisher, at: now(), recovery: true,
        keys: state.devices.map(({ keyId, type }) => ({ keyId, type, label: keyId.slice(0, 16), revokedAt: null })) };
      return { body, signature: signStatement(body, owner.seed) };
    },
    enrollmentDisplay: async () => null,
    ensureEnrollment: async () => null,
    enroll: async () => { throw approvalError('owner-enrollment-closed', 'ring-bootstrap-is-administrative'); },
    change: async () => { throw approvalError('owner-key-refused', 'use-signed-ring-history'); },
    importHistory: (history, { pin = null } = {}) => {
      // Copy before entering the async lock; the caller cannot mutate the request.
      const candidate = structuredClone(history);
      return exclusive(() => installHistory(candidate, pin));
    },
    ringUpdate: (update) => exclusive(async () => {
      if (!['add-device', 'remove-device'].includes(update?.kind)) throw ringRefusal('invalid-ring-update');
      const { state, entries } = await current(true);
      if (update.prev !== state.head.hash) throw ringRefusal('ring-head-changed');
      return installHistory([...entries, update], null);
    }),
    admitPublish: (record, { remote, branch }) => exclusive(async () => {
      if (record == null) throw approvalError('owner-approval-missing', 'missing');
      const state = await current();
      if (!state.policy.sites.includes(publisher)) throw invalid('ring-site-not-covered');
      if (record.intent?.kind !== 'publish') throw invalid('intent-invalid');
      // Only Ed25519 is available here. requireLocalUnlock is a signed
      // instruction for installed clients, not a server-verifiable proof.
      if (state.policy.approvalStrength !== 'device') throw invalid('ring-insufficient-strength');
      const roster = new Map(state.devices.filter(({ type }) => type === 'ed25519')
        .map((device) => [device.keyId, { ...device, may: ['publish'] }]));
      const currentNonces = { consume: (nonce, clock) => nonceHeads.get(nonce) === state.head.hash && consume(nonce, clock) };
      const result = admitApproval({ intent: record.intent, approval: record.approval, roster, publisherId: publisher, nonces: currentNonces, now: now() });
      if (!result.ok) throw approvalError(EXPIRED.has(result.code) ? 'owner-approval-expired' : 'owner-approval-invalid', result.code);
      if (result.intent.target.remote !== remote || result.intent.target.branch !== branch) {
        throw approvalError('owner-approval-mismatch', 'target');
      }
      return { ...result, ringHead: state.head };
    }),
    // Recheck under the checkpoint lock at the actual push. An import cannot
    // report a removal applied while a push under the old head is in flight.
    withPublish: (admitted, push) => exclusive(async () => {
      if (!sameHead((await current()).head, admitted.ringHead)) throw invalid('ring-head-changed');
      if (now() >= admitted.intent.expiresAt) throw approvalError('owner-approval-expired', 'expired');
      return push();
    }),
    signStatement: (body) => signStatement(body, owner.seed),
  });
}
