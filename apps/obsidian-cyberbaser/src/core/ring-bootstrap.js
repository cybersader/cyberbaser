// Installed-client bootstrap primitive. Only `history` and `fingerprint`
// can be sent to the administrator. The client keeps the device key in its
// own key store and presents the recovery kit for offline custody separately.
import { DEFAULT_RING_POLICY, ringEntryBytes, ringEntryHash, ringKeyId } from '../../../../packages/signed-intent/src/ring.js';
import { b64url } from '../../../../packages/signed-intent/src/webcrypto.js';

export async function createRingDevice({ forWrapping = false } = {}) {
  const subtle = globalThis.crypto.subtle;
  const pair = await subtle.generateKey('Ed25519', forWrapping, ['sign', 'verify']);
  const key = { type: 'ed25519', publicKey: await publicKey(pair) };
  return { ...key, keyId: await ringKeyId(key), privateKey: pair.privateKey };
}

const publicKey = async (pair) => b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
export const deviceRecord = ({ type, publicKey }) => ({ type, publicKey });

export async function signRingEntry(unsigned, privateKey) {
  const signature = b64url(new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, ringEntryBytes(unsigned))));
  return { ...unsigned, signature };
}

export async function prepareRecoveryKit() {
  const subtle = globalThis.crypto.subtle;
  const kitPair = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const recoveryKey = await publicKey(kitPair);
  const kitBytes = new Uint8Array(await subtle.exportKey('pkcs8', kitPair.privateKey));
  try { return { recoveryKey, recoveryKit: b64url(kitBytes) }; }
  finally { kitBytes.fill(0); }
}

export async function createGenesis({ sites, approvalStrength = DEFAULT_RING_POLICY.approvalStrength, device, recoveryKey }) {
  const unsigned = { v: 1, ringId: null, seq: 0, prev: null, kind: 'genesis', signer: device.keyId,
    body: { device: deviceRecord(device), recoveryKey,
      policy: { ...DEFAULT_RING_POLICY, approvalStrength, sites: [...sites].sort() } } };
  const genesis = await signRingEntry(unsigned, device.privateKey);
  return { history: [genesis], fingerprint: await ringEntryHash(genesis) };
}

export async function createFirstOwnerRing({ sites, approvalStrength, device = null }) {
  device ??= await createRingDevice();
  const { recoveryKey, recoveryKit } = await prepareRecoveryKit();
  const publicHandoff = await createGenesis({ sites, approvalStrength, device, recoveryKey });
  return { publicHandoff, device, recoveryKit };
}
