// Real Unix-domain-socket rehearsal for the public-site editor ingress:
// exercises real HTTP over a 0600 Unix socket (the exact upstream transport
// used behind Nginx), strict headers/CSP, /.well-known/webauthn 404, hostile
// same-site reader refusal, spoofed proxy-header refusal, NPM preflight, and
// auth-provider restart + revocation. No network is used.
import { afterEach, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as wire from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { createSiteEditIngress, validateIngressProxyConfig } from '../src/auth/site-edit-ingress.js';
import { createSiteEditPasskeyProvider } from '../src/auth/site-edit-provider.js';
import { freezeSnapshot } from '../src/public-artifact.js';
import cloudflare from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { removeTree } from '../src/safe-remove.js';
import { createSiteEditDispatcher } from '../src/site-edit/dispatcher.js';
import { buildSiteEditIndex } from '../src/site-edit/index-store.js';
import { createSiteEditVertical } from '../src/site-edit/vertical-flow.js';
import { b64, device, ec, entry, key, kit, passkey, start } from './enrollment-fixture.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { authenticator } from './passkey-authenticator.js';

const cleanups = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const random = () => randomBytes(32).toString('base64url');
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (cwd, ...args) => git(cwd, ...args).toString('utf8').trim();

async function passkeyFor(pin, principal) {
  const virtual = await authenticator(principal, random());
  const bytes = (value) => Buffer.from(value, 'base64url');
  function rebind(credential) {
    const { response } = credential;
    const client = JSON.stringify({ ...JSON.parse(bytes(response.clientDataJSON)), origin: pin.origin });
    const field = response.attestationObject ? 'attestationObject' : 'authenticatorData';
    const data = bytes(response[field]);
    const at = data.indexOf(wire.sha256(passkey.rpId));
    wire.sha256(pin.rpId).copy(data, at);
    return { ...credential, response: { ...response, [field]: b64(data), clientDataJSON: b64(client),
      ...(response.signature ? { signature: b64(sign('sha256', Buffer.concat([data, wire.sha256(client)]), ec.privateKey)) } : {}) } };
  }
  return { register: (options) => rebind(virtual.register(options)), get: (options) => rebind(virtual.get(options)) };
}

function unixRequest(socketPath, { method = 'GET', path, host, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const reqHeaders = { Host: host, ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(payload.length);
    }
    import('node:http').then(({ request }) => {
      const req = request({ socketPath, method, path, headers: reqHeaders }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : null,
          });
        });
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    }).catch(reject);
  });
}

