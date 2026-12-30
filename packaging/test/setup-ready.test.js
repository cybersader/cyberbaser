import { expect, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { provisionSetupIdentity, startSetupManagement, token } from '../../apps/owner-alpha/src/setup-management.js';
import { setupFromLink } from '../../apps/obsidian-cyberbaser/src/core/setup-link.js';
import { addComputerAction, computerSetupMessage } from '../src/setup-pair-computer.js';
import { installServerRecord, loadPairedSetupRecords, readInstallerRecord } from '../src/setup-record-install.js';
import { startServerSetup } from '../src/setup-session.js';
import { discoverVaults, installVaultPlugin, pluginDigest, rankVaults } from '../src/setup-vault.js';
import { plugin } from './setup-plugin-fixture.js';

// The gatekeeper adapter below uses the published response contract; the
// appliance test uses the real CLI instead.
const repository = 'https://github.com/lab-owner/lab-notes.git';
const code = `cb1.fixture1.${'2'.repeat(32)}.${'A'.repeat(43)}`;
const publisher = '6'.repeat(64);
const claim = '7'.repeat(64);
const never = new Promise(() => {});
const dir = async (root, name) => { const file = path.join(root, name); await mkdir(file, { mode: 0o700 }); return file; };
const adminReply = (req, now) => ({ ok: true, requestId: req.requestId, code, expiresAt: now + 300_000 });

async function vault(root, id, { open = false, remote, model } = {}) {
  const directory = await dir(root, id);
  const config = await dir(directory, '.obsidian');
  await writeFile(path.join(config, 'community-plugins.json'), '["unrelated-plugin"]');
  if (remote) await writeFile(path.join(await dir(directory, '.git'), 'config'), `[remote "origin"]\n\turl = ${remote}\n`);
  if (model) await writeFile(path.join(await dir(directory, '.cyberbaser'), 'model.yml'), model);
  return { id, directory, open };
}

function get(directory, port, route, cookie) {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath: path.join(directory, 'browser.sock'), path: route,
      headers: { Host: `127.0.0.1:${port}`, ...(cookie ? { Cookie: cookie } : {}) } }, (response) => {
      const bytes = [];
      response.on('data', (chunk) => bytes.push(chunk));
      response.once('end', () => resolve({ status: response.statusCode, location: response.headers.location,
        cookie: response.headers['set-cookie']?.[0]?.split(';')[0], text: Buffer.concat(bytes).toString() }));
    });
    request.setTimeout(3000, () => request.destroy(new Error('fixture timeout')));
    request.once('error', reject);
  });
}

