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
//   rollback    {record}         ring-signed public-deploy-rollback
//   deploy      {jobId}          build and deploy the public site of one completed job;
//                                while one runs, the newest request waits in
//                                queue.json and runs next (answer: queued)
// The node relays sealed bytes it cannot open; only this process opens them.
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import net from 'node:net';
import { openSealed, publicDeploySealContext } from '../../../../../packages/signed-intent/src/admin-intent.js';
import { OwnerAlphaError, fail } from '../../errors.js';
import { validateJobId } from '../../job-state.js';
import { READ_TIMEOUT_MS, readFrame, restrictSocket, validSocketPath } from '../protocol.js';
import { PUBLIC_DEPLOY_CODES, publicDeployCode } from './index.js';

export const DEPLOY_OPERATIONS = Object.freeze(['status', 'seal-key', 'connect', 'disconnect', 'rollback', 'deploy']);
export const MAX_DEPLOY_REQUEST_BYTES = 16 * 1024;
export const MAX_DEPLOY_RESPONSE_BYTES = 64 * 1024;
const RECORD_OPS = Object.freeze({ connect: 'public-deploy-connect', disconnect: 'public-deploy-disconnect', rollback: 'public-deploy-rollback' });
export const DEPLOY_CODES = Object.freeze([...PUBLIC_DEPLOY_CODES, 'deploy-invalid-request', 'deploy-unsupported', 'deploy-refused',
  'deploy-busy', 'publisher-job-not-admitted', 'public-deploy-superseded', 'publication-evidence-missing']);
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
export async function startDeployControl({ socketPath, service, ownerKeys, deployJob, site, queueFile = null, uid = process.getuid(), socketGroup = null,
  now = Date.now, onDrained = () => {} }) {
  const address = deploySocketPath(socketPath);
  try {
    const present = await lstat(address);
    if (!present.isSocket() || present.uid !== uid) fail('publisher-socket-in-use', 'deploy control path is occupied');
    await unlink(address);
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const sealKeys = new Map();
  let running = null;

  // The newest waiting job, kept on disk so a restart does not lose it.
  async function writeQueue(jobId) {
    if (queueFile === null) return;
    const temporary = `${queueFile}.${process.pid}.tmp`;
    const handle = await open(temporary, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify({ v: 1, jobId })); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, queueFile);
  }
  async function takeQueue() {
    if (queueFile === null) return null;
    let jobId = null;
    try { jobId = validateJobId(JSON.parse(await readFile(queueFile, 'utf8')).jobId); } catch { jobId = null; }
    await unlink(queueFile).catch(() => {});
    return jobId;
  }
  // Run one job, then every job that queued meanwhile (only the newest is kept).
  function runFrom(jobId) {
    const first = deployJob(jobId);
    running = (async () => {
      await first.catch(() => {});
      for (let next = await takeQueue(); next !== null; next = await takeQueue()) await deployJob(next).catch(() => {});
    })().finally(() => { running = null; onDrained(); });
    return first;
  }
  async function deploy(jobId) {
    if (running !== null) {
      await writeQueue(jobId);
      return { state: 'queued', jobId };
    }
    return runFrom(jobId);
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
          case 'status': result = await service.status(); break;
          case 'seal-key': result = await issueSealKey(); break;
          case 'connect': result = await connect(request.record); break;
          case 'disconnect': await admitted(request.record, RECORD_OPS.disconnect); result = await service.disconnect(); break;
          case 'rollback': {
            const subject = (await admitted(request.record, RECORD_OPS.rollback)).intent.subject;
            if (subject.site !== site) throw new OwnerAlphaError('deploy-refused', 'that request is for another site');
            result = await service.rollback({ target: subject.target, expectedActive: subject.expectedActive, restore: subject.restore });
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
  // After a restart: settle a journaled activation, then run a waiting job.
  Promise.resolve().then(async () => {
    await service.reconcile?.().catch(() => {});
    const waiting = await takeQueue();
    if (waiting !== null && running === null) runFrom(waiting).catch(() => {});
  });
  return Object.freeze({
    address,
    idle: () => running ?? Promise.resolve(),
    async close() {
      await new Promise((resolve) => server.close(resolve));
      try { await unlink(address); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    },
  });
}

/** Ask the publisher one public deployment question. Never sends or receives a credential in the clear. */
export function deployRequest({ socketPath, op, record, jobId, timeoutMs = op === 'deploy' ? 15 * 60_000 : 60_000 }) {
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
