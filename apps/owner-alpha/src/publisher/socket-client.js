import net from 'node:net';
import { canonicalJson, parseUniqueJson } from '../../../../packages/signed-intent/src/index.js';
import { exact, requireEnrollment as check } from './enrollment-policy.js';
import { readFrame, validSocketPath } from './protocol.js';

const maxBytes = 65536;
export function publisherCall(address) {
  check(validSocketPath(address));
  return function call(op, request) {
    const frame = canonicalJson({ v: 1, op, request }) + '\n';
    check(Buffer.byteLength(frame) <= maxBytes);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(address);
      const fail = () => { socket.destroy(); reject(new Error('Publisher unavailable')); };
      const timer = setTimeout(fail, 6000);
      socket.once('close', () => { clearTimeout(timer); fail(); });
      socket.once('error', fail);
    socket.once('end', fail); // A rejected peer can end without returning a frame.
      readFrame(socket, (text) => {
        try {
          const value = parseUniqueJson(text);
          check(exact(value, ['ok', 'result']) && value.ok === true);
          resolve(value.result);
          socket.destroy();
        } catch { fail(); }
      }, fail, { maxBytes });
      socket.once('connect', () => socket.write(frame));
    });
  };
}