async function fixture(root, now = Date.now()) {
  const management = path.join(root, 'mgmt');
  const identity = await provisionSetupIdentity(management);
  const record = { version: 2, name: 'TrueNAS test site', ...identity, app: 'native', port: 4517,
    repository, pluginSha256: pluginDigest(plugin), transport: { provider: 'ssh', host: '127.0.0.1', port: 22, login: 'fixture', credential: 'agent',
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } };
  const signinToken = token();
  let signins = 0, redeemed = 0, pairingCalls = 0, closes = 0, pinned = false;
  const siteRequests = [], bridgeBytes = [], adminRequests = [], publisherRequests = [];
  const service = await startSetupManagement({ directory: management, port: record.port, complete: () => true,
    setupFetch() { throw new Error('unexpected setup route'); }, links: { revoke: () => false },
    normalFetch(request) {
      siteRequests.push(request.url);
      const url = new URL(request.url);
      if (url.pathname === '/owner/sign-in' && url.searchParams.get('token') === signinToken && redeemed++ === 0) {
        return new Response(null, { status: 303, headers: { Location: '/owner/devices', 'Set-Cookie': 'fixture=valid; HttpOnly' } });
      }
      return new Response('fixture owner console', { status: request.headers.get('cookie') === 'fixture=valid' ? 200 : 403 });
    },
    issueSignin() { signins++; return { token: signinToken, expiresAt: now + 60_000 }; },
    issuePairing() { pairingCalls++; return { code, expiresAt: now + 300_000 }; },
  });
  service.markNormal();
  const live = new Set();
  function openService(name) {
    expect(name).toBe('setup');
    const socket = net.connect(path.join(management, 'service.sock'));
    live.add(socket);
    const input = new PassThrough(), output = new PassThrough();
    const closed = new Promise((resolve) => socket.once('close', resolve));
    input.on('data', (chunk) => bridgeBytes.push(Buffer.from(chunk)));
    socket.on('data', (chunk) => bridgeBytes.push(Buffer.from(chunk)));
    socket.on('error', () => { output.end(); input.end(); });
    socket.once('close', () => { live.delete(socket); output.end(); input.end(); });
    input.pipe(socket);
    socket.pipe(output);
    return { input, output, closed, close: () => socket.destroy() };
  }
  async function admin(req) {
    adminRequests.push(structuredClone(req));
    const child = net.connect({ path: path.join(management, 'admin.sock'), allowHalfOpen: true });
    child.write(`${JSON.stringify(req)}\n`);
    const frames = [];
    try { for await (const data of child) frames.push(data); }
    finally { child.destroy(); }
    return JSON.parse(Buffer.concat(frames));
  }
  const providers = { ssh: { connect: async () => ({ closed: never, openService, admin, async publisher(op) {
    publisherRequests.push(op);
    if (op === 'ring-site') return publisher;
    if (op === 'ring-claim-open' && pinned) throw new Error('genesis-already-pinned');
    return { publisher, claim, expiresAt: now + 1_800_000 };
  }, pluginFile: async (name) => plugin[name], close: async () => { closes++; for (const socket of live) socket.destroy(); } }) } };
  return { now, record, providers, bridgeBytes, siteRequests, adminRequests, publisherRequests,
    counts: () => ({ signins, redeemed, pairingCalls, closes }), pin: () => { pinned = true; }, stop: service.close };
}

test('the already-ready helper signs in and sends the claim only to the chosen local Obsidian vault', async () => {
  const root = await mkdtemp('/tmp/cb-ready-');
  const f = await fixture(root);
  const links = [], notices = [], states = [];
  let handle, action, profile;
  try {
    const chosen = await vault(root, 'chosen', { open: true, remote: 'git@github.com:LAB-OWNER/lab-notes.git' });
    const other = await vault(root, 'otherwise', { remote: 'https://example.org/lab-owner/lab-notes.git' });
    handle = await startServerSetup(f.record, { runtime: root, providers: f.providers, clock: () => f.now,
      onState: (value) => states.push(value), browser: async ({ directory, port, mode, onAction }) => {
        expect(mode).toBe('normal-ready');
        profile = directory;
        action = onAction;
        return { closed: never, close: async () => {}, async open(ticket) {
          expect((await get(directory, port, '/owner/devices')).status).toBe(403);
          const login = await get(directory, port, `/owner/sign-in?token=${ticket}`);
          expect(login).toMatchObject({ status: 303, location: '/owner/devices' });
          expect(await get(directory, port, login.location, login.cookie)).toMatchObject({ status: 200, text: 'fixture owner console' });
        } };
      }, desktop: { discoverVaults: async () => [other, chosen], chooseVault: async () => { throw new Error('should match automatically'); },
        openObsidian: async (link, v) => links.push({ link, id: v.id }), notice: async (text) => notices.push(text) } });
    expect(states).toEqual(['connecting', 'verifying', 'opening-console', 'console-open']);
    expect(handle.mode).toBe('normal-ready');
    await action('root-shell');
    expect(f.adminRequests.map((r) => r.action)).toEqual(['issue-signin']);
    const injected = JSON.stringify({ action: 'add-this-computer', payload: { vault: other.directory, claim: 'page-value', publish: true } });
    await Promise.all([action(injected), action('add-this-computer')]);
    await action('add-this-computer'); // the request is rate limited even after completion
    expect(links).toHaveLength(1);
    const uri = new URL(links[0].link);
    expect(uri.protocol).toBe('obsidian:');
    expect(uri.hostname).toBe('cyberbaser-setup');
    expect(links[0].id).toBe(chosen.id);
    expect(uri.searchParams.get('vault')).toBe(chosen.id);
    expect(setupFromLink(Object.fromEntries(uri.searchParams))).toMatchObject({ code, publisher, claim, siteName: f.record.name });
    expect(f.counts()).toMatchObject({ signins: 1, redeemed: 1, pairingCalls: 1 });
    expect(f.publisherRequests).toEqual(['ring-claim-open']);
    expect(f.adminRequests.map((r) => r.action)).toEqual(['issue-signin', 'issue-pairing']);
    expect(JSON.stringify(f.adminRequests)).not.toContain(claim);
    expect(JSON.stringify(f.siteRequests)).not.toContain(claim);
    const bridge = Buffer.concat(f.bridgeBytes).toString();
    expect(bridge).toContain('/owner/sign-in?token=');
    expect(bridge).toContain('fixture owner console');
    expect(bridge).not.toContain(claim);
    expect(bridge).not.toContain(code);
    expect(bridge).not.toContain('obsidian://');
    expect(bridge).not.toContain('page-value');
    expect(notices).toEqual([computerSetupMessage('reload-obsidian', f.record.name)]);
    expect(await readFile(path.join(chosen.directory, '.obsidian/plugins/cyberbaser/main.js'))).toEqual(plugin['main.js']);
    expect(JSON.parse(await readFile(path.join(chosen.directory, '.obsidian/community-plugins.json'), 'utf8'))).toEqual(['unrelated-plugin', 'cyberbaser']);
    expect(await readdir(path.join(other.directory, '.obsidian'))).toEqual(['community-plugins.json']);
    await handle.close('browser-closed');
    expect(await handle.done).toBe('browser-closed');
    expect(await lstat(profile).catch((e) => e.code)).toBe('ENOENT');
    expect(f.adminRequests.map((r) => r.action)).toEqual(['issue-signin', 'issue-pairing']);
  } finally { await handle?.close(); await f.stop(); await rm(root, { recursive: true, force: true }); }
}, 10_000);

