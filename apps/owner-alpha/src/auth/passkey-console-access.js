import { admitConsoleRead, canonicalJson, validateConsoleRead, verifyStatement } from '../../../../packages/signed-intent/src/index.js';
import { verifyRing } from '../../../../packages/signed-intent/src/ring.js';
import { exact, requireEnrollment as check } from '../publisher/enrollment-policy.js';
import { random } from './publisher.js';

// Pages carry no authority. Fold the entire history against a challenge-bound
// publisher signature. Never infer recovery observations from client time.
export async function freshRing(publisher, key, now) {
  const challenge = random();
  const { body, signature } = await publisher.ringView({ challenge, nonce: null });
  check(exact(body, ['v', 'kind', 'publisher', 'challenge', 'nonce', 'head']) && body.v === 1
    && body.kind === 'owner-ring-view' && body.publisher === key && body.challenge === challenge && body.nonce === null
    && verifyStatement(body, signature, key) && Number.isSafeInteger(body.head.seq) && body.head.seq >= 0 && body.head.seq < 1024);
  const entries = [];
  while (entries.length <= body.head.seq) {
    const page = await publisher.ringPage({ head: body.head.hash, offset: entries.length });
    check(Array.isArray(page.entries) && page.entries.length && entries.length + page.entries.length <= body.head.seq + 1);
    entries.push(...page.entries);
  }
  const folded = await verifyRing(entries, { anchor: body.head, now: now() });
  check(folded.ok && canonicalJson(folded.state.head) === canonicalJson(body.head) && folded.state.pendingRecovery === null);
  return folded.state;
}

// Register only on the separate read dispatcher. Even a well-signed proof
// cannot choose a verb, an arbitrary read, another site or its own certificate.
export function passkeySessionAccess({ pins, authPublicKey, readRing, lookup, consume, now = Date.now }) {
  const accepts = (proof) => exact(proof, ['request', 'signature']) && proof.request?.kind === 'console-read'
    && proof.request.subject === 'site-1' && proof.request.read === 'redacted-status';
  return Object.freeze({ id: 'passkey-session', accepts,
    async admit(proof) {
      try {
        check(accepts(proof));
        const request = validateConsoleRead(proof.request);
        const signature = proof.signature;
        const ring = await readRing();
        const { certificate, certificateSignature } = lookup(request.certificateDigest);
        return await admitConsoleRead({ ...pins, request, signature, authPublicKey, certificate, certificateSignature,
          ring, consume, now: now() });
      } catch { return { ok: false, code: 'read-refused' }; }
    },
  });
}
