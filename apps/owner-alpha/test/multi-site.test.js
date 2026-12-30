import { afterEach, expect, test } from 'bun:test';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { openDeviceStore } from '../src/core/device-store.js';
import { createPairingManager, OWNER_INVITATION_TTL_MS, PAIRING_CODE_TTL_MS } from '../src/core/pairing.js';
import { createSignedRequestVerifier, signedInputDigest, signedRequestBytes } from '../src/core/signed-request.js';
import { irohAudience } from '../src/iroh-carrier.js';
import { renderLeaseState, withRenderLease } from '../src/render-lease.js';
import { removeTree } from '../src/safe-remove.js';
import { createOwnerAlphaHandler, ownerCookieName, ownerHttpTools } from '../src/server.js';
import { forwardToSite, siteSetupLayout, startProductionSite, startSiteHost } from '../src/sites/host.js';
import { sitesPage } from '../src/sites/admin-page.js';
import { createAdminConsole } from '../src/sites/admin-console.js';
import { openSiteRegistry, siteLayout, slugFromLabel, validateRegistry } from '../src/sites/registry.js';
import { storeContextFromConfig } from '../src/store.js';
import { openSetupState, ownerConfigFromSetup } from '../src/first-run.js';
import { expectRejected, expectRejectedToThrow } from './async-assert.js';

const example = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
const roots = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTree(root); });
async function scratch(name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `cb-multi-${name}-`));
  roots.push(root);
  return root;
}
function fakeRoots(base) {
  return {
    appRoot: path.join(base, 'opt/cyberbaser'), nodeHome: path.join(base, 'var/lib/cyberbaser'),
    nodeConfig: path.join(base, 'var/lib/cyberbaser/config'), notes: path.join(base, 'shared/notes'),
    mirrorParent: path.join(base, 'shared/mirror'), nodeRun: path.join(base, 'run/cyberbaser'),
    publisherHome: path.join(base, 'publisher'), publisherRun: path.join(base, 'run/publisher'),
    publisherCheckpoint: path.join(base, 'publisher-checkpoint'), publisherConfig: path.join(base, 'publisher-config'),
  };
}

test('migration writes site 1 once, in place, and keeps it unchanged when sites are added', async () => {
  const root = await scratch('migrate');
  const file = path.join(root, 'sites.json');
  const registry = openSiteRegistry({ file, clock: () => 1 });
  const first = await registry.migrateLegacy({ port: 4517, repository: 'https://github.com/cybersader/test-site.git' });
  // Site 1's repository is recorded from its config, so no added site can claim it.
  expect(first.sites).toEqual([{ slug: 'site-1', label: 'First site', layout: 'legacy', state: 'ready',
    ports: { owner: 4517, reader: 4518 }, publisher: null, owners: [], runner: 'node-render', repository: 'cybersader/test-site', createdAt: 1 }]);
  expect(first.nextPort).toBe(4521);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  // The first site's layout is exactly the single-site paths.
  const legacy = siteLayout(first.sites[0]);
  expect(legacy).toMatchObject({ config: '/var/lib/cyberbaser/config/owner-alpha.json', iroh: '/var/lib/cyberbaser/iroh',
    checkout: '/var/lib/cyberbaser-shared/notes/notes', mirror: '/var/lib/cyberbaser-shared/mirror/notes.git',
    workspace: '/opt/cyberbaser/.workspace/owner-alpha', publisherSocket: '/run/cyberbaser-publisher/publisher.sock',
    publisherForge: '/var/lib/cyberbaser-publisher/forge', publisherRingCheckpoint: '/var/lib/cyberbaser-publisher-checkpoint',
    reviewSocket: '/run/cyberbaser/review.sock', cookieName: null });
  const added = await registry.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: 'Dad' });
  // Ports come in blocks of four: site 1's suggestion form (4519) is never handed out.
  expect(added).toMatchObject({ slug: 'cyberchief', layout: 'cell', ports: { owner: 4521, reader: 4522 } });
  const second = await registry.addSite({ label: 'Second', repository: 'someone/second' });
  expect(second.ports).toEqual({ owner: 4525, reader: 4526 });
  // Re-running migration (every restart) returns the registry untouched.
  const again = await registry.migrateLegacy({ port: 4517, repository: 'https://github.com/CyberSader/Test-Site' });
  expect(again.sites[0]).toEqual(first.sites[0]);
  expect(again.sites.map((s) => s.slug)).toEqual(['site-1', 'cyberchief', 'second']);
  await expectRejected(registry.migrateLegacy({ port: 4517, repository: 'https://github.com/cybersader/elsewhere.git' }), { code: 'legacy-repository-changed' });
  await expectRejected(registry.migrateLegacy({ port: 4600 }), { code: 'legacy-port-changed' });
  await expectRejected(registry.addSite({ label: 'Cyberchief', repository: 'x/y' }), { code: 'site-exists' });
  await expectRejected(registry.addSite({ label: 'Other', repository: 'cybersader/cyberchief' }), { code: 'repository-in-use' });
  // Case-normalised: neither site 1's repository nor an added site's, in any letter case.
  await expectRejected(registry.addSite({ label: 'Other', repository: 'CyberSader/CyberChief' }), { code: 'repository-in-use' });
  await expectRejected(registry.addSite({ label: 'Other', repository: 'CYBERSADER/test-site' }), { code: 'repository-in-use' });
  await expectRejected(registry.addSite({ label: 'Other' }), { code: 'invalid-repository' });
  const current = await registry.read();
  expect(() => validateRegistry({ ...current, sites: [current.sites[0], { ...current.sites[1], repository: 'cybersader/TEST-SITE' }, current.sites[2]] })).toThrow();
  // Overlapping port blocks are refused too.
  expect(() => validateRegistry({ ...current, sites: [current.sites[0], { ...current.sites[1], ports: { owner: 4519, reader: 4520 } }, current.sites[2]] })).toThrow();
  await expectRejected(registry.setState('site-1', 'removed'), { code: 'legacy-site-kept' });
  expect(slugFromLabel('Café Notes')).toBe('cafe-notes');
  expect(() => validateRegistry({ v: 1, nextPort: 4525, sites: [first.sites[0], { ...added, ports: { owner: 4517, reader: 4518 } }] })).toThrow();
});

