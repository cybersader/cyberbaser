// The public deployment control socket (design/public-deployment.mdx): how
// the node asks this site's publisher about its public website. It sits
// beside the publication socket, in the same owner-only directory.
//
// Operations, one JSON line each:
//   status                       plain status, never a credential
//   seal-key                     a one-use P-256 key, signed by this gatekeeper,
//                                that the administrator's device seals a token to
//   connect     {record}         ring-signed public-deploy-connect (site 1's ring)
//   disconnect  {record}         ring-signed public-deploy-disconnect
//   rollback    {record}         ring-signed public-deploy-rollback (target and both versions)
//   redeploy-challenge           a one-use, short-lived challenge signed by this gatekeeper,
//                                naming the site, target, head commit and restore
//                                generation; the administrator's device checks the
//                                signature against its pinned key before signing
//   redeploy    {record}         ring-signed public-deploy-redeploy naming that challenge:
//                                build and deploy the current head, also after a restore
//   deploy      {jobId}          build and deploy the public site of one completed job.
//                                Under one lock, admission checks the job (evidence,
//                                authorization, mirror head), writes it durably to
//                                queue.json (newest wins; a replaced waiting job is
//                                answered "superseded") and makes sure a drainer runs.
//                                The drainer claims work by moving it to
//                                queue.claim.json and removes it only after it ran;
//                                it goes idle only under the same lock. A restart
//                                runs every claimed or waiting job. The answer is
//                                the job's own outcome.
// The node relays sealed bytes it cannot open; only this process opens them.
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { openSealed, publicDeploySealContext } from '../../../../../packages/signed-intent/src/admin-intent.js';
import { OwnerAlphaError, fail } from '../../errors.js';
import { validateJobId } from '../../job-state.js';
import { READ_TIMEOUT_MS, readFrame, restrictSocket, validSocketPath } from '../protocol.js';
import { PUBLIC_DEPLOY_CODES, publicDeployCode } from './index.js';

export const DEPLOY_OPERATIONS = Object.freeze(['status', 'seal-key', 'redeploy-challenge', 'connect', 'disconnect', 'rollback', 'redeploy', 'deploy']);
export const MAX_DEPLOY_REQUEST_BYTES = 16 * 1024;
export const MAX_DEPLOY_RESPONSE_BYTES = 64 * 1024;
const RECORD_OPS = Object.freeze({ connect: 'public-deploy-connect', disconnect: 'public-deploy-disconnect', rollback: 'public-deploy-rollback',
  redeploy: 'public-deploy-redeploy' });
export const DEPLOY_CODES = Object.freeze([...PUBLIC_DEPLOY_CODES, 'deploy-invalid-request', 'deploy-unsupported', 'deploy-refused',
  'deploy-busy', 'publisher-job-not-admitted', 'public-deploy-superseded', 'publication-evidence-missing', 'public-deploy-not-authorized',
  'public-deploy-withdrawn', 'deploy-queue-unreadable', 'deploy-queue-corrupt']);
const SEAL_TTL_MS = 5 * 60_000;
const MAX_SEAL_KEYS = 4;
const subtle = () => globalThis.crypto.subtle;
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

export function deploySocketPath(socketPath) {
  const candidate = `${socketPath}.deploy`;
  if (!validSocketPath(candidate)) fail('publisher-unsafe-socket', 'publisher socket path is too long for its deploy control socket');
  return candidate;
}

function requestFrame(op, fields = {}) {
  if (op === 'deploy') return JSON.stringify({ v: 1, op, jobId: fields.jobId });
  if (Object.hasOwn(RECORD_OPS, op)) return JSON.stringify({ v: 1, op, record: fields.record });
  return JSON.stringify({ v: 1, op });
}

function parseRequest(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.v !== 1 || !DEPLOY_OPERATIONS.includes(value.op)) return null;
  const keys = Object.keys(value).sort().join(',');
  if (value.op === 'deploy') {
    if (keys !== 'jobId,op,v') return null;
    try { validateJobId(value.jobId); } catch { return null; }
    return value;
  }
  if (Object.hasOwn(RECORD_OPS, value.op)) {
    return keys === 'op,record,v' && value.record && typeof value.record === 'object' && !Array.isArray(value.record)
      && Object.keys(value.record).sort().join(',') === 'intent,signature' ? value : null;
  }
  return keys === 'op,v' ? value : null;
}

/**
 * service: createPublicDeploy(...). ownerKeys: this site's gatekeeper ring
 * ({ publisher, signStatement, admitAdminRequest }). deployJob(jobId): the
 * publisher's own job check and deploy (server.js). site: this site's slug.
 */
