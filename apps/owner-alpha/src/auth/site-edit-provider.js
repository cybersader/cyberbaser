// Closed editor worker, never a Better Auth HTTP mount. The launcher supplies
// one private state mount, external keys and a nonce-verifying publisher client.
import { createHmac, createPublicKey, KeyObject, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, canonicalPublicPagePath, fromB64url, parseUniqueJson, sha256Hex, signSiteEditRequest, siteEditCertificateDigest,
  siteEditRequestBodyDigest, validateSiteEditPin, verifySiteEditCertificate, verifySiteEditRequest,
  verifySiteEditRevocation } from '../../../../packages/signed-intent/src/index.js';
import { ringKeyId } from '../../../../packages/signed-intent/src/ring.js';
import { exact, hash, time } from '../publisher/enrollment-policy.js';
import { verifyRegistration } from '../publisher/enrollment-proofs.js';

const providerId = 'better-auth-passkey';
const idle = 15 * 60_000;
const absolute = 8 * 3600_000;
const token = () => randomBytes(32).toString('base64url');
const copy = value => parseUniqueJson(canonicalJson(value));
const refused = Object.freeze({ ok: false, code: 'refused' });
const renewal = Object.freeze({ ok: false, code: 'renewal-required' });
const check = ok => { if (!ok) throw Error('Site edit refused'); };
const credentialHash = id => sha256Hex(fromB64url(id, 1, 1023));
const active = new Set();
const counts = new WeakMap();

// No discovery, default provider or fallback to the console. A future provider
// needs its own explicit pin, custody decision and conformance tests here.
export function validateEditIdentityProvider(provider, pin) {
  check(provider?.providerId === providerId && canonicalJson(validateSiteEditPin(provider.pin)) === canonicalJson(validateSiteEditPin(pin))
    && ['begin', 'finish', 'admit', 'revoke'].every(method => typeof provider[method] === 'function'));
  return provider;
}

export function countEditorsNeedingRenewal(provider, ringView) {
  return counts.get(provider)(ringView);
}

// No caller can attach a site, publisher, principal or alternate command to
// the payload. Only the receiver can resolve handles and validate operations.
const scopedToken = (value) => typeof value === 'string' && (/^[\w-]{32}\.[\w-]{43}$/u.test(value) || Boolean(fromB64url(value, 32)));

export function checkSiteEditBody(action, body) {
  if (action === 'open') {
    check(exact(body, ['pagePath']));
    canonicalPublicPagePath(body.pagePath);
  } else if (action === 'submit') {
    check(exact(body, ['handle', 'requestId', 'operations']) && scopedToken(body.handle)
      && typeof body.requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(body.requestId)
      && Array.isArray(body.operations) && body.operations.length >= 1 && body.operations.length <= 50);
  } else check(action === 'status' && exact(body, ['receiptId']) && scopedToken(body.receiptId));
}

async function privateDatabase(directory) {
  const dir = await lstat(directory);
  check(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o7777) === 0o700 && await realpath(directory) === directory);
  const name = 'site-edit.sqlite';
  const file = path.join(directory, name);
  const names = await readdir(directory);
  check(!names.length || names.includes(name));
  for (const entry of names) {
    check(['', '-wal', '-shm', '-journal'].some(suffix => entry === name + suffix));
    const stat = await lstat(path.join(directory, entry));
    check(stat.isFile() && stat.uid === dir.uid && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600);
  }
  if (!names.length) {
    const fd = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await fd.close();
  }
  const { Database } = await import('bun:sqlite');
  const db = new Database(file, { readwrite: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000; PRAGMA temp_store=MEMORY');
    check(db.query('PRAGMA journal_mode=WAL').get().journal_mode === 'wal');
    return db;
  } catch (error) { db.close(); throw error; }
}