test('real 0600 Unix-socket ingress enforces CSP, 404 webauthn, header stripping, login/edit/status, restart and revocation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'site-edit-unix-')));
  cleanups.push(() => removeTree(root));
  const [remoteDir, repoDir, authDir, sockDir] = ['remote.git', 'work', 'auth', 'run'].map((n) => join(root, n));
  for (const dir of [remoteDir, repoDir, authDir, sockDir]) mkdirSync(dir, { mode: 0o700 });
  const socketPath = join(sockDir, 'edit-cyberchief.sock');

  const [publisher, authKey] = await Promise.all([61, 62].map(key));
  const policy = { ...DEFAULT_RING_POLICY, sites: [publisher.hex] };
  const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey, policy });
  const { state: ring } = await verifyRing([genesis], { anchor: null, now: start });
  const pin = {
    installationId: random(),
    site: 'cyberchief',
    publisher: publisher.hex,
    ringId: ring.head.ringId,
    authEpoch: random(),
    origin: 'https://edit.cyberchief.example',
    rpId: 'edit.cyberchief.example',
    publicBaseUrl: 'https://cyberchief.example',
  };

  // Verify the exact Nginx server block for this Unix socket passes preflight.
  const nginxConf = `server {
    listen 443 ssl; server_name ${pin.rpId}; access_log off;
    if ($ssl_server_name != "${pin.rpId}") { return 421; }
    if ($http_host != ${pin.rpId}) { return 421; }
    if ($http_x_real_ip != "") { return 403; }
    allow 10.0.0.0/8; deny all;
    location / {
      client_max_body_size 48k;
      limit_req zone=edit_req burst=10 nodelay;
      proxy_pass_request_headers off;
      proxy_set_header Host $http_host;
      proxy_set_header Cookie $http_cookie;
      proxy_set_header Origin $http_origin;
      proxy_set_header Sec-Fetch-Site $http_sec_fetch_site;
      proxy_set_header X-CSRF-Token $http_x_csrf_token;
      proxy_set_header Content-Type $http_content_type;
      proxy_pass http://unix:${socketPath};
    }
  }`;
  expect(validateIngressProxyConfig(nginxConf, { origin: pin.origin, socketPath })).toBe(true);

  const postFile = 'content/some-post.md';
  const before = '---\r\ntitle: Private\r\n---\r\nOn Friday.\r\n';
  git(remoteDir, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(repoDir, 'init', '--quiet', '--initial-branch=main');
  for (const [k, v] of [['user.name', 'Site Owner'], ['user.email', 'owner@example.test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    git(repoDir, 'config', k, v);
  }
  git(repoDir, 'remote', 'add', 'origin', remoteDir);
  mkdirSync(join(repoDir, 'content'));
  writeFileSync(join(repoDir, postFile), before);
  writeFileSync(join(repoDir, 'publish.yml'), `${postFile}\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '--quiet', '-m', 'First');
  git(repoDir, 'push', '--quiet', 'origin', 'main');
  const firstCommit = gitText(repoDir, 'rev-parse', 'HEAD');

  const publicBaseUrl = `${pin.publicBaseUrl}/`;
  const host = createFakeCloudflare({ scripts: ['cyberchief'], publicBaseUrl });
  const workers = cloudflare.create({ token: host.token, target: host.target, publicBaseUrl, http: host.http });
  const renderPublicSnapshot = async ({ source }) => {
    const text = (await source.read(postFile)).toString('utf8');
    const line = text.slice(text.indexOf('---', 3) + 3).trim();
    return [{ path: 'some-post.html', bytes: Buffer.from(`<!doctype html><html><body><p>${line}</p></body></html>`) }];
  };
  const deploySnapshot = async ({ commit, snapshot }) => {
    const { versionId } = await workers.upload({ files: snapshot.files, readFile: snapshot.read, commit, artifactDigest: snapshot.artifactDigest });
    await workers.activate(versionId);
    return { deploymentVersion: versionId };
  };
  const fetchLive = async (url) => (await host.http({ method: 'GET', url })).body;
  const buildIndex = async ({ source, snapshot, deploymentVersion, repository }) => {
    const bytes = await source.read(postFile);
    const line = bytes.toString('utf8').slice(bytes.toString('utf8').indexOf('---', 3) + 3).trim();
    const startByte = bytes.indexOf(line);
    const publicBytes = snapshot.read('some-post.html');
    const { mode, blobSha } = source.files.find((f) => f.path === postFile);
    return {
      policyRevision: wire.sha256Hex(await source.read('publish.yml')),
      index: buildSiteEditIndex({
        pin, deploymentVersion, commit: source.commit, policyRevision: wire.sha256Hex(await source.read('publish.yml')), rendererPin: 'r1',
        pages: [{ pagePath: '/some-post', repository, repoPath: postFile, mode, blobSha, sourceBytes: bytes, publicText: line,
          publicBytes, pageDigest: wire.sha256Hex(publicBytes), hiddenRanges: [],
          blocks: [{ kind: 'paragraph', startByte, endByte: startByte + Buffer.byteLength(line), text: line }] }],
      }),
    };
  };

  let clock = start;
  const sessionSecret = random();
  let provider = await createSiteEditPasskeyProvider({
    pin, directory: authDir, sessionSecret, requestSigningKey: authKey.cryptoKey, getRingView: () => ring, now: () => clock,
  });
  cleanups.push(() => provider.close());

  const initialSource = { read: async (p) => git(repoDir, 'cat-file', 'blob', `${firstCommit}:${p}`) };
  const confirmed = await deploySnapshot({ commit: firstCommit, snapshot: freezeSnapshot(await renderPublicSnapshot({ source: initialSource })) });
  const vertical = await createSiteEditVertical({
    pin, target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' }, repoDir, remoteDir,
    ring: { view: () => ring }, confirmedDeployment: { commit: firstCommit, ...confirmed },
    deploySnapshot, fetchLive, renderPublicSnapshot, buildIndex, now: () => clock,
    dispatcher: (ports) => createSiteEditDispatcher({
      ...ports, siteAuthPublicKey: provider.siteAuthPublicKey,
      consumeNonce: async ({ request, signature, action, body }) => (await provider.consumeNonce({ request, signature, action, body })).ok,
    }),
  });

  // Certify virtual editor passkey.
  const preId = random();
  const begun = await provider.beginCertification({ preSessionId: preId, keyId: device.keyId });
  const auth = await passkeyFor(pin, begun.publicKey.user.id);
  const proved = await provider.finishCertification({ preSessionId: preId, rendezvous: begun.rendezvous, registration: auth.register(begun.publicKey) });
  await provider.finishCertification({ preSessionId: preId, rendezvous: begun.rendezvous, authentication: auth.get(proved.publicKey) });
  const pending = await provider.inspectPendingCertification({ rendezvous: begun.rendezvous });
  const certSig = await wire.signSiteEditCertificate(device.cryptoKey, pending.body);
  const delivered = await provider.deliverCertification({ rendezvous: begun.rendezvous, preSessionId: preId, body: pending.body, signature: certSig });
  expect(delivered.ok).toBe(true);

  let ingressHandle = createSiteEditIngress({
    registry: [pin],
    providersBySite: new Map([[pin.site, provider]]),
    dispatchersBySite: new Map([[pin.site, vertical.dispatcher]]),
    now: () => clock,
  });
  // Per-site Unix socket binds servername from the trusted vhost socket, never from Host.
  const server = createServer((req, res) => {
    req.socket.servername = pin.rpId;
    void ingressHandle(req, res);
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  chmodSync(socketPath, 0o600);
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));

  // 1. /.well-known/webauthn returns empty 404; static assets carry strict CSP and no cookies.
  const wellKnown = await unixRequest(socketPath, { path: '/.well-known/webauthn', host: pin.rpId });
  expect([wellKnown.status, wellKnown.text]).toEqual([404, '']);
  const cssRes = await unixRequest(socketPath, { path: '/edit.css', host: pin.rpId });
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers['set-cookie']).toBeUndefined();
  expect(cssRes.headers['content-security-policy']).toContain("default-src 'none'");

  // 2. Spoofed proxy headers and wrong Host fail closed.
  expect((await unixRequest(socketPath, { path: '/edit?site=cyberchief&pagePath=%2Fsome-post', host: 'wrong.example' })).status).toBe(403);
  expect((await unixRequest(socketPath, { path: '/edit?site=cyberchief&pagePath=%2Fsome-post', host: pin.rpId, headers: { 'X-Real-IP': '1.2.3.4' } })).status).toBe(403);

  // 3. Real login -> open -> submit -> status over the 0600 Unix socket.
  const shellRes = await unixRequest(socketPath, { path: '/edit?site=cyberchief&pagePath=%2Fsome-post', host: pin.rpId });
  expect(shellRes.status).toBe(200);
  expect(shellRes.headers['x-frame-options']).toBe('DENY');
  const preCookie = shellRes.headers['set-cookie'][0].split(';')[0];
  const csrf = Object.fromEntries([...shellRes.text.matchAll(/name="csrf:([^"]+)" content="([^"]+)"/gu)].map(([, k, v]) => [k, v]));

  // Hostile same-site reader origin fails closed.
  expect((await unixRequest(socketPath, {
    method: 'POST', path: '/auth/login/start', host: pin.rpId, body: {},
    headers: { Cookie: preCookie, Origin: pin.publicBaseUrl, 'Sec-Fetch-Site': 'same-site', 'X-CSRF-Token': csrf['/auth/login/start'] },
  })).status).toBe(403);

  const started = await unixRequest(socketPath, {
    method: 'POST', path: '/auth/login/start', host: pin.rpId, body: {},
    headers: { Cookie: preCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf['/auth/login/start'] },
  });
  expect(started.status).toBe(200);
  const finished = await unixRequest(socketPath, {
    method: 'POST', path: '/auth/login/finish', host: pin.rpId, body: { authentication: auth.get(started.json.publicKey) },
    headers: { Cookie: preCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf['/auth/login/finish'] },
  });
  expect(finished.status).toBe(200);
  const sessionCookie = finished.headers['set-cookie'][1].split(';')[0];
  const sessionCsrf = finished.json.csrf;

  const opened = await unixRequest(socketPath, {
    method: 'POST', path: '/edit/open', host: pin.rpId, body: { pagePath: '/some-post' },
    headers: { Cookie: sessionCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': sessionCsrf['/edit/open'] },
  });
  expect(opened.status).toBe(200);
  const block = opened.json.blocks[0];
  const sent = await unixRequest(socketPath, {
    method: 'POST', path: '/edit/submit', host: pin.rpId,
    body: { handle: opened.json.handle, requestId: random(), operations: [{ blockId: block.blockId, startByte: 3, endByte: 9, expectedText: 'Friday', replacementText: 'Saturday' }] },
    headers: { Cookie: sessionCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': sessionCsrf['/edit/submit'] },
  });
  expect(sent.status).toBe(200);
  expect(sent.json.status).toBe('waiting-for-owner');

  // 4. Restart auth provider and ingress: existing receipt still resolves after refreshing shell CSRF, and revocation cuts off access.
  provider.close();
  provider = await createSiteEditPasskeyProvider({
    pin, directory: authDir, sessionSecret, requestSigningKey: authKey.cryptoKey, getRingView: () => ring, now: () => clock,
  });
  ingressHandle = createSiteEditIngress({
    registry: [pin],
    providersBySite: new Map([[pin.site, provider]]),
    dispatchersBySite: new Map([[pin.site, vertical.dispatcher]]),
    now: () => clock,
  });
  const resumedShell = await unixRequest(socketPath, { path: '/edit?site=cyberchief&pagePath=%2Fsome-post', host: pin.rpId, headers: { Cookie: sessionCookie } });
  const resumedCsrf = Object.fromEntries([...resumedShell.text.matchAll(/name="csrf:([^"]+)" content="([^"]+)"/gu)].map(([, k, v]) => [k, v]));
  const statusRes = await unixRequest(socketPath, {
    method: 'POST', path: '/edit/status', host: pin.rpId, body: { receiptId: sent.json.receiptId },
    headers: { Cookie: sessionCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': resumedCsrf['/edit/status'] },
  });
  expect(statusRes.status).toBe(200);
  expect(statusRes.json.status).toBe('waiting-for-owner');

  const revokeBody = {
    installationId: pin.installationId, site: pin.site, publisher: pin.publisher, ringId: pin.ringId,
    head: ring.head.hash, authEpoch: pin.authEpoch, keyId: device.keyId, certificateDigest: delivered.certificateDigest,
    nonce: random(), issuedAt: clock, deadline: clock + 60_000,
  };
  const revokeSig = await wire.signSiteEditRevocation(device.cryptoKey, revokeBody);
  expect((await vertical.dispatcher.registerRevocation({ body: revokeBody, signature: revokeSig, now: clock })).ok).toBe(true);
  expect((await provider.revoke({ body: revokeBody, signature: revokeSig })).ok).toBe(true);
  expect((await unixRequest(socketPath, {
    method: 'POST', path: '/edit/open', host: pin.rpId, body: { pagePath: '/some-post' },
    headers: { Cookie: sessionCookie, Origin: pin.origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': resumedCsrf['/edit/open'] },
  })).status).toBe(403);
});
