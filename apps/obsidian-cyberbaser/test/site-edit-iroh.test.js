// Public-site editing over a real Iroh carrier: the paired Obsidian plugin
// controller talks over CMD_ALPN to createOwnerCommands -> createSiteEditVertical,
// while a propose-only device over the same Iroh carrier is refused.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes, sign } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as wire from '../../../packages/signed-intent/src/index.js';
import { verifyRing } from '../../../packages/signed-intent/src/ring.js';
import { validateOwnerAlphaConfig } from '../../owner-alpha/src/config.js';
import { createOwnerCommands } from '../../owner-alpha/src/core/commands.js';
import { openDeviceStore } from '../../owner-alpha/src/core/device-store.js';
import * as nodePairing from '../../owner-alpha/src/core/pairing.js';
import { createDevicePrincipalAdapter } from '../../owner-alpha/src/core/principal.js';
import { bindEndpoint, CMD_ALPN, connectToNode, irohAudience, PAIR_ALPN, startIrohCarrier } from '../../owner-alpha/src/iroh-carrier.js';
import { createSiteEditIngress } from '../../owner-alpha/src/auth/site-edit-ingress.js';
import { createSiteEditPasskeyProvider } from '../../owner-alpha/src/auth/site-edit-provider.js';
import { freezeSnapshot } from '../../owner-alpha/src/public-artifact.js';
import cloudflare from '../../owner-alpha/src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { removeTree } from '../../owner-alpha/src/safe-remove.js';
import { createSiteEditDispatcher } from '../../owner-alpha/src/site-edit/dispatcher.js';
import { buildSiteEditIndex } from '../../owner-alpha/src/site-edit/index-store.js';
import { createSiteEditVertical } from '../../owner-alpha/src/site-edit/vertical-flow.js';
import { expectRejected } from '../../owner-alpha/test/async-assert.js';
import { b64, ec, key, passkey } from '../../owner-alpha/test/enrollment-fixture.js';
import { createFakeCloudflare } from '../../owner-alpha/test/fake-cloudflare.js';
import { authenticator } from '../../owner-alpha/test/passkey-authenticator.js';
import { createNodeClient } from '../src/core/client.js';
import { createController } from '../src/core/controller.js';
import { createDeviceStore, memoryBackend } from '../src/core/device-store.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { createTapGate } from '../src/core/tap.js';

const cleanup = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const random = () => randomBytes(32).toString('base64url');
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
const gitText = (cwd, ...args) => git(cwd, ...args).toString('utf8').trim();

function nodeBindingsCarrier() {
  return {
    async open(secret, ticket, alpn) {
      const session = await connectToNode({ secretKey: Buffer.from(secret), ticket, alpn });
      return {
        nodeId: () => session.nodeId,
        endpointId: () => session.clientEndpointId,
        async exchange(bytes) {
          const stream = await session.connection.openBi();
          await stream.send.writeAll([...bytes]);
          await stream.send.finish();
          return new Uint8Array(await stream.recv.readToEnd(512 * 1024));
        },
        async close() { try { session.connection.close(0n, []); } catch { /* closed */ } await session.endpoint.close(); },
      };
    },
  };
}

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

async function notes(source) {
  const selection = await source.read('publish.yml');
  const pages = [];
  for (const filePath of selection.toString('utf8').split('\n').filter(Boolean)) {
    const bytes = await source.read(filePath);
    const text = bytes.toString('utf8');
    const body = text.slice(text.indexOf('---', 3) + 3);
    const lines = body.split(/\r?\n/u).filter(Boolean);
    let from = bytes.length - Buffer.byteLength(body);
    const blocks = lines.map((line) => {
      const startByte = bytes.indexOf(line, from);
      from = startByte + Buffer.byteLength(line);
      return { kind: 'paragraph', startByte, endByte: from, text: line };
    });
    pages.push({ repoPath: filePath, name: filePath.slice('content/'.length, -3), bytes, lines, blocks });
  }
  return { pages, policyRevision: wire.sha256Hex(selection) };
}