// pauses (tests only): async hooks at beforeClaim, afterClaim, beforeAcknowledge and afterQueueWrite.
// retryMs: how long after a queue fault a new drainer starts.
export async function startDeployControl({ socketPath, service, ownerKeys, deployJob, site, queueFile = null, uid = process.getuid(), socketGroup = null,
  now = Date.now, onDrained = () => {}, onFault = () => {}, pauses = null, retryMs = 30_000, listPendingJobs = null }) {
  let closed = false;
  const address = deploySocketPath(socketPath);
  try {
    const present = await lstat(address);
    if (!present.isSocket() || present.uid !== uid) fail('publisher-socket-in-use', 'deploy control path is occupied');
    await unlink(address);
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const sealKeys = new Map();
  // Redeploy challenges: nonce -> the exact body issued. One use, short-lived.
  const challenges = new Map();
  async function issueRedeployChallenge() {
    if (typeof ownerKeys?.signStatement !== 'function') throw new OwnerAlphaError('deploy-unsupported', 'this gatekeeper takes no administrator requests');
    const at = now();
    for (const [nonce, entry] of challenges) if (entry.expiresAt <= at) challenges.delete(nonce);
    if (challenges.size >= MAX_SEAL_KEYS) throw new OwnerAlphaError('deploy-busy', 'too many requests are waiting');
    const status = await service.status();
    if (status.connection !== 'connected' || status.target === null) throw new OwnerAlphaError('public-deploy-not-connected', 'no public website is connected');
    const head = typeof deployJob?.head === 'function' ? await deployJob.head({ fetchIfEmpty: true }) : null;
    if (typeof head !== 'string') throw new OwnerAlphaError('publication-evidence-missing', 'this publisher holds no branch head');
    const body = { v: 1, kind: 'public-redeploy-challenge', publisher: ownerKeys.publisher, site, provider: service.provider,
      target: status.target, publicBaseUrl: status.publicBaseUrl, commit: head,
      subject: typeof deployJob?.headSubject === 'function' ? await deployJob.headSubject() : null, generation: await service.generation(),
      nonce: randomBytes(32).toString('base64url'), expiresAt: at + SEAL_TTL_MS };
    challenges.set(body.nonce, body);
    return { body, signature: ownerKeys.signStatement(body) };
  }
  // The challenge a signed redeploy names: issued here, unexpired, never used,
  // and naming exactly what the administrator signed.
  async function consumeChallenge(subject) {
    const body = challenges.get(subject.challenge);
    challenges.delete(subject.challenge);
    if (body === undefined || body.expiresAt <= now() || body.site !== subject.site || body.commit !== subject.commit
      || body.generation !== subject.generation || JSON.stringify(body.target) !== JSON.stringify(subject.target)) {
      throw new OwnerAlphaError('deploy-refused', 'that redeploy was not asked for here, or it expired');
    }
    // Issued before a restore: stale, whatever it was signed for.
    if (await service.generation() !== body.generation) {
      throw new OwnerAlphaError('public-deploy-withdrawn', 'a restore happened since this redeploy was asked for');
    }
    return body;
  }
  // One lock covers admission, claiming and the drainer's idle transition,
  // so an acknowledged job always has a drainer: the drainer can only go idle
  // after seeing no waiting job under the lock, and admission can only skip
  // starting one while a drainer is known to be running.
  let lock = Promise.resolve();
  const locked = (task) => {
    const result = lock.then(task, task);
    lock = result.catch(() => {});
    return result;
  };
  let draining = false;
  const waiters = new Map();
  const pause = async (name, value) => { if (typeof pauses?.[name] === 'function') await pauses[name](value); };
  const claimFile = queueFile === null ? null : `${queueFile.replace(/\.json$/u, '')}.claim.json`;
  // Without a queue file (fixtures only) the waiting job is kept in memory.
  let memoryQueue = null;
  let memoryClaim = null;

  async function syncDirectory(file) {
    const directory = await open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
  }
  // A queue file that is absent is no work. Any other read error is an I/O
  // fault: it is reported and the file is kept, never treated as absent. A
  // file that reads but is not a valid entry is moved aside (kept, never
  // deleted) so it cannot block the queue.
  async function readEntry(file) {
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new OwnerAlphaError('deploy-queue-unreadable', 'the deploy queue could not be read', { cause: error?.code ?? 'unknown' });
    }
    try {
      const value = JSON.parse(text);
      if (value?.v !== 1) throw new Error('version');
      return { jobId: validateJobId(value.jobId), commit: String(value.commit ?? '') };
    } catch {
      await rename(file, `${file}.unreadable-${randomBytes(6).toString('hex')}`);
      await syncDirectory(file);
      quarantinedNow = true;
      return null;
    }
  }
  // A quarantined entry is a fault, not silence: waiters whose job is not the
  // valid waiting or claimed one are answered with it, it shows in status,
  // and waiting work is reconciled against the node's durable job records.
  let quarantinedNow = false;
  let activeJobId = null;
  async function quarantinedFiles() {
    if (queueFile === null) return [];
    const base = path.basename(queueFile).replace(/\.json$/u, '');
    return (await readdir(path.dirname(queueFile))).filter((name) => name.startsWith(base) && name.includes('.unreadable-')).sort();
  }
  async function afterQuarantine(keep) {
    if (!quarantinedNow) return;
    quarantinedNow = false;
    const fault = new OwnerAlphaError('deploy-queue-corrupt', 'a waiting public deployment was unreadable and set aside');
    // The job running now keeps its own answer, whatever was set aside.
    if (activeJobId !== null) keep.add(activeJobId);
    for (const jobId of [...waiters.keys()]) if (!keep.has(jobId)) settle(jobId, { ok: false, error: fault });
    onFault(fault);
    if (typeof listPendingJobs === 'function') {
      Promise.resolve().then(async () => {
        for (const jobId of await listPendingJobs().catch(() => [])) await deploy(jobId).catch(() => {});
      }).catch(() => {});
    }
  }
  // The newest admitted job, durable before admission answers.
  async function writeQueue(entry) {
    if (queueFile === null) { memoryQueue = entry; return; }
    const temporary = `${queueFile}.${randomBytes(8).toString('hex')}.tmp`;
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      try { await handle.writeFile(JSON.stringify({ v: 1, ...entry })); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, queueFile);
      await syncDirectory(queueFile);
    } finally { await unlink(temporary).catch(() => {}); }
  }
  // Claim the waiting job by moving it aside (or resume an earlier claim).
  async function claimNext() {
    if (queueFile === null) {
      if (memoryClaim === null && memoryQueue !== null) { memoryClaim = memoryQueue; memoryQueue = null; }
      return memoryClaim;
    }
    const leftover = await readEntry(claimFile);
    if (leftover !== null) return leftover;
    try { await rename(queueFile, claimFile); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
    await syncDirectory(claimFile);
    const entry = await readEntry(claimFile);
    // An invalid entry was moved aside by readEntry: look again.
    return entry ?? claimNext();
  }
  async function acknowledge() {
    if (queueFile === null) { memoryClaim = null; return; }
    try { await unlink(claimFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    await syncDirectory(claimFile);
  }
  async function waitingEntry() {
    return queueFile === null ? memoryQueue : readEntry(queueFile);
  }
  function settle(jobId, outcome) {
    for (const waiter of waiters.get(jobId) ?? []) waiter(outcome);
    waiters.delete(jobId);
  }
  function waitFor(jobId) {
    return new Promise((resolve, reject) => {
      const list = waiters.get(jobId) ?? [];
      list.push((outcome) => (outcome.ok ? resolve(outcome.value) : reject(outcome.error)));
      waiters.set(jobId, list);
    });
  }
  // A queue fault (I/O error claiming or acknowledging) stops this drainer
  // without losing anything: the claim stays on disk, its waiters stay
  // pending, and a new drainer is scheduled after retryMs.
  let retryTimer = null;
  function scheduleRecovery() {
    if (retryTimer !== null || closed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      locked(async () => { if (!draining) startDrainer(); }).catch(() => {});
    }, retryMs);
    retryTimer.unref?.();
  }
  async function drain() {
    for (;;) {
      await pause('beforeClaim');
      const entry = await locked(async () => {
        const claimed = await claimNext();
        if (claimed === null) draining = false;
        const queued = await waitingEntry();
        await afterQuarantine(new Set([claimed?.jobId, queued?.jobId].filter(Boolean)));
        return claimed;
      });
      if (entry === null) { onDrained(); return; }
      activeJobId = entry.jobId;
      await pause('afterClaim', entry);
      let outcome;
      try { outcome = { ok: true, value: await deployJob(entry.jobId) }; } catch (error) { outcome = { ok: false, error }; }
      await pause('beforeAcknowledge', entry);
      try { await locked(acknowledge); } finally {
        // Its own answer first; only then may a fault notice reach other waiters.
        settle(entry.jobId, outcome);
        activeJobId = null;
      }
    }
  }
  function startDrainer() {
    draining = true;
    drain().catch(async () => {
      await locked(async () => { draining = false; }).catch(() => { draining = false; });
      onFault();
      scheduleRecovery();
    });
  }
  // Admission: check, persist, and make sure a drainer runs, all under the lock.
  // Answers with the job's own outcome once it ran, or "superseded" when a
  // newer job replaced it while it waited.
  function deploy(jobId) {
    return locked(async () => {
      const checked = typeof deployJob.check === 'function' ? await deployJob.check(jobId) : { jobId, commit: '' };
      const replaced = await waitingEntry();
      await afterQuarantine(new Set([checked.jobId]));
      const done = waitFor(checked.jobId);
      await writeQueue({ jobId: checked.jobId, commit: checked.commit });
      await pause('afterQueueWrite', checked);
      if (replaced !== null && replaced.jobId !== checked.jobId) {
        settle(replaced.jobId, { ok: false, error: new OwnerAlphaError('public-deploy-superseded', 'a newer approved change replaced it') });
      }
      if (!draining) startDrainer();
      return { done };
    }).then(({ done }) => done);
  }

  async function issueSealKey() {
    if (typeof ownerKeys?.signStatement !== 'function') throw new OwnerAlphaError('deploy-unsupported', 'this gatekeeper takes no administrator requests');
    const at = now();
    for (const [key, entry] of sealKeys) if (entry.expiresAt <= at) sealKeys.delete(key);
    if (sealKeys.size >= MAX_SEAL_KEYS) throw new OwnerAlphaError('deploy-busy', 'too many requests are waiting');
    const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const sealTo = b64url(new Uint8Array(await subtle().exportKey('raw', pair.publicKey)));
    const expiresAt = at + SEAL_TTL_MS;
    sealKeys.set(sealTo, { privateKey: pair.privateKey, expiresAt });
    const body = { v: 1, kind: 'public-deploy-seal-key', publisher: ownerKeys.publisher, site, provider: service.provider, sealTo, expiresAt };
    return { body, signature: ownerKeys.signStatement(body) };
  }

  async function admitted(record, kind) {
    if (typeof ownerKeys?.admitAdminRequest !== 'function') throw new OwnerAlphaError('deploy-unsupported', 'this gatekeeper takes no administrator requests');
    try { return await ownerKeys.admitAdminRequest(record, kind); }
    catch { throw new OwnerAlphaError('deploy-refused', 'that administrator request was refused'); }
  }

  async function connect(record) {
    const result = await admitted(record, 'public-deploy-connect');
    const subject = result.intent.subject;
    if (subject.site !== site || subject.provider !== service.provider) throw new OwnerAlphaError('deploy-refused', 'that request is for another site or provider');
    const entry = sealKeys.get(subject.sealTo);
    sealKeys.delete(subject.sealTo);
    if (!entry || entry.expiresAt <= now()) throw new OwnerAlphaError('deploy-refused', 'the sealing key expired; try again');
    let bytes;
    try { bytes = await openSealed(entry.privateKey, subject.sealed, publicDeploySealContext(subject)); }
    catch { throw new OwnerAlphaError('deploy-refused', 'the sealed token could not be opened'); }
    let token;
    try { token = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new OwnerAlphaError('public-deploy-token-invalid', 'that does not look like a token'); }
    finally { bytes.fill(0); }
    return service.saveCredential({ token, target: subject.target, publicBaseUrl: subject.publicBaseUrl });
  }

  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    const reply = (value) => socket.end(`${JSON.stringify(value)}\n`, () => socket.destroy());
    const timer = setTimeout(() => { stop(); reply({ ok: false, code: 'deploy-invalid-request' }); }, READ_TIMEOUT_MS);
    const stop = readFrame(socket, async (text) => {
      clearTimeout(timer);
      const request = parseRequest(text);
      if (request === null) return reply({ ok: false, code: 'deploy-invalid-request' });
      let result;
      try {
        switch (request.op) {
          case 'status': {
            // The branch head this publisher holds, so a redeploy can name it.
            const held = typeof deployJob?.head === 'function' ? await deployJob.head().catch(() => null) : null;
            result = { ...await service.status(), head: held, queueFaults: await quarantinedFiles() };
            break;
          }
          case 'seal-key': result = await issueSealKey(); break;
          case 'redeploy-challenge': result = await issueRedeployChallenge(); break;
          case 'connect': result = await connect(request.record); break;
          case 'disconnect': await admitted(request.record, RECORD_OPS.disconnect); result = await service.disconnect(); break;
          case 'rollback': {
            const subject = (await admitted(request.record, RECORD_OPS.rollback)).intent.subject;
            if (subject.site !== site) throw new OwnerAlphaError('deploy-refused', 'that request is for another site');
            result = await service.rollback({ target: subject.target, expectedActive: subject.expectedActive, restore: subject.restore });
            break;
          }
          case 'redeploy': {
            const subject = (await admitted(request.record, RECORD_OPS.redeploy)).intent.subject;
            await consumeChallenge(subject);
            const status = await service.status();
            if (subject.site !== site || JSON.stringify(subject.target) !== JSON.stringify(status.target)) {
              throw new OwnerAlphaError('deploy-refused', 'that request is for another public website');
            }
            if (typeof deployJob.redeploy !== 'function') throw new OwnerAlphaError('deploy-unsupported', 'no redeploy here');
            // Never beside queued work: the redeploy takes the drainer's place.
            await locked(async () => {
              if (draining) throw new OwnerAlphaError('deploy-busy', 'a public deployment is running; try again shortly');
              draining = true;
            });
            try {
              result = await deployJob.redeploy(subject.commit, { provider: service.provider, target: subject.target,
                publicBaseUrl: status.publicBaseUrl }, subject.generation,
                { expectArtifactDigest: subject.expectArtifactDigest ?? null, dryRun: subject.dryRun === true });
            } finally {
              await locked(async () => {
                draining = false;
                if (await waitingEntry() !== null || (claimFile !== null && await readEntry(claimFile) !== null)) startDrainer();
              });
            }
            break;
          }
          default: result = await deploy(request.jobId);
        }
      } catch (error) {
        const code = error instanceof OwnerAlphaError && DEPLOY_CODES.includes(error.code) ? error.code : publicDeployCode(error);
        return reply({ ok: false, code });
      }
      if (!socket.destroyed) reply({ ok: true, result });
    }, () => { clearTimeout(timer); reply({ ok: false, code: 'deploy-invalid-request' }); }, { maxBytes: MAX_DEPLOY_REQUEST_BYTES });
  });
  server.on('error', () => {});
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: address, backlog: 8 }, () => { server.off('error', reject); resolve(); });
  });
  await restrictSocket(address, uid, socketGroup);
  // After a restart: settle a journaled activation, then run every claimed
  // (unacknowledged) and waiting job.
  Promise.resolve().then(async () => {
    await service.reconcile?.().catch(() => {});
    await locked(async () => { if (!draining) startDrainer(); });
  });
  return Object.freeze({
    address,
    draining: () => draining,
    async close() {
      closed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      await new Promise((resolve) => server.close(resolve));
      try { await unlink(address); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    },
  });
}

