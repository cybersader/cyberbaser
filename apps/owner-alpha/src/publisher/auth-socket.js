// One connection, one canonical frame. This is an accept handler, NOT a
// listener. The packaging adapter must supply synchronous SO_PEERCRED lookup
// on the accepted Unix socket, never credentials from a frame or HTTP header.
import { fromB64url, parseEnrollmentJson } from '../../../../packages/signed-intent/src/index.js';
import { exact, hash, requireEnrollment as check } from './enrollment-policy.js';
import { readFrame, READ_TIMEOUT_MS } from './protocol.js';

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