test('an older registry gets site 1 repository on its next start, unless an added site already holds it', async () => {
  const root = await scratch('migrate-old');
  const file = path.join(root, 'sites.json');
  const registry = openSiteRegistry({ file, clock: () => 1 });
  await registry.migrateLegacy({ port: 4517 });
  expect((await registry.read()).sites[0].repository).toBeNull();
  await registry.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief' });
  const updated = await registry.migrateLegacy({ port: 4517, repository: 'https://github.com/cybersader/test-site.git' });
  expect(updated.sites[0].repository).toBe('cybersader/test-site');
  const other = openSiteRegistry({ file: path.join(root, 'b.json'), clock: () => 1 });
  await other.migrateLegacy({ port: 4517 });
  await other.addSite({ label: 'Taken', repository: 'cybersader/test-site' });
  await expectRejected(other.migrateLegacy({ port: 4517, repository: 'https://github.com/cybersader/test-site.git' }), { code: 'invalid-site-registry' });
});

test('two sites never share a job store, cookie, Iroh identity, device registry or files', () => {
  const site = (slug, port) => ({ slug, label: slug, layout: 'cell', state: 'ready', ports: { owner: port, reader: port + 1 },
    publisher: null, owners: [], runner: 'node-render', repository: null, createdAt: 0 });
  const a = siteLayout(site('alpha', 4519));
  const b = siteLayout(site('beta', 4521));
  const legacy = siteLayout({ ...site('site-1', 4517), layout: 'legacy' });
  const keys = ['nodeHome', 'iroh', 'config', 'checkout', 'mirror', 'workspace', 'reviewSocket', 'publisherSocket',
    'publisherHome', 'publisherForge', 'publisherOwners', 'publisherRingCheckpoint', 'publisherConfig', 'cookieName'];
  const inside = (x, y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
  for (const key of keys) {
    expect(a[key]).not.toBe(b[key]);
    if (key !== 'nodeHome' && key !== 'publisherHome' && legacy[key] !== null) {
      expect(inside(a[key], legacy[key])).toBe(false);
      expect(inside(b[key], legacy[key])).toBe(false);
    }
    if (a[key] !== null) expect(inside(a[key], b[key])).toBe(false);
  }
  // Each site's state tree is its own; no cell path lies in another cell's tree.
  for (const dir of [a.iroh, a.config, a.workspace, a.checkout]) expect(inside(dir, b.nodeHome) || inside(dir, b.workspace)).toBe(false);
  // Their configs give two distinct job stores and cookie names.
  const configFor = (layout, port) => validateOwnerAlphaConfig({ ...example, listen: { host: '127.0.0.1', port },
    workspace: { root: layout.workspaceRoot, store: `${layout.workspaceRoot}/store`, site: `${layout.workspaceRoot}/site`, cache: `${layout.workspaceRoot}/cache` } });
  const configA = configFor(a, 4519);
  const configB = configFor(b, 4521);
  const storeA = storeContextFromConfig(configA, '/opt/cyberbaser').storeRoot;
  const storeB = storeContextFromConfig(configB, '/opt/cyberbaser').storeRoot;
  expect(storeA).toBe('/opt/cyberbaser/.workspace/sites/alpha/owner-alpha/store');
  expect(storeB).not.toBe(storeA);
  expect(storeContextFromConfig(validateOwnerAlphaConfig(example), '/opt/cyberbaser').storeRoot).toBe('/opt/cyberbaser/.workspace/owner-alpha/store');
  expect([ownerCookieName(configA), ownerCookieName(configB), ownerCookieName(validateOwnerAlphaConfig(example))])
    .toEqual(['cb_owner_alpha', 'cb_owner_beta', 'owner_alpha_session']);
  expect(() => validateOwnerAlphaConfig({ ...example, workspace: { ...example.workspace, root: '.workspace/sites/../owner-alpha' } })).toThrow();
});

test('a site setup writes its own workspace root and cookie into the config', () => {
  const site = { slug: 'cyberchief', label: 'Cyberchief', layout: 'cell', state: 'setting-up', ports: { owner: 4519, reader: 4520 },
    publisher: null, owners: [], runner: 'node-render', repository: 'cybersader/cyberchief', createdAt: 0 };
  const layout = siteSetupLayout(site);
  expect(layout).toMatchObject({ listen: { host: '127.0.0.1', port: 4519 }, workspaceRoot: '.workspace/sites/cyberchief/owner-alpha',
    setupCookieName: 'cb_setup_cyberchief', ownerRing: true, publication: 'private-site' });
  const { config } = ownerConfigFromSetup({ repository: 'cybersader/cyberchief', forgeApp: { clientId: 'Iv1.synthetic' },
    notes: { branch: 'main', detected: null }, website: { source: 'private' } }, { ...layout, publisherSocket: siteLayout(site).publisherSocket });
  expect(config.workspace.root).toBe('.workspace/sites/cyberchief/owner-alpha');
  expect(config.iroh.stateDirectory).toBe('/var/lib/cyberbaser/sites/cyberchief/iroh');
  expect(config.publisher).toEqual({ socketPath: '/run/cyberbaser-publisher/sites/cyberchief/publisher.sock',
    mirror: '/var/lib/cyberbaser-shared/mirror/sites/cyberchief/notes.git' });
  expect(ownerCookieName(config)).toBe('cb_owner_cyberchief');
});

test('a sign-in to one site is never presented to another site', async () => {
  const configA = validateOwnerAlphaConfig({ ...example, listen: { host: '127.0.0.1', port: 4519 },
    workspace: { root: '.workspace/sites/alpha/owner-alpha', store: '.workspace/sites/alpha/owner-alpha/store',
      site: '.workspace/sites/alpha/owner-alpha/site', cache: '.workspace/sites/alpha/owner-alpha/cache' } });
  const configB = validateOwnerAlphaConfig({ ...configA, listen: { host: '127.0.0.1', port: 4521 },
    workspace: { root: '.workspace/sites/beta/owner-alpha', store: '.workspace/sites/beta/owner-alpha/store',
      site: '.workspace/sites/beta/owner-alpha/site', cache: '.workspace/sites/beta/owner-alpha/cache' } });
  const handlers = [configA, configB].map((config) => createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null }));
  const sign = async (handler, port) => {
    const origin = `http://127.0.0.1:${port}`;
    const reply = await handler(new Request(`${origin}/owner/bootstrap`, { method: 'POST',
      headers: { Host: `127.0.0.1:${port}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: handler.bootstrapToken }) }));
    expect(reply.status).toBe(200);
    return reply.headers.get('set-cookie').split(';')[0];
  };
  const cookieA = await sign(handlers[0], 4519);
  const cookieB = await sign(handlers[1], 4521);
  expect(cookieA.startsWith('cb_owner_alpha=')).toBe(true);
  expect(cookieB.startsWith('cb_owner_beta=')).toBe(true);
  // A browser sends both (cookies ignore ports); each site sees only its own.
  const both = new Request('http://127.0.0.1:4519/', { headers: { cookie: `${cookieA}; ${cookieB}` } });
  expect(handlers[0].hasOwnerSession(both)).toBe(true);
  expect(handlers[0].hasOwnerSession(new Request('http://127.0.0.1:4519/', { headers: { cookie: cookieB } }))).toBe(false);
  expect(handlers[1].hasOwnerSession(new Request('http://127.0.0.1:4521/', { headers: { cookie: cookieA } }))).toBe(false);
  const tools = ownerHttpTools();
  expect(tools.requestCookie(both, 'cb_owner_beta')).toBe(cookieB.split('=')[1]);
});

test('a device paired to site B is refused by site A', async () => {
  const root = await scratch('devices');
  const nodeA = 'a'.repeat(64), nodeB = 'b'.repeat(64);
  const sites = {};
  for (const [name, nodeId] of [['A', nodeA], ['B', nodeB]]) {
    const iroh = path.join(root, name);
    await mkdir(iroh, { mode: 0o700 });
    await mkdir(path.join(iroh, 'devices'), { mode: 0o700 });
    const store = await openDeviceStore({ directory: path.join(iroh, 'devices'), parentDirectory: iroh, ownerId: 'owner' });
    sites[name] = { store, nodeId, verifier: createSignedRequestVerifier({ registry: store.registry, audience: irohAudience(nodeId) }) };
  }
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const { keyId } = await sites.B.store.enrol({ kind: 'owner-device', label: 'Phone', grants: ['read'], publicKey, irohNodeId: 'c'.repeat(64) });
  const envelope = (audience) => {
    const input = { jobId: 'OA-site-b' };
    const claims = { audience, keyId, command: 'readJob', inputDigest: signedInputDigest(input), nonce: randomBytes(16).toString('base64'), issuedAt: Date.now() };
    return { ...claims, input, signature: sign(null, signedRequestBytes(claims), pair.privateKey).toString('base64') };
  };
  const accepts = () => true;
  expect(sites.B.verifier.verify(envelope(irohAudience(nodeB)), accepts).key.keyId).toBe(keyId);
  // Site A has no record of the device, and B's audience names B's node only.
  expect(sites.A.store.list()).toEqual([]);
  expect(() => sites.A.verifier.verify(envelope(irohAudience(nodeA)), accepts)).toThrow();
  expect(() => sites.A.verifier.verify(envelope(irohAudience(nodeB)), accepts)).toThrow();
});

test('renders on the whole server run one at a time, in request order', async () => {
  const order = [];
  let running = 0;
  let peak = 0;
  const render = (name, ms) => withRenderLease(async () => {
    running += 1; peak = Math.max(peak, running); order.push(`start ${name}`);
    await Bun.sleep(ms);
    order.push(`end ${name}`); running -= 1;
    return name;
  });
  const waits = [];
  const results = await Promise.all([render('site-a', 30), withRenderLease(async () => 'site-b', { onWait: () => waits.push('b') }), render('site-c', 5)]);
  expect(results).toEqual(['site-a', 'site-b', 'site-c']);
  expect(peak).toBe(1);
  expect(order).toEqual(['start site-a', 'end site-a', 'start site-c', 'end site-c']);
  expect(waits).toEqual(['b']);
  // A failed render releases the lease.
  await expectRejectedToThrow(withRenderLease(async () => { throw new Error('boom'); }), 'boom');
  expect(await withRenderLease(async () => 'after')).toBe('after');
  expect(renderLeaseState()).toEqual({ active: 0, waiting: 0 });
});

test('owner invitations are single use and last 30 minutes; ordinary codes keep 5', async () => {
  let now = 1_000_000;
  const enrolled = [];
  const pairing = createPairingManager({ ownerId: 'owner', clock: () => now, store: { enrol: async (entry) => { enrolled.push(entry); return { keyId: 'device-1' }; } } });
  pairing.attachNode({ nodeId: 'a'.repeat(64), ticket: 'ticket123' });
  const invite = pairing.start({ kind: 'owner-device', access: 'full', label: 'Site owner', confirm: 'in-hand', ttlMs: OWNER_INVITATION_TTL_MS });
  expect(invite.expiresAt - now).toBe(30 * 60_000);
  expect(pairing.start({ kind: 'owner-device', access: 'full', label: 'Phone' }).expiresAt - now).toBe(PAIRING_CODE_TTL_MS);
  expect(() => pairing.start({ kind: 'agent', access: 'propose', label: 'Agent', ttlMs: OWNER_INVITATION_TTL_MS })).toThrow();
  expect(() => pairing.start({ kind: 'owner-device', access: 'full', label: 'x', ttlMs: 7 })).toThrow();
  now += 29 * 60_000;
  expect(pairing.list().find((p) => p.enrollmentId === invite.enrollmentId).state).toBe('open');
  now += 2 * 60_000;
  pairing.start({ kind: 'owner-device', access: 'full', label: 'sweep' });
  expect(pairing.list({ includeEnrolled: true }).find((p) => p.enrollmentId === invite.enrollmentId)?.state ?? 'closed').toBe('closed');
});

async function hostFixture() {
  const base = await scratch('host');
  const roots = fakeRoots(base);
  for (const dir of [roots.appRoot, path.join(roots.appRoot, '.workspace'), roots.nodeHome, roots.nodeConfig, roots.notes]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const registry = openSiteRegistry({ file: path.join(roots.nodeConfig, 'sites.json'), clock: () => 5 });
  const started = [];
  const servers = [];
  const startSite = async ({ site, layout, setupLayout }) => {
    const handle = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => Response.json({ site: site.slug, host: request.headers.get('host'),
      cookie: request.headers.get('cookie'), method: request.method, body: request.method === 'POST' ? 'posted' : null }) });
    servers.push(handle);
    started.push({ slug: site.slug, layout, setupLayout });
    let issued = 0;
    return { mode: 'setup', origin: `http://127.0.0.1:${handle.port}`, readerOrigin: null,
      setupLink: () => `http://127.0.0.1:${handle.port}/setup/start?token=synthetic`,
      issueOwnerInvitation: async () => { issued += 1; live.add(`${site.slug}-${issued}`); return { code: `code-${site.slug}-${issued}`, expiresAt: 99, enrollmentId: `${site.slug}-${issued}` }; },
      cancelOwnerInvitation: (id) => { live.delete(id); cancelled.push(id); },
      ownerRingState: async () => ringStates.get(site.slug) ?? 'uninitialized',
      stop: async () => handle.stop(true) };
  };
  const live = new Set();
  const cancelled = [];
  const ringStates = new Map();
  return { base, roots, registry, started, servers, startSite, live, cancelled, ringStates };
}

test('the host starts each added site beside site 1 and routes by its own address', async () => {
  const fixture = await hostFixture();
  const { roots, registry, started, servers, startSite } = fixture;
  const legacyConfig = path.join(roots.nodeConfig, 'owner-alpha.json');
  await writeFile(legacyConfig, '{}\n', { mode: 0o600 });
  const before = await readFile(legacyConfig, 'utf8');
  const host = await startSiteHost({ firstPort: 4517, registry, startSite, roots });
  try {
    expect(started).toEqual([]);
    const site = await host.addSite({ label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: 'Dad' });
    await host.addSite({ label: 'Other Notes', repository: 'someone/notes' });
    expect(started.map((s) => s.slug)).toEqual(['cyberchief', 'other-notes']);
    // Each added site got its own private directories; site 1's files were not touched.
    for (const entry of started) {
      for (const dir of entry.layout.nodeState) expect((await stat(dir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(entry.layout.workspace, 'store', 'jobs'))).isDirectory()).toBe(true);
    }
    expect(await readFile(legacyConfig, 'utf8')).toBe(before);
    expect((await registry.read()).sites[0]).toMatchObject({ slug: 'site-1', layout: 'legacy', ports: { owner: 4517, reader: 4518 } });
    const list = await host.list();
    expect(list.map((s) => [s.slug, s.mode, s.state])).toEqual([['site-1', 'normal', 'ready'], ['cyberchief', 'setup', 'setting-up'], ['other-notes', 'setup', 'setting-up']]);
    // Invitations come from that site's own worker only.
    const invite = await host.inviteOwner(site.slug);
    expect(invite).toEqual({ slug: 'cyberchief', label: 'Cyberchief', code: 'code-cyberchief-1', expiresAt: 99 });
    // One live invitation per site: a second click closes the first.
    await host.inviteOwner(site.slug);
    expect([...fixture.live]).toEqual(['cyberchief-2']);
    expect(fixture.cancelled).toEqual(['cyberchief-1']);
    expect(host.revokeInvitation('cyberchief')).toBe(true);
    expect(fixture.live.size).toBe(0);
    // Once the site's gatekeeper trusts an owner, no pairing code is made at all.
    fixture.ringStates.set('cyberchief', 'pinned');
    await expectRejected(host.inviteOwner('cyberchief'), { code: 'site-has-owner' });
    expect(fixture.live.size).toBe(0);
    fixture.ringStates.delete('cyberchief');
    expect((await registry.site('cyberchief')).state).toBe('waiting-for-owner');
    await expectRejected(host.inviteOwner('site-1'), { code: 'site-not-running' });
    // A request naming an added site's own address reaches that site unchanged.
    const target = host.siteForHost(new URL(servers[0].url).host);
    expect(target).not.toBeNull();
    expect(host.siteForHost('127.0.0.1:4517')).toBeNull();
    const forwarded = await (await forwardToSite(target, new Request(`${servers[0].url.origin}/owner/x`, { method: 'POST',
      headers: { cookie: 'cb_owner_cyberchief=abc', Origin: servers[0].url.origin }, body: 'x' }))).json();
    expect(forwarded).toEqual({ site: 'cyberchief', host: new URL(servers[0].url).host, cookie: 'cb_owner_cyberchief=abc', method: 'POST', body: 'posted' });
    // Pausing stops only that site.
    await host.setPaused('other-notes', true);
    expect((await host.list()).find((s) => s.slug === 'other-notes')).toMatchObject({ state: 'paused', mode: 'stopped' });
  } finally { await host.stop(); }
});

test('a completed repository connection changes both site lists before any invitation', async () => {
  const { roots, registry } = await hostFixture();
  let connected;
  const handle = { mode: 'setup', ownerRingState: async () => 'uninitialized', stop: async () => {} };
  const host = await startSiteHost({ firstPort: 4517, registry, roots, startSite: async ({ onConfigured }) => {
    connected = onConfigured;
    return handle;
  } });
  try {
    const site = await host.addSite({ label: 'Notes', repository: 'a/notes', owner: 'Pat' });
    expect((await registry.site(site.slug)).state).toBe('setting-up');
    handle.mode = 'normal';
    await connected();
    expect(await registry.site(site.slug)).toEqual({ ...site, state: 'waiting-for-owner' });
    const page = sitesPage({ sites: await host.list(), csrfToken: 'fixture' });
    expect(page).toContain('Waiting for the owner');
    expect(page).not.toContain('Connect the repository');
    const admin = createAdminConsole({ siteAdmin: () => host, readRing: async () => null });
    expect((await admin.list()).sites[1]).toMatchObject({ state: 'waiting-for-owner', mode: 'normal' });
    await host.setPaused(site.slug, true);
    await connected();
    expect((await registry.site(site.slug)).state).toBe('paused');
    expect((await host.setPaused(site.slug, false)).state).toBe('waiting-for-owner');
    await expectRejected(host.setPaused('site-1', true), { code: 'legacy-site-kept' });
  } finally { await host.stop(); }
});

test('startup and reload repair only stale normal sites, preserving the rest of the registry', async () => {
  const { roots, registry } = await hostFixture();
  await registry.migrateLegacy({ port: 4517, repository: 'a/first' });
  for (const label of ['Connected', 'Pinned', 'Setup', 'Paused', 'Ready', 'Removed']) {
    await registry.addSite({ label, repository: `a/${label}`, owner: 'Pat' });
  }
  for (const state of ['paused', 'ready', 'removed']) await registry.setState(state, state);
  const before = await registry.read();
  const host = await startSiteHost({ firstPort: 4517, registry, roots, startSite: async ({ site }) => ({
    mode: site.slug === 'setup' ? 'setup' : 'normal', stop: async () => {},
    ownerRingState: async () => site.slug === 'pinned' ? 'pinned' : 'uninitialized',
  }) });
  try {
    const expected = structuredClone(before);
    expected.sites[1].state = 'waiting-for-owner';
    expected.sites[2].state = 'ready';
    expect(await registry.read()).toEqual(expected);
    await registry.setState('connected', 'setting-up');
    await host.reconcile();
    expect(await registry.read()).toEqual(expected);
    await Promise.all([registry.setState('setup', 'paused'), registry.setState('setup', 'waiting-for-owner', { from: 'setting-up' })]);
    expect((await registry.site('setup')).state).toBe('paused');
  } finally { await host.stop(); }
});

test('the Sites page lets the signed-in administrator add a site, with CSRF and Origin checks', async () => {
  const { roots, registry, startSite } = await hostFixture();
  await writeFile(path.join(roots.nodeConfig, 'owner-alpha.json'), '{}\n', { mode: 0o600 });
  const host = await startSiteHost({ firstPort: 4517, registry, startSite, roots });
  try {
    const config = validateOwnerAlphaConfig(example);
    const origin = `http://${config.listen.host}:${config.listen.port}`;
    const headers = { Host: new URL(origin).host, Origin: origin };
    const plain = createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null });
    const owner = createOwnerAlphaHandler({ config, saveEdit: async () => {}, lookupJob: async () => null, siteAdmin: { current: host } });
    const signIn = async (handler) => {
      const boot = await handler(new Request(`${origin}/owner/bootstrap`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: handler.bootstrapToken }) }));
      return boot.headers.get('set-cookie').split(';')[0];
    };
    const cookie = await signIn(owner);
    // Not signed in: refused. Another site's handler has no Sites page.
    expect((await owner(new Request(`${origin}/owner/sites`, { headers }))).status).toBe(403);
    expect((await plain(new Request(`${origin}/owner/sites`, { headers: { ...headers, cookie: await signIn(plain) } }))).status).toBe(404);
    const page = await owner(new Request(`${origin}/owner/sites`, { headers: { ...headers, cookie } }));
    expect(page.status).toBe(200);
    // Real browsers send `Origin: null` on HTML form posts under no-referrer.
    expect(page.headers.get('referrer-policy')).toBe('same-origin');
    // form-action never widens beyond self plus sites still in setup.
    expect(page.headers.get('content-security-policy')).toMatch(/form-action 'self'( http:\/\/127\.0\.0\.1:\d+)*;/u);
    const text = await page.text();
    expect(text).toContain('Add a site');
    expect(text).not.toMatch(/[·•∙]/u);
    const csrf = /data-csrf="([^"]+)"/u.exec(text)[1];
    const post = (pathname, form, extra = {}) => owner(new Request(`${origin}${pathname}`, { method: 'POST',
      headers: { ...headers, cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...extra }, body: new URLSearchParams(form).toString() }));
    expect((await post('/owner/sites/add', { csrf: 'x'.repeat(43), label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: '' })).status).toBe(403);
    expect((await post('/owner/sites/add', { csrf, label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: '' }, { Origin: 'http://127.0.0.1:4519' })).status).toBe(403);
    const added = await post('/owner/sites/add', { csrf, label: 'Cyberchief', repository: 'cybersader/cyberchief', owner: 'Dad' });
    expect(added.status).toBe(303);
    expect(added.headers.get('location')).toBe('/owner/sites?notice=added');
    expect((await registry.site('cyberchief')).owners).toEqual([{ name: 'Dad', ringId: null }]);
    const dup = await post('/owner/sites/add', { csrf, label: 'Cyberchief', repository: 'a/b', owner: '' });
    expect(dup.headers.get('location')).toBe('/owner/sites?notice=site-exists');
    const setup = await post('/owner/sites/setup', { csrf, slug: 'cyberchief' });
    expect(setup.status).toBe(303);
    expect(new URL(setup.headers.get('location')).pathname).toBe('/setup/start');
    const listed = await (await owner(new Request(`${origin}/owner/sites`, { headers: { ...headers, cookie } }))).text();
    expect(listed).toContain('Cyberchief');
    expect(listed).toContain('Connect repository');
    expect(listed).toContain('data-site="cyberchief"');
  } finally { await host.stop(); }
});

