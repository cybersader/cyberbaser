// Opt-in backend for one dedicated HTTPS origin. TLS, SNI, private network
// allowlisting and removal of proxy headers belong to the isolated ingress.
import http from 'node:http';
import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { canonicalJson, consoleHandoff, enrollmentFrame, fromB64url, HANDOFF_MS, parseUniqueJson, sha256Hex,
  verifyConsoleCertificate, verifyConsoleRevocation } from '../../../../packages/signed-intent/src/index.js';
import { validEd25519Signature } from '../../../../packages/signed-intent/src/ring.js';
import { exact, requireEnrollment as check, validateBootstrapPolicy } from '../publisher/enrollment-policy.js';
import { restrictSocket, validSocketGroup, validSocketPath } from '../publisher/protocol.js';
import { createBootstrapAuth } from '../sites/bootstrap-auth.js';
import { createConsoleAccess } from '../sites/console-access.js';
import { authPublisher, random, verifiedReview } from './publisher.js';
import { oidcBootstrap } from './oidc-bootstrap.js';
import { betterAuthPasskey } from './better-auth-passkey.js';
import { freshRing } from './passkey-console-access.js';
import { css, page, script } from './pages.js';

const pre = '__Host-pre';
const session = '__Host-session';
const correlation = '__Host-oidc';
const security = { 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'" };
// A closed set avoids trusting an unfamiliar proxy's identity convention.
const allowedHeaders = new Set(['host', 'origin', 'cookie', 'x-csrf-token', 'content-type', 'content-length',
  'accept', 'accept-language', 'accept-encoding', 'user-agent', 'referer', 'cache-control', 'pragma', 'connection',
  'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'sec-ch-ua', 'sec-ch-ua-mobile',
  'sec-ch-ua-platform', 'sec-gpc', 'upgrade-insecure-requests', 'dnt', 'priority', 'te']);
function ingress(request, origin) {
  const headers = new Map();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase();
    check(allowedHeaders.has(name));
    if (['host', 'origin', 'cookie', 'x-csrf-token', 'sec-fetch-site', 'content-type', 'content-length'].includes(name)) {
      check(!headers.has(name));
      headers.set(name, request.rawHeaders[i + 1]);
    }
  }
  check(headers.get('host') === new URL(origin).host && ['GET', 'POST'].includes(request.method)
    && request.url.startsWith('/') && !request.url.startsWith('//') && !/[\\#]/u.test(request.url) && request.url.length <= 8192);
  const url = new URL(request.url, origin);
  check(url.origin === origin && url.pathname + url.search === request.url);
  if (request.method === 'POST') check(headers.get('origin') === origin && headers.get('content-type') === 'application/json'
    && (!headers.has('sec-fetch-site') || headers.get('sec-fetch-site') === 'same-origin'));
  const cookies = new Map();
  if (headers.has('cookie')) for (const field of headers.get('cookie').split(';')) {
    const [name, value, ...extra] = field.trim().split('=');
    if (![pre, session, correlation].includes(name)) continue;
    check(!cookies.has(name) && !extra.length && /^[\w-]{43}$/u.test(value));
    cookies.set(name, value);
  }
  return { url, cookies, csrf: headers.get('x-csrf-token') };
}
async function body(request, limit = 49152) {
  // Refuse declared oversize bodies before starting the request iterator:
  // aborting an active stream can close the response before the 403 is sent.
  check(Number(request.headers['content-length'] ?? 0) <= limit);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    check(size <= limit);
    chunks.push(chunk);
  }
  return parseUniqueJson(Buffer.concat(chunks));
}

// The private transport cannot use a browser cookie or the reference as
// authority. A live ring device signs a one-use, domain-separated inbox read.
// The reply is itself authenticated, and still has to pass browserFinish.
function createRendezvous(policy, publisher, now, sessions) {
  const entries = new Map();
  const challenges = new Map();
  function live(id, item) {
    const state = sessions.get(item.preSessionId);
    return entries.get(id) === item && state?.rendezvousId === id && state.csrf.certify
      && now() >= state.created && now() < item.expiresAt;
  }
  function prune() {
    for (const [id, item] of entries) if (!live(id, item)) entries.delete(id);
    for (const [id, { proof }] of challenges) if (proof.expiresAt <= now()) challenges.delete(id);
  }
  function open(preSessionId, request) {
    prune();
    check(entries.size < 32);
    const rendezvousId = randomBytes(16).toString('base64url');
    const comparison = sha256Hex(canonicalJson(request)).slice(0, 16);
    const expiresAt = Math.min(request.expiresAt, now() + HANDOFF_MS);
    entries.set(rendezvousId, { request, comparison, preSessionId, expiresAt, reply: null });
    return { rendezvousId, comparison };
  }
  function status(id, key, csrf) {
    const item = entries.get(id);
    check(item && live(id, item) && item.preSessionId === key && sessions.get(key).csrf.certify === csrf);
    if (!item.reply) return { ready: false };
    entries.delete(id);
    return { ready: true, reply: item.reply };
  }
  function challenge() {
    prune();
    check(challenges.size < 32);
    const proof = { challenge: random(), installationId: policy.installationId, publisher: policy.publisher,
      origin: policy.origin, expiresAt: now() + 30_000 };
    challenges.set(proof.challenge, { proof, busy: false });
    return proof;
  }
  async function pending(data) {
    check(exact(data, ['challenge', 'keyId', 'signature']));
    const ticket = challenges.get(data.challenge);
    check(ticket && !ticket.busy && ticket.proof.expiresAt > now());
    ticket.busy = true;
    try {
      const sig = fromB64url(data.signature, 64);
      check(sig && validEd25519Signature(sig));
      const ring = await freshRing(publisher, policy.publisher, now);
      const device = ring.devices.find(d => d.type === 'ed25519' && d.keyId === data.keyId);
      check(device && ring.policy.sites.includes(policy.publisher) && ring.policy.ringChangeStrength === 'device');
      const key = await crypto.subtle.importKey('raw', fromB64url(device.publicKey, 32), 'Ed25519', false, ['verify']);
      check(await crypto.subtle.verify('Ed25519', key, sig, enrollmentFrame('cyberbaser.console-pending.v1', ticket.proof)));
      check(challenges.get(data.challenge) === ticket && ticket.proof.expiresAt > now());
      prune();
      const pending = [];
      for (const [rendezvousId, { request, comparison, reply }] of entries) {
        if (!reply && canonicalJson(request.binding.head) === canonicalJson(ring.head)) pending.push({ rendezvousId, request, comparison });
      }
      return { pending };
    } finally { challenges.delete(data.challenge); }
  }
  async function deliver(id, data) {
    const item = entries.get(id);
    check(item && !item.reply && live(id, item) && exact(data, ['reply']));
    const { reply } = data;
    const { request } = item;
    check(exact(reply, ['kind', 'action', 'certificate', 'signature']) && reply.kind === 'cyberbaser.console-cert.v1'
      && reply.action === request.action && canonicalJson(reply.certificate) === canonicalJson(consoleHandoff(request, reply.certificate.keyId, now())));
    const ring = await freshRing(publisher, policy.publisher, now);
    const verify = request.action === 'allow' ? verifyConsoleCertificate : verifyConsoleRevocation;
    const result = await verify({ ...request.binding, certificate: reply.certificate, signature: reply.signature, ring, now: now() });
    check(result.ok && live(id, item) && !item.reply);
    item.reply = reply;
    return { ok: true };
  }
  return { open, status, challenge, pending, deliver, discard: id => entries.delete(id),
    reset() { entries.clear(); challenges.clear(); } };
}

export function createAuthHandler({ policy: input, publisherSocket, publisher = authPublisher(publisherSocket),
  now = Date.now, clientSecret, fetcher, store }) {
  const policy = validateBootstrapPolicy(input);
  const oidc = policy.provider.kind === 'oidc';
  const provider = oidc ? oidcBootstrap({ now, clientSecret, fetcher }) : betterAuthPasskey({ now, publisher });
  const registry = createBootstrapAuth({ providers: [provider], timeoutMs: 9500 });
  const reads = store && createConsoleAccess({ providers: [store.access] });
  const callback = oidc && new URL(policy.provider.redirectUri).pathname;
  check(!oidc || (!['/', '/auth.js', '/auth.css', '/review', '/confirm', '/register', '/login', '/console', '/browser'].includes(callback)
    && !callback.startsWith('/rendezvous/') && policy.origin + callback === policy.provider.redirectUri));
  const sessions = new Map();
  const rendezvous = createRendezvous(policy, publisher, now, sessions);
  function discard(key) {
    const entry = sessions.get(key);
    if (entry) clearTimeout(entry.timer);
    if (entry?.rendezvousId) rendezvous.discard(entry.rendezvousId);
    sessions.delete(key);
  }
  function reset() {
    for (const key of sessions.keys()) discard(key);
    rendezvous.reset();
  }
  let closed = false;
  async function handle(req, res) {
    const set = [];
    const cookie = (name, value, seconds = 0) => set.push(`${name}=${value}; Secure; HttpOnly; Path=/; SameSite=${name === correlation ? 'Lax' : 'Strict'}; Max-Age=${seconds}`);
    const send = (status, text, type = 'text/plain', extra = {}) => {
      res.writeHead(status, { ...security, ...extra, 'Content-Type': type + '; charset=utf-8', ...(set.length ? { 'Set-Cookie': set } : {}) });
      res.end(text);
    };
    const json = (value) => send(200, JSON.stringify(value), 'application/json');
    const html = (state, action, message) => send(200, page(policy, state, action, message), 'text/html');
    let document = false;
    try {
      const { url, cookies, csrf } = ingress(req, policy.origin);
      document = req.method === 'GET' && req.headers.accept?.includes('text/html');
      const route = url.pathname.slice(1);
      const key = cookies.get(pre);
      const state = sessions.get(key);
      const active = (s) => s && now() >= s.created && now() < s.expires && (!s.binding || !closed);
      function save(name, data, actions, request) {
        const created = now();
        const expires = data.expires ?? created + 300_000;
        check(expires > created && sessions.size < 128 && (!data.binding || !closed));
        const id = random();
        if (request) Object.assign(data, rendezvous.open(id, request));
        const timer = setTimeout(() => discard(id), expires - created);
        timer.unref();
        const next = { ...data, created, expires, timer, csrf: Object.fromEntries(actions.map((a) => [a, random()])) };
        sessions.set(id, next);
        cookie(name, id, Math.ceil((expires - created) / 1000));
        return next;
      }
      async function complete(waiting, response) {
        const { privateState, binding } = waiting;
        const result = await registry.verify({ policy, privateState, response });
        check(result.ok && active(waiting));
        const { evidence, expires } = result.facts;
        save(pre, { binding, evidence, expires: Math.min(expires, now() + 60_000) }, ['confirm']);
      }
      if (req.method === 'GET' && url.pathname === callback) {
        const id = cookies.get(correlation);
        const waiting = sessions.get(id);
        cookie(correlation, '');
        discard(id); // one callback attempt, including refusal or concurrent return
        check(active(waiting) && waiting.callback === true);
        await complete(waiting, url);
        return send(303, '', 'text/plain', { Location: '/confirm' });
      }
      check(!url.search);
      if (store && route.startsWith('rendezvous/')) {
        if (route === 'rendezvous/status') {
          // Polls authenticate against, but never spend, the single certify action.
          check(req.method === 'POST' && active(state) && csrf && csrf === state.csrf.certify);
          const data = await body(req, 256);
          check(exact(data, ['rendezvousId']));
          return json(rendezvous.status(data.rendezvousId, key, csrf));
        }
        check(!cookies.size && !csrf);
        if (req.method === 'GET' && route === 'rendezvous/challenge') return json(rendezvous.challenge());
        check(req.method === 'POST');
        if (route === 'rendezvous/pending') return json(await rendezvous.pending(await body(req, 1024)));
        const delivery = /^rendezvous\/deliver\/([\w-]{22})$/u.exec(route);
        check(delivery);
        return json(await rendezvous.deliver(delivery[1], await body(req, 8192)));
      }
      if (req.method === 'GET') {
        if (route === 'auth.js') return send(200, script, 'text/javascript');
        if (route === 'auth.css') return send(200, css, 'text/css');
        if (route === 'login' && store) return html(save(pre, {}, ['login', 'signin']), 'login', 'Read server status only.');
        if (route === 'browser' && store) {
          const initial = active(state) && state.initial;
          if (initial) discard(key);
          const actions = ['create', 'existing', 'revoke', 'attest', 'prove', 'targets', 'lost'];
          if (initial) actions.push('initial');
          return html(save(pre, initial ? { initial, expires: state.expires } : {}, actions), 'browser',
            'Only your Site 1 administrator device can allow or revoke read-only browser sign-in.');
        }
        if (route === 'console' && store) {
          const token = cookies.get(session);
          const result = await reads.admit(await store.issueRead(token));
          check(result.ok && result.kind === 'console-read' && result.subject === 'site-1');
          return html(save(pre, { token }, ['logout']), 'logout', 'Administrator key ring verified. Read-only access.');
        }
        check(!closed);
        if (!route) return html(save(pre, {}, ['review']), null, 'Checking the device request.');
        // Some browsers withhold the newly rotated Strict cookie throughout
        // the cross-site redirect chain. A clean same-origin navigation can
        // resume the comparison, but never submits the confirmation.
        if (route === 'confirm' && oidc && !key && req.headers['sec-fetch-site'] === 'cross-site') {
          return html({}, 'resume', 'Return to this site to compare your device.');
        }
        check(active(state) && state.binding);
        if (route === 'review' && state.csrf.start) return html(state, 'start', 'Continue only if the request matches your plugin.');
        if (route === 'register' && state.csrf.register) return html(state, 'register', 'Wait for the operator to approve this registration on the host.');
        if (route === 'confirm' && state.csrf.confirm) return html(state, 'confirm', 'Confirm only if this is your device and the values match.');
        check(false);
      }
      check(active(state) && csrf && Object.hasOwn(state.csrf, route) && state.csrf[route] === csrf && !state.busy);
      state.busy = true;
      delete state.csrf[route];
      try {
        const data = await body(req);
        check(active(state) && sessions.get(key) === state);
        const fields = { lost: ['credentialIdHash'], attest: ['registration'], prove: ['authentication'], certify: ['reply'], review: ['ref', 'B'],
          assertion: ['registration'], finish: ['authentication'], signin: ['authentication'] };
        check(exact(data, fields[route] ?? []));
        if (route === 'review') {
          const review = await publisher.review(data);
          const binding = await verifiedReview(policy, review, data, now());
          discard(key);
          save(pre, { review, binding, expires: binding.T.expiresAt }, ['start']);
          return json({ B: binding.B });
        }
        if (route === 'start') {
          const { review, binding } = state;
          const started = now();
          const issued = await publisher.startFlow({ ref: review.body.ref, B: binding.B });
          const result = await registry.start({ ...issued, policy, review, B: binding.B, started });
          check(result.ok && active(state));
          discard(key);
          const next = { binding, privateState: result.privateState, expires: binding.T.expiresAt };
          if (oidc) {
            cookie(pre, '');
            save(correlation, { ...next, callback: true }, []);
            return json({ location: result.publicOptions.location });
          }
          save(pre, { ...next, code: result.publicOptions.code }, ['register', 'assertion', 'finish']);
          return json({ location: '/register' });
        }
        if (route === 'register') return json(await provider.registration(state.privateState));
        if (route === 'assertion') return json(await provider.assertion(state.privateState, data.registration));
        if (['create', 'existing', 'initial', 'revoke'].includes(route)) {
          check(!state.browser);
          const result = await store.browserOptions(route, state.initial);
          state.browser = result.state;
          return json(result.publicKey);
        }
        if (route === 'attest') {
          const result = await store.browserAttest(state.browser, data.registration);
          state.browser = result.state;
          return json(result.publicKey);
        }
        if (route === 'targets') {
          check(!state.browser);
          const targets = await store.browserTargets();
          state.browser = { mode: 'lost', targets };
          return json(targets);
        }
        if (route === 'prove' || route === 'lost') {
          if (route === 'lost') check(state.browser?.mode === 'lost'
            && state.browser.targets.some(item => item.credentialIdHash === data.credentialIdHash));
          const { request, grant } = route === 'lost' ? await store.browserLost(data.credentialIdHash)
            : await store.browserProof(state.browser, data.authentication);
          check(active(state) && sessions.get(key) === state);
          discard(key);
          const next = save(pre, { grant, expires: request.expiresAt }, ['certify'], request);
          return json({ request, comparison: next.comparison, rendezvousId: next.rendezvousId, csrf: next.csrf.certify });
        }
        if (route === 'login') {
          const result = await store.beginLogin();
          state.login = result.state;
          return json(result.publicKey);
        }
        discard(key);
        if (route === 'finish') {
          await complete(state, data.authentication);
          return json({ ok: true });
        }
        cookie(pre, '');
        if (route === 'certify') {
          // The cookie and single-use CSRF action above identify and burn the
          // in-memory grant before any signature verification or database I/O.
          await store.browserFinish(state.grant, parseUniqueJson(data.reply));
          return json({ ok: true });
        }
        if (route === 'signin') {
          const token = await store.login(state.login, data.authentication);
          if (cookies.has(session)) store.logout(cookies.get(session));
          cookie(session, token, 8 * 3600);
          return json({ ok: true });
        }
        if (route === 'logout') {
          check(state.token === cookies.get(session));
          store.logout(state.token);
          cookie(session, '');
          return json({ ok: true });
        }
        check(route === 'confirm' && state.evidence && active(state));
        const outcome = await publisher.submitEvidence(state.evidence);
        check(outcome.pinned === true && outcome.B === state.binding.B);
        closed = true;
        reset();
        if (!oidc && store) {
          // A failed optional handoff cannot undo an already committed pin.
          const initial = await store.bootstrapCredential(state.evidence).catch(() => null);
          if (initial) save(pre, { initial }, []);
          return json({ ok: true, browser: true });
        }
        return json({ ok: true });
      } catch (error) { discard(key); throw error; } finally { state.busy = false; }
    } catch {
      if (document) return send(403, page(policy, {}, 'error', 'This request could not be verified. Start again from your device.'), 'text/html');
      send(403, 'Request refused.');
    }
  }
  return Object.assign(handle, { reset });
}

export async function startAuthService({ enabled = false, socket, ingressGroup = null, testLoopback = false, ...config } = {}) {
  if (enabled !== true) return null;
  if (testLoopback !== true) {
    check(validSocketPath(socket) && validSocketGroup(ingressGroup));
    const dir = path.dirname(socket);
    const info = await lstat(dir);
    check(await realpath(dir) === dir && info.isDirectory() && info.uid === process.getuid()
      && (info.mode & 0o7777) === (ingressGroup === null ? 0o700 : 0o750) && (ingressGroup === null || info.gid === ingressGroup));
    await lstat(socket).then(() => check(false), (e) => check(e.code === 'ENOENT'));
  } else check(socket === undefined);
  const handle = createAuthHandler(config);
  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 10000, headersTimeout: 10000 }, handle);
  server.once('close', handle.reset);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(testLoopback ? { host: '127.0.0.1', port: 0 } : socket, resolve);
    });
    if (!testLoopback) await restrictSocket(socket, process.getuid(), ingressGroup);
    return server;
  } catch (error) { server.close(); throw error; }
}
