// Owner-only Linux setup management. The HTTP identity endpoint exists only on
// the private service stream; the issuer exists only on a separate Unix socket.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';

export const PROOF_PATH = '/setup/identity-v1';
export const token = () => randomBytes(32).toString('base64url');
export const isToken = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
export const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o)
  && Object.keys(o).sort().join(',') === keys.split(',').sort().join(',');
const originFor = (port) => `http://127.0.0.1:${port}`;
const modes = ['setup', 'switching', 'normal-ready'];
const FRAME_LIMIT = 2048;
const statement = (p) => Buffer.from(JSON.stringify(['cyberbaser.setup.identity', 1, p.id, 'setup', p.port,
  p.mode, p.generation, p.nonce]));

export async function privateDirectory(directory, create = false) {
  if (create) await mkdir(directory, { mode: 0o700 }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) throw new Error('private-directory-required');
}

export async function privateFile(file, limit = 8192) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > limit) {
      throw new Error('private-file-required');
    }
    const bytes = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > limit) throw new Error('private-file-too-large');
    return bytes.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

// Called by the trusted installer as the node account, not by the desktop or by HTTP.
// Provisioning never overwrites an installation's identity.
export async function provisionSetupIdentity(directory) {
  await privateDirectory(directory, true);
  const file = path.join(directory, 'identity.json');
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
  const handle = await open(file, 'wx', 0o600).catch((e) => { if (e.code !== 'EEXIST') throw e; return null; });
  if (handle) {
    try { await handle.writeFile(JSON.stringify({ version: 1, id: token(), key })); await handle.sync(); }
    finally { await handle.close(); }
  }
  const identity = await loadIdentity(directory);
  return { id: identity.id, publicKey: createPublicKey(identity.key).export({ format: 'der', type: 'spki' }).toString('base64url') };
}