export const DEPLOY_TIMEOUT_MS = 15 * 60_000;
export const CONTROL_TIMEOUT_MS = 60_000;
export const deployTimeoutMs = (op) => (['deploy', 'redeploy'].includes(op) ? DEPLOY_TIMEOUT_MS : CONTROL_TIMEOUT_MS);

/** Ask the publisher one public deployment question. Never sends or receives a credential in the clear. */
export function deployRequest({ socketPath, op, record, jobId, timeoutMs = deployTimeoutMs(op) }) {
  const fields = { record, jobId };
  const frame = DEPLOY_OPERATIONS.includes(op) ? requestFrame(op, fields) : null;
  if (frame === null || parseRequest(frame) === null || Buffer.byteLength(frame) >= MAX_DEPLOY_REQUEST_BYTES) {
    return Promise.reject(new OwnerAlphaError('deploy-invalid-request', 'invalid public deployment request'));
  }
  const address = deploySocketPath(socketPath);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: address });
    let settled = false;
    const settle = (action, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopReading();
      socket.destroy();
      action(value);
    };
    const unavailable = () => settle(reject, new OwnerAlphaError('publisher-unavailable', 'the publisher is not running'));
    const invalid = () => settle(reject, new OwnerAlphaError('public-deploy-failed', 'publisher answer was invalid'));
    const timer = setTimeout(unavailable, timeoutMs);
    const stopReading = readFrame(socket, (text) => {
      let value;
      try { value = JSON.parse(text); } catch { return invalid(); }
      if (value?.ok === true && value.result && typeof value.result === 'object') return settle(resolve, value.result);
      if (value?.ok === false && DEPLOY_CODES.includes(value.code)) {
        return settle(reject, new OwnerAlphaError(value.code, 'the publisher refused or could not finish that'));
      }
      return invalid();
    }, invalid, { maxBytes: MAX_DEPLOY_RESPONSE_BYTES });
    socket.once('connect', () => socket.write(`${frame}\n`));
    socket.once('error', unavailable);
    socket.once('end', unavailable);
    socket.once('close', unavailable);
  });
}
