import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { PassThrough } from 'node:stream';
import { runFirstRun } from '../../apps/owner-alpha/src/first-run.js';
import { startFakeGithub } from '../../apps/owner-alpha/test/fake-github-process.js';
import { runSetupForgeCli } from '../../apps/owner-alpha/bin/owner-alpha-publisher.js';
import { createGithubHttp } from '../../apps/owner-alpha/src/publisher/forge-access.js';
import { connectManagementSocket, PROOF_PATH, provisionSetupIdentity, token, verifySetupProof } from '../../apps/owner-alpha/src/setup-management.js';
import { launchIsolatedBrowser, sandboxArgs, socketBridge } from '../src/setup-browser.js';
import { loadPairedSetupRecords } from '../src/setup-desktop.js';
import { startServerSetup } from '../src/setup-session.js';
import { selectTailscalePeer, setupProviders, setupRecord, tailscaleCheck } from '../src/setup-transport.js';

const fixture = path.join(import.meta.dir, 'setup-helper-fixture.js');
const checked = async (argv, env = process.env) => {
  const p = Bun.spawn(argv, { env, stdout: 'ignore', stderr: 'ignore' });
  if (await p.exited !== 0) throw new Error(`fixture tool failed: ${path.basename(argv[0])}`);
};
const shellWord = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const dir = (base, name) => mkdir(path.join(base, name), { mode: 0o700 }).then(() => path.join(base, name));
const managedPort = async () => {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
  const port = s.port;
  s.stop(true);
  if ([4417, 4418, 4419, 4517, 4518, 4519].includes(port)) throw new Error('fixture port excluded');
  return port;
};
async function until(ready, label) {
  for (let count = 0; count < 120; count++) {
    if (await ready()) return;
    await Bun.sleep(40);
  }
  throw new Error(`fixture not ready: ${label}`);
}
function capture(argv, env = process.env) {
  const child = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const done = new Promise((resolve) => child.once('close', resolve));
  return { child, done };
}

