// No listener. A Unix-socket adapter must supply socket.servername from the
// trusted, SNI-checked socket binding, never Host or a client proxy header.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJson, fromB64url, parsePublicEditQuery, parseUniqueJson,
  selectPinnedSite, validateSiteEditPin, validateSiteEditRegistry } from '../../../../packages/signed-intent/src/index.js';
import { exact } from '../publisher/enrollment-policy.js';
import { validSocketPath } from '../publisher/protocol.js';
import { editCss, editScript, renderEditShell } from './site-edit-pages.js';
import { checkSiteEditBody, validateEditIdentityProvider } from './site-edit-provider.js';

const cookie = '__Host-cb-site-edit';
const preCookie = cookie + '-pre';
const security = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
};
const headersAllowed = new Set(['host', 'origin', 'cookie', 'content-type', 'content-length', 'x-csrf-token', 'sec-fetch-site',
  'accept', 'accept-encoding', 'accept-language', 'user-agent', 'referer', 'cache-control', 'pragma', 'connection', 'priority',
  'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'sec-ch-ua', 'sec-ch-ua-platform', 'sec-ch-ua-mobile',
  'upgrade-insecure-requests', 'dnt', 'sec-gpc']);
const loginRoutes = ['/auth/login/start', '/auth/login/finish'];
const sessionRoutes = ['/auth/logout', '/edit/open', '/edit/submit', '/edit/status'];
const check = ok => { if (!ok) throw Error('Site edit request refused'); };
const maxBytes = 48 * 1024;
const assets = new Map([['/edit.css', [editCss, 'text/css']], ['/edit.js', [editScript, 'text/javascript']]]);
const maxPre = 128;
const maxPeerPre = 8;
const maxUnixUnstarted = 64;
// Only the connection itself names a peer, never a header the client can set.
// Behind a Unix socket every visitor looks the same.
const socketPeer = req => req.socket?.remoteAddress || 'unix';
const get = (table, site) => table instanceof Map ? table.get(site) : Object.hasOwn(table, site) && table[site];

function readHeaders(req) {
  const headers = new Map();
  const cookies = new Map();
  check(Array.isArray(req.rawHeaders) && req.rawHeaders.length % 2 === 0);
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    const value = req.rawHeaders[i + 1];
    check(headersAllowed.has(name) && !headers.has(name) && typeof value === 'string' && !/[\r\n\0]/u.test(value));
    headers.set(name, value);
  }
  if (headers.has('cookie')) for (const field of headers.get('cookie').split(';')) {
    const match = /^([^\s=,;]+)=([^\s,;]*)$/u.exec(field.trim());
    check(match && !cookies.has(match[1]));
    const [, name, value] = match;
    if (name === cookie || name === preCookie) check(fromB64url(value, 32));
    cookies.set(name, value);
  }
  return { headers, cookies };
}

async function readBody(req, length) {
  if (length !== undefined) check(/^[1-9]\d*$/u.test(length) && Number(length) <= maxBytes);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    check(size <= maxBytes);
    chunks.push(bytes);
  }
  check(length === undefined || size === Number(length));
  return parseUniqueJson(Buffer.concat(chunks));
}

// Make room for one new pre-session, dropping only slots of the same peer.
// A real peer keeps at most eight. The shared Unix peer relies on the proxy's
// limit_req per address, so it gets a larger pool of logins nobody has started.
// A started login goes only when that peer has no unstarted slot left.
function makeRoom(pre, peer, drop) {
  const own = [...pre].filter(([, entry]) => entry.peer === peer);
  const unstarted = own.filter(([, entry]) => !entry.started);
  const unix = peer === 'unix';
  const full = unix ? unstarted.length >= maxUnixUnstarted : own.length >= maxPeerPre;
  let dropped;
  if (full || pre.size >= maxPre) {
    const oldest = unstarted[0] ?? (unix || full ? own[0] : undefined);
    if (oldest) dropped = drop(oldest[0]);
  }
  check(pre.size < maxPre);
  return dropped;
}

/** peerKey(req) may name the peer from trusted socket metadata, for example a
 * PROXY protocol adapter. Never derive it from a request header. */
