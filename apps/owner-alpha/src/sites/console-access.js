// Console access: how a request to the server's admin console proves it
// comes from the server administrator (a device in site 1's key ring).
//
// A provider is a vendor-neutral module:
//   { id, accepts(proof) -> boolean,
//     admit(proof) -> Promise<{ ok: true, kind, subject, actor, digest, record } | { ok: false, code }> }
// Every admitted request has the same shape, whatever proved it, and ends in
// the same site functions the Sites page calls (sites/host.js), so the two
// paths never diverge.
//
// Today: 'ring-intent', a ring-signed admin intent carried over Iroh from the
// Obsidian plugin (desktop or a browser workspace). Later, an optional HTTPS
// route with a passkey (for example a Better Auth provider) plugs in here: it
// maps its own verified session to an admitted request, and is off unless the
// administrator turns it on. Nothing here opens a listener.
import { admitAdminIntent } from '../../../../packages/signed-intent/src/admin-intent.js';

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createConsoleAccess({ providers }) {
  if (!Array.isArray(providers) || providers.length === 0) throw new TypeError('console access needs at least one provider');
  const ids = new Set();
  for (const provider of providers) {
    if (typeof provider?.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(provider.id) || ids.has(provider.id)
      || typeof provider.accepts !== 'function' || typeof provider.admit !== 'function') throw new TypeError('invalid console access provider');
    ids.add(provider.id);
  }
  const list = Object.freeze([...providers]);
  return Object.freeze({
    providers: Object.freeze([...ids]),
    async admit(proof) {
      // Exactly one provider may claim a proof; ambiguity is a refusal.
      const matching = list.filter((provider) => { try { return provider.accepts(proof) === true; } catch { return false; } });
      if (matching.length !== 1) return Object.freeze({ ok: false, code: 'no-provider' });
      let result;
      try { result = await matching[0].admit(proof); } catch { return Object.freeze({ ok: false, code: 'provider-failed' }); }
      if (result?.ok !== true) return Object.freeze({ ok: false, code: typeof result?.code === 'string' ? result.code : 'refused' });
      return Object.freeze({ ...result, actor: Object.freeze({ ...result.actor, provider: matching[0].id }) });
    },
  });
}

/**
 * The ring-intent provider. `readRing()` returns { admin, state, recoveryObserved }:
 * site 1's gatekeeper identity and its verified ring state, read fresh per request.
 * `nonces` is the node's one-use admin challenge book.
 */
export function ringIntentAccess({ readRing, nonces, now = Date.now }) {
  return Object.freeze({
    id: 'ring-intent',
    accepts: (proof) => plain(proof) && Object.keys(proof).sort().join(',') === 'intent,signature',
    async admit(proof) {
      const { admin, state, recoveryObserved = false } = await readRing();
      const result = await admitAdminIntent({ intent: proof.intent, signature: proof.signature, ring: state, admin, now: now(),
        consume: (nonce) => nonces.consume(nonce, now()), recoveryObserved });
      if (!result.ok) return result;
      return { ok: true, kind: result.intent.kind, subject: result.intent.subject, digest: result.digest,
        actor: { keyId: result.keyId }, record: { intent: result.intent, signature: proof.signature } };
    },
  });
}