test('the private management stream serves added sites by their own address and issues their invitations', async () => {
  const { connectManagementSocket, provisionSetupIdentity, startSetupManagement, token } = await import('../src/setup-management.js');
  const root = await scratch('management');
  const directory = path.join(root, 'management');
  await provisionSetupIdentity(directory);
  const identity = JSON.parse(await readFile(path.join(directory, 'identity.json'), 'utf8'));
  const port = 4517;
  const cell = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => new Response(`cell ${new URL(request.url).pathname} ${request.headers.get('host')}`) });
  const cellHost = `127.0.0.1:${cell.port}`;
  const site = { origin: `http://${cellHost}`, readerOrigin: null };
  const invited = [];
  const management = await startSetupManagement({ directory, port, setupFetch: () => new Response('setup'), links: {}, complete: () => true,
    normalFetch: () => new Response('first site'), issueSignin: () => ({}), issuePairing: () => ({}),
    siteFor: (host) => (host === cellHost ? site : null), forward: forwardToSite,
    issueInvitation: async (slug) => { invited.push(slug); if (slug !== 'cyberchief') throw new Error('no'); return { code: 'cb1.x', expiresAt: 5, label: 'Cyberchief' }; } });
  const admin = async (body) => {
    const socket = await connectManagementSocket(directory, 'admin');
    try {
      return await new Promise((resolve, reject) => {
        let reply = '';
        socket.on('data', (bytes) => { reply += bytes.toString('utf8'); });
        socket.once('error', reject);
        socket.once('end', () => { try { resolve(JSON.parse(reply)); } catch (error) { reject(error); } });
        socket.write(`${JSON.stringify(body)}\n`);
      });
    } finally { socket.destroy(); }
  };
  try {
    const call = (host, route) => fetch(`http://${host}${route}`, { unix: path.join(directory, 'service.sock'), headers: { Host: host } });
    const nonce = token();
    const proof = await (await call(`127.0.0.1:${port}`, `/setup/identity-v1?${nonce}`)).json();
    // Before the first site is ready, added sites are not reachable.
    expect((await call(cellHost, '/owner/x')).status).toBe(421);
    management.markNormal();
    expect(await (await call(`127.0.0.1:${port}`, '/owner/devices')).text()).toBe('first site');
    expect(await (await call(cellHost, '/owner/x')).text()).toBe(`cell /owner/x ${cellHost}`);
    expect((await call('127.0.0.1:4999', '/owner/x')).status).toBe(421);
    const frame = (extra = {}) => ({ v: 1, action: 'issue-invitation', id: identity.id, port, generation: proof.generation, requestId: token(), site: 'cyberchief', ...extra });
    expect(await admin(frame())).toMatchObject({ ok: true, code: 'cb1.x', expiresAt: 5, label: 'Cyberchief' });
    expect(await admin(frame({ site: 'Cyber Chief' }))).toEqual({ ok: false });
    expect(await admin(frame({ site: 'other' }))).toEqual({ ok: false });
    expect(await admin(frame({ generation: token() }))).toEqual({ ok: false });
    const { site: _drop, ...noSite } = frame();
    expect(await admin(noSite)).toEqual({ ok: false });
    expect(invited).toEqual(['cyberchief', 'other']);
  } finally { await management.close(); cell.stop(true); }
});

