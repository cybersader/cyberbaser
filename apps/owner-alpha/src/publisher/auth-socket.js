import { lstat, realpath } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { peerUid as kernelUid } from './peer-uid.js';
import { acquireSocket, recordSocket, removeSocket } from './socket-ownership.js';
import { fromB64url, parseEnrollmentJson } from '../../../../packages/signed-intent/src/index.js';
import { exact, hash, requireEnrollment as check } from './enrollment-policy.js';
import { readFrame, READ_TIMEOUT_MS, restrictSocket, validSocketPath } from './protocol.js';

const bootstrap = Object.freeze(['review', 'startFlow', 'registrationOptions', 'assertionOptions', 'submitEvidence']);
const limit = 64 * 1024;
export function createAuthSocket({ ring, authUid, peerUid }) {
  check(Number.isSafeInteger(authUid) && authUid > 0 && typeof peerUid === 'function');
  let active = 0;
  async function dispatch(text) {
    const frame = parseEnrollmentJson(text);
    check(exact(frame, ['v', 'op', 'request']) && frame.v === 1);
    const { op, request } = frame;
    // Each method rechecks phase under the checkpoint lock. Never forward
    // arbitrary properties, even if another API grows a new method.
    if (bootstrap.includes(op)) return ring.enrollment[op](request);
    if (op === 'ringView') {
      check(exact(request, ['challenge', 'nonce']) && fromB64url(request.challenge, 32) && request.nonce === null);
      await ring.enrollment.requirePinned();
      return ring.ringView(request);
    }
    check(op === 'ringPage' && exact(request, ['head', 'offset']) && hash(request.head)
      && Number.isSafeInteger(request.offset) && request.offset >= 0 && request.offset < 1024);
    await ring.enrollment.requirePinned();
    return ring.ringPage(request);
  }
  return function accept(socket) {
    socket.on('error', () => socket.destroy());
    try {
      if (active >= 4 || peerUid(socket) !== authUid) return socket.destroy();
    } catch { return socket.destroy(); }
    active++;
    const reply = (text) => socket.end(`${text}\n`, () => socket.destroy());
    const refuse = () => { clearTimeout(timer); reply('{"ok":false,"code":"refused"}'); };
    const timer = setTimeout(() => { stop(); refuse(); }, READ_TIMEOUT_MS);
    socket.once('close', () => { clearTimeout(timer); active--; });
    const stop = readFrame(socket, async (text) => {
      clearTimeout(timer);
      try {
        const response = JSON.stringify({ ok: true, result: await dispatch(text) });
        if (Buffer.byteLength(response) >= limit) return refuse();
        reply(response);
      } catch { refuse(); }
    }, refuse, { maxBytes: limit });
  };
}

// Both auth links use dedicated directories. Only the serving UID can
// create or replace names. A crash must not strand the next activation.
export async function listenPrivate({ address, group, listen }) {
  const uid = process.getuid();
  check(process.platform === 'linux' && validSocketPath(address) && Number.isSafeInteger(group) && group > 0);
  const directory = path.dirname(address);
  const lock = await acquireSocket(address, BigInt(uid), async () => {
    const info = await lstat(directory);
    check(await realpath(directory) === directory && info.isDirectory() && info.uid === uid && info.gid === group
      && (info.mode & 0o7777) === 0o750);
    return info;
  });
  let server;
  try {
    server = await listen();
    const owned = await restrictSocket(address, uid, group);
    await recordSocket(lock, owned);
    return { server, async close() {
      try {
        await new Promise((resolve) => server.close(resolve));
        await removeSocket(address, owned);
      } finally { await lock.close(); }
    } };
  } catch (error) {
    server?.close();
    await lock.close();
    throw error;
  }
}

export async function startAuthSocket({ ring, address, authUid }) {
  const accept = createAuthSocket({ ring, authUid, peerUid: kernelUid });
  let ready = false;
  const listener = await listenPrivate({ address, group: authUid, listen() {
    const server = net.createServer((socket) => ready ? accept(socket) : socket.destroy());
    return new Promise((resolve, reject) => {
      server.once('error', reject).listen({ path: address, backlog: 8 }, () => resolve(server));
    });
  } });
  ready = true;
  return listener;
}