export function createSiteEditIngress({ registry, providersBySite, dispatchersBySite, now = Date.now, peerKey = socketPeer }) {
  if (Array.isArray(registry)) registry = validateSiteEditRegistry(registry);
  check(typeof peerKey === 'function');
  const sites = new Map();
  function context(pin) {
    if (sites.has(pin.site)) return sites.get(pin.site);
    const provider = validateEditIdentityProvider(get(providersBySite, pin.site), pin);
    const dispatcher = get(dispatchersBySite, pin.site);
    check(typeof provider.logout === 'function' && typeof dispatcher?.dispatch === 'function'
      && canonicalJson(validateSiteEditPin(dispatcher.pin)) === canonicalJson(pin));
    const key = randomBytes(32);
    const csrf = (id, route) => createHmac('sha256', key).update(id + '\n' + route).digest('base64url');
    const tokens = (id, routes) => Object.fromEntries(routes.map(route => [route, csrf(id, route)]));
    const state = { provider, dispatch: dispatcher.dispatch.bind(dispatcher), pre: new Map(), csrf, tokens };
    sites.set(pin.site, state);
    return state;
  }
  return async function handle(req, res) {
    const set = [];
    const issue = (name, value) => set.push(`${name}=${value}; Secure; HttpOnly; Path=/; SameSite=Strict${value ? '' : '; Max-Age=0'}`);
    const send = (status, data, type = 'text/plain') => {
      res.writeHead(status, { ...security, 'Content-Type': type + '; charset=utf-8', ...(set.length ? { 'Set-Cookie': set } : {}) });
      res.end(data);
    };
    const json = value => send(200, JSON.stringify(value), 'application/json');
    try {
      if (req.url.split('?')[0] === '/.well-known/webauthn') return send(404, '');
      const { headers, cookies } = readHeaders(req);
      const route = req.url;
      const query = req.method === 'GET' && route.startsWith('/edit?') ? parsePublicEditQuery(route.slice(5)) : null;
      const pin = selectPinnedSite({ registry, sni: req.socket.servername, host: headers.get('host'), querySite: query?.site });
      if (req.method === 'GET' && assets.has(route)) return send(200, ...assets.get(route));
      const { provider, dispatch, pre, csrf, tokens } = context(pin);
      const sessionId = cookies.get(cookie);
      const preSessionId = cookies.get(preCookie);
      const peer = peerKey(req);
      check(typeof peer === 'string' && peer.length > 0 && peer.length <= 256);
      const at = now();
      const dropPre = (id) => {
        const entry = pre.get(id);
        if (!entry) return;
        pre.delete(id);
        // A request refused before it awaits these must not leave a rejected
        // promise behind. A row that could not be dropped still expires.
        if (entry.challenged) return Promise.resolve(provider.dropChallenge?.({ preSessionId: id })).catch(() => {});
      };
      const dropped = [];
      for (const [id, entry] of pre) if (entry.expires <= at) dropped.push(dropPre(id));
      if (req.method === 'GET') {
        check(query);
        // A reload replaces this visitor's own slot instead of taking another.
        if (pre.get(preSessionId)?.peer === peer) dropped.push(dropPre(preSessionId));
        dropped.push(makeRoom(pre, peer, dropPre));
        const id = randomBytes(32).toString('base64url');
        pre.set(id, { expires: at + 300_000, peer, started: false, challenged: false });
        await Promise.all(dropped);
        issue(preCookie, id);
        // Only the pinned site, its host and the canonical path enter markup,
        // never the raw query, credentials or session identifiers.
        return send(200, renderEditShell({ site: pin.site, host: new URL(pin.origin).host, pagePath: query.pagePath,
          signedIn: Boolean(sessionId), csrf: { ...tokens(id, loginRoutes), ...(sessionId ? tokens(sessionId, sessionRoutes) : {}) } }), 'text/html');
      }
      check(req.method === 'POST' && headers.get('origin') === pin.origin && headers.get('sec-fetch-site') === 'same-origin'
        && headers.get('content-type') === 'application/json');
      const login = loginRoutes.includes(route);
      check(login ? pre.get(preSessionId)?.expires > at : sessionRoutes.includes(route) && sessionId);
      const supplied = fromB64url(headers.get('x-csrf-token'), 32);
      check(supplied && timingSafeEqual(supplied, fromB64url(csrf(login ? preSessionId : sessionId, route), 32)));
      const body = await readBody(req, headers.get('content-length'));
      if (login) {
        if (dropped.length) await Promise.all(dropped);
        const entry = pre.get(preSessionId);
        check(entry?.expires > now());
        if (route === '/auth/login/start') {
          check(exact(body, []));
          entry.challenged = true;
          const result = await provider.begin({ preSessionId });
          const current = pre.get(preSessionId);
          if (!result.ok || current !== entry || !(current.expires > now())) {
            if (current === entry && !(current.expires > now())) pre.delete(preSessionId);
            await provider.dropChallenge?.({ preSessionId });
            check(false);
          }
          current.started = true;
          return json({ publicKey: result.publicKey });
        }
        check(exact(body, ['authentication']) && pre.delete(preSessionId));
        const result = await provider.finish({ preSessionId, authentication: body.authentication, ...(sessionId ? { previousSessionId: sessionId } : {}) });
        check(result.ok && fromB64url(result.sessionId, 32));
        issue(preCookie, '');
        issue(cookie, result.sessionId);
        return json({ ok: true, csrf: tokens(result.sessionId, sessionRoutes) });
      }
      if (route === '/auth/logout') {
        check(exact(body, []) && (await provider.logout({ sessionId })).ok);
        issue(cookie, '');
        return json({ ok: true });
      }
      const action = route.slice('/edit/'.length);
      checkSiteEditBody(action, body);
      const proof = await provider.admit({ sessionId, action, body, now: now() });
      check(proof.ok && proof.identity.site === pin.site && proof.identity.publisher === pin.publisher
        && proof.identity.installationId === pin.installationId && proof.identity.providerId === provider.providerId
        && proof.identity.principal === proof.request.principal && proof.request.action === action);
      // The receiver must independently verify and consumeNonce before lookup.
      // Pass no HTTP request, session cookie, generic RPC verb or provider API.
      const result = await dispatch({ action, body, request: proof.request, signature: proof.signature,
        certificate: proof.certificate, certificateSignature: proof.certificateSignature, now: now(), peerId: peer });
      if (action === 'open' && result?.ok === false && result?.code === 'page-unverified' && typeof result?.message === 'string') {
        return send(409, JSON.stringify({ ok: false, code: 'page-unverified', message: result.message }), 'application/json');
      }
      check(result?.ok === true);
      return json(result);
    } catch { return send(403, 'Request refused.'); }
  };
}

