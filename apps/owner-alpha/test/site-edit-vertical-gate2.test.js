// Release Gate 2 for public-site editing: two sites, one owner ring, real Git
// remotes, the real passkey provider, ingress, dispatcher and Workers provider.
// The browser requests and Cloudflare are in-process fakes. No network is used.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editLinkForPage } from '../../../renderers/quartz-cyberbase/components/editLink.ts';
import * as wire from '../../../packages/signed-intent/src/index.js';
import { DEFAULT_RING_POLICY, verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { memoryBackend } from '../../obsidian-cyberbaser/src/core/device-store.js';
import { createOwnerRingClient } from '../../obsidian-cyberbaser/src/core/owner-ring.js';
import { MIN_PIN_ITERATIONS } from '../../obsidian-cyberbaser/src/core/pin-key.js';
import { createPinUnlockProvider } from '../../obsidian-cyberbaser/src/core/pin-unlock.js';
import { createSiteEditOwner } from '../../obsidian-cyberbaser/src/core/site-edit-owner.js';
import { createTapGate } from '../../obsidian-cyberbaser/src/core/tap.js';
import { createSiteEditIngress } from '../src/auth/site-edit-ingress.js';
import { createSiteEditPasskeyProvider } from '../src/auth/site-edit-provider.js';
import { applyAcceptedOperation } from '../src/apply.js';
import { freezeSnapshot } from '../src/public-artifact.js';
import cloudflare from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { removeTree } from '../src/safe-remove.js';
import { createSiteEditDispatcher } from '../src/site-edit/dispatcher.js';
import { buildSiteEditIndex } from '../src/site-edit/index-store.js';
import {
  MAX_APPROVAL_CHALLENGES, OWNER_CHALLENGE_TTL_MS, SAVED_NOT_PUBLISHED, createSiteEditVertical,
} from '../src/site-edit/vertical-flow.js';
import { expectRejected } from './async-assert.js';
import { b64, device, ec, entry, key, kit, other, passkey, start } from './enrollment-fixture.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { authenticator } from './passkey-authenticator.js';

const { sha256, sha256Hex } = wire;
const random = () => randomBytes(32).toString('base64url');
const [chiefPublisher, basePublisher, chiefAuth, baseAuth] = await Promise.all([31, 32, 41, 42].map(key));
const policy = { ...DEFAULT_RING_POLICY, sites: [chiefPublisher.hex, basePublisher.hex].sort() };
const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey, policy });
const { state: ring } = await verifyRing([genesis], { anchor: null, now: start });
const second = await entry(device, 'add-device', { device: other.record }, genesis);
const { state: advancedRing } = await verifyRing([genesis, second], { anchor: ring.head, now: start });
const installationId = random();
const sitePin = (site, publisher) => ({ installationId, site, publisher: publisher.hex, ringId: ring.head.ringId, authEpoch: random(),
  origin: `https://edit.${site}.example`, rpId: `edit.${site}.example`, publicBaseUrl: `https://${site}.example` });

const before = '---\r\ntitle: Private title\r\ndraft: false\r\n---\r\n☕ On Friday. 😀\r\n\r\nThis line stays.\r\n';
const after = before.replace('Friday', 'Saturday');
const postFile = 'content/some-post.md';
const secret = 'Never publish this note.';