async function sshFixture(root) {
  const host = path.join(root, 'host'), identity = path.join(root, 'client'), authSocket = path.join(root, 'agent');
  for (const file of [host, identity]) await checked(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', file]);
  const agent = capture(['/usr/bin/ssh-agent', '-D', '-a', authSocket]);
  const port = await managedPort();
  const sshd = path.join(root, 'sshd.conf');
  const login = userInfo().username;
  await writeFile(sshd, `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${host}\nPidFile ${root}/sshd.pid\nAuthorizedKeysFile ${identity}.pub\nStrictModes no\nUsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthenticationMethods publickey\nAllowUsers ${login}\nDisableForwarding yes\nPermitTTY no\nPrintMotd no\nPrintLastLog no\n`);
  const server = capture(['/usr/bin/sshd', '-D', '-e', '-f', sshd]);
  const close = async () => {
    server.child.kill(); agent.child.kill();
    await Promise.all([server.done, agent.done]);
  };
  try {
    await until(() => lstat(authSocket).then((s) => s.isSocket(), () => false), 'ssh agent');
    const env = { ...process.env, SSH_AUTH_SOCK: authSocket };
    await checked(['/usr/bin/ssh-add', identity], env);
    await until(() => new Promise((resolve) => {
      const conn = net.connect(port, '127.0.0.1');
      conn.once('error', () => resolve(false)); conn.once('connect', () => { conn.destroy(); resolve(true); });
    }), 'sshd');
    const key = (file) => readFile(file, 'utf8').then((s) => s.split(' ').slice(0, 2).join(' '));
    const transport = { provider: 'ssh', host: '127.0.0.1', port, hostKey: await key(`${host}.pub`), login, credential: 'agent' };
    const sessions = new Set();
    return { transport, key, identity, close, sessions, providers(management) {
      const remote = Object.fromEntries(['hold', 'service', 'admin'].map((a) => [a,
        [process.execPath, fixture, a, management].map(shellWord).join(' ')]));
      return setupProviders({ remote, spawn(argv) {
        const run = capture(argv, env);
        if (argv.includes('-M')) { sessions.add(run.child); run.done.then(() => sessions.delete(run.child)); }
        return run;
      } });
    } };
  } catch (error) { await close(); throw error; }
}

async function setup(root, name, opts = {}) {
  const home = await dir(root, name), management = path.join(home, 'm');
  const identity = await provisionSetupIdentity(management);
  const port = await managedPort();
  const app = await runFirstRun({ stateDirectory: path.join(home, 'state'), port, managementDirectory: management, ...opts });
  return { ...identity, port, management, app };
}
const record = (s, transport) => ({ version: 1, name: 'Fixture server', id: s.id, publicKey: s.publicKey, port: s.port,
  app: 'native', transport });

async function privateHttp(directory, request) {
  const socket = await connectManagementSocket(directory, 'service');
  socket.write(request);
  let text = '';
  for await (const data of socket) text += data;
  return text;
}

async function fixtureBrowser(args, fakePort, decoyPort) {
  const { directory, port } = args;
  const bridge = await socketBridge(directory, 'fixture.sock', (socket) => {
    const fake = net.connect(fakePort, '127.0.0.1');
    fake.on('error', () => socket.destroy());
    socket.once('close', () => fake.destroy());
    socket.pipe(fake);
    fake.pipe(socket);
  });
  const run = capture(sandboxArgs(directory, [process.execPath, fixture, 'browser', directory, String(port), String(fakePort), String(decoyPort)]));
  const input = createInterface({ input: run.child.stdout })[Symbol.asyncIterator]();
  const close = async () => { run.child.stdin.end(); run.child.kill(); await run.done; await bridge(); };
  let startup = '';
  const readStartup = (chunk) => { if (startup.length < 6000) startup += chunk; };
  run.child.stderr.on('data', readStartup);
  if ((await input.next()).value !== 'ready') { await close(); throw new Error(`isolated test browser did not start: ${startup.slice(-1300)}`); }
  run.child.stderr.off('data', readStartup);
  const call = async (op, value) => {
    run.child.stdin.write(`${JSON.stringify({ op, value })}\n`);
    const result = JSON.parse((await input.next()).value);
    if (result.error) throw new Error(`${op} failed: ${result.error}`);
    return result.value;
  };
  return { closed: run.done, open: async (ticket) => { if (!await call('open', ticket)) throw new Error('start page unavailable'); }, close, call };
}

test('pinned SSH, wrong instance, isolated browsers, expiry, callback, reconnect and verified handover', async () => {
  const root = await mkdtemp('/tmp/cb-sh-');
  const end = [];
  let now = Date.now();
  try {
    const a = await dir(root, 'ipc');
    const repo = await dir(root, 'notes');
    await checked(['/usr/bin/git', 'init', '-q', '-b', 'main', repo]);
    await writeFile(path.join(repo, 'Home.md'), '# Private fixture\n');
    await writeFile(path.join(repo, 'publish.yml'), 'allow:\n  - Home.md\n');
    await checked(['/usr/bin/git', '-C', repo, 'add', '.']);
    await checked(['/usr/bin/git', '-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']);
    const owner = await dir(root, 'cybersader');
    await checked(['/usr/bin/git', 'clone', '-q', '--bare', repo, path.join(owner, 'cyberbase.git')]);
    const fake = await startFakeGithub(root); end.unshift(fake.stop);
    await fake.scenario({ installations: 'exact', requireInstall: true, anonymousRead: true });
    const forgeSignal = new AbortController();
    const socket = path.join(a, 'forge.sock');
    const forge = runSetupForgeCli({ socketPath: socket, stateDirectory: path.join(root, 'forge'), clientId: null,
      http: createGithubHttp({ apiBaseUrl: fake.origin, webBaseUrl: fake.origin }), signal: forgeSignal.signal });
    forge.catch(() => {});
    end.unshift(async () => { forgeSignal.abort(); await forge; });
    await until(() => lstat(`${socket}.forge`).then((s) => s.isSocket(), () => false), 'publisher');
    const server = await setup(root, 'server', { publisherSocket: socket, clock: () => now, sessionTtlMs: 60_000,
      publication: 'private-site', fetchUrlFor: (name) => `${fake.origin}/git/${name}.git` });
    end.unshift(() => server.app.stop(true));
    const wrong = await setup(root, 'wrong'); end.unshift(() => wrong.app.stop(true));
    // The desktop owns the exact same origin on the host, not the helper's
    // private loopback. Its native setup sign-in must keep working throughout.
    const decoy = await runFirstRun({ stateDirectory: path.join(root, 'desktop'), port: server.port });
    end.unshift(() => decoy.stop(true));
    const otherLocal = Bun.serve({ hostname: '127.0.0.1', port: wrong.port, fetch: () => new Response(null, { status: 418 }) });
    end.unshift(() => otherLocal.stop(true));
    const ssh = await sshFixture(root); end.unshift(ssh.close);
    const runtime = await dir(root, 'run');
    let browser, launches = 0;
    const opts = { runtime, browser: async (args) => {
      launches++;
      browser = await fixtureBrowser(args, fake.port, wrong.port);
      return browser;
    }, clock: () => now, intervalMs: 200 };
    const config = await dir(root, 'config');
    const records = await dir(await dir(config, 'cyberbaser'), 'servers');
    await writeFile(path.join(records, 'fixture.json'), JSON.stringify(record(server, ssh.transport)), { mode: 0o600, flag: 'wx' });
    const [pair] = await loadPairedSetupRecords(config);
    await expect(startServerSetup(pair, { ...opts, providers: ssh.providers(wrong.management) })).rejects.toThrow();
    await expect(startServerSetup({ ...pair, transport: { ...ssh.transport, hostKey: await ssh.key(`${ssh.identity}.pub`) } },
      { ...opts, providers: ssh.providers(server.management) })).rejects.toThrow();
    expect(launches).toBe(0);
    expect(await readdir(runtime)).toEqual([]);
    expect(await (await fetch(`${server.app.origin}${PROOF_PATH}?${token()}`)).status).toBe(403);
    const http = await privateHttp(server.management, `POST /setup/issue HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    expect(http.startsWith('HTTP/1.1 403 ')).toBe(true);
    expect(() => server.app.setupLink()).toThrow();

    const { chromium } = await import('../../docs/node_modules/playwright/index.mjs');
    const desktopBrowser = await chromium.launch({ headless: true, chromiumSandbox: true });
    end.unshift(() => desktopBrowser.close());
    const local = await desktopBrowser.newContext();
    const localPage = await local.newPage();
    await localPage.goto(decoy.setupLink()).catch(() => { throw new Error('desktop fixture sign-in unavailable'); });
    await localPage.getByRole('button', { name: 'Start setup' }).click().catch(() => { throw new Error('desktop fixture sign-in failed'); });
    await localPage.waitForURL(`${decoy.origin}/setup`).catch(() => { throw new Error('desktop fixture did not navigate'); });
    await local.addCookies([{ name: 'desktop_fixture', value: 'desktop', url: decoy.origin }]);
    const before = await local.cookies(decoy.origin);

    const connect = () => startServerSetup(pair, { ...opts, providers: ssh.providers(server.management) });
    const expired = await connect(); end.unshift(expired.close);
    now += 61 * 60_000;
    expect(await browser.call('startUnavailable')).toBe(true);
    await expired.close();
    expect(await readdir(runtime)).toEqual([]);

    const first = await connect(); end.unshift(first.close);
    expect(await browser.call('start')).toBe('welcome');
    expect(await browser.call('cookies')).toEqual({ count: 1, httpOnly: true, noDecoy: true });
    expect(await browser.call('cannotSeeDesktop')).toBe(true);
    const localState = async () => (await local.request.get(`${decoy.origin}/setup/state`)).json();
    expect((await localState()).step).toBe('welcome');
    expect(JSON.stringify(await local.cookies(decoy.origin)) === JSON.stringify(before)).toBe(true);
    expect(await browser.call('setupStep', ['welcome', 'start', null])).toBe('github');
    for (const master of ssh.sessions) master.kill();
    expect(await first.done).toBe('dropped');
    expect(await readdir(runtime)).toEqual([]);
    expect(ssh.sessions.size).toBe(0);
    expect(server.app.state.read().step).toBe('github');

    const resumed = await connect(); end.unshift(resumed.close);
    expect(await browser.call('start')).toBe('github');
    expect(await browser.call('github')).toBe(true);
    const report = await fake.report();
    expect(report.manifest).toMatchObject({ created: 1, installs: 1, authorizations: 1, webExchanges: 1, refusedExchanges: 0 });
    expect(report.manifest.lastManifest.callback_urls[0].startsWith(`${server.app.origin}/`)).toBe(true);
    expect(report.pushes).toEqual([]);
    now += 60_001;
    expect(await browser.call('reload')).toEqual({ status: 403, step: null });
    await resumed.close();
    const last = await connect(); end.unshift(last.close);
    expect(await browser.call('start')).toBe('github');
    expect(await browser.call('setupStep', ['github', 'continue', null])).toBe('notes');
    await until(() => server.app.state.read().notes.phase === 'ready', 'local notes copy');
    expect(await browser.call('setupStep', ['notes', 'continue', null])).toBe('website');
    expect(await browser.call('setupStep', ['website', 'private', null])).toBe('phone');
    expect(await browser.call('setupStep', ['phone', 'skip', null])).toBe('agent');
    expect(await browser.call('setupStep', ['agent', 'skip', null])).toBe('done');
    await server.app.completed;
    await server.app.readyPage;
    // Exercise the signed handover on the running setup service; normal
    // application startup itself is covered in the installed suite.
    await server.app.stopHttp(false);
    await Bun.sleep(350);
    expect(ssh.sessions.size).toBe(1);
    server.app.management.markNormal();
    expect(await last.done).toBe('complete');
    expect(await readdir(runtime)).toEqual([]);
    expect((await localState()).step).toBe('welcome');
    expect(JSON.stringify(await local.cookies(decoy.origin)) === JSON.stringify(before)).toBe(true);
    expect(ssh.sessions.size).toBe(0);
  } finally {
    for (const close of end) await close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);

test('the desktop Chromium worker opens the real Start setup page by private pipe', async () => {
  const root = await mkdtemp('/tmp/cb-gui-');
  const cleanup = [];
  try {
    const display = capture(['/usr/bin/Xvfb', '-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '1024x768x24']);
    cleanup.unshift(async () => { display.child.kill(); await display.done; });
    const numbers = createInterface({ input: display.child.stdout })[Symbol.asyncIterator]();
    const number = (await numbers.next()).value;
    if (!/^\d{1,4}$/.test(number)) throw new Error('fixture display not available');
    const environment = { ...process.env, DISPLAY: `:${number}`, WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11' };
    const s = await setup(root, 'server'); cleanup.unshift(() => s.app.stop(true));
    const ssh = await sshFixture(root); cleanup.unshift(ssh.close);
    const { chromium } = await import('../../docs/node_modules/playwright/index.mjs');
    const runtime = await dir(root, 'run');
    const worker = [process.execPath, path.join(import.meta.dir, '../src/cli.js'), 'server', 'browser-worker'];
    const handle = await startServerSetup(record(s, ssh.transport), { runtime, providers: ssh.providers(s.management),
      browser: (args) => launchIsolatedBrowser({ ...args, worker, chromium: chromium.executablePath(), environment }),
      github: (client) => client.destroy() });
    cleanup.unshift(handle.close);
    let windowId;
    await until(async () => {
      const scan = Bun.spawnSync(['/usr/bin/xdotool', 'search', '--onlyvisible', '--name', 'Start setup'], { env: environment, stderr: 'ignore' });
      windowId = scan.stdout.toString().trim().split('\n')[0];
      return scan.exitCode === 0 && /^\d+$/.test(windowId);
    }, 'Start setup title on disposable display');
    handle.focus();
    expect(s.app.state.read().step).toBe('welcome');
    await handle.close();
    expect(await readdir(runtime)).toEqual([]);
    expect(ssh.sessions.size).toBe(0);
  } finally {
    for (const close of cleanup) await close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('private proof is nonce, role, base, mode, generation, key and instance bound', async () => {
  const root = await mkdtemp('/tmp/cb-sp-');
  let s;
  try {
    s = await setup(root, 'setup');
    const nonce = token();
    const text = await privateHttp(s.management, `GET ${PROOF_PATH}?${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nConnection: close\r\n\r\n`);
    const frame = JSON.parse(text.split('\r\n\r\n')[1]);
    expect(verifySetupProof(frame, s, nonce).mode).toBe('setup');
    for (const [k, invalid] of Object.entries({ port: s.port + 1, service: 'reader', mode: 'normal-ready', generation: token(),
      id: token(), nonce: token(), signature: 'a'.repeat(86) })) {
      expect(() => verifySetupProof({ ...frame, [k]: invalid }, s, nonce)).toThrow();
    }
    expect(() => verifySetupProof(frame, s, token())).toThrow();
    expect(await provisionSetupIdentity(s.management)).toEqual({ id: s.id, publicKey: s.publicKey });
  } finally { await s?.app.stop(true); await rm(root, { recursive: true, force: true }); }
});

test('the managed renderer can use its workspace but cannot read the identity file', async () => {
  const root = await mkdtemp('/tmp/cb-rk-');
  try {
    const application = await dir(root, 'app'), workspace = await dir(root, 'workspace'), output = await dir(root, 'output');
    const management = path.join(root, 'management');
    await provisionSetupIdentity(management);
    const launcher = path.join(root, 'render-offline');
    await checked(['/usr/bin/cc', '-O2', '-Wall', '-Wextra', '-Werror', path.join(import.meta.dir,
      '../../deploy/owner-alpha/one-app/render-offline.c'), '-o', launcher]);
    const note = path.join(workspace, 'note'), identity = path.join(management, 'identity.json');
    await writeFile(note, 'fixture\n');
    const command = [launcher, workspace, output, '--private-reads', application, '--', '/usr/bin/sh', '-c',
      'read -r note < "$1" && test "$note" = fixture && ! (exec 3< "$2")', 'sh', note, identity];
    const run = Bun.spawn(command, { stdout: 'ignore', stderr: 'ignore' });
    expect(await run.exited).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Tailscale peer and advertised pin must agree; only the exact approval URL is passed', async () => {
  const route = { provider: 'tailscale-ssh', login: 'nodeuser', tailnet: 'fixture.ts.net', peer: 'stableNode42',
    hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', credential: 'tailnet' };
  const ip = '100.65.10.20';
  const status = { BackendState: 'Running', CurrentTailnet: { MagicDNSSuffix: route.tailnet }, Peer: {
    abc: { ID: route.peer, Online: true, TailscaleIPs: [ip], PublicKey: 'nodekey:fixture' } } };
  const whois = { Node: { StableID: route.peer, Key: 'nodekey:fixture', Addresses: [`${ip}/32`], Hostinfo: { sshHostKeys: [route.hostKey] } } };
  const query = async ([, operation]) => operation === 'status' ? status : whois;
  expect(await selectTailscalePeer(route, null, query)).toBe(ip);
  await expect(selectTailscalePeer({ ...route, peer: 'otherPeer' }, null, query)).rejects.toThrow();
  await expect(selectTailscalePeer({ ...route, tailnet: 'other.ts.net' }, null, query)).rejects.toThrow();
  await expect(selectTailscalePeer({ ...route, hostKey: 'other key' }, null, query)).rejects.toThrow();
  for (const bad of [{}, { SSH_HostKeys: [route.hostKey] }, { sshHostKeys: route.hostKey }]) {
    const badQuery = async ([, op]) => op === 'status' ? status : { Node: { ...whois.Node, Hostinfo: bad } };
    await expect(selectTailscalePeer(route, null, badQuery)).rejects.toThrow('wrong-tailnet-host-key');
  }
  expect(tailscaleCheck('  https://login.tailscale.com/a/abcd1234  ')).toBe('https://login.tailscale.com/a/abcd1234');
  for (const url of ['https://login.tailscale.com/a/a', 'https://login.tailscale.com:443/a/abcd1234',
    'https://not-login.tailscale.com/a/abcd1234', 'https://x@login.tailscale.com/a/abcd1234',
    'https://login.tailscale.com/a/abcd1234?b=1', 'click https://login.tailscale.com/a/abcd1234']) expect(tailscaleCheck(url)).toBeNull();
  expect(() => setupRecord({ version: 1, name: '--option' })).toThrow();

  const scratch = await mkdtemp('/tmp/cb-ts-');
  const controller = new AbortController(), checks = [];
  let child, calls = 0;
  try {
    const providers = setupProviders({ query, spawn(argv) {
      calls++;
      expect(argv).toContain(`nodeuser@${ip}`);
      let exit;
      const done = new Promise((resolve) => { exit = resolve; });
      child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null,
        kill() { child.exitCode = 1; exit(1); } };
      return { child, done };
    } });
    let accepted = false;
    const pending = providers['tailscale-ssh'].connect({ app: 'native', transport: route }, { directory: scratch, signal: controller.signal,
      onCheck: (link) => checks.push(link) }).then((session) => { accepted = true; return session; });
    await until(() => child, 'fake Tailscale process');
    child.stderr.write('https://login.tailscale.com/a/abcd');
    await Bun.sleep(10);
    expect(checks).toEqual([]);
    child.stderr.write('1234\n');
    await until(() => checks.length === 1, 'one approved check URL');
    expect(accepted).toBe(false);
    child.stdout.write('cyberbaser-setup-v1\n');
    const session = await pending;
    expect(accepted).toBe(true);
    expect(calls).toBe(1);
    await session.close();
  } finally { child?.kill(); await rm(scratch, { recursive: true, force: true }); }
});
