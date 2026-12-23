// Opt-in real Chromium + CDP virtual UV WebAuthn vertical test across all three
// Wave 2 tracks: rendered public "Edit this page" link (Track 2A), first-party
// private /edit app with strict CSP (Track 2B), and ring-signed Approve -> Apply
// -> Publish coordinator with fake Workers deploy (Track 2C). No network is used.
//
// Run with: CYBERBASER_SITE_EDIT_BROWSER=1 bun test apps/owner-alpha/test/site-edit-chromium.test.js
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editLinkForPage } from '../../../renderers/quartz-cyberbase/components/editLink.ts';
import * as wire from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { createSiteEditIngress } from '../src/auth/site-edit-ingress.js';
import { createSiteEditPasskeyProvider } from '../src/auth/site-edit-provider.js';
import { freezeSnapshot } from '../src/public-artifact.js';
import cloudflare from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { removeTree } from '../src/safe-remove.js';
import { createSiteEditDispatcher } from '../src/site-edit/dispatcher.js';
import { buildSiteEditIndex } from '../src/site-edit/index-store.js';
import { createSiteEditVertical } from '../src/site-edit/vertical-flow.js';
import { b64, device, entry, key, kit } from './enrollment-fixture.js';
import { createFakeCloudflare } from './fake-cloudflare.js';

const { sha256Hex } = wire;
const random = () => randomBytes(32).toString('base64url');
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (cwd, ...args) => git(cwd, ...args).toString('utf8').trim();
const cleanups = [];

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

async function notes(source) {
  const selection = await source.read('publish.yml');
  const pages = [];
  for (const path of selection.toString('utf8').split('\n').filter(Boolean)) {
    const bytes = await source.read(path);
    const text = bytes.toString('utf8');
    const body = text.slice(text.indexOf('---', 3) + 3);
    const lines = body.split(/\r?\n/u).filter(Boolean);
    let from = bytes.length - Buffer.byteLength(body);
    const blocks = lines.map((line) => {
      const startByte = bytes.indexOf(line, from);
      from = startByte + Buffer.byteLength(line);
      return { kind: 'paragraph', startByte, endByte: from, text: line };
    });
    pages.push({ repoPath: path, name: path.slice('content/'.length, -3), bytes, lines, blocks });
  }
  return { pages, policyRevision: sha256Hex(selection) };
}

async function callIngress(handle, pin, method, url, headers, bodyText) {
  const rawHeaders = ['Host', pin.rpId];
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'host' || value === undefined) continue;
    rawHeaders.push(name, value);
  }
  const req = {
    method,
    url,
    rawHeaders,
    socket: { servername: pin.rpId },
    async *[Symbol.asyncIterator]() {
      if (bodyText) yield Buffer.from(bodyText);
    },
  };
  const res = {
    writeHead(status, responseHeaders) { Object.assign(res, { status, headers: responseHeaders }); },
    end(text) { res.text = text ?? ''; },
  };
  await handle(req, res);
  return res;
}