test('installer verifies the pinned instance before saving a private create-once record', async () => {
  const root = await mkdtemp('/tmp/cb-enroll-');
  const f = await fixture(root);
  try {
    const configHome = path.join(root, 'config');
    const artifact = path.join(root, 'installer.json');
    await writeFile(artifact, JSON.stringify(f.record), { mode: 0o600 });
    const pinned = await readInstallerRecord(artifact);
    const connection = { runtime: root, configHome, providers: f.providers };
    await expect(installServerRecord({ ...pinned, id: token() }, connection)).rejects.toThrow('wrong-instance');
    expect(await lstat(configHome).catch((e) => e.code)).toBe('ENOENT');
    await installServerRecord(pinned, connection);
    expect(await loadPairedSetupRecords(configHome)).toEqual([pinned]);
    const location = path.join(configHome, 'cyberbaser', 'servers');
    const [name] = await readdir(location);
    expect((await lstat(path.join(location, name))).mode & 0o777).toBe(0o600);
    await expect(installServerRecord({ ...pinned, name: 'Different label' }, connection)).rejects.toThrow('server-already-added');
    expect(await readdir(location)).toEqual([name]);
    expect(await loadPairedSetupRecords(configHome)).toEqual([pinned]);
    expect(f.adminRequests).toEqual([]);
    expect(f.publisherRequests).toEqual([]);
  } finally { await f.stop(); await rm(root, { recursive: true, force: true }); }
});

