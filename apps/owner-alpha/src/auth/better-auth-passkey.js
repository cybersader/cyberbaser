import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { admitConsoleCertificate, canonicalJson, consoleHandoff, CONSOLE_CERT_MS, HANDOFF_MS, creationChallenge,
  fromB64url, grantHash, parseUniqueJson, registrationCode, sha256Hex, signConsoleRead, validateRegistrationGrant,
  verifyConsoleCertificate, verifyConsoleRevocation, verifyRegistrationGrant } from '../../../../packages/signed-intent/src/index.js';
import { verifyRegistration } from '../publisher/enrollment-proofs.js';
import { exact, requireEnrollment as check, validateBootstrapPolicy } from '../publisher/enrollment-policy.js';
import { freshRing, passkeySessionAccess } from './passkey-console-access.js';
import { random, startReview } from './publisher.js';

// Bootstrap has no local account, session or secret. Only the publisher can
// release a host-approved grant, choose challenges and accept raw responses.
export function betterAuthPasskey({ publisher, now = Date.now }) {
  const live = new WeakSet();
  return Object.freeze({ id: 'better-auth-passkey', kind: 'passkey',
    isConfigured: (policy) => validateBootstrapPolicy(policy).provider.kind === 'passkey',
    async start(input) {
      const { policy, B, flow } = input;
      const { D, T, C } = await startReview(input, now());
      const G = validateRegistrationGrant(input.G);
      check(G.flow === flow && G.B === B && G.D === D && G.policyDigest === C.policyDigest && G.origin === policy.origin
        && G.rpId === policy.provider.rpId && G.expiresAt <= T.expiresAt && G.expiresAt > now());
      const privateState = { policy, T, C, G, flow };
      live.add(privateState);
      return { ok: true, publicOptions: { code: await registrationCode(G) }, privateState };
    },
    async registration(state) {
      check(live.has(state) && !state.signature);
      const { G, signature, publicKey } = await publisher.registrationOptions({ flow: state.flow });
      const { T, C, policy, flow } = state;
      const result = await verifyRegistrationGrant({ G, signature, T, C, expected: state.G,
        hostPublicKey: policy.provider.hostPublicKey, now: now() });
      check(result.ok && publicKey.rp.id === G.rpId && publicKey.user.id === G.userHandle
        && publicKey.authenticatorSelection.userVerification === 'required'
        && publicKey.challenge === await creationChallenge({ grantHash: result.grantHash, D: G.D, B: G.B, flow }));
      state.signature = signature;
      return publicKey;
    },
    async assertion(state, registration) {
      check(live.has(state) && state.signature && !state.registration && fromB64url(registration.id, 1, 1023));
      const { publicKey } = await publisher.assertionOptions({ flow: state.flow, credentialId: registration.id });
      check(publicKey.rpId === state.G.rpId && publicKey.userVerification === 'required'
        && publicKey.allowCredentials.length === 1 && publicKey.allowCredentials[0].id === registration.id);
      state.registration = registration;
      return publicKey;
    },
    async verify({ policy, privateState, response }) {
      check(live.delete(privateState) && privateState.policy === policy);
      const { flow, G, signature, registration } = privateState;
      check(now() < G.expiresAt && signature && registration && response.id === registration.id);
      return { ok: true, facts: { evidence: { flow, G, signature, registration, authentication: response }, expires: G.expiresAt } };
    },
  });
}

async function privateDatabase(directory) {
  await mkdir(directory, { mode: 0o700 }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
  const dir = await lstat(directory);
  check(await realpath(directory) === directory && dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o7777) === 0o700);
  const file = path.join(directory, 'accounts.sqlite');
  const fd = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  await fd.close();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = await lstat(file + suffix).catch((e) => { if (e.code !== 'ENOENT' || !suffix) throw e; });
    if (stat) check(stat.isFile() && stat.uid === dir.uid && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600);
  }
  const { Database } = await import('bun:sqlite');
  const db = new Database(file, { readwrite: true });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000');
  return db;
}

function checkAssertion(response, principal) {
  const data = parseUniqueJson(fromB64url(response.response.clientDataJSON, 1, 4096));
  check(response.type === 'public-key' && response.id === response.rawId && data.type === 'webauthn.get'
    && !('topOrigin' in data) && (!('crossOrigin' in data) || data.crossOrigin === false)
    && (response.response.userHandle == null || response.response.userHandle === principal));
}

