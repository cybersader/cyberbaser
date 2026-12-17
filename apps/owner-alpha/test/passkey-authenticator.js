// Virtual ES256 authenticator with real COSE, CBOR, UP/UV and counters.
import { sign } from 'node:crypto';
import { sha256 } from '../../../packages/signed-intent/src/index.js';
import { b64, ec, origin, passkey, token } from './enrollment-fixture.js';

export async function authenticator(principal) {
  await import('reflect-metadata');
  const { isoCBOR } = await import('@simplewebauthn/server/helpers');
  const { x, y } = ec.publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const id = token(88);
  const credential = { id, rawId: id, type: 'public-key', clientExtensionResults: {} };
  let counter = 0;
  const authData = (flags) => Buffer.concat([sha256(passkey.rpId), Buffer.from([flags, 0, 0, 0, ++counter])]);
  const client = (type, challenge) => JSON.stringify({ type, challenge, origin, crossOrigin: false });
  function register(options) {
    const attested = Buffer.concat([authData(0x45), Buffer.alloc(16), Buffer.from([0, 32]), Buffer.from(id, 'base64url'), cose]);
    const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', attested]]));
    return { ...credential, response: { attestationObject: b64(attestation), clientDataJSON: b64(client('webauthn.create', options.challenge)) } };
  }
  function get(options, uv = true) {
    if (options.userVerification !== 'required') throw Error('UV not requested');
    const text = client('webauthn.get', options.challenge);
    const data = authData(uv ? 5 : 1);
    const signature = sign('sha256', Buffer.concat([data, sha256(text)]), ec.privateKey);
    return { ...credential, response: { clientDataJSON: b64(text), authenticatorData: b64(data), signature: b64(signature), userHandle: principal } };
  }
  return { id, principal, publicKey: b64(cose), register, get };
}