test('vault matching, choice, cancellation, symlink refusal and no partial plugin on bad hash', async () => {
  const root = await mkdtemp('/tmp/cb-vault-');
  try {
    const a = await vault(root, 'a', { remote: 'git@github.com:lab-owner/lab-notes.git' });
    const b = await vault(root, 'b', { model: 'version: 2\nrepository: lab-owner/lab-notes # fixture\n' });
    const c = await vault(root, 'c', { remote: 'https://different.example/lab-owner/lab-notes.git' });
    const configHome = await dir(root, 'config');
    const registry = await dir(configHome, 'obsidian');
    await writeFile(path.join(registry, 'obsidian.json'), JSON.stringify({ vaults: { a: { path: a.directory, open: true },
      b: { path: b.directory }, c: { path: c.directory }, 'not-a-vault': { path: root } } }));
    const known = await discoverVaults({ home: root, configHome });
    expect(known.map((v) => v.id)).toEqual(['a', 'b', 'c']);
    expect(known[0].open).toBe(true);
    expect((await rankVaults([c], repository)).automatic?.id).toBe('c');
    expect((await rankVaults([a, c], repository)).automatic?.id).toBe('a');
    expect((await rankVaults([c, b], repository)).automatic?.id).toBe('b');
    expect((await rankVaults([c, a, b], repository)).automatic).toBe(null);
    const outside = await dir(root, 'outside');
    const config = path.join(b.directory, '.obsidian');
    await symlink(outside, path.join(config, 'plugins'));
    await expect(installVaultPlugin(b, plugin, pluginDigest(plugin))).rejects.toThrow();
    expect(await readdir(outside)).toEqual([]);
    await expect(installVaultPlugin(c, { ...plugin, 'main.js': Buffer.from('different') }, pluginDigest(plugin))).rejects.toThrow('plugin-integrity');
    expect(await readdir(path.join(c.directory, '.obsidian'))).toEqual(['community-plugins.json']);

    const notices = [], issued = [], links = [], choices = [];
    const now = Date.now();
    let selection = null;
    const options = { record: { name: 'Fixture', repository, pluginSha256: pluginDigest(plugin) },
      session: { admin: async (req) => { issued.push(req.action); return adminReply(req, now); }, pluginFile: async (name) => plugin[name],
        async publisher(op) { if (op === 'ring-claim-open') throw new Error('genesis-already-pinned'); return publisher; } },
      request: (action) => ({ action, requestId: token() }), checkCurrent: async () => {}, signal: new AbortController().signal,
      clock: () => now, cooldownMs: 0, desktop: { discoverVaults: async () => [c, a, b],
        chooseVault: async (candidates) => { choices.push(candidates.map(({ id, match }) => [id, match])); return selection; },
        openObsidian: async (link) => links.push(link), notice: async (text) => notices.push(text) } };
    const action = addComputerAction(options);
    await action('add-this-computer');
    expect(issued).toEqual([]);
    expect(choices).toEqual([[['a', true], ['b', true], ['c', false]]]);
    selection = a;
    await action('add-this-computer');
    expect(issued).toEqual(['issue-pairing']);
    expect(new URL(links[0]).searchParams.get('k')).toBe(null);
    expect(new URL(links[0]).searchParams.get('g')).toBe(publisher);
    expect(notices).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('desktop refusals show fixed copy and never open or return a partial link', async () => {
  const root = await mkdtemp('/tmp/cb-refuse-');
  try {
    const a = await vault(root, 'fixture');
    const now = Date.now(), name = 'Fixture';
    const actions = {
      'vault-unavailable': { desktop: { discoverVaults: async () => { throw new Error('untrusted path'); } } },
      'wrong-instance': { checkCurrent: async () => { throw new Error('wrong-instance'); } },
      'plugin-unavailable': { session: { pluginFile: async () => { throw new Error('untrusted path'); } } },
      'plugin-integrity': { record: { pluginSha256: 'd'.repeat(64) } },
      'pairing-unavailable': { session: { admin: async (req) => ({ ...adminReply(req, now), expiresAt: now }) } },
      'claim-unavailable': { session: { publisher: async () => ({ publisher, claim, expiresAt: now }) } },
      'obsidian-unavailable': { desktop: { openObsidian: async () => { throw new Error('launch failed'); } } },
    };
    for (const [reason, overrides] of Object.entries(actions)) {
      const notices = [], opened = [];
      await addComputerAction({ clock: () => now, signal: new AbortController().signal, checkCurrent: async () => {}, ...overrides,
        record: { name, repository, pluginSha256: pluginDigest(plugin), ...overrides.record },
        session: { pluginFile: async (name) => plugin[name], admin: async (req) => adminReply(req, now),
          publisher: async () => ({ publisher, claim, expiresAt: now + 1_800_000 }), ...overrides.session },
        request: (action) => ({ action, requestId: token() }), desktop: { discoverVaults: async () => [a],
          openObsidian: async (link) => opened.push(link), notice: async (text) => notices.push(text), ...overrides.desktop },
      })('add-this-computer');
      expect(opened).toEqual([]);
      expect(notices).toEqual([computerSetupMessage(reason, name)]);
      expect(notices[0]).not.toContain(claim);
      expect(notices[0]).not.toContain(code);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
