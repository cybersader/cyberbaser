import * as oauth from 'oauth4webapi';
import { fromB64url, oidcNonce as deriveOidcNonce, parseUniqueJson } from '../../../../packages/signed-intent/src/index.js';
import { exact, requireEnrollment as check, validateBootstrapPolicy, validateJwks } from '../publisher/enrollment-policy.js';
import { startReview } from './publisher.js';

// Do not follow redirects, accept duplicate JSON names, buffer an unbounded
// response or let discovery select another endpoint (including mTLS aliases).
function bounded(fetcher, expected, validate = () => {}) {
  return async (url, init) => {
    check(url === expected);
    const response = await fetcher(url, { ...init, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(4000) });
    check(response.status === 200 && !response.redirected && (!response.url || response.url === expected)
      && /^application\/(?:json|jwk-set\+json)(?:;|$)/iu.test(response.headers.get('content-type')));
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      check(size <= 65536);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    validate(parseUniqueJson(bytes));
    return new Response(bytes, { headers: { 'content-type': 'application/json' } });
  };
}

export function oidcBootstrap({ fetcher = fetch, clientSecret, now = Date.now } = {}) {
  const clientAuth = clientSecret === undefined ? oauth.None() : oauth.ClientSecretBasic(clientSecret);
  const live = new WeakSet();
  return Object.freeze({
    id: 'oidc-bootstrap', kind: 'oidc',
    isConfigured: (policy) => validateBootstrapPolicy(policy).provider.kind === 'oidc',
    async start(input) {
      const { policy, B, flow } = input;
      const p = policy.provider;
      const { D, T } = await startReview(input, now());
      const issuer = new URL(p.iss);
      const discovery = p.iss.replace(/\/$/u, '') + '/.well-known/openid-configuration';
      const metadata = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, {
        [oauth.customFetch]: bounded(fetcher, discovery),
      }));
      check(metadata.issuer === p.iss && metadata.authorization_endpoint === p.authorization_endpoint
        && metadata.token_endpoint === p.token_endpoint && (p.jwks || metadata.jwks_uri === p.jwks_uri));
      // With static pins the JWKS lookup is entirely local. No request is ever
      // sent to the discovered key location, even for a missing kid.
      const as = { issuer: p.iss, authorization_endpoint: p.authorization_endpoint, token_endpoint: p.token_endpoint,
        jwks_uri: p.jwks_uri ?? 'https://pinned.invalid/jwks', id_token_signing_alg_values_supported: p.algorithms,
        authorization_response_iss_parameter_supported: metadata.authorization_response_iss_parameter_supported === true };
      const nonce = await deriveOidcNonce({ D, B, flow });
      check(input.nonce === nonce);
      const verifier = oauth.generateRandomCodeVerifier();
      const state = oauth.generateRandomState();
      const url = new URL(p.authorization_endpoint);
      url.search = new URLSearchParams({ response_type: 'code', scope: 'openid', client_id: p.clientId,
        redirect_uri: p.redirectUri, max_age: '0', prompt: 'login', state, nonce,
        code_challenge_method: 'S256', code_challenge: await oauth.calculatePKCECodeChallenge(verifier) });
      const privateState = { as, flow, nonce, verifier, state, policy, started: input.started, expires: T.expiresAt };
      live.add(privateState);
      return { ok: true, publicOptions: { location: url.href }, privateState };
    },
    async verify({ policy, privateState, response }) {
      check(live.delete(privateState) && privateState.policy === policy);
      const { as, flow, nonce, verifier, state, started, expires } = privateState;
      delete privateState.verifier;
      const p = policy.provider;
      const at = now();
      check(at >= started && at < expires && response instanceof URL && response.origin + response.pathname === p.redirectUri
        && !response.hash && !response.username && !response.password);
      const params = response.searchParams;
      for (const name of params.keys()) check(['code', 'state', 'iss'].includes(name) && params.getAll(name).length === 1);
      check(params.get('code') && params.get('state') === state && (!params.has('iss') || params.get('iss') === p.iss));
      const client = { client_id: p.clientId, [oauth.clockSkew]: Math.floor(at / 1000) - Math.floor(Date.now() / 1000) };
      const callback = oauth.validateAuthResponse(as, client, params, state);
      const tokenResponse = await oauth.authorizationCodeGrantRequest(as, client, clientAuth, callback, p.redirectUri, verifier,
        { [oauth.customFetch]: bounded(fetcher, p.token_endpoint) });
      const tokens = await oauth.processAuthorizationCodeResponse(as, client, tokenResponse, { expectedNonce: nonce, maxAge: 300 });
      const idToken = tokens.id_token;
      delete tokens.access_token;
      delete tokens.refresh_token;
      check(idToken.length <= 32768);
      const parts = idToken.split('.');
      check(parts.length === 3 && parts.every((part) => fromB64url(part, 1, 32768)));
      const header = parseUniqueJson(Buffer.from(parts[0], 'base64url'));
      check(exact(header, ['kid', 'alg'], ['typ']) && typeof header.kid === 'string' && p.algorithms.includes(header.alg));
      await oauth.validateApplicationLevelSignature(as, tokenResponse, {
        [oauth.customFetch]: p.jwks ? async () => Response.json(p.jwks)
          : bounded(fetcher, p.jwks_uri, (keys) => validateJwks(keys, p.algorithms)),
      });
      const claims = parseUniqueJson(Buffer.from(parts[1], 'base64url'));
      const end = now();
      check(claims.iss === p.iss && claims.sub === p.sub && (claims.aud === p.clientId
        || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === p.clientId))
        && (!('azp' in claims) || claims.azp === p.clientId) && claims.nonce === nonce
        && [claims.auth_time, claims.iat, claims.exp].every((n) => Number.isSafeInteger(n) && Number.isSafeInteger(n * 1000))
        && claims.auth_time * 1000 >= started && claims.auth_time <= claims.iat && claims.iat * 1000 <= end
        && end < claims.exp * 1000 && end < expires && (!('nbf' in claims) || claims.nbf * 1000 <= end)
        && (!p.acr || claims.acr === p.acr) && (!p.amr || (Array.isArray(claims.amr) && claims.amr.length === p.amr.length
          && p.amr.every((method) => claims.amr.includes(method)))));
      return { ok: true, facts: { evidence: { flow, idToken }, expires: Math.min(expires, claims.exp * 1000) } };
    },
  });
}