test('a failed production handover answers only the finishing browser through the private stream', async () => {
  const { provisionSetupIdentity, startSetupManagement } = await import('../src/setup-management.js');
  const { base, roots, registry } = await hostFixture();
  const directory = path.join(base, 'management');
  await provisionSetupIdentity(directory);
  const spare = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const firstPort = spare.port - 4;
  await spare.stop(true);
  const failed = Promise.withResolvers();
  const host = await startSiteHost({ firstPort, registry, roots, startSite: async (args) => {
    // A final step without a repository forces config creation to fail before
    // any forge connection, Iroh binding or renderer can run.
    const state = await openSetupState(args.layout.setup);
    await state.update((value) => ({ ...value, step: 'agent' }));
    return startProductionSite({ ...args, onFailed(error, probe) { args.onFailed(error, probe); failed.resolve(); } });
  } });
  const management = await startSetupManagement({ directory, port: firstPort, setupFetch: () => new Response(),
    links: {}, complete: () => true, normalFetch: () => new Response(), siteFor: host.siteForHost, forward: forwardToSite });
  try {
    management.markNormal();
    await host.addSite({ label: 'Notes', repository: 'a/notes' });
    const link = new URL(host.setupLink('notes'));
    const call = (route, options = {}) => fetch(`${link.origin}${route}`, { unix: path.join(directory, 'service.sock'),
      redirect: 'manual', ...options, headers: { Host: link.host, Origin: link.origin, ...options.headers } });
    const start = await call('/setup/start', { method: 'POST', body: link.searchParams });
    const cookie = start.headers.get('set-cookie').split(';')[0];
    const agent = await (await call('/setup', { headers: { cookie } })).text();
    const csrf = /data-csrf="([^"]+)"/u.exec(agent)[1];
    const done = await call('/setup/step', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ csrf, step: 'agent', action: 'skip', value: null }) });
    expect(await done.json()).toEqual({ ok: true, step: 'done' });
    expect(await (await call('/setup', { headers: { cookie } })).text()).toContain('setup-starting');
    await failed.promise;
    const result = await call('/', { method: 'HEAD', headers: { cookie } });
    expect(result.status).toBe(503);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.headers.get('x-cyberbaser-startup-failure')).toBe('setup-incomplete');
    expect(host.siteForHost(`127.0.0.1:${firstPort + 5}`)).toBeNull();
    for (const [route, method, value] of [['/', 'HEAD', ''], ['/', 'HEAD', `cb_setup_notes=${'x'.repeat(43)}`],
      ['/', 'GET', cookie], ['/setup', 'HEAD', cookie], ['/owner/devices', 'POST', cookie], ['/?query', 'HEAD', cookie]]) {
      const refused = await call(route, { method, headers: { cookie: value } });
      expect(refused.status).toBe(421);
      expect(refused.headers.has('x-cyberbaser-startup-failure')).toBe(false);
    }
    await host.setPaused('notes', true);
    expect(host.siteForHost(link.host)).toBeNull();
    expect((await host.list())[1]).toMatchObject({ state: 'paused', mode: 'stopped' });
  } finally { await management.close(); await host.stop(); }
});

