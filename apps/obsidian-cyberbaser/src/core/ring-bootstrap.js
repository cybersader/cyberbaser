// Installed-client bootstrap primitive. Only `history` and `fingerprint`
// can be sent to the administrator. The client keeps the device key in its
// own key store and presents the recovery kit for offline custody separately.
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../../packages/signed-intent/src/ring.js';
import { b64url } from '../../../../packages/signed-intent/src/webcrypto.js';

export async function createFirstOwnerRing({ sites, approvalStrength = DEFAULT_RING_POLICY.approvalStrength }) {
  const subtle = globalThis.crypto.subtle;
  const devicePair = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const kitPair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const publicKey = async (pair) => b64url(new Uint8Array(await subtle.exportKey('raw', pair.publicKey)));
  const device = { type: 'ed25519', publicKey: await publicKey(devicePair) };
  const signer = await ringKeyId(device);
  const unsigned = { v: 1, ringId: null, seq: 0, prev: null, kind: 'genesis', signer,
    body: { device, recoveryKey: await publicKey(kitPair), policy: { ...DEFAULT_RING_POLICY, approvalStrength, sites: [...sites].sort() } } };
  const signature = b64url(new Uint8Array(await subtle.sign('Ed25519', devicePair.privateKey, ringEntryBytes(unsigned))));
  const genesis = { ...unsigned, signature };
  return {
    // This object is the public handoff. It excludes both private keys.
    publicHandoff: { history: [genesis], fingerprint: await ringEntryHash(genesis) },
    device: { keyId: signer, privateKey: devicePair.privateKey, ...device },
    recoveryKit: b64url(new Uint8Array(await subtle.exportKey('pkcs8', kitPair.privateKey))),
  };
}