const cleanups = [];
afterEach(async () => { for (const dispose of cleanups.splice(0).reverse()) await dispose(); });
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (cwd, ...args) => git(cwd, ...args).toString('utf8').trim();
function identify(cwd) {
  for (const [name, value] of [['user.name', 'Site Owner'], ['user.email', 'owner@example.test'], ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false']]) git(cwd, 'config', name, value);
}

// A tiny deterministic renderer. publish.yml selects the public notes.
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
async function renderPublicSnapshot({ source }) {
  const { pages } = await notes(source);
  return pages.map(({ name, lines }) => ({ path: `${name}.html`,
    bytes: Buffer.from(`<!doctype html><html><body>${lines.map((line) => `<p>${line}</p>`).join('\n')}</body></html>`) }));
}
async function buildIndex({ pin, source, snapshot, deploymentVersion, repository }) {
  const { pages, policyRevision } = await notes(source);
  return { policyRevision, index: buildSiteEditIndex({ pin, deploymentVersion, commit: source.commit, policyRevision, rendererPin: 'test-renderer-1',
    pages: pages.map(({ repoPath, name, bytes, lines, blocks }) => {
      const { mode, blobSha } = source.files.find((file) => file.path === repoPath);
      const publicBytes = snapshot.read(`${name}.html`);
      return { pagePath: `/${name}`, repository, repoPath, mode, blobSha, sourceBytes: bytes, publicText: lines.join('\n'),
        publicBytes, pageDigest: sha256Hex(publicBytes), hiddenRanges: [], blocks };
    }) }) };
}

// The shared virtual authenticator is fixed to the enrollment host. Rebind its
// RP ID hash and origin to one editor host, then sign again with the same key.
async function passkeyFor(pin, principal) {
  const virtual = await authenticator(principal, random());
  const bytes = (value) => Buffer.from(value, 'base64url');
  function rebind(credential) {
    const { response } = credential;
    const client = JSON.stringify({ ...JSON.parse(bytes(response.clientDataJSON)), origin: pin.origin });
    const field = response.attestationObject ? 'attestationObject' : 'authenticatorData';
    const data = bytes(response[field]);
    const at = data.indexOf(sha256(passkey.rpId));
    if (at < 0) throw Error('RP ID hash not found');
    sha256(pin.rpId).copy(data, at);
    return { ...credential, response: { ...response, [field]: b64(data), clientDataJSON: b64(client),
      ...(response.signature ? { signature: b64(sign('sha256', Buffer.concat([data, sha256(client)]), ec.privateKey)) } : {}) } };
  }
  return { register: (options) => rebind(virtual.register(options)), get: (options) => rebind(virtual.get(options)) };
}

async function createSite(slug, publisher, auth, limits = {}) {
  const pin = sitePin(slug, publisher);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'site-edit-gate2-')));
  cleanups.push(() => removeTree(root));
  const dirs = Object.fromEntries(['remote.git', 'work', 'auth'].map((name) => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  chmodSync(dirs.auth, 0o700);
  const remoteDir = dirs['remote.git'];
  const repoDir = dirs.work;
  git(remoteDir, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(remoteDir, 'config', 'core.logAllRefUpdates', 'true');
  git(repoDir, 'init', '--quiet', '--initial-branch=main');
  identify(repoDir);
  git(repoDir, 'remote', 'add', 'origin', remoteDir);
  mkdirSync(join(repoDir, 'content'));
  writeFileSync(join(repoDir, postFile), before);
  writeFileSync(join(repoDir, 'content/private.md'), `---\ntitle: Private\n---\n${secret}\n`);
  writeFileSync(join(repoDir, 'publish.yml'), `${postFile}\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '--quiet', '-m', 'First edition');
  git(repoDir, 'push', '--quiet', 'origin', 'main');
  const commit = gitText(repoDir, 'rev-parse', 'HEAD');

  const f = { pin, repoDir, remoteDir, view: ring, at: start, liveBytes: null, snapshots: [], first: commit };
  const publicBaseUrl = `${pin.publicBaseUrl}/`;
  f.host = createFakeCloudflare({ scripts: [slug], publicBaseUrl });
  const workers = cloudflare.create({ token: f.host.token, target: f.host.target, publicBaseUrl, http: f.host.http });
  async function deploySnapshot({ commit: revision, snapshot }) {
    f.snapshots.push({ commit: revision, snapshot });
    const { versionId } = await workers.upload({ files: snapshot.files, readFile: snapshot.read, commit: revision,
      artifactDigest: snapshot.artifactDigest });
    await workers.activate(versionId);
    return { deploymentVersion: versionId };
  }
  async function fetchLive(url) {
    if (f.liveBytes) return f.liveBytes;
    const response = await f.host.http({ method: 'GET', url });
    if (response.status !== 200) throw Error('page not served');
    return response.body;
  }
  const now = () => f.at;
  const auths = { pin, directory: dirs.auth, sessionSecret: random(), requestSigningKey: auth.cryptoKey, getRingView: () => f.view, now };
  f.restartAuth = async () => {
    f.provider?.close();
    f.provider = await createSiteEditPasskeyProvider(auths);
  };
  await f.restartAuth();
  cleanups.push(() => f.provider.close());

  const source = { read: async (path) => git(repoDir, 'cat-file', 'blob', `${commit}:${path}`) };
  const confirmed = await deploySnapshot({ commit, snapshot: freezeSnapshot(await renderPublicSnapshot({ source })) });
  f.options = { pin, target: { remote: `https://forge.example/owner/${slug}.git`, branch: 'main' }, repoDir, remoteDir,
    ring: { view: () => f.view }, confirmedDeployment: { commit, ...confirmed }, deploySnapshot, fetchLive, renderPublicSnapshot, now,
    buildIndex: (input) => { if (f.indexBroken) throw Error('index unavailable'); return buildIndex(input); },
    dispatcher: (ports) => createSiteEditDispatcher({ ...ports, limits, siteAuthPublicKey: f.provider.siteAuthPublicKey,
      consumeNonce: async ({ request, signature, action, body }) => (await f.provider.consumeNonce({ request, signature, action, body })).ok }) };
  f.vertical = await createSiteEditVertical(f.options);
  // Everything an owner act could change outside the queue.
  f.world = () => ({ local: gitText(repoDir, 'rev-parse', 'main'), remote: gitText(remoteDir, 'rev-parse', 'main'),
    commits: Number(gitText(repoDir, 'rev-list', '--count', '--all')), dirty: gitText(repoDir, 'status', '--porcelain'),
    pushes: gitText(remoteDir, 'reflog', 'show', 'main').split('\n').length,
    file: readFileSync(join(repoDir, postFile), 'utf8'), deployments: f.host.deploymentCount(), live: f.host.activeVersion() });
  f.page = () => Buffer.from(f.host.serve('/some-post').body).toString('utf8');
  return f;
}
const chiefSite = (limits) => createSite('cyberchief', chiefPublisher, chiefAuth, limits);
const baseSite = () => createSite('cyberbase', basePublisher, baseAuth);

async function certifyEditor(f) {
  const preSessionId = random();
  const { provider } = f;
  const begun = await provider.beginCertification({ preSessionId, keyId: device.keyId });
  const { rendezvous } = begun;
  f.auth = await passkeyFor(f.pin, begun.publicKey.user.id);
  const proved = await provider.finishCertification({ preSessionId, rendezvous, registration: f.auth.register(begun.publicKey) });
  const compared = await provider.finishCertification({ preSessionId, rendezvous, authentication: f.auth.get(proved.publicKey) });
  const { body, comparison } = await provider.inspectPendingCertification({ rendezvous });
  expect(comparison).toBe(compared.comparison);
  const signature = await wire.signSiteEditCertificate(device.cryptoKey, body);
  const delivered = await provider.deliverCertification({ rendezvous, preSessionId, body, signature });
  expect(delivered.ok).toBe(true);
  f.certificateDigest = delivered.certificateDigest;
  f.principal = body.principal;
}

function ingress(...sites) {
  const bySite = (value) => new Map(sites.map((f) => [f.pin.site, value(f)]));
  return createSiteEditIngress({ registry: sites.map((f) => f.pin), providersBySite: bySite((f) => f.provider),
    dispatchersBySite: bySite((f) => f.vertical.dispatcher), now: () => sites[0].at });
}
async function http(handle, pin, url, { method = 'POST', body = {}, csrf, cookie, origin = pin.origin, fetchSite = 'same-origin',
  host = pin.rpId, sni = pin.rpId } = {}) {
  const rawHeaders = ['Host', host];
  if (method === 'POST') rawHeaders.push('Content-Type', 'application/json', 'Origin', origin, 'Sec-Fetch-Site', fetchSite);
  if (csrf) rawHeaders.push('X-CSRF-Token', csrf);
  if (cookie) rawHeaders.push('Cookie', cookie);
  const req = { method, url, rawHeaders, socket: { servername: sni },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
  const res = { writeHead(status, headers) { Object.assign(res, { status, headers }); }, end(text) { res.text = text; } };
  await handle(req, res);
  expect(res.headers['X-Frame-Options']).toBe('DENY');
  expect(res.headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  if (res.headers['Content-Type'].startsWith('application/json')) res.json = JSON.parse(res.text);
  return res;
}
const shellUrl = (site) => `/edit?site=${site}&pagePath=%2Fsome-post`;
async function shell(handle, { pin }, cookie) {
  const res = await http(handle, pin, shellUrl(pin.site), { method: 'GET', cookie });
  expect(res.status).toBe(200);
  return { cookie: res.headers['Set-Cookie'][0].split(';')[0],
    csrf: Object.fromEntries([...res.text.matchAll(/name="csrf:([^"]+)" content="([^"]+)"/gu)].map(([, name, value]) => [name, value])) };
}
async function beginLogin(handle, f) {
  const pre = await shell(handle, f);
  const begun = await http(handle, f.pin, '/auth/login/start', { cookie: pre.cookie, csrf: pre.csrf['/auth/login/start'] });
  expect(begun.status).toBe(200);
  return { cookie: pre.cookie, csrf: pre.csrf['/auth/login/finish'], body: { authentication: f.auth.get(begun.json.publicKey) } };
}
async function login(handle, f) {
  const res = await http(handle, f.pin, '/auth/login/finish', await beginLogin(handle, f));
  expect(res.status).toBe(200);
  return { cookie: res.headers['Set-Cookie'][1].split(';')[0], csrf: res.json.csrf };
}
const post = (handle, f, session, route, body, patch) => http(handle, f.pin, route,
  { body, cookie: session.cookie, csrf: session.csrf[route], ...patch });
const open = (handle, f, session) => post(handle, f, session, '/edit/open', { pagePath: '/some-post' });
const status = async (handle, f, session, receiptId) => (await post(handle, f, session, '/edit/status', { receiptId })).json.status;

function replacement({ handle, blocks }, from, to) {
  const block = blocks.find(({ text }) => text.includes(from));
  const startByte = Buffer.byteLength(block.text.slice(0, block.text.indexOf(from)));
  return { handle, requestId: random(), operations: [{ blockId: block.blockId, startByte, endByte: startByte + Buffer.byteLength(from),
    expectedText: from, replacementText: to }] };
}
async function submit(handle, f, session, from = 'Friday', to = 'Saturday') {
  const opened = await open(handle, f, session);
  expect(opened.status).toBe(200);
  const known = new Set(f.vertical.listInbox());
  const sent = await post(handle, f, session, '/edit/submit', replacement(opened.json, from, to));
  expect(sent.status).toBe(200);
  expect(sent.json.status).toBe('waiting-for-owner');
  const [queueId] = f.vertical.listInbox().filter((id) => !known.has(id));
  return { queueId, receiptId: sent.json.receiptId };
}
async function editor(limits) {
  const f = await chiefSite(limits);
  await certifyEditor(f);
  const handle = ingress(f);
  return { f, handle, session: await login(handle, f) };
}

// The paired owner device signs only what it inspected.
async function ownerBody(f, queueId, extra) {
  const seen = await f.vertical.inspectProposal(queueId);
  const { site, publisher, ringId } = f.pin;
  return { installationId, site, publisher, ringId, head: f.view.head.hash, keyId: device.keyId, queueId,
    proposalDigest: seen.proposalDigest, evidenceDigest: seen.evidenceDigest, challenge: random(),
    issuedAt: f.at, deadline: f.at + 60_000, ...extra };
}
async function signedDecision(f, queueId, action = 'approve', patch = {}, { requestChallenge = true } = {}) {
  let challenge = patch.challenge;
  if (challenge === undefined) {
    if (requestChallenge) {
      const issued = await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at });
      if (!issued.ok) return { body: null, issued };
      challenge = issued.challenge;
    } else {
      challenge = random();
    }
  }
  const body = await ownerBody(f, queueId, { action, challenge, ...patch });
  return { queueId, body, signature: await wire.signSiteEditDecision(device.cryptoKey, body), now: f.at };
}
async function decide(f, queueId, action = 'approve') {
  const signed = await signedDecision(f, queueId, action);
  if (signed.body === null) return { body: null, result: signed.issued };
  const result = await f.vertical.recordOwnerDecision(signed);
  return { body: signed.body, result };
}
async function signedApply(f, queueId, decisionBody, patch = {}, { requestChallenge = true } = {}) {
  let challenge = patch.challenge;
  if (challenge === undefined) {
    if (requestChallenge) {
      const issued = await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at });
      challenge = issued.ok ? issued.challenge : random();
    } else {
      challenge = random();
    }
  }
  const body = await ownerBody(f, queueId, { action: 'apply', decisionDigest: await wire.siteEditDecisionDigest(decisionBody),
    challenge, ...patch });
  return { queueId, body, decisionBody, signature: await wire.signSiteEditApply(device.cryptoKey, body), now: f.at };
}
const apply = async (f, queueId, decisionBody) => f.vertical.applyApprovedProposal(await signedApply(f, queueId, decisionBody));
const signIntent = (intent, { privateKey } = device) => b64(sign(null,
  Buffer.concat([Buffer.from(wire.ED25519_APPROVAL_DOMAIN), wire.intentDigest(intent)]), privateKey));