test('startup diagnostics classify renderer failures without returning error text or unknown codes', async () => {
  const { roots, registry } = await hostFixture();
  const privatePath = ['', 'home', 'private'].join('/');
  const logs = [];
  let fail;
  const host = await startSiteHost({ firstPort: 4517, registry, roots, log: (line) => logs.push(line),
    startSite: async ({ site, onFailed }) => {
      if (site.slug === 'bad') throw Object.assign(new Error(privatePath), { code: 'secret-token' });
      fail = onFailed;
      return { mode: 'setup', stop: async () => {} };
    } });
  try {
    await host.addSite({ label: 'Bad', repository: 'a/bad' });
    await host.addSite({ label: 'Notes', repository: 'a/notes' });
    fail(Object.assign(new Error(`Bearer secret-token ${privatePath}`), { code: 'quartz-build-failed',
      details: { stderr: 'EACCES: permission denied, open /var/lib/private/site.yml\nGH_TOKEN=ghp_secret', stdout: 'x'.repeat(8192) } }));
    const sites = await host.list();
    expect(sites[1].problem).toBe('unexpected-error');
    const status = { mode: 'failed', state: 'setting-up', problem: 'quartz-build-failed', reason: 'The renderer was denied access to a file or directory.' };
    expect(sites[2]).toMatchObject(status);
    const admin = createAdminConsole({ siteAdmin: () => host, readRing: async () => null });
    const wire = await admin.list();
    expect(wire.sites[2]).toMatchObject(status);
    const html = sitesPage({ sites, csrfToken: 'fixture' });
    expect(html).toContain(`${status.reason} (${status.problem})`);
    expect(logs.at(-1)).toContain(`${status.problem}: ${status.reason}`);
    expect(JSON.stringify({ sites, logs, html, wire })).not.toMatch(/secret|Bearer|GH_TOKEN|\/home|\/var|xxxxxxx/u);
    await host.reconcile();
    expect((await host.list())[2].problem).toBeUndefined();
  } finally { await host.stop(); }
});