async function loadIdentity(directory) {
  await privateDirectory(directory);
  const record = JSON.parse(await privateFile(path.join(directory, 'identity.json')));
  if (!exactKeys(record, 'id,key,version') || record.version !== 1 || !isToken(record.id)
    || typeof record.key !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(record.key)) throw new Error('invalid-identity');
  const key = createPrivateKey({ key: Buffer.from(record.key, 'base64url'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('invalid-identity-key');
  return { id: record.id, key };
}

export function verifySetupProof(proof, record, nonce) {
  if (!exactKeys(proof, 'v,id,service,port,mode,generation,nonce,signature') || proof.v !== 1 || proof.service !== 'setup'
    || proof.id !== record.id || proof.port !== record.port || !modes.includes(proof.mode)
    || !isToken(proof.generation) || proof.nonce !== nonce || !isToken(nonce)
    || typeof proof.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) throw new Error('wrong-instance');
  const key = createPublicKey({ key: Buffer.from(record.publicKey, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, statement(proof), key, Buffer.from(proof.signature, 'base64url'))) {
    throw new Error('wrong-instance');
  }
  return proof;
}

let libc;
function sameUid(socket) {
  // Linux SO_PEERCRED supplies kernel credentials, never values from a frame.
  libc ??= dlopen('libc.so.6', { getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
  const credentials = new Int32Array(3), len = new Uint32Array([credentials.byteLength]);
  const fd = socket._handle?.fd;
  return Number.isInteger(fd) && fd >= 0 && libc.symbols.getsockopt(fd, 1, 17, ptr(credentials), ptr(len)) === 0
    && len[0] === credentials.byteLength && credentials[0] > 0 && credentials[1] === process.getuid();
}

export async function connectManagementSocket(directory, service) {
  if (!['service', 'admin'].includes(service)) throw new Error('unsupported-service');
  await privateDirectory(directory);
  const file = path.join(directory, `${service}.sock`);
  const info = await lstat(file);
  if (!info.isSocket() || info.uid !== process.getuid() || (service === 'admin' && (info.mode & 0o777) !== 0o600)) {
    throw new Error('wrong-management-socket');
  }
  return await new Promise((resolve, reject) => {
    const socket = net.connect(file);
    const timer = setTimeout(() => socket.destroy(new Error('management-timeout')), 3000).unref();
    socket.on('error', reject);
    socket.once('close', () => clearTimeout(timer));
    socket.once('connect', () => {
      clearTimeout(timer);
      try { if (!sameUid(socket)) throw new Error('wrong-management-peer'); resolve(socket); }
      catch (error) { socket.destroy(error); }
    });
  });
}

// Public proof requests are bounded even on the private stream. No secrets are
// used as URL parameters here, and arbitrary input is never signed.
// `siteFor(host)` and `forward(site, request)`: on a server with several sites,
// a request for an added site's own address goes to that site unchanged.
// `issueInvitation(slug)`: that site's single-use owner pairing code;
// `revokeInvitation(slug)` closes it again.
export async function startSetupManagement({ directory, port, setupFetch, links, complete, normalFetch = null, issueSignin = null, issuePairing = null,
  siteFor = null, forward = null, issueInvitation = null, revokeInvitation = null }) {
  const { id, key } = await loadIdentity(directory);
  const origin = originFor(port), generation = token();
  let normal = false, window = 0, calls = 0;
  const mode = () => normal ? 'normal-ready' : complete() ? 'switching' : 'setup';
  const sockets = new Set(), issuedRequests = new Set();
  let http;
  const admin = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    try { if (sockets.size > 16 || !sameUid(socket)) return socket.destroy(); } catch { return socket.destroy(); }
    socket.setTimeout(3000, () => socket.destroy());
    let data = Buffer.alloc(0);
    socket.on('data', function frame(chunk) {
      if (data.length + chunk.length > FRAME_LIMIT) return socket.destroy();
      data = Buffer.concat([data, chunk]);
      const split = data.indexOf(10);
      if (split < 0) return;
      socket.off('data', frame);
      if (split !== data.length - 1) return socket.destroy();
      try {
        const req = JSON.parse(data.subarray(0, split).toString('utf8'));
        if (req?.action === 'issue-invitation' || req?.action === 'revoke-invitation') {
          // The administrator's owner invitation for one added site.
          if (!exactKeys(req, 'v,action,id,port,generation,requestId,site') || req.v !== 1 || req.id !== id || req.port !== port
            || req.generation !== generation || !isToken(req.requestId) || typeof req.site !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(req.site)
            || mode() !== 'normal-ready' || typeof issueInvitation !== 'function' || issuedRequests.has(req.requestId) || issuedRequests.size >= 8192) {
            return socket.end(JSON.stringify({ ok: false }));
          }
          issuedRequests.add(req.requestId);
          if (req.action === 'revoke-invitation') {
            return void Promise.resolve(revokeInvitation?.(req.site)).then((revoked) => {
              socket.end(JSON.stringify({ ok: true, requestId: req.requestId, revoked: revoked === true }));
            }, () => socket.end(JSON.stringify({ ok: false })));
          }
          return void Promise.resolve(issueInvitation(req.site)).then(({ code, expiresAt, label }) => {
            socket.end(JSON.stringify({ ok: true, requestId: req.requestId, code, expiresAt, label }));
          }, () => socket.end(JSON.stringify({ ok: false })));
        }
        if (!exactKeys(req, 'v,action,id,port,generation,requestId') || req.v !== 1 || req.id !== id || req.port !== port
          || req.generation !== generation || !isToken(req.requestId) || !['issue-setup', 'revoke-setup', 'issue-signin', 'issue-pairing'].includes(req.action)) {
          return socket.end(JSON.stringify({ ok: false }));
        }
        if (req.action === 'revoke-setup') return socket.end(JSON.stringify({ ok: true, revoked: links.revoke(req.requestId) }));
        const issue = req.action === 'issue-setup' ? mode() === 'setup' && links.issue
          : mode() === 'normal-ready' && (req.action === 'issue-signin' ? issueSignin : issuePairing);
        if (typeof issue !== 'function' || issuedRequests.has(req.requestId) || issuedRequests.size >= 8192) {
          return socket.end(JSON.stringify({ ok: false }));
        }
        issuedRequests.add(req.requestId);
        const issued = issue(req.requestId);
        socket.end(JSON.stringify({ ok: true, requestId: req.requestId, ...issued }));
      } catch { socket.end(JSON.stringify({ ok: false })); }
    });
  });
  const adminPath = path.join(directory, 'admin.sock'), servicePath = path.join(directory, 'service.sock');
  const close = async () => {
    http?.stop(true);
    for (const socket of sockets) socket.destroy();
    if (admin.listening) await new Promise((resolve) => admin.close(resolve));
  };
  try {
    for (const name of ['admin', 'service']) {
      // The node's directory is private. Clear crash leftovers only after
      // confirming the exact socket is no longer serving, never on an auth error.
      try { const s = await connectManagementSocket(directory, name); s.destroy(); throw new Error('management-already-running'); }
      catch (error) {
        if (error.code === 'ECONNREFUSED') await unlink(path.join(directory, `${name}.sock`));
        else if (error.code !== 'ENOENT') throw error;
      }
    }
    await new Promise((resolve, reject) => {
      admin.once('error', reject);
      admin.listen(adminPath, resolve);
    });
    const { chmod } = await import('node:fs/promises');
    await chmod(adminPath, 0o600);
    http = Bun.serve({ unix: servicePath, idleTimeout: 15, async fetch(request) {
      const url = new URL(request.url);
      if (normal && siteFor !== null && url.origin !== origin) {
        const site = request.headers.get('host') === url.host ? siteFor(url.host) : null;
        if (site !== null && url.pathname !== PROOF_PATH) return forward(site, request);
      }
      if (url.origin !== origin || request.headers.get('host') !== new URL(origin).host) return new Response(null, { status: 421 });
      if (url.pathname === PROOF_PATH) {
        const nonce = url.search.slice(1);
        if (request.method !== 'GET' || !isToken(nonce) || request.headers.has('cookie')) return new Response(null, { status: 400 });
        const second = Math.floor(performance.now() / 1000);
        if (second !== window) { window = second; calls = 0; }
        if (++calls > 64) return new Response(null, { status: 429 });
        const proof = { v: 1, id, service: 'setup', port, mode: mode(), generation, nonce };
        return Response.json({ ...proof, signature: sign(null, statement(proof), key).toString('base64url') },
          { headers: { 'Cache-Control': 'no-store' } });
      }
      if (normal) return normalFetch === null ? new Response(null, { status: 404 }) : normalFetch(request);
      return setupFetch(request); // exact original Host / Origin / session / CSRF rules
    } });
    await chmod(servicePath, 0o600);
  } catch (error) { await close(); throw error; }
  return Object.freeze({
    markNormal(runtime = null) {
      if (!complete() || normal) throw new Error('setup-incomplete');
      // Warm setup keeps this socket and its verified identity through the
      // handover. Switch all the handlers together only after recovery.
      if (runtime !== null) {
        if (![runtime.managementFetch, runtime.issueManagedSignin, runtime.issuePairing].every((handler) => typeof handler === 'function')) {
          throw new Error('normal-management-unavailable');
        }
        normalFetch = runtime.managementFetch;
        issueSignin = runtime.issueManagedSignin;
        issuePairing = runtime.issuePairing;
      }
      normal = true;
    }, close,
  });
}

// The fixed remote connector is a byte stream adapter, not a shell or port router.
export async function runSetupConnector(directory, action) {
  const socket = await connectManagementSocket(directory, action);
  socket.on('error', () => { process.stdin.pause(); });
  if (action === 'admin') {
    process.stdin.pipe(socket, { end: false });
    // A request is explicitly framed. Keep the connection writable until the
    // service replies; SSH's stdin EOF is not the invitation protocol boundary.
  } else process.stdin.pipe(socket);
  socket.pipe(process.stdout, { end: false });
  await new Promise((resolve) => socket.once('close', resolve));
  process.stdin.pause();
}

export function recordKey(record) { return createHash('sha256').update(record.id).digest('hex').slice(0, 20); }
