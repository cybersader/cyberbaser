// Host-side helper for the TrueNAS 4-role power-cut rehearsal.
// Drives:
//   - provisioning of synthetic Site 1 ring + Better Auth + fake GitHub state
//   - host-confirmed pinning of Site 1 ring via real publisher sockets
//   - real Chromium WebAuthn virtual UV authenticator passkey certification & sign-in
//     over /run/cyberbaser-ingress/auth.sock (proxied via docker exec as UID 65532:65529)
//   - real ring-signed publishing of synthetic edits through node + publisher to fake-github
// Never touches host network, real credentials or non-cb-rehearse-* containers.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { EndpointAddr, EndpointTicket, SecretKey } from '../../../../apps/owner-alpha/node_modules/@number0/iroh/index.js';
import { ownerConfigFromSetup } from '../../../../apps/owner-alpha/src/first-run.js';
import { b64url, canonicalJson, ed25519FromSeed, ed25519Provider, intentDigest } from '../../../../packages/signed-intent/src/index.js';
import { consoleHandoff, signConsoleCertificate, signEnrollmentProofs, signHostConfirmation } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { DEFAULT_RING_POLICY, ringEntryHash } from '../../../../packages/signed-intent/src/ring.js';
import { LAYOUT } from '../../../../packaging/src/platform/linux-systemd.js';
import { describePublish, publishIntent } from '../../../../apps/owner-alpha/src/signed-publish.js';

const [action, dir, ...args] = process.argv.slice(2);
const read = (name) => JSON.parse(readFileSync(`${dir}/${name}`, 'utf8'));
const write = (name, data) => writeFileSync(`${dir}/${name}`, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
const token = () => randomBytes(32).toString('base64url');

function inspectChecked(pod, id) {
  assert.match(pod, /^cb-rehearse-[a-z0-9]{8}$/u);
  assert.match(id, /^[a-f0-9]{64}$/u);
  const [{ Config, HostConfig }] = JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8' }));
  assert.equal(Config.Labels['com.docker.compose.project'], pod);
  assert(HostConfig.Memory > 0 && HostConfig.NanoCpus > 0 && HostConfig.PidsLimit > 0);
}

function unixFrame(container, user, socket, request) {
  const probe = `
    import net from 'node:net';
    const payload = await Bun.stdin.text();
    const socket = net.createConnection(process.argv[1]);
    socket.on('connect', () => socket.write(payload + '\\n'));
    socket.on('data', chunk => process.stdout.write(chunk));
    socket.on('error', err => { process.stderr.write(String(err.code || err.message)); process.exit(3); });
    socket.setTimeout(5000, () => process.exit(2));`;
  const out = execFileSync('docker', ['exec', '-i', '--user', user, container, 'timeout', '-s', 'KILL', '8', '/opt/fixture-bun', '-e', probe, socket], {
    input: canonicalJson(request),
    encoding: 'utf8',
  });
  const reply = JSON.parse(out.trim());
  if (reply?.ok !== true) throw new Error(`unixFrame failed (${socket}): ${out.trim()}`);
  return reply.result;
}

// Persistent HTTP/1.1 bridge over /run/cyberbaser-ingress/auth.sock inside the
// auth container as UID 65532:65529 (the exact proxy worker GID).
function openIngressBridge(authContainer) {
  const script = `
    import http from 'node:http';
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const reqSpec = JSON.parse(line);
      await new Promise((resolve) => {
        const req = http.request({
          socketPath: '/run/cyberbaser-ingress/auth.sock',
          method: reqSpec.method,
          path: reqSpec.path,
          headers: { host: 'auth.example.test', ...reqSpec.headers },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            process.stdout.write(JSON.stringify({
              status: res.statusCode,
              headers: res.headers,
              bodyBase64: buf.toString('base64'),
            }) + '\\n');
            resolve();
          });
        });
        req.on('error', (err) => {
          process.stdout.write(JSON.stringify({ error: String(err.code || err.message) }) + '\\n');
          resolve();
        });
        if (reqSpec.bodyBase64) req.write(Buffer.from(reqSpec.bodyBase64, 'base64'));
        req.end();
      });
    }`;
  const child = spawn('docker', ['exec', '-i', '--user', '65532:65529', authContainer,
    'timeout', '-s', 'KILL', '30', '/opt/fixture-bun', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const waiters = [];
  let closedError = null;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const next = waiters.shift();
      if (next) next.resolve(line);
    }
  });
  child.on('exit', (code) => {
    closedError = new Error(`ingress bridge exited (${code})`);
    while (waiters.length) waiters.shift().reject(closedError);
  });
  let queue = Promise.resolve();
  return {
    request({ method = 'GET', path = '/', headers = {}, body = null }) {
      const task = queue.then(async () => {
        if (closedError) throw closedError;
        const payload = JSON.stringify({
          method,
          path,
          headers,
          bodyBase64: body ? Buffer.from(body).toString('base64') : null,
        });
        const line = await new Promise((resolve, reject) => {
          waiters.push({ resolve, reject });
          child.stdin.write(`${payload}\n`);
        });
        const parsed = JSON.parse(line);
        if (parsed.error) throw new Error(`ingressHttp error: ${parsed.error}`);
        return {
          status: parsed.status,
          headers: parsed.headers,
          body: Buffer.from(parsed.bodyBase64, 'base64'),
        };
      });
      queue = task.catch(() => {});
      return task;
    },
    close() {
      try { child.stdin.end(); } catch {}
      try { child.kill('SIGKILL'); } catch {}
    },
  };
}