test('a broken added site never stops site 1 or the other sites, and shows as failed', async () => {
  const fixture = await hostFixture();
  const { roots, registry } = fixture;
  await writeFile(path.join(roots.nodeConfig, 'owner-alpha.json'), '{}\n', { mode: 0o600 });
  const logs = [];
  const startSite = async (args) => {
    if (args.site.slug === 'crashes') throw Object.assign(new Error('secret detail /path'), { code: 'renderer-build-failed',
      details: { stderr: 'site settings: unknown key secret detail /path' } });
    return fixture.startSite(args);
  };
  const host = await startSiteHost({ firstPort: 4517, registry, startSite, roots, log: (line) => logs.push(line) });
  try {
    // A file where a site's state directory must be: preparing it fails.
    await mkdir(path.join(roots.nodeHome, 'sites'), { mode: 0o700 });
    await writeFile(path.join(roots.nodeHome, 'sites', 'blocked'), 'x');
    await host.addSite({ label: 'Blocked', repository: 'a/blocked' });
    await host.addSite({ label: 'Crashes', repository: 'a/crashes' });
    await host.addSite({ label: 'Works', repository: 'a/works' });
    const list = await host.list();
    expect(list.map((s) => [s.slug, s.mode])).toEqual([['site-1', 'normal'], ['blocked', 'failed'], ['crashes', 'failed'], ['works', 'setup']]);
    expect(list.find((s) => s.slug === 'crashes')).toMatchObject({ problem: 'renderer-build-failed',
      reason: 'The renderer found an unsupported setting in site.yml.' });
    expect(JSON.stringify({ list, logs })).not.toMatch(/secret detail|\/path/u);
    // An unreadable registry later never throws out of the host.
    await writeFile(path.join(roots.nodeConfig, 'sites.json'), 'not json', { mode: 0o600 });
    await host.reconcile();
    expect(logs.some((line) => line.startsWith('site list unreadable'))).toBe(true);
  } finally { await host.stop(); }
  // A registry that cannot be migrated fails the host only; the caller keeps site 1 (server.js).
  await writeFile(path.join(roots.nodeConfig, 'sites.json'), JSON.stringify({ v: 1, nextPort: 4521, sites: [{ slug: 'site-1', label: 'First site', layout: 'legacy',
    state: 'ready', ports: { owner: 4517, reader: 4518 }, publisher: null, owners: [], runner: 'node-render', repository: null, createdAt: 1 }] }), { mode: 0o600 });
  await expectRejected(startSiteHost({ firstPort: 4600, registry, startSite, roots }), { code: 'legacy-port-changed' });
});