// Preflight a single rendered server, not a substring search over nginx -T.
// Deliberately narrow grammar: no includes, nested/sibling locations, rewrite
// tricks, alternate upstreams, inherited header sets or variable destinations.
export function validateIngressProxyConfig(nginxConf, { origin, socketPath }) {
  try {
    const url = new URL(origin);
    check(url.protocol === 'https:' && url.origin === origin && !url.port && validSocketPath(socketPath)
      && /^\/[\w./-]+$/u.test(socketPath) && typeof nginxConf === 'string' && nginxConf.length <= 65536);
    const conf = nginxConf.replace(/#[^\n]*/gu, '').trim();
    check(!/[\\'`\0]/u.test(conf));
    const guards = new Map([['$ssl_server_name', url.hostname], ['$http_host', url.host], ['$http_x_real_ip', '']]);
    const headerValues = { Host: '$http_host', Origin: '$http_origin', Cookie: '$http_cookie', 'Sec-Fetch-Site': '$http_sec_fetch_site',
      'X-CSRF-Token': '$http_x_csrf_token', 'Content-Type': '$http_content_type', 'Content-Length': '$content_length' };
    const seen = new Set();
    const once = name => { check(!seen.has(name)); seen.add(name); };
    let text = conf;
    const consume = pattern => {
      const match = pattern.exec(text);
      check(match);
      text = text.slice(match[0].length).trimStart();
      return match;
    };
    consume(/^server\s*\{/u);
    let location = false;
    while (!text.startsWith('}')) {
      if (/^if\s*\(/u.test(text)) {
        const [, variable, value] = consume(/^if\s*\(\s*(\$\w+)\s*!=\s*("[^"\s{};]*"|[\w.-]+)\s*\)\s*\{\s*return\s+(?:400|403|421|444)\s*;\s*\}/u);
        check(guards.has(variable) && guards.get(variable) === value.replaceAll('"', ''));
        guards.delete(variable);
        continue;
      }
      if (text.startsWith('location')) {
        once('location');
        consume(/^location\s+\/\s*\{/u);
        location = true;
        continue;
      }
      const [, directive] = consume(/^([^;{}]+);/u);
      const [name, ...args] = directive.trim().split(/\s+/u);
      const value = args.join(' ');
      if (name === 'allow' || name === 'deny') {
        check(!guards.size && /^(?:all|[\da-fA-F.:/]+)$/u.test(value));
        continue;
      }
      if (name === 'proxy_set_header') {
        check(location && args.length === 2 && Object.hasOwn(headerValues, args[0]) && headerValues[args[0]] === args[1]);
        once('header:' + args[0]);
        continue;
      }
      once(name);
      switch (name) {
        case 'listen': check(!location && value === '443 ssl'); break;
        case 'server_name': check(!location && value === url.hostname); break;
        case 'ssl_certificate': case 'ssl_certificate_key': check(!location && /^\/[\w./-]+$/u.test(value)); break;
        case 'access_log': case 'proxy_pass_request_headers': check(value === 'off'); break;
        case 'client_max_body_size': check(['48k', '49152'].includes(value)); break;
        case 'limit_req': check(location && /^zone=[a-zA-Z0-9_-]{1,64}(?:\s+burst=[1-9]\d{0,3})?(?:\s+nodelay)?$/u.test(value)); break;
        case 'proxy_pass': check(location && !guards.size && value === 'http://unix:' + socketPath); break;
        default: return false;
      }
    }
    consume(/^\}\s*\}/u);
    return !text && !guards.size && ['listen', 'server_name', 'access_log', 'limit_req', 'proxy_pass_request_headers', 'proxy_pass'].every(key => seen.has(key));
  } catch { return false; }
}