async function provision(publisher, accessToken, refreshToken) {
  const { anchor, device, entry, kit, origin, pair, passkey, host } = await import('../../../../apps/owner-alpha/test/enrollment-fixture.js');
  const { config } = ownerConfigFromSetup({
    repository: 'lab-owner/lab-notes',
    forgeApp: { clientId: 'Iv23liFAKEcyberbaser' },
    notes: { branch: 'main' },
    website: { source: 'private' },
  }, {
    listen: { host: '127.0.0.1', port: 4517 },
    reviewSocket: `${LAYOUT.nodeRun}/review.sock`,
    checkout: `${LAYOUT.notes}/notes`,
    publisherSocket: LAYOUT.publisherSocket,
    mirror: LAYOUT.mirror,
    irohStateDirectory: `${LAYOUT.nodeHome}/iroh`,
    forgeStateDirectory: LAYOUT.publisherForge,
    relay: 'none',
    reach: 'relay-only',
  });
  write('config', config);
  const { openSiteRegistry } = await import('../../../../apps/owner-alpha/src/sites/registry.js');
  await openSiteRegistry({ file: `${dir}/sites.json` }).migrateLegacy({ port: 4517, repository: config.repository.remote.url });
  const key = SecretKey.generate();
  const ticket = EndpointTicket.fromAddr(new EndpointAddr(key.public(), null, [])).toString();
  write('iroh', { secretKey: Buffer.from(key.toBytes()).toString('base64') });
  const pins = { publisher, site: 'site-1', installationId: token(), nodeId: key.public().toString() };
  write('pins', pins);
  const opensAt = Date.now() - 1000;
  write('anchor', anchor({ ...pins, epoch: token(), serverName: 'Powercut Lab', origin, opensAt, closesAt: opensAt + 1800000, provider: passkey }));
  const consoleKey = ed25519FromSeed(randomBytes(32));
  write('public', { ticket, authEpoch: token(), authPublicKey: consoleKey.publicKey.toString('hex') });
  write('session', token());
  write('console.pk8', consoleKey.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'));
  const genesis = await entry(device, 'genesis', {
    device: device.record,
    recoveryKey: kit.record.publicKey,
    policy: { ...DEFAULT_RING_POLICY, sites: [publisher] },
  });
  write('history', [genesis]);
  write('pin', await ringEntryHash(genesis));
  // Seed real fake-github app tokens minted from /login/oauth/access_token.
  const now = Date.now();
  write('forge-token', {
    v: 1,
    clientId: 'Iv23liFAKEcyberbaser',
    accessToken,
    accessExpiresAt: now + 8 * 3600_000,
    refreshToken,
    refreshExpiresAt: now + 24 * 3600_000,
    repository: {
      fullName: 'lab-owner/lab-notes',
      remoteUrl: 'https://github.com/lab-owner/lab-notes.git',
      installationId: 11,
    },
  });
  // Persist host-only fixture keys so later rounds can sign approvals and certs cleanly.
  write('device-secret', {
    keyId: device.keyId,
    pkcs8Base64: device.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publisher,
    hostPkcs8Base64: host.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    pairBase64: pair.base64,
  });
}

async function pinViaHost(pod, nodeId, pubId) {
  inspectChecked(pod, nodeId);
  inspectChecked(pod, pubId);
  const { device, pair, host } = await import('../../../../apps/owner-alpha/test/enrollment-fixture.js');
  const pins = read('pins');
  const { policy, policyDigest } = read('anchor');
  const genesis = read('history')[0];
  const ownerSock = `${LAYOUT.publisherSocket}.owners`;
  const hostSock = `${LAYOUT.publisherRingCheckpoint}/host-approval.sock`;
  const { body: { T, C } } = unixFrame(nodeId, '65532:65530', ownerSock, {
    v: 1,
    op: 'enrollment-begin',
    record: {
      genesis,
      candidatePairingPublicKey: pair.base64,
      deviceLabel: 'Powercut Admin',
      nodeId: pins.nodeId,
      clientEndpointId: SecretKey.generate().public().toString(),
    },
  });
  const proofs = await signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
  unixFrame(nodeId, '65532:65530', ownerSock, { v: 1, op: 'enrollment-submit', record: proofs });
  const pending = unixFrame(pubId, '65533:65530', hostSock, { v: 1, op: 'pending', request: {} });
  assert.equal(pending.length, 1);
  const item = pending[0];
  const issuedAt = Date.now();
  const body = {
    installationId: policy.installationId,
    publisher: policy.publisher,
    site: 'site-1',
    policyDigest,
    B: item.B,
    candidateDeviceId: item.candidateDeviceId,
    candidatePairingPublicKey: item.candidatePairingPublicKey,
    genesisDigest: item.genesisDigest,
    genesisFingerprint: item.genesisFingerprint,
    issuedAt,
    expiresAt: Math.min(issuedAt + 120_000, item.expiresAt),
  };
  const signature = await signHostConfirmation(host.cryptoKey, body);
  const confirmed = unixFrame(pubId, '65533:65530', hostSock, { v: 1, op: 'host-confirm', request: { body, signature } });
  assert.equal(confirmed.pinned, true);
  console.log(JSON.stringify({ pinned: true, fingerprint: item.genesisFingerprint }));
}

async function webauthnFlow(pod, authId, mode) {
  inspectChecked(pod, authId);
  const { chromium } = await import('../../../../docs/node_modules/playwright/index.mjs');
  const { device, origin } = await import('../../../../apps/owner-alpha/test/enrollment-fixture.js');
  const bridge = openIngressBridge(authId);
  try {
    // 1. Direct HTTP 200 check on /login over the real ingress Unix socket.
    const home = await bridge.request({ method: 'GET', path: '/login' });
    assert.equal(home.status, 200, `Expected HTTP 200 from auth ingress /login, got ${home.status}`);
    assert.match(String(home.headers['cache-control'] ?? ''), /no-store/i);

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      const credPath = `${dir}/webauthn-cred.json`;
      if (mode === 'signin') {
        const saved = JSON.parse(readFileSync(credPath, 'utf8'));
        await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: { ...saved, rpId: saved.rpId || 'auth.example.test' } });
      }
      // Simple cookie jar scoped to origin, bridged across page.route -> bridge.request.
      const cookies = new Map();
      const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        const reqHeaders = {};
        for (const [k, v] of Object.entries(req.headers())) {
          if (['content-type', 'x-csrf-token', 'origin', 'accept', 'sec-fetch-site', 'sec-fetch-mode'].includes(k.toLowerCase())) {
            reqHeaders[k] = v;
          }
        }
        if (cookies.size > 0) reqHeaders.cookie = cookieHeader();
        const res = await bridge.request({
          method: req.method(),
          path: `${url.pathname}${url.search}`,
          headers: reqHeaders,
          body: req.postDataBuffer(),
        });
        const setCookie = res.headers['set-cookie'];
        const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
        for (const raw of list) {
          const pair = raw.split(';')[0];
          const eq = pair.indexOf('=');
          if (eq > 0) {
            const name = pair.slice(0, eq).trim();
            const val = pair.slice(eq + 1).trim();
            if (val === '' || /max-age=0/iu.test(raw)) cookies.delete(name);
            else cookies.set(name, val);
          }
        }
        const outHeaders = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (k.toLowerCase() === 'set-cookie' || k.toLowerCase() === 'transfer-encoding') continue;
          outHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        return route.fulfill({ status: res.status, headers: outHeaders, body: res.body });
      });

      if (mode === 'certify') {
        await page.goto(`${origin}/browser`);
        await page.getByRole('button', { name: 'Create a passkey', exact: true }).click();
        const reqBox = page.getByLabel('Browser request');
        await reqBox.waitFor();
        const reqObj = JSON.parse(await reqBox.inputValue());
        const certificate = consoleHandoff(reqObj, device.keyId, Date.now());
        const signature = await signConsoleCertificate(device.cryptoKey, certificate);
        const reply = JSON.stringify({ kind: 'cyberbaser.console-cert.v1', action: reqObj.action, certificate, signature });
        await page.getByLabel('Paste signed response').fill(reply);
        await page.getByRole('button', { name: 'Finish setup', exact: true }).click();
        await page.getByText(/Passkey allowed for read-only status/).waitFor();
        // Now sign in right away to confirm it works.
        await page.getByText('Back to sign-in').click();
        await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();
        await page.getByText(/Read-only access/).waitFor();
        const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
        assert(credentials.length >= 1, 'Expected virtual authenticator to hold certified credential');
        writeFileSync(credPath, JSON.stringify({ ...credentials[0], rpId: credentials[0].rpId || 'auth.example.test' }), { mode: 0o600 });
        console.log(JSON.stringify({ certified: true, signedIn: true }));
      } else {
        await page.goto(`${origin}/login`);
        await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();
        await page.getByText(/Read-only access/).waitFor();
        const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
        if (credentials[0]) writeFileSync(credPath, JSON.stringify({ ...credentials[0], rpId: credentials[0].rpId || 'auth.example.test' }), { mode: 0o600 });
        console.log(JSON.stringify({ signedIn: true, httpStatus: home.status }));
      }
    } finally {
      await browser.close();
    }
  } finally {
    bridge.close();
  }
}