test('the administrator holds no owner session on an added site', async () => {
  // Site 1 (the administrator's) and an added site, as their owner handlers.
  const first = validateOwnerAlphaConfig(example);
  const added = validateOwnerAlphaConfig({ ...example, listen: { host: '127.0.0.1', port: 4521 },
    workspace: { root: '.workspace/sites/cyberchief/owner-alpha', store: '.workspace/sites/cyberchief/owner-alpha/store',
      site: '.workspace/sites/cyberchief/owner-alpha/site', cache: '.workspace/sites/cyberchief/owner-alpha/cache' } });
  const admin = createOwnerAlphaHandler({ config: first, saveEdit: async () => {}, lookupJob: async () => null });
  const site = createOwnerAlphaHandler({ config: added, saveEdit: async () => {}, lookupJob: async () => null });
  const origin = `http://127.0.0.1:${first.listen.port}`;
  const boot = await admin(new Request(`${origin}/owner/bootstrap`, { method: 'POST',
    headers: { Host: `127.0.0.1:${first.listen.port}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: admin.bootstrapToken }) }));
  const cookie = boot.headers.get('set-cookie').split(';')[0];
  const value = cookie.slice(cookie.indexOf('=') + 1);
  const siteOrigin = 'http://127.0.0.1:4521';
  for (const presented of [cookie, `cb_owner_cyberchief=${value}`, `cb_setup_cyberchief=${value}`]) {
    const reply = await site(new Request(`${siteOrigin}/owner/devices`, { headers: { Host: '127.0.0.1:4521', cookie: presented } }));
    expect(reply.status).toBe(403);
    expect(site.hasOwnerSession(new Request(`${siteOrigin}/`, { headers: { cookie: presented } }))).toBe(false);
  }
  // The finished site never adopts the setup session (host.js passes none).
  const source = await readFile(new URL('../src/sites/host.js', import.meta.url), 'utf8');
  expect(source).not.toMatch(/adoptSession/u);
});

test('site files are written under random temporary names and stale ones are removed', async () => {
  const { removeStaleTemporaries, writePrivateJson } = await import('../src/sites/host.js');
  const root = await scratch('temps');
  await writeFile(path.join(root, '.owner-alpha.json.0123456789abcdef.tmp'), 'stale');
  await writeFile(path.join(root, '.owner-alpha.json.keep.tmp'), 'not ours');
  await writeFile(path.join(root, 'notes.md'), 'kept');
  expect(await removeStaleTemporaries(root)).toBe(1);
  await writePrivateJson(path.join(root, 'owner-alpha.json'), { ok: true });
  const { readdir } = await import('node:fs/promises');
  expect((await readdir(root)).sort()).toEqual(['.owner-alpha.json.keep.tmp', 'notes.md', 'owner-alpha.json']);
  expect((await stat(path.join(root, 'owner-alpha.json'))).mode & 0o777).toBe(0o600);
});
