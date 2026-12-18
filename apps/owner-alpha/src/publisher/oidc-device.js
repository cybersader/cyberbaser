// Publisher-only RFC 8628 transport. No discovery, token forwarding, browser
// callbacks or request-selected URLs. All calls run outside the checkpoint lock.
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { parseUniqueJson } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { requireEnrollment as check, time } from './enrollment-policy.js';

async function authentication(oauth, ref) {
  if (!ref) return oauth.None();
  let secret;
  if (ref.file) {
    check(await realpath(ref.file) === ref.file);
    const handle = await open(ref.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      check(stat.isFile() && stat.nlink === 1 && stat.uid === 0 && !(stat.mode & 0o027) && stat.size <= 4096);
      secret = (await handle.readFile('utf8')).trimEnd();
    } finally { await handle.close(); }
  } else secret = process.env[ref.env];
  check(typeof secret === 'string' && /^[!-~]{1,4096}$/u.test(secret));
  return oauth.ClientSecretBasic(secret);
}

function bounded(fetcher, endpoint) {
  return async (url, options) => {
    check(String(url) === new URL(endpoint).href && options.method === 'POST');
    const response = await fetcher(url, { ...options, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(4000) });
    check(!response.redirected && (!response.url || response.url === String(url)) && [200, 400].includes(response.status)
      && /^application\/json(?:;|$)/iu.test(response.headers.get('content-type'))
      && Number(response.headers.get('content-length')) <= 65536);
    const bytes = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      check(total <= 65536);
      bytes.push(chunk);
    }
    const buffer = Buffer.concat(bytes);
    parseUniqueJson(buffer); // before oauth4webapi's JSON parser can drop duplicates
    return new Response(buffer, { status: response.status, headers: { 'content-type': response.headers.get('content-type') ?? '' } });
  };
}

export async function deviceRequest({ provider: p }, fetcher = fetch, grant = null) {
  const oauth = await import('oauth4webapi');
  const as = { issuer: p.iss, device_authorization_endpoint: p.deviceAuthorizationEndpoint, token_endpoint: p.tokenEndpoint,
    id_token_signing_alg_values_supported: p.algorithms };
  const client = { client_id: p.clientId, require_auth_time: true };
  if (grant) client[oauth.clockSkew] = Math.floor(grant.at / 1000) - Math.floor(Date.now() / 1000);
  const auth = await authentication(oauth, p.clientSecret);
  if (!grant) {
    const response = await oauth.deviceAuthorizationRequest(as, client, auth, { scope: 'openid' },
      { [oauth.customFetch]: bounded(fetcher, p.deviceAuthorizationEndpoint) });
    const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri,
      verification_uri_complete: complete, expires_in: seconds, interval: intervalSeconds = 5 } =
      await oauth.processDeviceAuthorizationResponse(as, client, response);
    check(time(seconds) && time(intervalSeconds) && deviceCode.length <= 4096 && !userCode.includes(deviceCode)
      && !verificationUri.includes(deviceCode) && !complete?.includes(deviceCode));
    return { deviceCode, seconds, display: { userCode, verificationUri, intervalSeconds,
      ...(complete === undefined ? {} : { verificationUriComplete: complete }) } };
  }
  const response = await oauth.deviceCodeGrantRequest(as, client, auth, grant.deviceCode,
    { [oauth.customFetch]: bounded(fetcher, p.tokenEndpoint) });
  let idToken;
  try {
    const tokens = await oauth.processDeviceCodeResponse(as, client, response);
    idToken = tokens.id_token;
    delete tokens.access_token;
    delete tokens.refresh_token;
    delete tokens.id_token;
  } catch (error) {
    if (error instanceof oauth.ResponseBodyError && response.status === 400) {
      switch (error.error) {
        case 'authorization_pending': return { state: 'pending' };
        case 'slow_down': return { state: 'slow-down' };
        case 'expired_token': return { state: 'expired' };
        case 'access_denied': return { state: 'denied' };
      }
    }
    throw error;
  }
  check(typeof idToken === 'string' && idToken.length <= 32768);
  const keys = await grant.getKeys();
  // Give both verifiers exactly the same locally validated key set. In
  // particular, a kid miss must not cause discovery or a second network read.
  await oauth.validateApplicationLevelSignature(as, response, {
    [oauth.jwksCache]: { jwks: keys, uat: Math.floor(Date.now() / 1000) },
    [oauth.customFetch]: async () => check(false),
  });
  return { idToken, keys };
}