async function signedPublish(f, queueId) {
  const { ok, intent } = await f.vertical.preparePublication({ queueId, keyId: device.keyId, now: f.at });
  expect(ok).toBe(true);
  return { queueId, publishIntent: intent, publishSignature: signIntent(intent), now: f.at };
}
const publish = async (f, queueId) => f.vertical.publishAppliedCommit(await signedPublish(f, queueId));
async function applied(f, handle, session) {
  const edit = await submit(handle, f, session);
  const { body } = await decide(f, edit.queueId);
  const result = await apply(f, edit.queueId, body);
  expect(result).toMatchObject({ ok: true, status: 'awaiting-publish-approval' });
  return { ...edit, commit: result.commit };
}
function advanceRemote(f, text) {
  const clone = join(realpathSync(mkdtempSync(join(tmpdir(), 'site-edit-gate2-other-'))), 'clone');
  cleanups.push(() => removeTree(join(clone, '..')));
  execFileSync('git', ['clone', '--quiet', f.remoteDir, clone], { env: gitEnv, stdio: 'ignore' });
  identify(clone);
  writeFileSync(join(clone, postFile), text);
  git(clone, 'commit', '--quiet', '-am', 'Another change');
  git(clone, 'push', '--quiet', 'origin', 'main');
}

test('one edit needs a separate Approve, Apply and Publish before the exact page is live and editable again', async () => {
  const { f, handle, session } = await editor();
  const { vertical } = f;
  const initial = f.world();
  const opened = await open(handle, f, session);
  expect(opened.json.blocks.map(({ text }) => text)).toEqual(['☕ On Friday. 😀', 'This line stays.']);
  for (const hidden of ['Private title', postFile, secret]) expect(opened.text).not.toContain(hidden);
  const { queueId, receiptId } = await submit(handle, f, session);

  const seen = await vertical.inspectProposal(queueId);
  expect(seen).toMatchObject({ ok: true, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
    repoPath: postFile, baseCommit: f.first, authAttested: true, certificateDigest: f.certificateDigest, revokedAfterSubmission: false,
    status: 'waiting-for-owner', diff: { before, after, beforeSha256: sha256Hex(before), afterSha256: sha256Hex(after) } });
  const at = Buffer.from(before).indexOf('Friday');
  expect(seen.diff.changes).toEqual([{ startByte: at, endByte: at + 6, before: 'Friday', after: 'Saturday' }]);
  expect(seen.scopedPrincipal).toContain(f.principal);
  expect(await vertical.inspectProposal('Q-unknown')).toEqual({ ok: false, code: 'unavailable' });

  // Approve records a decision and changes nothing else.
  const { body: decisionBody, result: decision } = await decide(f, queueId);
  expect(decision).toMatchObject({ ok: true, action: 'approve', status: 'approved' });
  expect(f.world()).toEqual(initial);
  expect((await decide(f, queueId, 'reject')).result.ok).toBe(false);
  expect((await vertical.preparePublication({ queueId, keyId: device.keyId, now: f.at })).ok).toBe(false);

  // Apply needs its own server-issued challenge, a ring signature and the exact revision.
  for (const bad of [
    await signedApply(f, queueId, decisionBody, { challenge: decisionBody.challenge }),
    await signedApply(f, queueId, decisionBody, { proposalDigest: 'a'.repeat(64) }),
    await signedApply(f, queueId, decisionBody, {}, { requestChallenge: false }),
    await (async () => {
      const issued = await signedApply(f, queueId, decisionBody);
      return { ...issued, signature: await wire.signSiteEditApply(other.cryptoKey, issued.body) };
    })(),
  ]) {
    expect((await vertical.applyApprovedProposal(bad)).ok).toBe(false);
  }
  expect(f.world()).toEqual(initial);
  const good = await signedApply(f, queueId, decisionBody);
  const saved = await vertical.applyApprovedProposal(good);
  expect(saved).toMatchObject({ ok: true, status: 'awaiting-publish-approval', baseCommit: f.first });
  const { commit } = saved;
  expect(f.world()).toEqual({ ...initial, local: commit, commits: initial.commits + 1, file: after });
  expect(git(f.repoDir, 'cat-file', 'blob', `${commit}:${postFile}`).equals(Buffer.from(after))).toBe(true);
  expect(gitText(f.repoDir, 'diff-tree', '-r', '--name-only', '--no-commit-id', commit)).toBe(postFile);
  expect(gitText(f.repoDir, 'show', '-s', '--format=%P|%an|%B', commit)).toBe(`${f.first}|Site Owner|Edit page: ${postFile}`);
  expect(await status(handle, f, session, receiptId)).toBe('awaiting-publish-approval');
  expect((await vertical.applyApprovedProposal(good)).ok).toBe(false);
  // The old page is still public, so it cannot be opened for another edit.
  expect((await open(handle, f, session)).json.code).toBe('page-unverified');

  // Publish accepts only a fresh ring signature over this commit and target.
  const stale = await signedPublish(f, queueId);
  const ready = await signedPublish(f, queueId);
  const { publishIntent: intent } = ready;
  expect(intent).toMatchObject({ v: 1, kind: 'publish', base: f.first, target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
    changes: [{ path: postFile, before: { mode: '100644', sha256: seen.diff.beforeSha256 }, after: { mode: '100644', sha256: seen.diff.afterSha256 } }] });
  const applyOnly = f.world();
  const change = (patch) => { const altered = { ...intent, ...patch }; return { ...ready, publishIntent: altered, publishSignature: signIntent(altered) }; };
  for (const bad of [stale, { ...ready, publishSignature: signIntent(intent, other) }, { ...ready, publishSignature: good.signature },
    { ...ready, now: intent.expiresAt }]) {
    expect(await vertical.publishAppliedCommit(bad)).toEqual({ ok: false, code: 'publish-refused' });
  }
  f.view = advancedRing;
  expect((await vertical.publishAppliedCommit(ready)).ok).toBe(false);
  f.view = ring;
  expect(f.world()).toEqual(applyOnly);
  // These carry a valid owner signature over something other than this commit.
  // Each one spends its nonce, so each needs a fresh intent.
  for (const patch of [{ base: 'b'.repeat(40) }, { target: { ...intent.target, branch: 'other' } }, { publisher: basePublisher.hex },
    { changes: [...intent.changes, { path: 'publish.yml', before: null, after: intent.changes[0].after }] }]) {
    const fresh = (await signedPublish(f, queueId)).publishIntent;
    const altered = change({ ...patch, nonce: fresh.nonce, issuedAt: fresh.issuedAt, expiresAt: fresh.expiresAt });
    expect(await vertical.publishAppliedCommit(altered)).toEqual({ ok: false, code: 'publish-refused' });
  }
  expect(f.world()).toEqual(applyOnly);

  const final = await signedPublish(f, queueId);
  const published = await vertical.publishAppliedCommit(final);
  expect(published).toMatchObject({ ok: true, status: 'published', commit, editingOpen: true });
  expect(f.world()).toEqual({ ...applyOnly, remote: commit, pushes: initial.pushes + 1, deployments: initial.deployments + 1,
    live: published.deploymentVersion });
  const { snapshot, commit: deployed } = f.snapshots.at(-1);
  expect(deployed).toBe(commit);
  expect(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.files)).toBe(true);
  snapshot.read('some-post.html').fill(0); // A reader's copy cannot change the snapshot.
  expect(snapshot.read('some-post.html').equals(Buffer.from(f.host.serve('/some-post').body))).toBe(true);
  expect(f.page()).toContain('<p>☕ On Saturday. 😀</p>');
  expect(snapshot.files.map(({ path }) => path)).toEqual(['some-post.html']);
  expect((await vertical.publishAppliedCommit(final)).ok).toBe(false);
  expect(await status(handle, f, session, receiptId)).toBe('published');
  expect((await vertical.inspectProposal(queueId)).diff).toEqual(seen.diff);

  // A handle from the old edition is dead. A new open shows the new text.
  expect((await post(handle, f, session, '/edit/submit', replacement(opened.json, 'Friday', 'Sunday'))).status).toBe(403);
  expect((await open(handle, f, session)).json.blocks[0].text).toBe('☕ On Saturday. 😀');
});