async function signForRound(pod, nodeId, commit) {
  inspectChecked(pod, nodeId);
  const { device } = await import('../../../../apps/owner-alpha/test/enrollment-fixture.js');
  const { publisher } = read('device-secret');
  const ownerSock = `${LAYOUT.publisherSocket}.owners`;
  const challenge = unixFrame(nodeId, '65532:65530', ownerSock, { v: 1, op: 'challenge' });
  assert.equal(challenge.publisher, publisher);
  const git = async (gitArgs) => execFileSync('docker', ['exec', '--user', '65532:65530', nodeId,
    'git', '-C', `${LAYOUT.notes}/notes`, '-c', 'core.hooksPath=/dev/null', ...gitArgs], { maxBuffer: 16 * 1024 * 1024 });
  const description = await describePublish({
    git,
    commit,
    remote: 'https://github.com/lab-owner/lab-notes.git',
    branch: 'main',
  });
  const intent = publishIntent({ challenge, keyId: device.keyId, description });
  const approval = {
    type: 'ed25519',
    signature: b64url(sign(null, ed25519Provider.message(intentDigest(intent)), device.privateKey)),
  };
  process.stdout.write(`${JSON.stringify({ intent, approval })}\n`);
}

if (action === 'provision') await provision(...args);
else if (action === 'pin') await pinViaHost(...args);
else if (action === 'webauthn') await webauthnFlow(...args);
else if (action === 'sign-commit') await signForRound(...args);
else if (action === 'exec') {
  const [pod, ...rest] = args;
  const first = rest[0] === '-i' ? 1 : 0;
  const id = rest[rest[first] === '--user' ? first + 2 : first];
  inspectChecked(pod, id);
  const res = spawnSync('docker', ['exec', ...rest], { stdio: 'inherit', timeout: 30_000 });
  process.exit(res.status ?? 1);
} else throw new Error(`Unknown action: ${action}`);