function applySetCookies(jar, setCookies) {
  if (!setCookies) return;
  for (const line of Array.isArray(setCookies) ? setCookies : [setCookies]) {
    const [pair, ...attrs] = line.split(';').map((part) => part.trim());
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    const cleared = attrs.some((attr) => /^max-age=0$/iu.test(attr)) || value === '';
    if (cleared) jar.delete(name);
    else jar.set(name, value);
  }
}

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')(
  'Chromium virtual UV passkey runs public Edit link -> /edit -> Approve -> Apply -> Publish end to end',
  async () => {
    const { chromium } = await import(fileURLToPath(new URL('../../../docs/node_modules/playwright/index.mjs', import.meta.url)));
    const now = () => Date.now();
    const [publisher, authKey] = await Promise.all([31, 41].map(key));
    const policy = { ...DEFAULT_RING_POLICY, sites: [publisher.hex] };
    const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey, policy });
    const { state: ring } = await verifyRing([genesis], { anchor: null, now: now() });
    const installationId = random();
    const pin = {
      installationId,
      site: 'cyberchief',
      publisher: publisher.hex,
      ringId: ring.head.ringId,
      authEpoch: random(),
      origin: 'https://edit.cyberchief.example',
      rpId: 'edit.cyberchief.example',
      publicBaseUrl: 'https://cyberchief.example',
    };

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'site-edit-chromium-')));
    cleanups.push(() => removeTree(root));
    const remoteDir = join(root, 'remote.git');
    const repoDir = join(root, 'work');
    const authDir = join(root, 'auth');
    for (const dir of [remoteDir, repoDir, authDir]) mkdirSync(dir);
    chmodSync(authDir, 0o700);
    git(remoteDir, 'init', '--quiet', '--bare', '--initial-branch=main');
    git(repoDir, 'init', '--quiet', '--initial-branch=main');
    for (const [k, v] of [['user.name', 'Site Owner'], ['user.email', 'owner@example.test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
      git(repoDir, 'config', k, v);
    }
    git(repoDir, 'remote', 'add', 'origin', remoteDir);
    mkdirSync(join(repoDir, 'content'));
    const postFile = 'content/some-post.md';
    const before = '---\r\ntitle: Private title\r\ndraft: false\r\n---\r\n☕ On Friday. 😀\r\n\r\nThis line stays.\r\n';
    writeFileSync(join(repoDir, postFile), before);
    writeFileSync(join(repoDir, 'content/private.md'), '---\ntitle: Secret\n---\nNever publish this note.\n');
    writeFileSync(join(repoDir, 'publish.yml'), `${postFile}\n`);
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '--quiet', '-m', 'First edition');
    git(repoDir, 'push', '--quiet', 'origin', 'main');
    const firstCommit = gitText(repoDir, 'rev-parse', 'HEAD');

    const publicBaseUrl = `${pin.publicBaseUrl}/`;
    const host = createFakeCloudflare({ scripts: ['cyberchief'], publicBaseUrl });
    const workers = cloudflare.create({ token: host.token, target: host.target, publicBaseUrl, http: host.http });
    async function renderPublicSnapshot({ source }) {
      const { pages } = await notes(source);
      return pages.map(({ repoPath, name, lines }) => {
        const link = editLinkForPage(repoPath, name, {
          mode: 'public',
          repoUrl: 'https://forge.example/owner/cyberchief',
          publicEdit: { editorOrigin: pin.origin, site: pin.site },
        });
        return {
          path: `${name}.html`,
          bytes: Buffer.from(`<!doctype html><html><body>${lines.map((line) => `<p>${line}</p>`).join('\n')}<a href="${link.href.replaceAll('&', '&amp;')}" rel="noopener noreferrer" referrerpolicy="no-referrer">Edit this page</a></body></html>`),
        };
      });
    }
    async function deploySnapshot({ commit, snapshot }) {
      const { versionId } = await workers.upload({
        files: snapshot.files,
        readFile: snapshot.read,
        commit,
        artifactDigest: snapshot.artifactDigest,
      });
      await workers.activate(versionId);
      return { deploymentVersion: versionId };
    }
    async function fetchLive(url) {
      const response = await host.http({ method: 'GET', url });
      if (response.status !== 200) throw new Error('page not served');
      return response.body;
    }
    async function buildIndex({ source, snapshot, deploymentVersion, repository }) {
      const { pages, policyRevision } = await notes(source);
      return {
        policyRevision,
        index: buildSiteEditIndex({
          pin,
          deploymentVersion,
          commit: source.commit,
          policyRevision,
          rendererPin: 'test-renderer-1',
          pages: pages.map(({ repoPath, name, bytes, lines, blocks }) => {
            const { mode, blobSha } = source.files.find((file) => file.path === repoPath);
            const publicBytes = snapshot.read(`${name}.html`);
            return {
              pagePath: `/${name}`,
              repository,
              repoPath,
              mode,
              blobSha,
              sourceBytes: bytes,
              publicText: lines.join('\n'),
              publicBytes,
              pageDigest: sha256Hex(publicBytes),
              hiddenRanges: [],
              blocks,
            };
          }),
        }),
      };
    }

    const provider = await createSiteEditPasskeyProvider({
      pin,
      directory: authDir,
      sessionSecret: random(),
      requestSigningKey: authKey.cryptoKey,
      getRingView: () => ring,
      now,
    });
    cleanups.push(() => provider.close());

    const initialSource = { read: async (path) => git(repoDir, 'cat-file', 'blob', `${firstCommit}:${path}`) };
    const confirmed = await deploySnapshot({ commit: firstCommit, snapshot: freezeSnapshot(await renderPublicSnapshot({ source: initialSource })) });
    const vertical = await createSiteEditVertical({
      pin,
      target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
      repoDir,
      remoteDir,
      ring: { view: () => ring },
      confirmedDeployment: { commit: firstCommit, ...confirmed },
      deploySnapshot,
      fetchLive,
      renderPublicSnapshot,
      buildIndex,
      publicEditEnabled: true,
      now,
      dispatcher: (ports) => createSiteEditDispatcher({
        ...ports,
        siteAuthPublicKey: provider.siteAuthPublicKey,
        consumeNonce: async ({ request, signature, action, body }) => (await provider.consumeNonce({ request, signature, action, body })).ok,
      }),
    });

    const handle = createSiteEditIngress({
      registry: [pin],
      providersBySite: new Map([[pin.site, provider]]),
      dispatchersBySite: new Map([[pin.site, vertical.dispatcher]]),
      now,
    });

    const browser = await chromium.launch();
    cleanups.push(() => browser.close());
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });

    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    const cookies = new Map();
    await page.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === pin.publicBaseUrl) {
        const served = host.serve(url.pathname);
        return route.fulfill({
          status: served.status,
          contentType: 'text/html; charset=utf-8',
          body: Buffer.from(served.body).toString('utf8'),
        });
      }
      if (url.origin !== pin.origin) return route.abort();
      if (url.pathname === '/__certify') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><body>certify</body>' });
      }
      const headers = { ...(await req.allHeaders()) };
      if (req.method() === 'POST') {
        headers.origin ??= pin.origin;
        headers['sec-fetch-site'] ??= 'same-origin';
      }
      if (cookies.size > 0) {
        headers.cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      }
      const res = await callIngress(handle, pin, req.method(), url.pathname + url.search, headers, req.postData() ?? '');
      if (res.status >= 400) errors.push(`http ${res.status} ${req.method()} ${url.pathname} headers=${Object.keys(headers).sort().join(',')}`);
      applySetCookies(cookies, res.headers['Set-Cookie']);
      const forwarded = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (k.toLowerCase() === 'set-cookie') continue;
        forwarded[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      return route.fulfill({ status: res.status, headers: forwarded, body: res.text });
    });

    // Certify a real passkey inside Chromium's virtual UV authenticator for edit.cyberchief.example.
    await page.goto(`${pin.origin}/__certify`);
    const preSessionId = random();
    const begun = await provider.beginCertification({ preSessionId, keyId: device.keyId });
    const registration = await page.evaluate(async (options) => {
      const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
      return (await navigator.credentials.create({ publicKey })).toJSON();
    }, begun.publicKey);
    const proved = await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, registration });
    const authentication = await page.evaluate(async (options) => {
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
      return (await navigator.credentials.get({ publicKey })).toJSON();
    }, proved.publicKey);
    const compared = await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, authentication });
    const pending = await provider.inspectPendingCertification({ rendezvous: begun.rendezvous });
    expect(pending.comparison).toBe(compared.comparison);
    const certSig = await wire.signSiteEditCertificate(device.cryptoKey, pending.body);
    expect((await provider.deliverCertification({ rendezvous: begun.rendezvous, preSessionId, body: pending.body, signature: certSig })).ok).toBe(true);

    // Track 2A -> Track 2B: start from the rendered public page and click "Edit this page".
    await page.goto(`${pin.publicBaseUrl}/some-post`);
    const editAnchor = page.getByRole('link', { name: 'Edit this page' });
    expect(await editAnchor.getAttribute('rel')).toBe('noopener noreferrer');
    expect(await editAnchor.getAttribute('referrerpolicy')).toBe('no-referrer');
    await editAnchor.click();
    await page.waitForURL(`${pin.origin}/edit?site=cyberchief&pagePath=%2Fsome-post`);

    // Check narrow-mobile fit with zero horizontal overflow, then sign in with the real virtual UV passkey.
    await page.setViewportSize({ width: 360, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();
    const firstParagraph = page.getByRole('textbox', { name: 'Paragraph 1', exact: true });
    await firstParagraph.waitFor();
    expect(await firstParagraph.inputValue()).toBe('☕ On Friday. 😀');
    expect(await page.evaluate(() => document.body.textContent)).not.toContain('Private title');
    expect(await page.evaluate(() => document.body.textContent)).not.toContain('Never publish this note.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Edit text, preview exact diff, and send for review.
    await firstParagraph.fill('☕ On Saturday. 😀');
    await page.getByRole('button', { name: 'Preview changes', exact: true }).click();
    await page.getByRole('heading', { name: 'Check your changes' }).waitFor();
    expect(await page.locator('del').textContent()).toBe('Friday');
    expect(await page.locator('ins').textContent()).toBe('Saturday');
    await page.getByRole('button', { name: 'Send for review', exact: true }).click();
    await page.getByRole('heading', { name: 'Waiting for the site owner' }).waitFor();

    // Track 2C: paired owner device signs Approve -> Apply -> Publish separately.
    const [queueId] = vertical.listInbox();
    const seen = await vertical.inspectProposal(queueId);
    const makeBody = (extra) => ({
      installationId,
      site: pin.site,
      publisher: pin.publisher,
      ringId: pin.ringId,
      head: ring.head.hash,
      keyId: device.keyId,
      queueId,
      proposalDigest: seen.proposalDigest,
      evidenceDigest: seen.evidenceDigest,
      challenge: random(),
      issuedAt: now(),
      deadline: now() + 60_000,
      ...extra,
    });
    const decisionBody = makeBody({ action: 'approve' });
    const decisionRes = await vertical.recordOwnerDecision({
      queueId,
      body: decisionBody,
      signature: await wire.signSiteEditDecision(device.cryptoKey, decisionBody),
      expectedChallenge: decisionBody.challenge,
      now: now(),
    });
    expect(decisionRes.ok).toBe(true);

    const applyBody = makeBody({ action: 'apply', decisionDigest: await wire.siteEditDecisionDigest(decisionBody) });
    const applyRes = await vertical.applyApprovedProposal({
      queueId,
      body: applyBody,
      decisionBody,
      signature: await wire.signSiteEditApply(device.cryptoKey, applyBody),
      expectedChallenge: applyBody.challenge,
      now: now(),
    });
    expect(applyRes).toMatchObject({ ok: true, status: 'awaiting-publish-approval' });

    const prepared = await vertical.preparePublication({ queueId, keyId: device.keyId, now: now() });
    expect(prepared.ok).toBe(true);
    const publishSignature = b64(sign(null,
      Buffer.concat([Buffer.from(wire.ED25519_APPROVAL_DOMAIN), wire.intentDigest(prepared.intent)]), device.privateKey));
    const published = await vertical.publishAppliedCommit({
      queueId,
      publishIntent: prepared.intent,
      publishSignature,
      now: now(),
    });
    expect(published).toMatchObject({ ok: true, status: 'published', editingOpen: true });

    // Chromium's live 5s status poller picks up the published state automatically.
    await page.getByRole('heading', { name: 'Published to the public site' }).waitFor({ timeout: 10_000 });
    expect(Buffer.from(host.serve('/some-post').body).toString('utf8')).toContain('<p>☕ On Saturday. 😀</p>');
    expect(Buffer.from(host.serve('/some-post').body).toString('utf8')).toContain(`href="${pin.origin}/edit?site=cyberchief&amp;pagePath=%2Fsome-post"`);

    // Reopen from the terminal screen and confirm the fresh verified text loads cleanly.
    await page.getByRole('button', { name: 'Edit this page again', exact: true }).click();
    const reopened = page.getByRole('textbox', { name: 'Paragraph 1', exact: true });
    await reopened.waitFor();
    expect(await reopened.inputValue()).toBe('☕ On Saturday. 😀');
    expect(errors).toEqual([]);
  },
  30_000,
);