async function http(handle, pin, url, { method = 'POST', body = {}, csrf, cookie } = {}) {
  const rawHeaders = ['Host', pin.rpId];
  if (method === 'POST') rawHeaders.push('Content-Type', 'application/json', 'Origin', pin.origin, 'Sec-Fetch-Site', 'same-origin');
  if (csrf) rawHeaders.push('X-CSRF-Token', csrf);
  if (cookie) rawHeaders.push('Cookie', cookie);
  const req = { method, url, rawHeaders, socket: { servername: pin.rpId },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
  const res = { writeHead(status, headers) { Object.assign(res, { status, headers }); }, end(text) { res.text = text; } };
  await handle(req, res);
  if (res.headers['Content-Type'].startsWith('application/json')) res.json = JSON.parse(res.text);
  return res;
}

test('paired plugin reviews, approves, applies and publishes a public-site edit over real Iroh CMD_ALPN; propose-only device is refused', async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cb-site-edit-iroh-')));
  cleanup.push(() => removeTree(root));
  const [remoteDir, repoDir, authDir, deviceDir] = ['remote.git', 'work', 'auth', 'devices'].map((name) => path.join(root, name));
  for (const dir of [remoteDir, repoDir, authDir, deviceDir]) mkdirSync(dir);
  chmodSync(authDir, 0o700);
  chmodSync(deviceDir, 0o700);

  const postFile = 'content/some-post.md';
  const before = '---\r\ntitle: Private\r\n---\r\n☕ On Friday. 😀\r\n';
  git(remoteDir, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(repoDir, 'init', '--quiet', '--initial-branch=main');
  for (const [k, v] of [['user.name', 'Site Owner'], ['user.email', 'owner@example.test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    git(repoDir, 'config', k, v);
  }
  git(repoDir, 'remote', 'add', 'origin', remoteDir);
  mkdirSync(path.join(repoDir, 'content'));
  writeFileSync(path.join(repoDir, postFile), before);
  writeFileSync(path.join(repoDir, 'publish.yml'), `${postFile}\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '--quiet', '-m', 'Initial');
  git(repoDir, 'push', '--quiet', 'origin', 'main');
  const firstCommit = gitText(repoDir, 'rev-parse', 'HEAD');

  const now = () => Date.now();
  const pubSeed = randomBytes(32);
  const pubHex = wire.ed25519FromSeed(pubSeed).publicKey.toString('hex');
  const authKey = await key(58);
  let history = [];
  let head = null;
  let ringView = null;
  let vertical = null;

  const approvals = {
    async ringClaim({ history: entries }) {
      const verified = await verifyRing(entries, { anchor: null, now: now() });
      history = entries;
      ringView = verified.state;
      head = verified.state.head;
      return { head };
    },
    async ringView({ challenge, nonce }) {
      const body = { v: 1, kind: 'owner-ring-view', publisher: pubHex, challenge, nonce: nonce ?? null, head };
      return { body, signature: wire.signStatement(body, pubSeed) };
    },
    async ringPage({ offset = 0 }) {
      return { entries: history.slice(offset), total: history.length };
    },
  };

  const example = await Bun.file(new URL('../../owner-alpha/owner-alpha.example.json', import.meta.url)).json();
  const config = validateOwnerAlphaConfig(example);
  const store = await openDeviceStore({ directory: deviceDir, ownerId: config.owner.identity, parentDirectory: root });
  const pairing = nodePairing.createPairingManager({ ownerId: config.owner.identity, store });
  const endpoint = await bindEndpoint({ secretKey: randomBytes(32), relay: 'none', bindAddress: '127.0.0.1:0', alpns: [CMD_ALPN, PAIR_ALPN] });
  const verifier = createDevicePrincipalAdapter({ registry: store.registry, audience: irohAudience(endpoint.id().toString()), requireChannelBinding: true });

  const commandsProxy = {
    get pin() { return vertical.pin; },
    listInbox: () => vertical.listInbox(),
    inspectProposal: (id) => vertical.inspectProposal(id),
    issueChallenge: (input) => vertical.issueChallenge(input),
    recordOwnerDecision: (input) => vertical.recordOwnerDecision(input),
    applyApprovedProposal: (input) => vertical.applyApprovedProposal(input),
    preparePublication: (input) => vertical.preparePublication(input),
    publishAppliedCommit: (input) => vertical.publishAppliedCommit(input),
  };
  const commands = createOwnerCommands({
    config,
    projectRoot: root,
    devicePrincipalAdapter: verifier,
    approvals,
    siteEdit: commandsProxy,
  });
  const carrier = startIrohCarrier({ endpoint, commands, verifier, pairing, relay: 'none' });
  pairing.attachNode({ nodeId: carrier.nodeId, ticket: carrier.ticket });
  cleanup.push(() => carrier.close());

  // Pair the actual owner plugin over Iroh and create the owner ring.
  const ownerTaps = new WeakSet();
  const tap = () => { const event = { real: true }; ownerTaps.add(event); return event; };
  const pinCode = '91827364';
  const nodeClient = createNodeClient({ carrier: nodeBindingsCarrier() });
  const ownerController = createController({
    client: nodeClient,
    store: createDeviceStore(memoryBackend(), 'owner-iroh'),
    ringStore: memoryBackend(),
    ringScope: 'owner-iroh-ring',
    tapGate: createTapGate((event) => ownerTaps.has(event)),
    unlockProvider: createPinUnlockProvider({ calibrate: () => MIN_PIN_ITERATIONS, prompt: async () => pinCode }),
    now,
  });
  const ownerCode = pairing.start({ kind: 'owner-device', access: 'full', label: 'Owner laptop' }).code;
  const claimTicket = await ownerController.ring.prepareClaim(
    { code: ownerCode, publisher: pubHex, claim: randomBytes(32).toString('hex') }, pinCode, tap(),
  );
  await ownerController.ring.bootstrapWithClaim(claimTicket, async () => true);

  // Pair a separate propose-only device over the same Iroh carrier.
  const proposeClient = createNodeClient({ carrier: nodeBindingsCarrier() });
  const proposeCode = pairing.start({ kind: 'owner-device', access: 'propose', label: 'Propose only' }).code;
  const proposeRecord = await proposeClient.pair(proposeCode, { requireInHand: true });

  const pin = {
    installationId: random(),
    site: 'cyberchief',
    publisher: pubHex,
    ringId: head.ringId,
    authEpoch: random(),
    origin: 'https://edit.cyberchief.example',
    rpId: 'edit.cyberchief.example',
    publicBaseUrl: 'https://cyberchief.example',
  };
  const publicBaseUrl = `${pin.publicBaseUrl}/`;
  const host = createFakeCloudflare({ scripts: ['cyberchief'], publicBaseUrl });
  const workers = cloudflare.create({ token: host.token, target: host.target, publicBaseUrl, http: host.http });
  const renderPublicSnapshot = async ({ source }) => {
    const { pages } = await notes(source);
    return pages.map(({ name, lines }) => ({
      path: `${name}.html`,
      bytes: Buffer.from(`<!doctype html><html><body>${lines.map((line) => `<p>${line}</p>`).join('\n')}</body></html>`),
    }));
  };
  const deploySnapshot = async ({ commit, snapshot }) => {
    const { versionId } = await workers.upload({ files: snapshot.files, readFile: snapshot.read, commit, artifactDigest: snapshot.artifactDigest });
    await workers.activate(versionId);
    return { deploymentVersion: versionId };
  };
  const fetchLive = async (url) => {
    const response = await host.http({ method: 'GET', url });
    if (response.status !== 200) throw new Error('page not served');
    return response.body;
  };
  const buildIndex = async ({ source, snapshot, deploymentVersion, repository }) => {
    const { pages, policyRevision } = await notes(source);
    return {
      policyRevision,
      index: buildSiteEditIndex({
        pin, deploymentVersion, commit: source.commit, policyRevision, rendererPin: 'test-renderer-1',
        pages: pages.map(({ repoPath, name, bytes, lines, blocks }) => {
          const { mode, blobSha } = source.files.find((file) => file.path === repoPath);
          const publicBytes = snapshot.read(`${name}.html`);
          return { pagePath: `/${name}`, repository, repoPath, mode, blobSha, sourceBytes: bytes, publicText: lines.join('\n'),
            publicBytes, pageDigest: wire.sha256Hex(publicBytes), hiddenRanges: [], blocks };
        }),
      }),
    };
  };

  const provider = await createSiteEditPasskeyProvider({
    pin, directory: authDir, sessionSecret: random(), requestSigningKey: authKey.cryptoKey, getRingView: () => ringView, now,
  });
  cleanup.push(() => provider.close());

  const initialSource = { read: async (filePath) => git(repoDir, 'cat-file', 'blob', `${firstCommit}:${filePath}`) };
  const confirmed = await deploySnapshot({ commit: firstCommit, snapshot: freezeSnapshot(await renderPublicSnapshot({ source: initialSource })) });
  vertical = await createSiteEditVertical({
    pin,
    target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
    repoDir,
    remoteDir,
    ring: { view: () => ringView },
    confirmedDeployment: { commit: firstCommit, ...confirmed },
    deploySnapshot,
    fetchLive,
    renderPublicSnapshot,
    buildIndex,
    now,
    dispatcher: (ports) => createSiteEditDispatcher({
      ...ports,
      siteAuthPublicKey: provider.siteAuthPublicKey,
      consumeNonce: async ({ request, signature, action, body }) => (await provider.consumeNonce({ request, signature, action, body })).ok,
    }),
  });

  const siteEditOwner = ownerController.siteEditFor(pin);
  const identity = await ownerController.ring.identity();
  // Certify editor passkey via paired plugin on a real tap.
  const preSessionId = random();
  const begun = await provider.beginCertification({ preSessionId, keyId: identity.keyId });
  const editorAuth = await passkeyFor(pin, begun.publicKey.user.id);
  const proved = await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, registration: editorAuth.register(begun.publicKey) });
  await provider.finishCertification({ preSessionId, rendezvous: begun.rendezvous, authentication: editorAuth.get(proved.publicKey) });
  const pending = await provider.inspectPendingCertification({ rendezvous: begun.rendezvous });
  const certSigned = await siteEditOwner.certifyEditor({ ...pending, rendezvous: begun.rendezvous }, tap());
  expect((await provider.deliverCertification({ rendezvous: begun.rendezvous, preSessionId, body: certSigned.body, signature: certSigned.signature })).ok).toBe(true);

  // Editor opens and submits an edit via site-edit ingress.
  const handle = createSiteEditIngress({
    registry: [pin],
    providersBySite: new Map([[pin.site, provider]]),
    dispatchersBySite: new Map([[pin.site, vertical.dispatcher]]),
    now,
  });
  const shellRes = await http(handle, pin, '/edit?site=cyberchief&pagePath=%2Fsome-post', { method: 'GET' });
  const preCookie = shellRes.headers['Set-Cookie'][0].split(';')[0];
  const shellCsrf = Object.fromEntries([...shellRes.text.matchAll(/name="csrf:([^"]+)" content="([^"]+)"/gu)].map(([, k, v]) => [k, v]));
  const startRes = await http(handle, pin, '/auth/login/start', { cookie: preCookie, csrf: shellCsrf['/auth/login/start'] });
  const finishRes = await http(handle, pin, '/auth/login/finish', {
    cookie: preCookie, csrf: shellCsrf['/auth/login/finish'], body: { authentication: editorAuth.get(startRes.json.publicKey) },
  });
  const sessionCookie = finishRes.headers['Set-Cookie'][1].split(';')[0];
  const sessionCsrf = finishRes.json.csrf;
  const opened = await http(handle, pin, '/edit/open', { cookie: sessionCookie, csrf: sessionCsrf['/edit/open'], body: { pagePath: '/some-post' } });
  const block = opened.json.blocks[0];
  const startByte = Buffer.byteLength(block.text.slice(0, block.text.indexOf('Friday')));
  const submitted = await http(handle, pin, '/edit/submit', {
    cookie: sessionCookie, csrf: sessionCsrf['/edit/submit'],
    body: { handle: opened.json.handle, requestId: random(), operations: [{ blockId: block.blockId, startByte, endByte: startByte + 6, expectedText: 'Friday', replacementText: 'Saturday' }] },
  });
  expect(submitted.status).toBe(200);

  // Propose-only device over the real Iroh carrier is refused on site-edit owner commands.
  await expectRejected(proposeClient.request(proposeRecord, 'listSiteEditInbox', { site: 'cyberchief' }));
  const pendingQueueId = vertical.listInbox()[0];
  await expectRejected(proposeClient.request(proposeRecord, 'readSiteEditChallenge', { queueId: pendingQueueId, act: 'decision' }));

  // Owner plugin talks over real Iroh CMD_ALPN to inspect, Approve, Apply, and Publish on three separate real taps.
  const inbox = await siteEditOwner.listInbox();
  expect(inbox).toHaveLength(1);
  const review = await siteEditOwner.inspect(inbox[0]);
  const decision = await siteEditOwner.decide(review, 'approve', tap());
  expect(decision.status).toBe('approved');
  const applied = await siteEditOwner.apply(decision, tap());
  expect(applied.status).toBe('awaiting-publish-approval');
  const pubTicket = await siteEditOwner.preparePublish(inbox[0]);
  const published = await siteEditOwner.publish(pubTicket, tap());
  expect(published).toMatchObject({ ok: true, status: 'published', editingOpen: true });
  expect(Buffer.from(host.serve('/some-post').body).toString('utf8')).toContain('<p>☕ On Saturday. 😀</p>');
}, 30_000);