for (const [name, breakHost, repair] of [
  ['the upload fails', (f) => f.host.failMatching('POST', /assets-upload-session$/u, 503), () => {}],
  ['the public page shows other bytes', (f) => { f.liveBytes = Buffer.from('<p>Something else</p>'); }, (f) => { f.liveBytes = null; }],
]) test(`a push followed by a failed deployment is reported as saved only when ${name}`, async () => {
  const { f, handle, session } = await editor();
  const { queueId, receiptId, commit } = await applied(f, handle, session);
  const initial = f.world();
  breakHost(f);
  expect(await publish(f, queueId)).toEqual({ ok: false, code: 'saved-not-published', queueId, commit, status: 'saved-not-published',
    message: 'Saved, public site not updated' });
  expect(SAVED_NOT_PUBLISHED).toBe('Saved, public site not updated');
  expect(f.world()).toMatchObject({ remote: commit, pushes: initial.pushes + 1 });
  repair(f);
  expect(await status(handle, f, session, receiptId)).toBe('saved-not-published');
  expect(await f.vertical.inspectProposal(queueId)).toMatchObject({ status: 'saved-not-published', message: SAVED_NOT_PUBLISHED, commit });
  // The page is never offered for editing as if the new edition were confirmed.
  const refused = await open(handle, f, session);
  expect([refused.status, refused.json.code]).toEqual([409, 'page-unverified']);

  // A fresh owner signature tries the same commit again, without another push.
  expect(await publish(f, queueId)).toMatchObject({ ok: true, status: 'published', commit, editingOpen: true });
  expect(f.world().pushes).toBe(initial.pushes + 1);
  expect(f.page()).toContain('On Saturday.');
  expect((await open(handle, f, session)).json.blocks[0].text).toBe('☕ On Saturday. 😀');
});

test('rejecting a second edit changes nothing and frees the pending cap', async () => {
  const { f, handle, session } = await editor({ maxPending: 1 });
  const first = await applied(f, handle, session);
  expect((await publish(f, first.queueId)).ok).toBe(true);
  const initial = f.world();
  const { queueId, receiptId } = await submit(handle, f, session, 'Saturday', 'Sunday');
  expect((await open(handle, f, session)).status).toBe(403);
  const { body, result } = await decide(f, queueId, 'reject');
  expect(result).toMatchObject({ ok: true, action: 'reject', status: 'rejected' });
  expect((await apply(f, queueId, body)).ok).toBe(false);
  expect((await f.vertical.preparePublication({ queueId, keyId: device.keyId, now: f.at })).ok).toBe(false);
  expect(f.world()).toEqual(initial);
  expect(await status(handle, f, session, receiptId)).toBe('rejected');
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('rejected');
  expect((await open(handle, f, session)).status).toBe(200);
});

test('a sign-in restart drops unfinished work but keeps receipts, and revocation needs no authenticator', async () => {
  const { f, handle, session } = await editor();
  const { queueId, receiptId } = await submit(handle, f, session);
  const unfinished = await beginLogin(handle, f);
  const initial = f.world();
  await f.restartAuth();
  const restarted = ingress(f);
  expect((await http(restarted, f.pin, '/auth/login/finish', unfinished)).status).toBe(403);
  expect((await open(restarted, f, session)).status).toBe(403); // Old CSRF tokens died with the ingress.
  const resumed = { cookie: session.cookie, csrf: (await shell(restarted, f, session.cookie)).csrf };
  expect(await status(restarted, f, resumed, receiptId)).toBe('waiting-for-owner');
  expect(f.world()).toEqual(initial);
  const opened = await open(restarted, f, resumed);
  expect(opened.status).toBe(200);

  const { site, publisher, ringId, authEpoch } = f.pin;
  const body = { installationId, site, publisher, ringId, head: f.view.head.hash, authEpoch, keyId: device.keyId,
    certificateDigest: f.certificateDigest, nonce: random(), issuedAt: f.at, deadline: f.at + 60_000 };
  const signature = await wire.signSiteEditRevocation(device.cryptoKey, body);
  // The receiver refuses on its own, before the sign-in service has heard.
  expect(await f.vertical.dispatcher.registerRevocation({ body, signature, now: f.at })).toEqual({ ok: true });
  expect((await open(restarted, f, resumed)).status).toBe(403);
  expect((await f.provider.revoke({ body, signature })).ok).toBe(true);
  expect((await open(restarted, f, resumed)).status).toBe(403);
  expect((await post(restarted, f, resumed, '/edit/submit', replacement(opened.json, 'Friday', 'Sunday'))).status).toBe(403);
  expect((await http(restarted, f.pin, '/auth/login/finish', await beginLogin(restarted, f))).status).toBe(403);
  expect(f.vertical.listInbox()).toEqual([queueId]);
  expect(await f.vertical.inspectProposal(queueId)).toMatchObject({ ok: true, revokedAfterSubmission: true, status: 'waiting-for-owner',
    diff: { before, after } });
  expect(f.world()).toEqual(initial);
});

test('one owner ring over two sites shares no editor access, and hostile reader requests are refused', async () => {
  const chief = await chiefSite();
  const base = await baseSite();
  await certifyEditor(chief);
  await certifyEditor(base);
  const handle = ingress(chief, base);
  const session = await login(handle, chief);
  const baseSession = await login(handle, base);
  const initial = base.world();
  const opened = await open(handle, chief, session);
  const { queueId, receiptId } = await submit(handle, chief, session);

  // The Cyberchief session is refused on Cyberbase, with either site's token.
  for (const csrf of [session.csrf, baseSession.csrf]) {
    const stolen = { cookie: session.cookie, csrf };
    expect((await open(handle, base, stolen)).status).toBe(403);
    expect((await post(handle, base, stolen, '/edit/submit', replacement(opened.json, 'Friday', 'Sunday'))).status).toBe(403);
    expect((await post(handle, base, stolen, '/edit/status', { receiptId })).status).toBe(403);
  }
  // Cyberchief handles and receipts mean nothing to a real Cyberbase editor.
  expect((await post(handle, base, baseSession, '/edit/submit', replacement(opened.json, 'Friday', 'Sunday'))).status).toBe(403);
  expect((await post(handle, base, baseSession, '/edit/status', { receiptId })).status).toBe(403);
  expect(base.vertical.listInbox()).toEqual([]);
  expect((await base.vertical.inspectProposal(queueId)).ok).toBe(false);
  // The same owner key signed for Cyberchief, so Cyberbase cannot use it.
  const { body, result } = await decide(chief, queueId);
  expect(result.ok).toBe(true);
  const signed = await signedApply(chief, queueId, body);
  expect((await base.vertical.applyApprovedProposal(signed)).ok).toBe(false);
  expect(base.world()).toEqual(initial);
  expect((await open(handle, base, baseSession)).status).toBe(200);

  const get = (url, patch) => http(handle, chief.pin, url, { method: 'GET', ...patch });
  expect((await get(shellUrl('site-1'))).status).toBe(403);
  expect((await get(shellUrl('cyberbase'))).status).toBe(403);
  for (const patch of [{ host: base.pin.rpId }, { sni: base.pin.rpId }]) expect((await get(shellUrl('cyberchief'), patch)).status).toBe(403);
  const siteOne = { ...chief.pin, site: 'site-1' };
  expect(() => createSiteEditIngress({ registry: [siteOne], providersBySite: new Map(), dispatchersBySite: new Map() })).toThrow();
  await expectRejected(createSiteEditVertical({ ...chief.options, pin: siteOne }));
  const probe = await get('/.well-known/webauthn');
  expect([probe.status, probe.text]).toEqual([404, '']);
  // The public site is same-site with the editor, but it is another origin.
  const hostile = { origin: chief.pin.publicBaseUrl, fetchSite: 'same-site' };
  const body2 = { pagePath: '/some-post' };
  for (const patch of [{ csrf: null }, { ...hostile, csrf: null }, hostile]) {
    expect((await post(handle, chief, session, '/edit/open', body2, patch)).status).toBe(403);
  }
  for (const route of ['/applyApprovedProposal', '/publishAppliedCommit', '/recordOwnerDecision']) {
    expect((await post(handle, chief, session, route, {}, { csrf: session.csrf['/edit/open'] })).status).toBe(403);
  }
  expect(Object.keys(chief.vertical.dispatcher).sort()).toEqual(['dispatch', 'pin', 'registerRevocation']);
});