async function store(db, pin, secret) {
  await import('reflect-metadata');
  const { betterAuth } = await import('better-auth');
  const { getMigrations } = await import('better-auth/db/migration');
  const { passkey } = await import('@better-auth/passkey');
  const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
  const { authEpoch, ...context } = pin;
  db.exec(`CREATE TABLE IF NOT EXISTS site_context (id INTEGER PRIMARY KEY CHECK(id=1), pins TEXT NOT NULL,
    epoch TEXT NOT NULL, lastTime INTEGER NOT NULL, checkpoint TEXT)`);
  const prior = db.query('SELECT * FROM site_context').get();
  check(!prior || prior.pins === canonicalJson(context));
  const selection = { userVerification: 'required', residentKey: 'required', requireResidentKey: true };
  const options = { database: db, secret, baseURL: pin.origin, trustedOrigins: [pin.origin], logger: { disabled: true },
    emailAndPassword: { enabled: false, disableSignUp: true }, account: { accountLinking: { enabled: false } },
    session: { cookieCache: { enabled: false }, expiresIn: absolute / 1000, additionalFields: {
      issued: { type: 'number', required: false }, seen: { type: 'number', required: false } } },
    plugins: [passkey({ origin: pin.origin, rpID: pin.rpId, rpName: pin.site, authenticatorSelection: selection })] };
  await (await getMigrations(options)).runMigrations();
  db.transaction(() => {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS unique_credential ON passkey(credentialID);
      CREATE TABLE IF NOT EXISTS certified (digest TEXT PRIMARY KEY, principal TEXT UNIQUE NOT NULL,
        credential TEXT UNIQUE NOT NULL, certificate TEXT NOT NULL, signature TEXT NOT NULL, revoked INTEGER NOT NULL);
      CREATE TEMP TABLE challenges (pre TEXT PRIMARY KEY, challenge TEXT UNIQUE, head TEXT, expires INTEGER);
      CREATE TEMP TABLE proofs (nonce TEXT PRIMARY KEY, sessionHash TEXT, digest TEXT, signature TEXT, expires INTEGER);
      DELETE FROM verification;`);
    if (prior?.epoch !== authEpoch) {
      db.exec('DELETE FROM session; UPDATE certified SET revoked=1');
      db.query('INSERT OR REPLACE INTO site_context VALUES (1,?,?,0,NULL)').run(canonicalJson(context), authEpoch);
    }
  }).immediate();
  const { lastTime, checkpoint } = db.query('SELECT lastTime,checkpoint FROM site_context').get();
  return { api: betterAuth(options).api, selection, verifyAuthenticationResponse, lastTime,
    checkpoint: checkpoint && parseUniqueJson(checkpoint) };
}

export async function createSiteEditPasskeyProvider({ pin: input, directory, sessionSecret, requestSigningKey, getRingView, now = Date.now }) {
  const pin = validateSiteEditPin(input);
  const { installationId, site, publisher, ringId, origin, rpId, authEpoch } = pin;
  const scope = { installationId, site, publisher };
  check(fromB64url(sessionSecret, 32) && sessionSecret !== authEpoch && typeof getRingView === 'function'
    && requestSigningKey?.algorithm?.name === 'Ed25519' && requestSigningKey.type === 'private' && requestSigningKey.usages.includes('sign'));
  const pub = createPublicKey(KeyObject.from(requestSigningKey)).export({ format: 'jwk' }).x;
  const siteAuthPublicKey = fromB64url(pub, 32).toString('hex');
  const resources = [directory, 'key:' + pub, 'secret:' + sha256Hex(sessionSecret), 'epoch:' + authEpoch];
  check(siteAuthPublicKey !== publisher && resources.every(value => !active.has(value)));
  resources.forEach(value => active.add(value));
  let db;
  function close() {
    if (closed) return;
    closed = true;
    db?.close();
    resources.forEach(value => active.delete(value));
  }
  let closed = false;
  let adapter;
  try {
    db = await privateDatabase(directory);
    adapter = await store(db, pin, sessionSecret);
  } catch (error) { close(); throw error; }
  const mac = (label, id) => {
    check(fromB64url(id, 32));
    return createHmac('sha256', sessionSecret).update(`site-edit:${site}:${authEpoch}:${label}:${id}`).digest('hex');
  };
  let last = adapter.lastTime;
  function clock() {
    const at = now();
    check(time(at) && at >= last);
    return last = at;
  }
  function healthy(view) {
    const head = view?.head;
    check(exact(head, ['ringId', 'hash', 'seq']) && head.ringId === ringId && hash(head.hash)
      && Number.isSafeInteger(head.seq) && head.seq >= 0 && (head.seq !== 0 || head.hash === ringId)
      && view.pendingRecovery === null && view.policy.ringChangeStrength === 'device'
      && Array.isArray(view.policy.sites) && view.policy.sites.includes(publisher) && !view.policy.sites.includes(siteAuthPublicKey)
      && Array.isArray(view.devices) && view.devices.length && !view.devices.some(key => key.publicKey === pub) && view.recoveryKey !== pub);
    return head;
  }
  // As with freshRing, the injected, trusted publisher client must verify the
  // challenge-bound signed view and fold the history; never take it from HTTP.
  let checkpoint = adapter.checkpoint;
  function rememberCheckpoint() {
    check(db.query('UPDATE site_context SET lastTime=?,checkpoint=? WHERE epoch=? AND lastTime<=?')
      .run(last, checkpoint && canonicalJson(checkpoint), authEpoch, last).changes === 1);
  }
  async function ring() {
    const view = copy(await getRingView({ pin, challenge: token() }));
    const head = healthy(view);
    check(!checkpoint || head.seq > checkpoint.seq || canonicalJson(head) === canonicalJson(checkpoint));
    checkpoint = head;
    return view;
  }
  const pending = new Map();
  function prune() {
    const at = clock();
    for (const [key, entry] of pending) if (entry.expires <= at) pending.delete(key);
    db.query('DELETE FROM challenges WHERE expires<=?').run(at);
    db.query('DELETE FROM proofs WHERE expires<=?').run(at);
    db.query('DELETE FROM session WHERE seen<=? OR issued<=?').run(at - idle, at - absolute);
  }
  // Bun's db.transaction commits as soon as an async callback returns its
  // promise. Hold an explicit write transaction across WebCrypto instead, with
  // exactly one queue for every caller of this private connection.
  let queue = Promise.resolve();
  function serial(fn, transaction = true) {
    return async input => {
      let data;
      try { data = copy(input); } catch { return refused; }
      const result = queue.then(async () => {
        check(!closed);
        prune();
        if (transaction) db.exec('BEGIN IMMEDIATE');
        try {
          check(db.query('SELECT epoch FROM site_context').get().epoch === authEpoch);
          const value = await fn(data);
          rememberCheckpoint();
          if (transaction) db.exec('COMMIT');
          return value;
        } catch (error) {
          if (transaction) db.exec('ROLLBACK');
          throw error;
        }
      }).catch(() => refused);
      queue = result;
      return result;
    };
  }
  async function assertion(credential, principal, challenge, authentication) {
    const client = parseUniqueJson(fromB64url(authentication.response.clientDataJSON, 1, 4096));
    check(authentication.type === 'public-key' && authentication.id === credential.id && authentication.rawId === credential.id
      && client.type === 'webauthn.get' && client.challenge === challenge && client.origin === origin
      && !('topOrigin' in client) && (!('crossOrigin' in client) || client.crossOrigin === false)
      && authentication.response.userHandle === principal);
    const result = await adapter.verifyAuthenticationResponse({ response: authentication, credential, expectedOrigin: origin,
      expectedRPID: rpId, expectedChallenge: challenge, expectedType: 'webauthn.get', requireUserVerification: true });
    check(result.verified && result.authenticationInfo.userVerified && result.authenticationInfo.credentialID === credential.id);
    return result.authenticationInfo;
  }

  // Private paired-device protocol. The rendezvous alone is not a bearer:
  // only the originating pre-session can advance or complete the ceremony.
  async function beginCertification({ preSessionId, keyId }) {
    const view = await ring();
    const signer = view.devices.find(key => key.keyId === keyId);
    check(signer?.type === 'ed25519' && keyId === await ringKeyId({ type: signer.type, publicKey: signer.publicKey }) && pending.size < 128);
    const principal = token();
    const rendezvous = token();
    const challenge = token();
    pending.set(rendezvous, { pre: mac('pre', preSessionId), head: view.head.hash, keyId, principal, challenge, expires: clock() + 300_000 });
    return { ok: true, rendezvous, publicKey: { challenge, rp: { id: rpId, name: site },
      user: { id: principal, name: 'editor-' + principal.slice(0, 8), displayName: site + ' editor' }, attestation: 'none',
      authenticatorSelection: { ...adapter.selection }, pubKeyCredParams: [-7, -257].map(alg => ({ type: 'public-key', alg })) } };
  }
  async function take(rendezvous, preSessionId) {
    const state = pending.get(rendezvous);
    check(state && state.pre === mac('pre', preSessionId) && pending.delete(rendezvous));
    check((await ring()).head.hash === state.head && clock() < state.expires);
    return state;
  }
  // Two round trips: attestation, then a new challenge with no credential hint
  // (the authenticator must discover the provisional credential itself).
  async function finishCertification({ preSessionId, rendezvous, registration, authentication }) {
    const state = await take(rendezvous, preSessionId);
    if (!state.credential) {
      check(!authentication && fromB64url(registration.id, 1, 1023)
        && !db.query('SELECT 1 FROM certified WHERE credential=?').get(registration.id));
      state.credential = await verifyRegistration(registration, registration.id, origin, rpId, state.challenge);
      state.challenge = token();
      pending.set(rendezvous, state);
      return { ok: true, publicKey: { challenge: state.challenge, rpId, userVerification: 'required' } };
    }
    check(!registration && !state.body);
    const { credential, principal, keyId, head } = state;
    state.info = await assertion(credential, principal, state.challenge, authentication);
    const issuedAt = clock();
    check(issuedAt < state.expires);
    state.body = copy({ ...scope, ringId, head, keyId, providerId, principal, origin, rpId, authEpoch, scope: 'site-edit-propose',
      credentialIdHash: credentialHash(credential.id), cosePublicKeyHash: sha256Hex(credential.publicKey), challenge: token(),
      issuedAt, expiresAt: issuedAt + 30 * 86_400_000 });
    state.comparison = (await siteEditCertificateDigest(state.body)).slice(0, 16);
    pending.set(rendezvous, state);
    return { ok: true, comparison: state.comparison };
  }
  async function inspectPendingCertification({ rendezvous }) {
    const state = pending.get(rendezvous);
    check(state?.body && !state.inspected && state.head === (await ring()).head.hash && state.expires > clock());
    state.inspected = true;
    return { ok: true, body: state.body, comparison: state.comparison };
  }
  async function deliverCertification({ rendezvous, preSessionId, body, signature }) {
    const state = await take(rendezvous, preSessionId);
    check(state.inspected && canonicalJson(body) === canonicalJson(state.body));
    const proof = await verifySiteEditCertificate({ body, signature, pin, ringView: await ring(), expectedChallenge: state.body.challenge, now: clock() });
    check(proof.ok && clock() < state.expires);
    const { principal, credential, info } = state;
    const at = new Date(clock()).toISOString();
    db.query('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,0,?,?)')
      .run(principal, principal, principal + '@local.invalid', at, at);
    db.query(`INSERT INTO passkey(id,publicKey,userId,credentialID,counter,deviceType,backedUp,createdAt) VALUES(?,?,?,?,?,?,?,?)`)
      .run(token(), Buffer.from(credential.publicKey).toString('base64'), principal, credential.id, info.newCounter,
        info.credentialDeviceType, Number(info.credentialBackedUp), at);
    db.query('INSERT INTO certified VALUES(?,?,?,?,?,0)').run(proof.digest, principal, credential.id, canonicalJson(body), signature);
    return { ok: true, certificateDigest: proof.digest };
  }

  async function live(digest, view) {
    const row = db.query(`SELECT c.*, p.publicKey, p.counter FROM certified c JOIN passkey p ON p.userId=c.principal
      AND p.credentialID=c.credential WHERE c.digest=? AND c.revoked=0`).get(digest);
    const body = parseUniqueJson(row.certificate);
    const publicKey = Buffer.from(row.publicKey, 'base64');
    check(body.providerId === providerId && body.principal === row.principal && body.authEpoch === authEpoch
      && body.credentialIdHash === credentialHash(row.credential) && body.cosePublicKeyHash === sha256Hex(publicKey));
    if (body.head !== view.head.hash) return renewal;
    const proof = await verifySiteEditCertificate({ body, signature: row.signature, pin, ringView: view, now: clock() });
    check(proof.ok && proof.digest === digest && clock() < body.expiresAt);
    return { ok: true, body, signature: row.signature, credential: { id: row.credential, publicKey, counter: row.counter } };
  }
  const identity = principal => ({ ...scope, providerId, principal });
  async function begin({ preSessionId }) {
    const pre = mac('pre', preSessionId);
    const view = await ring();
    check(db.query('SELECT COUNT(*) AS n FROM challenges WHERE pre!=?').get(pre).n < 128);
    // Use only the plugin's option generator. Never expose its cookie, public
    // handlers or signup. Our verifier consumes the challenge in the same
    // transaction as the counter and session, including zero-counter devices.
    const publicKey = await adapter.api.generatePasskeyAuthenticationOptions({ headers: new Headers() });
    db.exec('DELETE FROM verification');
    check(publicKey.rpId === rpId && publicKey.userVerification === 'required' && fromB64url(publicKey.challenge, 32));
    db.query('INSERT OR REPLACE INTO challenges VALUES(?,?,?,?)').run(pre, publicKey.challenge, view.head.hash, clock() + 60_000);
    return { ok: true, publicKey: { challenge: publicKey.challenge, rpId, userVerification: 'required' } };
  }
  function dropChallenge({ preSessionId }) {
    db.query('DELETE FROM challenges WHERE pre=?').run(mac('pre', preSessionId));
    return { ok: true };
  }
  async function finish({ preSessionId, authentication, previousSessionId }) {
    const state = db.query('DELETE FROM challenges WHERE pre=? RETURNING *').get(mac('pre', preSessionId));
    // Burn even a failed challenge, without committing any partial login.
    db.exec('SAVEPOINT login');
    try {
      check(state && state.expires > clock() && fromB64url(authentication.id, 1, 1023));
      const { digest } = db.query('SELECT digest FROM certified WHERE credential=? AND revoked=0').get(authentication.id);
      const view = await ring();
      const binding = await live(digest, view);
      if (!binding.ok) return binding;
      const { body, credential } = binding;
      check(state.head === body.head);
      const info = await assertion(credential, body.principal, state.challenge, authentication);
      const at = clock();
      check(state.expires > at && body.expiresAt > at);
      check(db.query('UPDATE passkey SET counter=? WHERE credentialID=? AND counter=? AND userId=?')
        .run(info.newCounter, credential.id, credential.counter, body.principal).changes === 1);
      if (previousSessionId) logout({ sessionId: previousSessionId });
      const sessionId = token();
      const expiresAt = Math.min(at + absolute, body.expiresAt);
      const date = new Date(at).toISOString();
      db.query('INSERT INTO session(id,userId,token,createdAt,updatedAt,expiresAt,issued,seen) VALUES(?,?,?,?,?,?,?,?)')
        .run(token(), body.principal, mac('session', sessionId), date, date, new Date(expiresAt).toISOString(), at, at);
      return { ok: true, sessionId, identity: identity(body.principal), method: 'passkey', issuedAt: at, expiresAt, certificateDigest: digest };
    } catch { db.exec('ROLLBACK TO login'); return refused; }
    finally { db.exec('RELEASE login'); }
  }
  function session(sessionHash) {
    const row = db.query(`SELECT s.id,s.issued,s.seen,c.digest FROM session s JOIN certified c ON c.principal=s.userId
      WHERE s.token=? AND c.revoked=0`).get(sessionHash);
    const at = clock();
    check(row && row.issued > 0 && row.issued <= row.seen && row.seen <= at && at < row.seen + idle && at < row.issued + absolute);
    return row;
  }
  function logout({ sessionId }) {
    const key = mac('session', sessionId);
    db.query('DELETE FROM proofs WHERE sessionHash=?').run(key);
    db.query('DELETE FROM session WHERE token=?').run(key);
    return { ok: true };
  }
  async function signDispatcherRequest(input) {
    check(exact(input, ['sessionId', 'action', 'body'], ['now']));
    const { sessionId, action, body } = input;
    checkSiteEditBody(action, body);
    // A caller timestamp cannot replace the live clock after waiting in queue.
    if ('now' in input) check(time(input.now) && input.now <= clock());
    const key = mac('session', sessionId);
    const { digest, issued } = session(key);
    const binding = await live(digest, await ring());
    if (!binding.ok) return binding;
    const { principal, head } = binding.body;
    const bodyDigest = await siteEditRequestBodyDigest(body);
    const issuedAt = clock();
    const expiresAt = Math.min(issuedAt + 30_000, issued + absolute, binding.body.expiresAt);
    const request = copy({ ...scope, principal, certificateDigest: digest, head, action, bodyDigest, nonce: token(), issuedAt, expiresAt });
    const signature = await signSiteEditRequest(requestSigningKey, request);
    check(session(key).digest === digest && clock() < expiresAt && db.query('SELECT COUNT(*) AS n FROM proofs').get().n < 256);
    db.query('INSERT INTO proofs VALUES(?,?,?,?,?)').run(request.nonce, key, digest, signature, expiresAt);
    db.query('UPDATE session SET seen=? WHERE token=?').run(clock(), key);
    return { ok: true, identity: identity(principal), method: 'passkey', issuedAt: issued, request, signature,
      certificate: binding.body, certificateSignature: binding.signature };
  }
  // Final admission point, called by the confined receiver after its own proof
  // checks. This is the only place a proof can become an admitted receipt.
  async function consumeNonce({ request, signature, action, body }) {
    const proof = await verifySiteEditRequest({ body: request, signature, siteAuthPublicKey, pin, expectedAction: action, expectedBody: body, now: clock() });
    check(proof.ok);
    const row = db.query('SELECT * FROM proofs WHERE nonce=? AND signature=?').get(request.nonce, signature);
    check(row && row.digest === request.certificateDigest);
    const binding = await live(row.digest, await ring());
    if (!binding.ok) return binding;
    const current = session(row.sessionHash);
    check(current.digest === row.digest && request.principal === binding.body.principal && request.head === binding.body.head
      && row.expires > clock() && db.query('DELETE FROM proofs WHERE nonce=?').run(request.nonce).changes === 1);
    return { ok: true, identity: identity(request.principal), method: 'passkey', issuedAt: current.issued,
      sessionBinding: current.id, certificateDigest: row.digest };
  }
  async function revoke(input) {
    check(exact(input, ['body', 'signature'], ['now']));
    if ('now' in input) check(time(input.now) && input.now <= clock());
    const { body, signature } = input;
    const proof = await verifySiteEditRevocation({ body, signature, pin, ringView: await ring(), now: clock() });
    check(proof.ok && clock() <= body.deadline);
    const digest = body.certificateDigest;
    const row = db.query('UPDATE certified SET revoked=1 WHERE digest=? AND revoked=0 RETURNING principal,credential').get(digest);
    check(row);
    db.query('DELETE FROM session WHERE userId=?').run(row.principal);
    db.query('DELETE FROM proofs WHERE digest=?').run(digest);
    // Discoverable login challenges have no known principal until completion.
    db.exec('DELETE FROM challenges');
    for (const [key, state] of pending) if (state.credential?.id === row.credential) pending.delete(key);
    return { ok: true, revoked: true, certificateDigest: digest };
  }
  const admit = serial(signDispatcherRequest);
  const provider = Object.freeze({ providerId, pin, siteAuthPublicKey, begin: serial(begin, false), dropChallenge: serial(dropChallenge), finish: serial(finish),
    admit, signDispatcherRequest: admit, consumeNonce: serial(consumeNonce), revoke: serial(revoke), logout: serial(logout),
    beginCertification: serial(beginCertification), finishCertification: serial(finishCertification),
    inspectPendingCertification: serial(inspectPendingCertification), deliverCertification: serial(deliverCertification),
    isRevoked: digest => db.query('SELECT revoked FROM certified WHERE digest=?').get(digest)?.revoked === 1, close });
  counts.set(provider, view => {
    const head = healthy(view);
    return db.query('SELECT certificate FROM certified WHERE revoked=0').all().filter(row => parseUniqueJson(row.certificate).head !== head.hash).length;
  });
  return validateEditIdentityProvider(provider, pin);
}
