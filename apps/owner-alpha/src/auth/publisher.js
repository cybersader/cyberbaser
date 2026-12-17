// The authentication process gets this client, never the general owner socket.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { canonicalJson, fromB64url, parseUniqueJson, sha256Hex, verifyEnrollmentStatement } from '../../../../packages/signed-intent/src/index.js';
import { exact, requireEnrollment as check } from '../publisher/enrollment-policy.js';
import { readFrame, validSocketPath } from '../publisher/protocol.js';

export const random = () => randomBytes(32).toString('base64url');
const maxBytes = 65536;
export function authPublisher(address) {
  check(validSocketPath(address));
  function call(op, request) {
    const frame = canonicalJson({ v: 1, op, request }) + '\n';
    check(Buffer.byteLength(frame) <= maxBytes);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(address);
      const fail = () => { socket.destroy(); reject(new Error('Publisher unavailable')); };
      const timer = setTimeout(fail, 6000);
      socket.once('close', () => { clearTimeout(timer); fail(); });
      socket.once('error', fail);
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
  }
  return Object.freeze(Object.fromEntries(['review', 'startFlow', 'registrationOptions', 'assertionOptions',
    'submitEvidence', 'ringView', 'ringPage'].map((op) => [op, (request) => call(op, request)])));
}

export async function verifiedReview(policy, review, { ref, B }, now) {
  const { installationId, publisher, nodeId } = policy;
  const result = await verifyEnrollmentStatement({ body: review.body, signature: review.signature, ref, B,
    statementKind: 'admin-enrollment-review', installationId, publisher, nodeId, kind: policy.provider.kind,
    policyDigest: sha256Hex(canonicalJson(policy)), clientEndpointId: review.body.C.clientEndpointId, now });
  check(result.ok);
  return result;
}

export async function startReview({ policy, review, B, flow }, now) {
  check(fromB64url(flow, 32));
  return verifiedReview(policy, review, { ref: review.body.ref, B }, now);
}
