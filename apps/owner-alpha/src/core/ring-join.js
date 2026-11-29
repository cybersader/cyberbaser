import { parsePairingCode } from './pairing.js';
import { fromB64url } from '../../../../packages/signed-intent/src/webcrypto.js';

const HASH = /^[0-9a-f]{64}$/u;
const ID = /^[0-9a-f]{32}$/u;
const WINDOW_MS = 5 * 60_000;
const MAX_INVITES = 16;

// Public, expiring rendezvous only. The site app never sees the QR join secret
// and cannot approve or sign a ring change. The existing device verifies the MAC.
export function createRingJoinRelay({ pairing, now = Date.now }) {
  const invites = new Map();
  const comparisons = new Map();
  function sweep() {
    for (const [id, invite] of invites) if (now() >= invite.until) invites.delete(id);
    for (const [sender, item] of comparisons) if (now() >= item.expiresAt) comparisons.delete(sender);
  }
  function read(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('invalid invite');
    sweep();
    const invite = invites.get(id);
    if (!invite) throw new Error('invite unavailable');
    return invite;
  }
  return Object.freeze({
    requestComparison(sender, code) {
      sweep();
      const parts = typeof code === 'string' && code.length <= 256 ? code.split('.') : [];
      if (parts.length !== 4 || parts[0] !== 'cb-ring1' || !HASH.test(parts[1]) || !HASH.test(parts[2]) || !fromB64url(parts[3], 32)
        || (!comparisons.has(sender) && comparisons.size >= MAX_INVITES)) throw new Error('invalid comparison request');
      const expiresAt = now() + WINDOW_MS;
      comparisons.set(sender, { code, publisher: parts[1], fingerprint: parts[2], expiresAt });
      return { expiresAt };
    },
    listComparisons(reader, { publisher, fingerprint }) {
      sweep();
      return { requests: [...comparisons.entries()].filter(([sender, item]) => sender !== reader
        && item.publisher === publisher && item.fingerprint === fingerprint).map(([, { code, expiresAt }]) => ({ code, expiresAt })) };
    },
    start(host) {
      sweep();
      if (invites.size >= MAX_INVITES) throw new Error('too many invitations');
      const result = pairing.start({ kind: 'owner-device', access: 'full', label: 'Phone', confirm: 'in-hand' });
      const { enrollmentId } = parsePairingCode(result.code);
      invites.set(enrollmentId, { host, until: result.expiresAt + WINDOW_MS, request: null });
      return result;
    },
    submit(id, sender, { publicKey, mac }) {
      const invite = read(id);
      const paired = pairing.get(id);
      if (paired?.state !== 'enrolled' || paired.keyId !== sender || invite.request !== null
        || !fromB64url(publicKey, 32) || typeof mac !== 'string' || !HASH.test(mac)) throw new Error('invalid join request');
      invite.request = { publicKey, mac };
      return { ok: true };
    },
    read(id, host) {
      const invite = read(id);
      if (invite.host !== host) throw new Error('invite unavailable');
      return { request: invite.request };
    },
  });
}