const credentialHash = id => sha256Hex(fromB64url(id, 1, 1023));
const idle = 15 * 60_000;
const absolute = 8 * 3600_000;
// Single-process under the auth UID. The HTTP handoff can never supply a
// raw credential binding or invoke the private certification API.
export async function createPasskeyStore({ policy: input, directory, secret, authEpoch, authPrivateKey, authPublicKey,
  publisher, now = Date.now }) {
  const policy = validateBootstrapPolicy(input);
  const { installationId, origin } = policy;
  const rpId = new URL(origin).hostname;
  check(fromB64url(secret, 32) && fromB64url(authEpoch, 32) && authPrivateKey?.algorithm?.name === 'Ed25519'
    && /^[0-9a-f]{64}$/u.test(authPublicKey) && authPublicKey !== policy.publisher && authPublicKey !== policy.provider.hostPublicKey);
  const pins = Object.freeze({ installationId, publisher: policy.publisher, origin, rpId, authEpoch });
  const readRing = async () => {
    const ring = await freshRing(publisher, policy.publisher, now);
    const readKey = Buffer.from(authPublicKey, 'hex').toString('base64url');
    check(ring.recoveryKey !== readKey && !ring.devices.some((device) => device.publicKey === readKey));
    return ring;
  };
  await import('reflect-metadata');
  const { betterAuth } = await import('better-auth');
  const { getMigrations } = await import('better-auth/db/migration');
  const { passkey } = await import('@better-auth/passkey');
  const { verifyAuthenticationResponse } = await import('@simplewebauthn/server');
  const db = await privateDatabase(directory);
  const hmac = (value) => createHmac('sha256', secret).update('console-session\n' + value).digest('hex');
  const options = { database: db, baseURL: origin, secret, trustedOrigins: [origin], logger: { disabled: true },
    emailAndPassword: { enabled: false, disableSignUp: true }, account: { accountLinking: { enabled: false } },
    session: { expiresIn: absolute / 1000, cookieCache: { enabled: false }, additionalFields: {
      issued: { type: 'number', required: false }, seen: { type: 'number', required: false },
    } },
    // Better Auth's response and cookies never leave this process. Even its
    // internal session row starts with a non-bearer verifier, not a token.
    databaseHooks: { session: { create: { before: async (row) => ({ data: { ...row, token: hmac(row.token) } }) } } },
    plugins: [passkey({ rpID: rpId, rpName: policy.serverName, origin,
      authenticatorSelection: { userVerification: 'required' } })] };
  let api;
  try {
    await (await getMigrations(options)).runMigrations();
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS unique_credential ON passkey(credentialID);
      CREATE TABLE IF NOT EXISTS certified (digest TEXT PRIMARY KEY, principal TEXT UNIQUE NOT NULL,
        credential TEXT UNIQUE NOT NULL, certificate TEXT NOT NULL, signature TEXT NOT NULL, revoked INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS revoked_provisional (credentialIdHash TEXT PRIMARY KEY)`);
    ({ api } = betterAuth(options));
  } catch (error) { db.close(); throw error; }
  let revocations = 0;
  const grants = new Map();
  const nonces = new Map();
  const provisionals = new Map();
  const logins = new WeakSet();
  const handoffs = new WeakSet();
  function prune(book) {
    for (const [key, item] of book) if (now() >= item.expires) book.delete(key);
    check(book.size < 128);
  }
  function checkNotRevoked(id) {
    check(!db.query('SELECT 1 FROM certified WHERE credential=? AND revoked=1').get(id)
      && !db.query('SELECT 1 FROM revoked_provisional WHERE credentialIdHash=?').get(credentialHash(id)));
  }
  function lookup(digest) {
    const row = db.query(`SELECT c.*, p.publicKey, p.counter FROM certified c JOIN passkey p ON c.credential=p.credentialID
      AND c.principal=p.userId WHERE c.digest=? AND c.revoked=0`).get(digest);
    check(row);
    const certificate = parseUniqueJson(row.certificate);
    check(certificate.principal === row.principal && certificate.authEpoch === authEpoch && certificate.expiresAt > now()
      && certificate.credentialIdHash === credentialHash(row.credential)
      && certificate.cosePublicKeyHash === sha256Hex(Buffer.from(row.publicKey, 'base64')));
    return { certificate, certificateSignature: row.signature };
  }
  async function live(digest) {
    const ring = await readRing();
    const { certificate, certificateSignature } = lookup(digest);
    const checked = await verifyConsoleCertificate({ ...pins, ring, certificate, signature: certificateSignature, now: now() });
    check(checked.ok && checked.digest === digest);
    return certificate;
  }
  // One opaque user handle per certified passkey. Neither a browser signup
  // nor a successful bootstrap can insert a user or mark a credential trusted.
  async function certificationOptions({ id, publicKey, principal, keyId, expiresAt }) {
    const ring = await readRing();
    check(fromB64url(id, 1, 1023) && fromB64url(publicKey, 1, 4096) && fromB64url(principal, 32)
      && expiresAt > now() && ring.devices.some((device) => device.keyId === keyId));
    checkNotRevoked(id);
    prune(grants);
    const challenge = random();
    const certificate = { ...pins, head: ring.head, keyId, principal, scope: 'console-read', challenge, expiresAt,
      credentialIdHash: credentialHash(id), cosePublicKeyHash: sha256Hex(fromB64url(publicKey, 1, 4096)) };
    const assertion = { challenge: random(), rpId, userVerification: 'required', allowCredentials: [{ id, type: 'public-key' }] };
    grants.set(challenge, { expected: canonicalJson(certificate), id, publicKey, revocations,
      challenge: assertion.challenge, expires: now() + 60_000 });
    return { certificate, publicKey: assertion };
  }
  async function certify({ certificate, signature, authentication }) {
    const grant = grants.get(certificate.challenge);
    check(grant && grants.delete(certificate.challenge) && grant.expected === canonicalJson(certificate) && grant.expires > now());
    const proof = await possession({ ...grant, principal: certificate.principal }, authentication);
    const admitted = await admitConsoleCertificate({ ...pins, certificate, signature, ring: await readRing(), now: now(),
      consume: (challenge) => challenge === certificate.challenge && grant.expires > now() });
    check(admitted.ok && grant.revocations === revocations && canonicalJson(admitted.certificate) === grant.expected);
    return persist({ ...grant, ...proof }, admitted, signature);
  }
  async function possession({ id, publicKey, principal, challenge, counter = 0 }, authentication) {
    const prior = db.query('SELECT counter, userId, publicKey FROM passkey WHERE credentialID=?').get(id);
    const key = fromB64url(publicKey, 1, 4096);
    check(!prior || (prior.userId === principal && prior.publicKey === key.toString('base64')));
    checkAssertion(authentication, principal);
    check(authentication.id === id);
    const result = await verifyAuthenticationResponse({ response: authentication, expectedChallenge: challenge,
      expectedOrigin: origin, expectedRPID: rpId, requireUserVerification: true,
      credential: { id, publicKey: key, counter: prior?.counter ?? counter } });
    check(result.verified && result.authenticationInfo.userVerified);
    const { newCounter, credentialDeviceType, credentialBackedUp } = result.authenticationInfo;
    return { info: { newCounter, credentialDeviceType, credentialBackedUp }, priorCounter: prior?.counter ?? null };
  }
  function persist(grant, admitted, signature) {
    const { principal } = admitted.certificate;
    const { id, publicKey, info } = grant;
    const key = fromB64url(publicKey, 1, 4096);
    db.transaction(() => {
      checkNotRevoked(id);
      const at = new Date(now()).toISOString();
      db.query('INSERT OR IGNORE INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,0,?,?)')
        .run(principal, principal, principal + '@local.invalid', at, at);
      if (grant.priorCounter === null) db.query(`INSERT INTO passkey(id,publicKey,userId,credentialID,counter,deviceType,backedUp,createdAt)
        VALUES(?,?,?,?,?,?,?,?)`).run(random(), key.toString('base64'), principal, id, info.newCounter, info.credentialDeviceType,
          Number(info.credentialBackedUp), at);
      else check(db.query('UPDATE passkey SET counter=? WHERE credentialID=? AND counter=? AND userId=? AND publicKey=?')
        .run(info.newCounter, id, grant.priorCounter, principal, key.toString('base64')).changes === 1);
      db.query('DELETE FROM session WHERE userId=?').run(principal);
      db.query(`INSERT INTO certified VALUES(?,?,?,?,?,0) ON CONFLICT(credential) DO UPDATE SET
        digest=excluded.digest, certificate=excluded.certificate, signature=excluded.signature WHERE certified.revoked=0`)
        .run(admitted.digest, principal, id, grant.expected, signature);
    })();
    provisionals.delete(admitted.certificate.credentialIdHash);
    return admitted.digest;
  }

  // The browser can create a provisional credential, but cannot create an
  // account. Only the verified registration and assertion survive in memory
  // until the original pre-session returns its exact signed reply.
  async function browserRing() {
    const ring = await readRing();
    check(ring.policy.sites.includes(policy.publisher) && ring.policy.ringChangeStrength === 'device');
    return ring;
  }
  async function provisional(registration, principal, challenge) {
    check(fromB64url(registration.id, 1, 1023));
    const credential = await verifyRegistration(registration, registration.id, origin, rpId, challenge);
    return { id: credential.id, principal, publicKey: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter };
  }
  // Only verified provisional credentials are selectable. Keep just their
  // binding until expiry, never a second copy of the raw key or assertion.
  function rememberProvisional({ id, publicKey, principal }) {
    checkNotRevoked(id);
    if (db.query('SELECT 1 FROM certified WHERE credential=?').get(id)) return;
    const hash = credentialHash(id);
    const at = now();
    prune(provisionals);
    const createdAt = provisionals.get(hash)?.createdAt ?? new Date(at).toISOString();
    provisionals.set(hash, { principal, cosePublicKeyHash: sha256Hex(fromB64url(publicKey, 1, 4096)),
      createdAt, expires: at + HANDOFF_MS, digest: null });
  }
  async function bootstrapCredential({ G, registration, authentication }) {
    const challenge = await creationChallenge({ grantHash: await grantHash(G), D: G.D, B: G.B, flow: G.flow });
    const credential = await provisional(registration, G.userHandle, challenge);
    // Called only after publisher approval of this exact evidence.
    credential.counter = fromB64url(authentication.response.authenticatorData, 37, 4096).readUInt32BE(33);
    rememberProvisional(credential);
    return credential;
  }
  async function browserOptions(mode, initial) {
    const ring = await browserRing();
    const state = { mode, head: ring.head.hash, challenge: random(), expires: now() + 60_000, revocations };
    if (mode === 'create') {
      state.principal = random();
      return { state, publicKey: { rp: { id: rpId, name: policy.serverName },
        user: { id: state.principal, name: 'console-' + state.principal.slice(0, 8), displayName: 'Read-only server status' },
        challenge: state.challenge, attestation: 'none', authenticatorSelection: { userVerification: 'required' },
        pubKeyCredParams: [-7, -257].map((alg) => ({ type: 'public-key', alg })) } };
    }
    if (mode === 'initial') {
      check(initial);
      checkNotRevoked(initial.id);
      state.credential = initial;
    } else check(mode === 'existing' || mode === 'revoke');
    return assertionOptions(state);
  }
  function assertionOptions(state) {
    const ids = state.credential ? [state.credential.id] : db.query('SELECT credential FROM certified WHERE revoked=0').all().map(row => row.credential);
    check(ids.length);
    return { state: { ...state, ids }, publicKey: { rpId, userVerification: 'required', challenge: state.challenge,
      allowCredentials: ids.map(id => ({ type: 'public-key', id })) } };
  }
  async function browserAttest(state, registration) {
    check(state.mode === 'create' && !state.credential && state.expires > now());
    const credential = await provisional(registration, state.principal, state.challenge);
    check(state.expires > now());
    return assertionOptions({ ...state, challenge: random(), expires: now() + 60_000, credential });
  }
  async function browserProof(state, authentication) {
    check(state.expires > now() && state.ids.includes(authentication.id));
    const id = authentication.id;
    const row = db.query(`SELECT c.digest, c.principal, p.publicKey FROM certified c JOIN passkey p ON p.credentialID=c.credential
      AND p.userId=c.principal WHERE c.credential=? AND c.revoked=0`).get(id);
    check(state.credential || row);
    checkNotRevoked(id);
    const credential = state.credential ?? { id, principal: row.principal, publicKey: Buffer.from(row.publicKey, 'base64').toString('base64url') };
    const proof = await possession({ ...credential, challenge: state.challenge }, authentication);
    const ring = await browserRing();
    const at = now();
    check(state.head === ring.head.hash && state.expires > at && state.revocations === revocations);
    if (!row) rememberProvisional(credential);
    const action = state.mode === 'revoke' ? 'revoke' : 'allow';
    const binding = { ...pins, head: ring.head, principal: credential.principal, scope: 'console-read', challenge: random(),
      expiresAt: at + (action === 'allow' ? CONSOLE_CERT_MS : HANDOFF_MS), credentialIdHash: credentialHash(id),
      cosePublicKeyHash: sha256Hex(fromB64url(credential.publicKey, 1, 4096)) };
    const request = { kind: 'cyberbaser.console-request.v1', action, binding, expiresAt: at + HANDOFF_MS };
    return handoff(request, { ...credential, ...proof, digest: row?.digest ?? null });
  }
  function targets() {
    const all = new Map();
    for (const [hash, item] of provisionals) {
      if (now() < item.expires) all.set(hash, item);
      else provisionals.delete(hash);
    }
    // Include expired and old-head certificates: they too could be renewed.
    for (const row of db.query(`SELECT c.digest,c.credential,c.principal,p.createdAt,p.publicKey FROM certified c
      JOIN passkey p ON c.credential=p.credentialID AND c.principal=p.userId WHERE c.revoked=0`).all()) {
      all.set(credentialHash(row.credential), { digest: row.digest, principal: row.principal, createdAt: row.createdAt,
        cosePublicKeyHash: sha256Hex(Buffer.from(row.publicKey, 'base64')) });
    }
    return all;
  }
  async function browserTargets() {
    await browserRing();
    return Array.from(targets(), ([credentialIdHash, { createdAt }]) => ({ credentialIdHash, createdAt }));
  }
  async function browserLost(credentialIdHash) {
    const ring = await browserRing();
    const target = targets().get(credentialIdHash);
    check(target);
    const { digest, principal, cosePublicKeyHash } = target;
    const expiresAt = target.expires ?? now() + HANDOFF_MS;
    const binding = { ...pins, head: ring.head, principal, scope: 'console-read', challenge: random(), expiresAt,
      credentialIdHash, cosePublicKeyHash };
    return handoff({ kind: 'cyberbaser.console-request.v1', action: 'revoke-lost', binding, expiresAt }, { digest });
  }
  function handoff(request, data) {
    const grant = parseUniqueJson(canonicalJson({ ...data, request, revocations }));
    handoffs.add(grant);
    return { request, grant };
  }
  async function browserFinish(grant, reply) {
    check(handoffs.delete(grant) && exact(reply, ['kind', 'action', 'certificate', 'signature']) && reply.kind === 'cyberbaser.console-cert.v1'
      && reply.action === grant.request.action && grant.revocations === revocations);
    const { certificate, signature } = reply;
    const expected = canonicalJson(consoleHandoff(grant.request, certificate.keyId, now()));
    check(expected === canonicalJson(certificate));
    const ring = await browserRing();
    const verify = reply.action === 'allow' ? verifyConsoleCertificate : verifyConsoleRevocation;
    const admitted = await verify({ ...pins, certificate, signature, ring, now: now() });
    check(admitted.ok && grant.revocations === revocations && grant.request.expiresAt > now());
    // Revocation never enters the write path that creates a certificate.
    if (reply.action !== 'allow') {
      const target = targets().get(certificate.credentialIdHash);
      check(target && target.digest === grant.digest && target.principal === certificate.principal
        && target.cosePublicKeyHash === certificate.cosePublicKeyHash);
      return revoke(grant.digest, certificate.credentialIdHash);
    }
    // A renewal or removal while the plugin was showing the request wins,
    // including for synchronized authenticators whose counter stays at zero.
    const current = db.query('SELECT digest FROM certified WHERE credential=? AND revoked=0').get(grant.id);
    check((current?.digest ?? null) === grant.digest);
    persist({ ...grant, expected }, admitted, signature);
  }
  async function beginLogin() {
    const ring = await readRing();
    const at = now();
    db.query('DELETE FROM session WHERE seen<=? OR issued<=?').run(at - idle, at - absolute);
    db.exec("DELETE FROM verification WHERE julianday(expiresAt)<=julianday('now')");
    const allowCredentials = [];
    for (const { digest, credential } of db.query('SELECT digest, credential FROM certified WHERE revoked=0').all()) {
      try {
        const { certificate, certificateSignature } = lookup(digest);
        const verified = await verifyConsoleCertificate({ ...pins, ring, certificate, signature: certificateSignature, now: at });
        if (verified.ok && verified.digest === digest) allowCredentials.push({ id: credential, type: 'public-key' });
      } catch { /* A stale or invalid binding is never a sign-in option. */ }
    }
    check(allowCredentials.length);
    const response = await api.generatePasskeyAuthenticationOptions({ headers: new Headers(), asResponse: true });
    check(response.ok);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const state = { cookie, expires: now() + 60_000, revocations, head: ring.head.hash, ids: allowCredentials.map(({ id }) => id) };
    logins.add(state);
    const publicKey = await response.json();
    check(publicKey.rpId === rpId && publicKey.userVerification === 'required');
    publicKey.allowCredentials = allowCredentials;
    return { publicKey, state };
  }
  async function login(state, response) {
    check(logins.delete(state) && now() < state.expires && state.revocations === revocations && state.ids.includes(response.id));
    const { digest } = db.query('SELECT digest FROM certified WHERE credential=? AND revoked=0').get(response.id);
    const { principal, head } = await live(digest);
    check(head.hash === state.head);
    checkAssertion(response, principal);
    const { session } = await api.verifyPasskeyAuthentication({ headers: new Headers({ cookie: state.cookie, origin }), body: { response } });
    check(session.userId === principal && (await live(digest)).principal === principal && now() < state.expires);
    const token = random();
    const at = now();
    check(db.query('UPDATE session SET token=?, issued=?, seen=? WHERE id=? AND userId=?')
      .run(hmac(token), at, at, session.id, principal).changes === 1);
    return token;
  }
  function sessionRow(hash) {
    const row = db.query(`SELECT s.issued,s.seen,c.digest FROM session s JOIN certified c ON s.userId=c.principal
      WHERE s.token=? AND c.revoked=0`).get(hash);
    const at = now();
    check(row && row.issued > 0 && row.issued <= row.seen && row.seen <= at && at < row.seen + idle && at < row.issued + absolute);
    return row;
  }
  async function issueRead(token) {
    check(fromB64url(token, 32));
    const hash = hmac(token);
    const { digest } = sessionRow(hash);
    const { head } = await live(digest);
    const issuedAt = now();
    const request = { kind: 'console-read', subject: 'site-1', read: 'redacted-status', installationId,
      publisher: policy.publisher, head, certificateDigest: digest, nonce: random(), issuedAt, expiresAt: issuedAt + 30_000 };
    const signature = await signConsoleRead(authPrivateKey, request);
    check(sessionRow(hash).digest === digest);
    prune(nonces);
    db.query('UPDATE session SET seen=? WHERE token=?').run(now(), hash);
    nonces.set(request.nonce, { hash, expires: request.expiresAt });
    return { request, signature };
  }
  const access = passkeySessionAccess({ pins, authPublicKey, readRing, lookup, now,
    consume(nonce, digest, request) {
      const issued = nonces.get(nonce);
      return !!issued && nonces.delete(nonce) && now() < issued.expires
        && sessionRow(issued.hash).digest === request.certificateDigest && lookup(request.certificateDigest) !== null;
    } });
  // Serialize counter updates across both certification and plugin login.
  let queue = Promise.resolve();
  function serial(fn) {
    return (...args) => {
      const input = args.map((arg) => logins.has(arg) || handoffs.has(arg) ? arg : parseUniqueJson(canonicalJson(arg)));
      const result = queue.then(() => fn(...input));
      queue = result.catch(() => {});
      return result;
    };
  }
  function revoke(digest, provisionalHash) {
    db.transaction(() => {
      if (digest === null) {
        // A provisional credential has no account or sessions yet.
        check(provisionals.has(provisionalHash));
        db.query('INSERT INTO revoked_provisional VALUES(?)').run(provisionalHash);
        return;
      }
      check(db.query('UPDATE certified SET revoked=1 WHERE digest=? AND revoked=0').run(digest).changes === 1);
      db.query('DELETE FROM session WHERE userId=(SELECT principal FROM certified WHERE digest=?)').run(digest);
    })();
    revocations++;
    grants.clear();
    provisionals.clear();
    nonces.clear();
  }
  return Object.freeze({ bootstrapCredential, browserOptions, browserAttest, browserProof: serial(browserProof), browserFinish: serial(browserFinish),
    browserTargets, browserLost, certificationOptions, certify: serial(certify), beginLogin, login: serial(login), issueRead, access,
    logout(token) { db.query('DELETE FROM session WHERE token=?').run(hmac(token)); },
    revoke: digest => revoke(digest), close: () => db.close() });
}