for (const pulled of [false, true]) test(`a base moved ${pulled ? 'in both copies' : 'only on the remote'} refuses Apply without a change`, async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  const { body } = await decide(f, queueId);
  advanceRemote(f, before.replace('stays', 'moved'));
  if (pulled) git(f.repoDir, 'pull', '--quiet', '--ff-only', 'origin', 'main');
  const initial = f.world();
  expect(initial.dirty).toBe('');
  expect(await apply(f, queueId, body)).toEqual({ ok: false, code: 'moved-base' });
  expect(f.world()).toEqual(initial);
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('approved');
});

test('a remote that moves after Apply refuses Publish without a push or deployment', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await applied(f, handle, session);
  const ready = await signedPublish(f, queueId);
  advanceRemote(f, before.replace('stays', 'moved'));
  const initial = f.world();
  expect(await f.vertical.publishAppliedCommit(ready)).toEqual({ ok: false, code: 'remote-advanced' });
  expect(f.world()).toEqual(initial);
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('awaiting-publish-approval');
});

test('unsaved local work refuses Apply without spending the approval, spends the challenge, and a failed index rebuild only closes editing', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  const { body } = await decide(f, queueId);
  const signed = await signedApply(f, queueId, body);
  const draft = join(f.repoDir, 'draft.md');
  writeFileSync(draft, 'Unsaved work');
  const initial = f.world();
  expect(await f.vertical.applyApprovedProposal(signed)).toEqual({ ok: false, code: 'worktree-not-clean' });
  expect(f.world()).toEqual(initial);
  unlinkSync(draft);
  expect(await f.vertical.applyApprovedProposal(signed)).toEqual({ ok: false, code: 'apply-refused' });
  expect((await apply(f, queueId, body)).ok).toBe(true);
  f.indexBroken = true;
  expect(await publish(f, queueId)).toMatchObject({ ok: true, status: 'published', editingOpen: false });
  expect(f.page()).toContain('On Saturday.');
  expect((await open(handle, f, session)).status).toBe(403);
});

test('public edit links pass leak check only when enabled and exact, and stay intact after Publish', async () => {
  const f = await chiefSite();
  const escapeAttr = (href) => href.replaceAll('&', '&amp;');
  const makeRenderer = (renderAnchor) => async ({ pin, source }) => {
    const { pages } = await notes(source);
    return pages.map(({ repoPath, name, lines }) => {
      const link = editLinkForPage(repoPath, name, {
        mode: 'public',
        repoUrl: 'https://forge.example/owner/cyberchief',
        publicEdit: { editorOrigin: pin.origin, site: pin.site },
      });
      expect(link).toEqual({
        href: `${pin.origin}/edit?site=${pin.site}&pagePath=%2F${name}`,
        external: false,
        publicEdit: true,
      });
      return {
        path: `${name}.html`,
        bytes: Buffer.from(`<!doctype html><html><body>${lines.map((line) => `<p>${line}</p>`).join('\n')}${renderAnchor(link.href)}</body></html>`),
      };
    });
  };
  const goodAnchor = (href) => `<a href="${escapeAttr(href)}" rel="noopener noreferrer" referrerpolicy="no-referrer">Edit this page</a>`;
  const buildWithLink = (renderAnchor, publicEditEnabled = true, confirmedDeployment = f.options.confirmedDeployment) => createSiteEditVertical({
    ...f.options,
    confirmedDeployment,
    publicEditEnabled,
    renderPublicSnapshot: makeRenderer(renderAnchor),
  });
  await expectRejected(buildWithLink(goodAnchor, false), { code: 'leak-owner-origin' });
  await expectRejected(buildWithLink((href) => `<a href="${escapeAttr(href)}">Edit this page</a>`, true), { code: 'leak-invalid-public-edit-link' });

  const source = { read: async (path) => git(f.repoDir, 'cat-file', 'blob', `${f.first}:${path}`) };
  const initialLinked = await f.options.deploySnapshot({
    commit: f.first,
    snapshot: freezeSnapshot(await makeRenderer(goodAnchor)({ pin: f.pin, source })),
  });
  f.vertical = await buildWithLink(goodAnchor, true, { commit: f.first, ...initialLinked });
  await certifyEditor(f);
  const handle = ingress(f);
  const session = await login(handle, f);
  const edit = await applied(f, handle, session);
  expect(await publish(f, edit.queueId)).toMatchObject({ ok: true, status: 'published', editingOpen: true });
  expect(f.page()).toContain('<p>☕ On Saturday. 😀</p>');
  expect(f.page()).toContain(`href="${f.pin.origin}/edit?site=cyberchief&amp;pagePath=%2Fsome-post" rel="noopener noreferrer" referrerpolicy="no-referrer"`);
});

test('polling during an in-flight Apply or Publish reports in-progress status instead of a premature failure', async () => {
  const f = await chiefSite();
  let enteredApply;
  let releaseApply;
  const applyStarted = new Promise((resolve) => { enteredApply = resolve; });
  const applyGate = new Promise((resolve) => { releaseApply = resolve; });
  let enteredDeploy;
  let releaseDeploy;
  const deployStarted = new Promise((resolve) => { enteredDeploy = resolve; });
  const deployGate = new Promise((resolve) => { releaseDeploy = resolve; });
  const realDeploy = f.options.deploySnapshot;
  f.vertical = await createSiteEditVertical({
    ...f.options,
    async applyOperation(input, opts) {
      enteredApply();
      await applyGate;
      return applyAcceptedOperation(input, opts);
    },
    async deploySnapshot(input) {
      enteredDeploy();
      await deployGate;
      return realDeploy(input);
    },
  });
  await certifyEditor(f);
  const handle = ingress(f);
  const session = await login(handle, f);
  const { queueId, receiptId } = await submit(handle, f, session);
  const { body: decisionBody } = await decide(f, queueId);

  const signed = await signedApply(f, queueId, decisionBody);
  const applying = f.vertical.applyApprovedProposal(signed);
  await applyStarted;
  expect(await status(handle, f, session, receiptId)).toBe('applying');
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('applying');
  releaseApply();
  expect((await applying).status).toBe('awaiting-publish-approval');

  const publishing = publish(f, queueId);
  await deployStarted;
  expect(await status(handle, f, session, receiptId)).toBe('publishing');
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('publishing');
  releaseDeploy();
  expect((await publishing)).toMatchObject({ ok: true, status: 'published', editingOpen: true });
  expect(await status(handle, f, session, receiptId)).toBe('published');
});

