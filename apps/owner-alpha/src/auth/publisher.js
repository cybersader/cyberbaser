// The authentication process gets this client, never the general owner socket.
import { publisherCall } from '../publisher/socket-client.js';
import { randomBytes } from 'node:crypto';
import { canonicalJson, fromB64url, sha256Hex, verifyEnrollmentStatement } from '../../../../packages/signed-intent/src/index.js';
import { requireEnrollment as check } from '../publisher/enrollment-policy.js';

export const random = () => randomBytes(32).toString('base64url');
export function authPublisher(address) {
  const call = publisherCall(address);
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