test('a failing local commit records apply-failed instead of staying stuck in applying', async () => {
  const { f, handle, session } = await editor();
  const { queueId, receiptId } = await submit(handle, f, session);
  const { body: decisionBody } = await decide(f, queueId);
  const signed = await signedApply(f, queueId, decisionBody);
  // A stale Git index lock passes clean-worktree inspection but blocks staging/committing.
  writeFileSync(join(f.repoDir, '.git/index.lock'), 'locked');
  expect((await f.vertical.applyApprovedProposal(signed)).ok).toBe(false);
  expect(await status(handle, f, session, receiptId)).toBe('apply-failed');
  expect((await f.vertical.inspectProposal(queueId)).status).toBe('apply-failed');
});

test('actual paired Obsidian plugin certifies editor, signs Approve -> Apply -> Publish with separate taps, and revokes editor', async () => {
  const pubSeed = randomBytes(32);
  const pubHex = wire.ed25519FromSeed(pubSeed).publicKey.toString('hex');
  const authKey = await key(55);
  let clock = start;
  let history = [];
  let head = null;
  let ringView = null;
  const realTaps = new WeakSet();
  const tap = () => { const event = { real: true }; realTaps.add(event); return event; };
  const tapGate = createTapGate((event) => realTaps.has(event));
  const pinCode = '90481726';
  const unlockProvider = createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => pinCode });
  let vertical = null;

  const request = async (command, input) => {
    if (command === 'readOwnerRing') {
      const body = { v: 1, kind: 'owner-ring-view', publisher: pubHex, challenge: input.challenge, nonce: input.nonce ?? null, head };
      return { body, signature: wire.signStatement(body, pubSeed) };
    }
    if (command === 'readOwnerRingPage') return { entries: history.slice(input.offset), total: history.length };
    if (command === 'claimOwnerRing') {
      const verified = await verifyRing(input.history, { anchor: null, now: clock });
      history = input.history;
      ringView = verified.state;
      head = verified.state.head;
      return { head };
    }
    if (command === 'listSiteEditInbox') return vertical.listInbox();
    if (command === 'inspectSiteEditProposal') return vertical.inspectProposal(input.queueId);
    if (command === 'readSiteEditChallenge') return vertical.issueChallenge({ ...input, now: clock });
    if (command === 'recordSiteEditDecision') return vertical.recordOwnerDecision({ ...input, now: clock });
    if (command === 'applySiteEditProposal') return vertical.applyApprovedProposal({ ...input, now: clock });
    if (command === 'prepareSiteEditPublication') return vertical.preparePublication({ ...input, now: clock });
    if (command === 'publishSiteEditCommit') return vertical.publishAppliedCommit({ ...input, now: clock });
    throw new Error(`unexpected ${command}`);
  };

  const ringClient = createOwnerRingClient({
    backend: memoryBackend(),
    scope: 'gate2-paired-cyberchief',
    request,
    tapGate,
    unlockProvider,
    now: () => clock,
    pinIterations: async () => MIN_PIN_ITERATIONS,
  });
  const claimTicket = await ringClient.prepareClaim({ publisher: pubHex, claim: randomBytes(32).toString('hex'), pin: pinCode }, tap(), async () => {});
  await ringClient.bootstrapWithClaim(claimTicket, async () => true);

  const pin = {
    installationId,
    site: 'cyberchief',
    publisher: pubHex,
    ringId: head.ringId,
    authEpoch: random(),
    origin: 'https://edit.cyberchief.example',
    rpId: 'edit.cyberchief.example',
    publicBaseUrl: 'https://cyberchief.example',
  };
  const ownerPlugin = createSiteEditOwner({ pin, request, ring: ringClient, now: () => clock });
  const ready = await ringClient.siteEditReady();

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'site-edit-gate2-plugin-')));
  cleanups.push(() => removeTree(root));
  const remoteDir = join(root, 'remote.git');
  const repoDir = join(root, 'work');
  const authDir = join(root, 'auth');
  for (const dir of [remoteDir, repoDir, authDir]) mkdirSync(dir);
  chmodSync(authDir, 0o700);
  git(remoteDir, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(repoDir, 'init', '--quiet', '--initial-branch=main');
  identify(repoDir);
  git(repoDir, 'remote', 'add', 'origin', remoteDir);
  mkdirSync(join(repoDir, 'content'));
  writeFileSync(join(repoDir, postFile), before);
  writeFileSync(join(repoDir, 'publish.yml'), `${postFile}\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '--quiet', '-m', 'First edition');
  git(repoDir, 'push', '--quiet', 'origin', 'main');
  const commit = gitText(repoDir, 'rev-parse', 'HEAD');

  const publicBaseUrl = `${pin.publicBaseUrl}/`;
  const host = createFakeCloudflare({ scripts: ['cyberchief'], publicBaseUrl });
  const workers = cloudflare.create({ token: host.token, target: host.target, publicBaseUrl, http: host.http });
  const deploySnapshot = async ({ commit: rev, snapshot }) => {
    const { versionId } = await workers.upload({ files: snapshot.files, readFile: snapshot.read, commit: rev, artifactDigest: snapshot.artifactDigest });
    await workers.activate(versionId);
    return { deploymentVersion: versionId };
  };
  const fetchLive = async (url) => {
    const response = await host.http({ method: 'GET', url });
    if (response.status !== 200) throw new Error('page not served');
    return response.body;
  };
  const provider = await createSiteEditPasskeyProvider({
    pin, directory: authDir, sessionSecret: random(), requestSigningKey: authKey.cryptoKey, getRingView: () => ringView, now: () => clock,
  });
  cleanups.push(() => provider.close());

  const initialSource = { read: async (path) => git(repoDir, 'cat-file', 'blob', `${commit}:${path}`) };
  const confirmed = await deploySnapshot({ commit, snapshot: freezeSnapshot(await renderPublicSnapshot({ source: initialSource })) });
  vertical = await createSiteEditVertical({
    pin,
    target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
    repoDir,
    remoteDir,
    ring: { view: () => ringView },
    confirmedDeployment: { commit, ...confirmed },
    deploySnapshot,
    fetchLive,
    renderPublicSnapshot,
    buildIndex,
    now: () => clock,
    dispatcher: (ports) => createSiteEditDispatcher({
      ...ports,
      siteAuthPublicKey: provider.siteAuthPublicKey,
      consumeNonce: async ({ request: r, signature, action, body }) => (await provider.consumeNonce({ request: r, signature, action, body })).ok,
    }),
  });

  // Certify editor passkey through the paired plugin on a real tap.
  const preSessionId = random();
  const begun = await provider.beginCertification({ preSessionId, keyId: ready.keyId });
  const auth = await passkeyFor(pin, begun.publicKey.user.id);
  const proved = await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, registration: auth.register(begun.publicKey) });
  await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, authentication: auth.get(proved.publicKey) });
  const pending = await provider.inspectPendingCertification({ rendezvous: begun.rendezvous });
  const certSigned = await ownerPlugin.certifyEditor({ ...pending, rendezvous: begun.rendezvous }, tap());
  const delivered = await provider.deliverCertification({ rendezvous: begun.rendezvous, preSessionId, body: certSigned.body, signature: certSigned.signature });
  expect(delivered.ok).toBe(true);

  const siteObj = { pin, provider, vertical, auth, at: clock };
  const handle = ingress(siteObj);
  const session = await login(handle, siteObj);
  const { queueId, receiptId } = await submit(handle, siteObj, session);

  // Paired plugin inspects, verifies digests, and runs Approve -> Apply -> Publish on three separate taps.
  expect(await ownerPlugin.listInbox()).toEqual([queueId]);
  const review = await ownerPlugin.inspect(queueId);
  await expectRejected(ownerPlugin.decide(review, 'approve', { type: 'click', isTrusted: true }), { reason: 'tap-required' });
  const decision = await ownerPlugin.decide(review, 'approve', tap());
  expect(decision.status).toBe('approved');
  // A fresh plugin instance (simulating Obsidian restart) resumes from the server's recorded signed decision.
  const resumedPlugin = createSiteEditOwner({ pin, request, ring: ringClient, now: () => clock });
  const resumedApproved = await resumedPlugin.inspect(queueId);
  expect(resumedApproved.status).toBe('approved');
  const saved = await resumedPlugin.apply(resumedApproved, tap());
  expect(saved.status).toBe('awaiting-publish-approval');
  const resumedPublish = createSiteEditOwner({ pin, request, ring: ringClient, now: () => clock });
  expect((await resumedPublish.inspect(queueId)).status).toBe('awaiting-publish-approval');
  const pubTicket = await resumedPublish.preparePublish(queueId);
  const published = await resumedPublish.publish(pubTicket, tap());
  expect(published).toMatchObject({ ok: true, status: 'published', editingOpen: true });
  expect(Buffer.from(host.serve('/some-post').body).toString('utf8')).toContain('<p>☕ On Saturday. 😀</p>');
  expect(await status(handle, siteObj, session, receiptId)).toBe('published');

  // Paired plugin revokes the editor on a real tap without needing the editor device.
  const revoked = await ownerPlugin.revokeEditor(delivered.certificateDigest, tap());
  expect((await vertical.dispatcher.registerRevocation({ ...revoked, now: clock })).ok).toBe(true);
  expect((await provider.revoke(revoked)).ok).toBe(true);
  expect((await open(handle, siteObj, session)).status).toBe(403);
});

test('approval challenges: caller-invented challenge and caller-supplied expectedChallenge are refused', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  // No server challenge issued: caller-invented challenge fails with or without expectedChallenge.
  const inventedDecision = await signedDecision(f, queueId, 'approve', {}, { requestChallenge: false });
  expect(await f.vertical.recordOwnerDecision(inventedDecision)).toEqual({ ok: false, code: 'decision-refused' });
  expect(await f.vertical.recordOwnerDecision({ ...inventedDecision, expectedChallenge: inventedDecision.body.challenge }))
    .toEqual({ ok: false, code: 'decision-refused' });
  // Even when a server challenge IS issued, passing expectedChallenge is refused and never overrides it.
  const issuedDecision = await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at });
  expect(issuedDecision.ok).toBe(true);
  const validDecision = await signedDecision(f, queueId, 'approve', { challenge: issuedDecision.challenge }, { requestChallenge: false });
  expect(await f.vertical.recordOwnerDecision({ ...validDecision, expectedChallenge: issuedDecision.challenge }))
    .toEqual({ ok: false, code: 'decision-refused' });
  // Now decide legitimately, then repeat both checks for Apply.
  const { body: decisionBody, result: approved } = await decide(f, queueId);
  expect(approved.ok).toBe(true);
  const inventedApply = await signedApply(f, queueId, decisionBody, {}, { requestChallenge: false });
  expect(await f.vertical.applyApprovedProposal(inventedApply)).toEqual({ ok: false, code: 'apply-refused' });
  expect(await f.vertical.applyApprovedProposal({ ...inventedApply, expectedChallenge: inventedApply.body.challenge }))
    .toEqual({ ok: false, code: 'apply-refused' });
});

test('approval challenges: reuse after refusal or success is rejected', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  const issued = await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at });
  expect(issued.ok).toBe(true);
  const valid = await signedDecision(f, queueId, 'approve', { challenge: issued.challenge }, { requestChallenge: false });
  // A refused attempt (wrong signer) spends the challenge; retrying the valid signature with the same challenge fails.
  const forged = { ...valid, signature: await wire.signSiteEditDecision(other.cryptoKey, valid.body) };
  expect(await f.vertical.recordOwnerDecision(forged)).toEqual({ ok: false, code: 'decision-refused' });
  expect(await f.vertical.recordOwnerDecision(valid)).toEqual({ ok: false, code: 'decision-refused' });
  // A fresh server challenge succeeds once, then replaying it is refused.
  const fresh = await signedDecision(f, queueId, 'approve');
  expect((await f.vertical.recordOwnerDecision(fresh)).ok).toBe(true);
  expect(await f.vertical.recordOwnerDecision(fresh)).toEqual({ ok: false, code: 'decision-refused' });

  // Same for Apply: bad signature spends the challenge, fresh succeeds once, replay is refused.
  const applyIssued = await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at });
  expect(applyIssued.ok).toBe(true);
  const validApply = await signedApply(f, queueId, fresh.body, { challenge: applyIssued.challenge }, { requestChallenge: false });
  const forgedApply = { ...validApply, signature: await wire.signSiteEditApply(other.cryptoKey, validApply.body) };
  expect(await f.vertical.applyApprovedProposal(forgedApply)).toEqual({ ok: false, code: 'apply-refused' });
  expect(await f.vertical.applyApprovedProposal(validApply)).toEqual({ ok: false, code: 'apply-refused' });
  const freshApply = await signedApply(f, queueId, fresh.body);
  expect((await f.vertical.applyApprovedProposal(freshApply)).ok).toBe(true);
  expect(await f.vertical.applyApprovedProposal(freshApply)).toEqual({ ok: false, code: 'apply-refused' });
});

test('approval challenges: decision and apply challenges never cross acts', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  expect(await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at })).toEqual({ ok: false, code: 'challenge-refused' });
  expect(await f.vertical.issueChallenge({ queueId, act: 'publish', now: f.at })).toEqual({ ok: false, code: 'challenge-refused' });
  const { body: decisionBody, result } = await decide(f, queueId);
  expect(result.ok).toBe(true);
  expect(await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at })).toEqual({ ok: false, code: 'challenge-refused' });

  // Using the decision challenge for apply is refused both before and after an apply challenge is issued.
  const usingDecisionChallenge = await signedApply(f, queueId, decisionBody, { challenge: decisionBody.challenge }, { requestChallenge: false });
  expect(await f.vertical.applyApprovedProposal(usingDecisionChallenge)).toEqual({ ok: false, code: 'apply-refused' });
  expect((await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at })).ok).toBe(true);
  expect(await f.vertical.applyApprovedProposal(usingDecisionChallenge)).toEqual({ ok: false, code: 'apply-refused' });

  // Issuing an apply challenge on Q1 cannot be used to decide another waiting proposal Q2,
  // and a decision challenge on Q2 cannot be used to apply Q1.
  const second = await submit(handle, f, session, 'Friday', 'Sunday');
  const applyChallenge = await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at });
  const decisionChallenge = await f.vertical.issueChallenge({ queueId: second.queueId, act: 'decision', now: f.at });
  expect(applyChallenge.ok && decisionChallenge.ok).toBe(true);
  const crossActDecision = await signedDecision(f, second.queueId, 'approve', { challenge: applyChallenge.challenge }, { requestChallenge: false });
  expect(await f.vertical.recordOwnerDecision(crossActDecision)).toEqual({ ok: false, code: 'decision-refused' });
  const crossActApply = await signedApply(f, queueId, decisionBody, { challenge: decisionChallenge.challenge }, { requestChallenge: false });
  expect(await f.vertical.applyApprovedProposal(crossActApply)).toEqual({ ok: false, code: 'apply-refused' });
});

test('approval challenges: one proposal challenge never works for another proposal', async () => {
  const { f, handle, session } = await editor();
  const first = await submit(handle, f, session, 'Friday', 'Saturday');
  const second = await submit(handle, f, session, 'Friday', 'Sunday');
  const c1 = await f.vertical.issueChallenge({ queueId: first.queueId, act: 'decision', now: f.at });
  expect(c1.ok).toBe(true);
  const stolenForSecond = await signedDecision(f, second.queueId, 'approve', { challenge: c1.challenge }, { requestChallenge: false });
  expect(await f.vertical.recordOwnerDecision(stolenForSecond)).toEqual({ ok: false, code: 'decision-refused' });
  // Even when the second proposal has its own live challenge, the first proposal's challenge is refused for it.
  const c2 = await f.vertical.issueChallenge({ queueId: second.queueId, act: 'decision', now: f.at });
  expect(c2.ok && c2.challenge !== c1.challenge).toBe(true);
  expect(await f.vertical.recordOwnerDecision(stolenForSecond)).toEqual({ ok: false, code: 'decision-refused' });

  // Even when both proposals are approved and first has an apply challenge, second cannot use it.
  const d1 = await decide(f, first.queueId);
  const d2 = await decide(f, second.queueId);
  expect(d1.result.ok && d2.result.ok).toBe(true);
  const a1 = await f.vertical.issueChallenge({ queueId: first.queueId, act: 'apply', now: f.at });
  expect(a1.ok).toBe(true);
  const stolenApply = await signedApply(f, second.queueId, d2.body, { challenge: a1.challenge }, { requestChallenge: false });
  expect(await f.vertical.applyApprovedProposal(stolenApply)).toEqual({ ok: false, code: 'apply-refused' });
});

test('approval challenges: expiry refuses stale challenges even when the signed body deadline is still open', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  const issued = await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at });
  expect(issued.ok).toBe(true);
  expect(issued.expiresAt - issued.issuedAt).toBe(OWNER_CHALLENGE_TTL_MS);
  // Signed deadline is 5 minutes (still valid at +60s), but the server challenge expires at +60s.
  const longLived = await signedDecision(
    f, queueId, 'approve',
    { challenge: issued.challenge, deadline: f.at + 5 * 60_000 },
    { requestChallenge: false },
  );
  f.at = issued.expiresAt;
  expect(await f.vertical.recordOwnerDecision({ ...longLived, now: f.at })).toEqual({ ok: false, code: 'decision-refused' });

  // A fresh challenge succeeds, then the same expiry rule holds for Apply.
  const { body: decisionBody, result } = await decide(f, queueId);
  expect(result.ok).toBe(true);
  const applyIssued = await f.vertical.issueChallenge({ queueId, act: 'apply', now: f.at });
  const longApply = await signedApply(
    f, queueId, decisionBody,
    { challenge: applyIssued.challenge, deadline: f.at + 5 * 60_000 },
    { requestChallenge: false },
  );
  f.at = applyIssued.expiresAt;
  expect(await f.vertical.applyApprovedProposal({ ...longApply, now: f.at })).toEqual({ ok: false, code: 'apply-refused' });
});

test('approval challenges: asking again for the same queue ID and act replaces and retires the earlier one', async () => {
  const { f, handle, session } = await editor();
  const first = await submit(handle, f, session, 'Friday', 'Saturday');
  const second = await submit(handle, f, session, 'Friday', 'Sunday');

  // Proposal 1: ask twice, prove the earlier challenge is retired and refused.
  const oldC = await f.vertical.issueChallenge({ queueId: first.queueId, act: 'decision', now: f.at });
  const newC = await f.vertical.issueChallenge({ queueId: first.queueId, act: 'decision', now: f.at });
  expect(oldC.ok && newC.ok && oldC.challenge !== newC.challenge).toBe(true);
  const usingOld = await signedDecision(f, first.queueId, 'approve', { challenge: oldC.challenge }, { requestChallenge: false });
  expect(await f.vertical.recordOwnerDecision(usingOld)).toEqual({ ok: false, code: 'decision-refused' });

  // Proposal 2: ask twice, prove the replacement challenge succeeds.
  const superseded = await f.vertical.issueChallenge({ queueId: second.queueId, act: 'decision', now: f.at });
  const current = await f.vertical.issueChallenge({ queueId: second.queueId, act: 'decision', now: f.at });
  expect(superseded.challenge).not.toBe(current.challenge);
  const usingCurrent = await signedDecision(f, second.queueId, 'approve', { challenge: current.challenge }, { requestChallenge: false });
  expect((await f.vertical.recordOwnerDecision(usingCurrent)).ok).toBe(true);
});

test('approval challenges: outstanding challenges are bounded and repeated asks on one proposal never lock out others', async () => {
  expect(MAX_APPROVAL_CHALLENGES).toBe(16);
  const f = await chiefSite();
  f.vertical = await createSiteEditVertical({ ...f.options, maxApprovalChallenges: 2 });
  await certifyEditor(f);
  const handle = ingress(f);
  const session = await login(handle, f);
  const q1 = (await submit(handle, f, session, 'Friday', 'Saturday')).queueId;
  const q2 = (await submit(handle, f, session, 'Friday', 'Sunday')).queueId;
  const q3 = (await submit(handle, f, session, 'Friday', 'Monday')).queueId;

  // Asking 20 times for q1 replaces its single slot and never locks out q2.
  let firstIssued;
  for (let i = 0; i < 20; i += 1) {
    const res = await f.vertical.issueChallenge({ queueId: q1, act: 'decision', now: f.at });
    expect(res.ok).toBe(true);
    firstIssued = res;
  }
  const secondIssued = await f.vertical.issueChallenge({ queueId: q2, act: 'decision', now: f.at });
  expect(secondIssued.ok).toBe(true);

  // Now 2 of 2 slots are live: q3 is refused, while refreshing q1 in place still works.
  expect(await f.vertical.issueChallenge({ queueId: q3, act: 'decision', now: f.at })).toEqual({ ok: false, code: 'challenge-refused' });
  expect((await f.vertical.issueChallenge({ queueId: q1, act: 'decision', now: f.at })).ok).toBe(true);

  // After expiry, capacity recovers and q3 succeeds.
  f.at = Math.max(firstIssued.expiresAt, secondIssued.expiresAt);
  expect((await f.vertical.issueChallenge({ queueId: q3, act: 'decision', now: f.at })).ok).toBe(true);
});

test('approval challenges: two simultaneous uses admit at most one decision and at most one apply', async () => {
  const f = await chiefSite();
  let gate = null;
  f.vertical = await createSiteEditVertical({
    ...f.options,
    ring: {
      view: async () => {
        if (gate !== null) {
          const current = gate;
          gate = null;
          current.entered.resolve();
          await current.release.promise;
        }
        return f.view;
      },
    },
  });
  await certifyEditor(f);
  const handle = ingress(f);
  const session = await login(handle, f);
  const { queueId } = await submit(handle, f, session);

  const armGate = () => {
    const current = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    gate = current;
    return current;
  };

  const decReq = await signedDecision(f, queueId, 'approve');
  // Even when the first concurrent call is refused (leaving state.decision unset), the second cannot reuse the same challenge.
  const forgedDecReq = { ...decReq, signature: await wire.signSiteEditDecision(other.cryptoKey, decReq.body) };
  const g1 = armGate();
  const refusedRace = Promise.all([
    f.vertical.recordOwnerDecision(forgedDecReq),
    f.vertical.recordOwnerDecision(decReq),
  ]);
  await g1.entered.promise;
  g1.release.resolve();
  expect(await refusedRace).toEqual([
    { ok: false, code: 'decision-refused' },
    { ok: false, code: 'decision-refused' },
  ]);

  const freshDecReq = await signedDecision(f, queueId, 'approve');
  const g2 = armGate();
  const decPair = Promise.all([
    f.vertical.recordOwnerDecision(freshDecReq),
    f.vertical.recordOwnerDecision(freshDecReq),
  ]);
  await g2.entered.promise;
  g2.release.resolve();
  const decResults = await decPair;
  expect(decResults.filter((r) => r.ok)).toHaveLength(1);
  expect(decResults.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'decision-refused' }]);

  const applyReq = await signedApply(f, queueId, freshDecReq.body);
  const beforeWorld = f.world();
  const g3 = armGate();
  const applyPair = Promise.all([
    f.vertical.applyApprovedProposal(applyReq),
    f.vertical.applyApprovedProposal(applyReq),
  ]);
  await g3.entered.promise;
  g3.release.resolve();
  const applyResults = await applyPair;
  expect(applyResults.filter((r) => r.ok)).toHaveLength(1);
  expect(applyResults.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'apply-refused' }]);
  expect(f.world().commits).toBe(beforeWorld.commits + 1);
}, 15_000);

test('approval challenges: process restart forgets all outstanding challenges', async () => {
  const { f, handle, session } = await editor();
  const { queueId } = await submit(handle, f, session);
  const issued = await f.vertical.issueChallenge({ queueId, act: 'decision', now: f.at });
  expect(issued.ok).toBe(true);
  const preRestartSigned = await signedDecision(f, queueId, 'approve', { challenge: issued.challenge }, { requestChallenge: false });

  // Simulate process restart with a fresh vertical instance.
  f.vertical = await createSiteEditVertical(f.options);
  expect((await f.vertical.recordOwnerDecision(preRestartSigned)).ok).toBe(false);
});
