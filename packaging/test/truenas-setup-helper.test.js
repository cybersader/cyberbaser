import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';
import { PROOF_PATH, token, verifySetupProof } from '../../apps/owner-alpha/src/setup-management.js';
import { launchIsolatedBrowser } from '../src/setup-browser.js';
import { installServerRecord, loadPairedSetupRecords, readInstallerRecord } from '../src/setup-record-install.js';
import { startServerSetup } from '../src/setup-session.js';
import { discoverVaults, pluginDigest } from '../src/setup-vault.js';
import { setupFromLink } from '../../apps/obsidian-cyberbaser/src/core/setup-link.js';
import { plugin } from './setup-plugin-fixture.js';
import { setupProviders, setupRecord } from '../src/setup-transport.js';
import { trueNasSetupCommands } from '../src/setup-truenas.js';

const repo = path.resolve(import.meta.dir, '../..');
const oneApp = path.join(repo, 'deploy/owner-alpha/one-app');
const uid = '65532:65530';
const installed = '/opt/cyberbaser/bin/cyberbaser';
const project = 'ix-cb-managed-setup';
const image = 'localhost/cyberbaser-truenas:managed-setup-test';
// A checked local base, with the candidate binary, launcher and entrypoint
// layered onto it for this rehearsal only. No registry or release image build.
const base = 'cyberbaser:1dee514';
const baseId = 'sha256:5d189a778cd4ecc1bbdd4273a8e6dc977a54185d0c7bbe1b8ce8b9f51660a9e3';
const port = 4517;
const fake = 'http://127.0.0.1:48080';
const containerNames = ['cb-managed-setup-node', 'cb-managed-setup-publisher', 'cb-managed-setup-reconciler',
  'cb-managed-setup-forge', 'cb-managed-setup-relay', 'cb-managed-setup-clone'];
const sh = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const expectedSsh = { provider: 'ssh', host: '127.0.0.1', port: 4022, login: 'fixture', credential: 'agent',
  hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };

function pairing(identity, app, transport = expectedSsh) {
  return { version: 1, name: 'Fixture app', ...identity, port, app, transport };
}

test('TrueNAS pairing accepts only exact project, immutable image/container ID and the fixed setup port', () => {
  const identity = { id: token(), publicKey: `MCowBQYDK2VwAyEA${'A'.repeat(43)}` };
  const app = { kind: 'truenas', project, imageId: baseId, containerId: 'a'.repeat(64) };
  const record = pairing(identity, app);
  expect(Object.isFrozen(setupRecord(record).app)).toBe(true);
  expect(setupRecord({ ...record, app: 'native', port: 4317 }).app).toBe('native');
  for (const bad of [{ project: 'ix-foo;id' }, { project: '-foo' }, { project: 'ix-foo\n' }, { project: 'ix-*' },
    { imageId: image }, { imageId: baseId.slice(0, -1) }, { containerId: 'a'.repeat(12) }, { containerId: 'cb-managed-setup-node' },
    { service: 'publisher' }, { command: 'id' }, { user: '0' }, { socket: '/var/run/docker.sock' }]) {
    expect(() => setupRecord(pairing(identity, { ...app, ...bad }))).toThrow('invalid-truenas-app');
  }
  for (const altPort of [4317, 4518, 4519]) expect(() => setupRecord({ ...record, port: altPort })).toThrow('invalid-truenas-setup-port');
  expect(Object.keys(trueNasSetupCommands(app)).sort()).toEqual(['admin', 'hold', 'service']);
  const paired = { ...record, version: 2, app: { ...app, publisherId: 'b'.repeat(64) },
    repository: 'https://github.com/lab-owner/lab-notes.git', pluginSha256: pluginDigest(plugin) };
  const commands = trueNasSetupCommands(setupRecord(paired).app);
  expect(Object.keys(commands).sort()).toEqual(['admin', 'hold', 'plugin-main', 'plugin-manifest', 'plugin-style', 'ring-claim-open', 'ring-site', 'service']);
  expect(commands['ring-claim-open']).toContain("'publisher' '65533:65530' '/opt/cyberbaser/bin/cyberbaser' 'publisher' 'ring-claim-open'");
  expect(commands['plugin-main']).toContain("'node' '65532:65530' '/opt/cyberbaser/bin/cyberbaser' 'server' 'plugin-main'");
  expect(() => setupRecord({ ...paired, app })).toThrow('invalid-truenas-app');
  expect(() => setupRecord({ ...paired, app: { ...app, publisherId: app.containerId } })).toThrow('invalid-truenas-app');
});

function command(argv, { env = process.env, ms = 8000, input = 'ignore' } = {}) {
  return Bun.spawn(argv, { env, stdin: input, stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(ms) });
}
async function result(child) {
  const [status, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { status, text: out.trim() };
}
async function checked(label, argv, options) {
  const { status, text } = await result(command(argv, options));
  if (status !== 0) throw new Error(`${label} failed (exit ${status})`);
  return text;
}
async function until(label, fn, ms = 15_000) {
  const deadline = Date.now() + ms;
  do { const value = await fn(); if (value) return value; await Bun.sleep(150); } while (Date.now() < deadline);
  throw new Error(`Fixture timed out: ${label}`);
}
const docker = (...args) => ['/usr/bin/docker', '--host=unix:///var/run/docker.sock', ...args];
const inspect = (name, field) => checked('inspect named lab resource', docker('container', 'inspect', '--format', field, name));
const exec = (...args) => docker('exec', ...args);
const runLimit = ['--rm', '--init', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--memory=64m', '--memory-swap=64m', '--cpus=1', '--pids-limit=32'];
const timeoutEntry = ['--entrypoint', '/usr/bin/timeout'];
const checkStatus = async (argv, options) => (await result(command(argv, options))).status === 0;
const sock = '/var/lib/cyberbaser/setup/management/service.sock';

// Exact mount sources are a fresh scratch directory and synthetic fixtures.
// Trusted setup provisioning is disconnected from the SSH command allowlist.
async function prepare(root) {
  const context = path.join(root, 'image'), dist = path.join(root, 'dist');
  const packaging = path.join(repo, 'packaging');
  const bin = path.join(context, 'cyberbaser');
  const data = path.join(root, 'data'), release = path.join(root, 'plugin-release');
  await Promise.all([mkdir(context), mkdir(dist), mkdir(data), mkdir(release), mkdir(path.join(root, 'relay'), { mode: 0o700 })]);
  for (const [name, bytes] of Object.entries(plugin)) await writeFile(path.join(release, name), bytes);
  await checked('compile candidate binary', ['/usr/bin/bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev',
    '--bind', root, root, '--overlay-src', packaging, '--tmp-overlay', packaging,
    '--bind', dist, path.join(packaging, 'dist'), '--setenv', 'TMPDIR', root, '--', process.execPath,
    path.join(repo, 'packaging/build.js'), '--outfile', bin, '--obsidian-plugin', release], { ms: 45_000 });
  await Promise.all([copyFile(path.join(dist, 'render-offline'), path.join(context, 'render-offline')),
    copyFile(path.join(oneApp, 'container-init.sh'), path.join(context, 'container-init.sh'))]);
  for (const file of ['cyberbaser', 'render-offline', 'container-init.sh']) await chmod(path.join(context, file), 0o755);
  const resources = path.join(context, 'resources');
  await mkdir(resources);
  await checked('stage only the package resource allowlist', ['/bin/sh', '-c',
    'umask 022; exec /usr/bin/tar --no-same-owner -xf "$1" -C "$2"', 'extract', path.join(dist, 'resources.tar'), resources]);
  await chmod(resources, 0o755);
  // The classic builder uses the prechecked local base without contacting a
  // registry for BuildKit metadata. There are only COPY steps, no image RUN.
  await writeFile(path.join(context, 'Dockerfile'), `FROM ${base}\nCOPY resources/ /opt/cyberbaser/\nCOPY cyberbaser /opt/cyberbaser/bin/cyberbaser\nCOPY render-offline /opt/cyberbaser/libexec/render-offline\nCOPY container-init.sh /usr/local/bin/cyberbaser-container-init\n`);
  await checked('layer compiled candidate onto the checked local image', docker('build', '--pull=false', '--network=none',
    '--memory=1g', '--memory-swap=1g', '--cpu-quota=100000', '--tag', image, context), { ms: 36_000, env: { ...process.env, DOCKER_BUILDKIT: '0' } });
  const imageId = await checked('inspect fixture image', docker('image', 'inspect', '--format', '{{.Id}}', image));
  const install = JSON.parse(await readFile(path.join(oneApp, 'install.json'), 'utf8'));
  const nodeRecord = path.join(root, 'node.json'), publisherRecord = path.join(root, 'publisher.json');
  Object.assign(install, { port, reach: 'relay-only', irohRelay: 'none', managedSetup: true, github: { origin: fake } });
  const git = path.join(root, 'git'), paths = path.join(oneApp, 'truenas/paths.tsv');
  await writeFile(nodeRecord, JSON.stringify(install));
  await writeFile(publisherRecord, JSON.stringify({ ...install, github: { ...install.github, clientId: 'Iv23liFAKEcyberbaser' } }));
  await writeFile(git, `#!/bin/bash\nexec /usr/bin/git -c protocol.http.allow=always -c url.${fake}/git/lab-owner/lab-notes.git.insteadOf=https://github.com/lab-owner/lab-notes.git "$@"\n`);
  await chmod(git, 0o755);
  await checked('provision the exact fixture bind paths', docker('run', ...runLimit, '--name', 'cb-managed-setup-init',
    '--cap-add=CHOWN', '--cap-add=DAC_OVERRIDE', '--cap-add=FOWNER', '--user=0:0',
    '--mount', `type=bind,src=${data},dst=/lab-data`, '--mount', `type=bind,src=${paths},dst=/paths,readonly`,
    '--mount', `type=bind,src=${nodeRecord},dst=/node.json`, '--mount', `type=bind,src=${publisherRecord},dst=/publisher.json`,
    '--mount', `type=bind,src=${root}/relay,dst=/lab-relay`, ...timeoutEntry, imageId, '-s', 'KILL', '8', '/bin/bash', '-euc', `
while read -r rel owner group mode; do
  [[ $rel != '#' ]] || continue
  [[ $rel == . ]] || mkdir -m "$mode" -- "/lab-data/$rel"
  chmod "$mode" -- "/lab-data/$rel"
  chown "$owner:$group" -- "/lab-data/$rel"
done </paths
install -d -m 0700 -o 65532 -g 65530 /lab-data/node/state/setup
chown 65531:65530 /lab-relay
chown 0:0 /node.json /publisher.json
chmod 0644 /node.json /publisher.json`));
  const identity = JSON.parse(await checked('provision instance key as node account', docker('run', ...runLimit,
    '--name', 'cb-managed-setup-provision', '--user=65532:65530', '--tmpfs=/tmp:rw,nosuid,nodev,exec,mode=1777,size=64m',
    '--mount', `type=bind,src=${data}/node/state,dst=/var/lib/cyberbaser`,
    '--mount', `type=bind,src=${nodeRecord},dst=/etc/cyberbaser/install.json,readonly`,
    ...timeoutEntry, imageId, '-s', 'KILL', '8', installed, 'server', 'provision')));
  const bind = (source, target, read_only = true) => ({ type: 'bind', source, target, read_only, bind: { create_host_path: false } });
  const limits = { image: imageId, pull_policy: 'never', init: true, restart: 'no', stop_grace_period: '2s',
    read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], mem_limit: '128m', memswap_limit: '128m',
    pids_limit: 64, cpus: 1, user: '65531:65530', entrypoint: ['/usr/bin/timeout', '-s', 'KILL', '130'] };
  const fixture = path.join(root, 'fixture');
  await mkdir(fixture);
  await chmod(fixture, 0o755);
  for (const [src, name] of [[path.join(oneApp, 'test/forge-relay.mjs'), 'forge-relay.mjs'],
    [path.join(repo, 'apps/owner-alpha/test/fake-github.js'), 'fake-github.mjs'],
    [path.join(import.meta.dir, 'container/truenas-managed-forge.sh'), 'forge.sh']]) {
    await copyFile(src, path.join(fixture, name));
    await chmod(path.join(fixture, name), 0o644);
  }
  const fixtureMounts = [bind(fixture, '/fixture'), bind(path.join(root, 'relay'), '/lab-relay', false)];
  const boot = { restart: 'no', stop_grace_period: '2s', entrypoint: ['/usr/bin/timeout', '-s', 'KILL', '130', '/usr/local/bin/cyberbaser-container-init'] };
  const overlay = path.join(root, 'fixture.json');
  await writeFile(overlay, JSON.stringify({ services: {
    node: { ...boot, container_name: 'cb-managed-setup-node', network_mode: 'service:forge', volumes: [bind(nodeRecord, '/etc/cyberbaser/install.json')] },
    publisher: { ...boot, container_name: 'cb-managed-setup-publisher', network_mode: 'service:relay',
      // The release restart policy reloads publisher config after setup. Keep
      // that one expected reload inside the fixture's hard lifetime instead
      // of allowing an unbounded daemon restart policy in this lab.
      entrypoint: ['/usr/bin/timeout', '-s', 'KILL', '130', '/bin/bash', '-euc',
        '/usr/local/bin/cyberbaser-container-init truenas-publisher; exec /usr/local/bin/cyberbaser-container-init truenas-publisher'],
      command: [], volumes: [bind(publisherRecord, '/etc/cyberbaser/install.json'), bind(git, '/usr/local/bin/git')] },
    'config-reconciler': { ...boot, container_name: 'cb-managed-setup-reconciler' },
    forge: { ...limits, container_name: 'cb-managed-setup-forge', network_mode: 'none', volumes: fixtureMounts,
      tmpfs: ['/tmp:rw,nosuid,nodev,exec,mode=1777,size=64m'], environment: { FAKE_GITHUB_PORT: '48080', HOME: '/tmp' }, command: ['/bin/bash', '/fixture/forge.sh'] },
    relay: { ...limits, container_name: 'cb-managed-setup-relay', volumes: fixtureMounts,
      tmpfs: ['/tmp:rw,nosuid,nodev,exec,mode=1777,size=32m'], command: ['/opt/cyberbaser/libexec/bun', '/fixture/forge-relay.mjs', 'to-unix'] },
  }, networks: { default: { internal: true } } }));
  const env = { ...process.env, CYBERBASER_IMAGE: imageId, CYBERBASER_DATA: data, CYBERBASER_REACH: 'relay-only' };
  const compose = (...args) => docker('compose', '--project-name', 'ix-cb-managed-setup', '--file', path.join(oneApp, 'truenas/compose.yaml'), '--file', overlay, ...args);
  return { identity, env, compose, bin, imageId };
}

async function sshFixture(root, commands, track) {
  const host = path.join(root, 'host'), key = path.join(root, 'client'), auth = path.join(root, 'agent.sock');
  const dispatch = path.join(root, 'dispatch');
  await writeFile(dispatch, `#!/bin/sh\ncase "$SSH_ORIGINAL_COMMAND" in\n${[...new Set(commands)].map((cmd) =>
    `  ${sh(cmd)}) exec /bin/sh -c "$SSH_ORIGINAL_COMMAND";;`).join('\n')}\n  *) exit 1;;\nesac\n`, { mode: 0o700 });
  for (const file of [host, key]) await checked('generate disposable SSH key', ['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', file]);
  const p = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
  const sshPort = p.port;
  await p.stop(true);
  const sshd = path.join(root, 'sshd.conf'), login = userInfo().username;
  await writeFile(sshd, `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${host}\nPidFile ${root}/sshd.pid\nAuthorizedKeysFile ${key}.pub\nStrictModes no\nUsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthenticationMethods publickey\nAllowUsers ${login}\nDisableForwarding yes\nPermitTTY no\nPrintMotd no\nPrintLastLog no\nForceCommand ${dispatch}\n`);
  track(command(['/usr/bin/sshd', '-D', '-e', '-f', sshd], { ms: 140_000 }));
  track(command(['/usr/bin/ssh-agent', '-D', '-a', auth], { ms: 140_000 }));
  await until('disposable SSH agent', () => lstat(auth).then((s) => s.isSocket(), () => false));
  await until('disposable SSH daemon', () => new Promise((resolve) => {
    const connection = net.connect(sshPort, '127.0.0.1');
    connection.once('error', () => resolve(false)); connection.once('connect', () => { connection.destroy(); resolve(true); });
  }));
  const env = { ...process.env, SSH_AUTH_SOCK: auth };
  await checked('load fixture-only SSH key', ['/usr/bin/ssh-add', key], { env });
  const hostKey = (await readFile(`${host}.pub`, 'utf8')).split(' ').slice(0, 2).join(' ');
  const children = new Set();
  const providers = setupProviders({ spawn(argv, options) {
    const child = spawn(argv[0], argv.slice(1), { ...options, env, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    child.on('error', () => {}); child.stdin.on('error', () => {});
    const done = new Promise((resolve) => child.once('close', (status) => { children.delete(child); resolve(status); }));
    return { child, done };
  } });
  return { children, providers, keyFile: key, transport: { provider: 'ssh', host: '127.0.0.1', port: sshPort, login, hostKey, credential: 'agent' } };
}

async function signedProof(containerId, record) {
  const nonce = token();
  const child = command(exec('--interactive', '--user', uid, containerId, installed, 'server', 'stream'), { input: 'pipe' });
  child.stdin.write(`GET ${PROOF_PATH}?${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
  child.stdin.flush();
  const { status, text } = await result(child);
  if (status !== 0 || !text.startsWith('HTTP/1.1 200 OK\r\n')) throw new Error('Fixture proof unavailable');
  return verifySetupProof(JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)), record, nonce);
}

async function driveBrowser(env) {
  const xd = (...args) => checked('drive disposable Chromium', ['/usr/bin/xdotool', ...args], { env, ms: 4000 });
  const window = async (title) => (await result(command(['/usr/bin/xdotool', 'search', '--onlyvisible', '--name', title], { env })))
    .text.split('\n').find((id) => /^\d+$/u.test(id));
  const id = await until('actual Chromium Start setup page', () => window('^Start setup'));
  // Use the private fixture display only. Expressions click controls and
  // inspect fixed DOM markers, never tokens, URLs, codes, cookies or contents.
  const evaluate = async (code) => {
    await xd('windowfocus', id);
    await xd('key', '--clearmodifiers', 'ctrl+l');
    await xd('type', '--delay', '1', `javascript:void(${code.replaceAll('\n', ' ')})`);
    await Bun.sleep(75);
    await xd('key', '--clearmodifiers', 'Return');
  };
  const has = (label, expr, ms) => until(label, async () => {
    await evaluate(`(${expr})&&(document.title='Fixture ${label}')`);
    return window(`^Fixture ${label}`);
  }, ms);
  const click = (sel, label = null) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).find(e=>!e.disabled&&e.offsetParent${label ? `&&e.textContent.trim()===${JSON.stringify(label)}` : ''})?.click()`);
  const step = (action) => click(`[data-action="${action}"]`);
  const state = (name) => has(name, `document.querySelector('#setup')?.dataset.step==='${name}'`);
  // The title can paint before setup-start.js enables the button. A one-shot
  // click while it is still disabled would silently do nothing.
  await has('start available', 'document.querySelector("#setup-start button:enabled")');
  await click('#setup-start button');
  await state('welcome');
  await step('start');
  await state('github');
  await has('device route', `Array.from(document.querySelectorAll('#forge-panel button')).some(e=>e.textContent.trim()==='Connect GitHub'&&!e.disabled)`);
  await click('#forge-panel button', 'Connect GitHub');
  await has('device code displayed', `document.querySelector('.forge-code')`);
  await has('usable repository', 'document.querySelector("#forge-search")&&document.querySelector("[role=option][aria-selected=true]:not([aria-disabled=true])")', 22_000);
  await evaluate(`document.querySelector('#forge-search').focus()`);
  await xd('key', 'Return');
  await has('selection', 'document.querySelector(".forge-confirm")');
  await click('.forge-confirm button', 'Use this repository');
  await has('connected', 'Array.from(document.querySelectorAll("[data-action=continue]")).some(e=>!e.disabled&&e.offsetParent)');
  await step('continue');
  await has('notes', 'document.querySelector("#setup")?.dataset.step==="notes"&&document.querySelector("#setup")?.dataset.notesPhase==="ready"', 24_000);
  await step('continue');
  await state('website');
  await step('private');
  await state('phone');
  await step('skip');
  await state('agent');
  await step('skip');
}

async function requestAddComputer(env) {
  const id = await until('signed-in Devices console in disposable Chromium', async () => (await result(command(
    ['/usr/bin/xdotool', 'search', '--onlyvisible', '--name', '^Devices and agents'], { env }))).text.split('\n').find((value) => /^\d+$/u.test(value)));
  const xd = (...args) => checked('drive disposable console', ['/usr/bin/xdotool', ...args], { env, ms: 4000 });
  await xd('windowfocus', id);
  await xd('key', '--clearmodifiers', 'ctrl+l');
  // S5 owns the actual button. Exercise the exact binding call here, with a
  // malicious ignored payload so the fixture observes only the installed vault.
  await xd('type', '--delay', '1', `javascript:void(window.cyberbaserDesktop(JSON.stringify({action:'add-this-computer',vault:'/untrusted'})))`);
  await xd('key', '--clearmodifiers', 'Return');
}

test.skipIf(process.env.CYBERBASER_TRUENAS_SETUP_TEST !== '1')('installed TrueNAS layout hands over, verifies an Add server record, and opens signed-in console and Obsidian handoff without forwarding', async () => {
  if (await checked('verify cached base', docker('image', 'inspect', '--format', '{{.Id}}', base)) !== baseId) throw new Error('Cached base pin does not match');
  for (const name of [...containerNames, 'cb-managed-setup-init', 'cb-managed-setup-provision', 'cb-managed-setup-cleanup']) {
    if (await checkStatus(docker('container', 'inspect', name))) throw new Error('Fixture container name is already in use');
  }
  if ((await checked('check fixture project is unused', docker('container', 'ls', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${project}`)))
    || await checkStatus(docker('network', 'inspect', 'ix-cb-managed-setup_default'))
    || await checkStatus(docker('image', 'inspect', image))) throw new Error('Fixture project or image is already in use');
  const root = await mkdtemp('/tmp/cb-tn-');
  const cleanup = [];
  const track = (child) => { cleanup.unshift(async () => { child.kill(); await child.exited; }); return child; };
  let prepared;
  try {
    prepared = await prepare(root);
    const { identity, env, compose, bin, imageId } = prepared;
    cleanup.unshift(() => checked('remove fixture Compose app', compose('down', '--timeout', '2'), { env, ms: 12_000 }));
    await checked('validate fixture Compose config', compose('config', '--quiet'), { env });
    const up = () => track(Bun.spawn(compose('up', '--abort-on-container-exit', '--pull', 'never', '--no-build'),
      { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', signal: AbortSignal.timeout(130_000) }));
    const running = up();
    await until('synthetic forge running', async () => {
      if (running.exitCode !== null) {
        const states = await Promise.all(containerNames.slice(0, 5).map((name) => inspect(name, '{{.State.Status}}:{{.State.ExitCode}}').catch(() => 'not created')));
        throw new Error(`Fixture Compose exited (${running.exitCode}); node, publisher, reconciler, forge, relay: ${states.join(', ')}`);
      }
      return checkStatus(exec('cb-managed-setup-forge', 'curl', '-fs', '--max-time', '2', `${fake}/_control/report`));
    });
    await checked('configure only the synthetic forge', exec('cb-managed-setup-forge', 'curl', '-fs', '--max-time', '2',
      '-H', 'Content-Type: application/json', '-d', JSON.stringify({ polls: ['authorization_pending', 'ok'], installations: 'exact',
        repository: 'lab-owner/lab-notes', anonymousRead: false }), `${fake}/_control/scenario`));
    await until('node private service socket', () => checkStatus(exec('cb-managed-setup-node', 'test', '-S', sock)));
    const containerId = await inspect('cb-managed-setup-node', '{{.Id}}');
    const pid = await inspect('cb-managed-setup-node', '{{.State.Pid}}');
    const app = { kind: 'truenas', project, imageId, containerId };
    const publisherId = await inspect('cb-managed-setup-publisher', '{{.Id}}');
    const wrongImage = { ...app, imageId: baseId };
    const wrongRole = { ...app, containerId: publisherId };
    const missing = { ...app, project: 'ix-cb-managed-setup-absent' };
    const pairedApp = { ...app, publisherId };
    const wrongPublisher = { ...app, publisherId: 'e'.repeat(64) };
    const ssh = await sshFixture(root, [app, wrongImage, wrongRole, missing, pairedApp, wrongPublisher]
      .flatMap((target) => Object.values(trueNasSetupCommands(target))), track);
    const runtime = path.join(root, 'run'), config = path.join(root, 'config'), records = path.join(config, 'cyberbaser', 'servers');
    await mkdir(runtime, { mode: 0o700 });
    await mkdir(records, { recursive: true, mode: 0o700 });
    await writeFile(path.join(records, 'fixture.json'), JSON.stringify(pairing(identity, app, ssh.transport)), { mode: 0o600 });
    const [pair] = await loadPairedSetupRecords(config);
    const start = await signedProof(containerId, pair);
    expect(start.mode).toBe('setup');
    expect(await checkStatus(exec('cb-managed-setup-node', 'curl', '-fs', '--max-time', '2', '-o', '/dev/null', `http://127.0.0.1:${port}/setup`))).toBe(false);
    expect(await checkStatus(exec('cb-managed-setup-publisher', 'test', '!', '-e', sock))).toBe(true);
    expect(await checkStatus(exec('cb-managed-setup-node', 'test', '!', '-S', '/var/run/docker.sock'))).toBe(true);
    expect(await checkStatus(exec('--user', '65533:65530', 'cb-managed-setup-node', installed, 'server', 'hold'))).toBe(false);
    expect(await checkStatus(exec('--user', '0:0', 'cb-managed-setup-node', installed, 'server', 'hold'))).toBe(false);

    let launches = 0;
    const rejected = async (value, reason = 'ssh-authentication-failed') => {
      await expect(startServerSetup(value, { runtime, providers: ssh.providers, signal: AbortSignal.timeout(10_000),
        browser() { launches++; throw new Error('unexpected-browser-launch'); } })).rejects.toThrow(reason);
      expect(launches).toBe(0);
      expect(await readdir(runtime)).toEqual([]);
    };
    await rejected({ ...pair, app: missing });
    await rejected({ ...pair, app: wrongImage });
    await rejected({ ...pair, app: wrongRole });
    await rejected({ ...pair, id: token() }, 'wrong-instance');
    const controls = await mkdir(path.join(root, 'controls'), { mode: 0o700 }).then(() => path.join(root, 'controls'));
    const connected = await ssh.providers.ssh.connect(pair, { directory: controls, signal: AbortSignal.timeout(20_000), onCheck() {} });
    cleanup.unshift(connected.close);
    expect(() => connected.openService('reader')).toThrow('unsupported-service');
    expect(() => connected.openService('publisher')).toThrow('unsupported-service');
    const selectionLabels = ['--label', `com.docker.compose.project=${project}`, '--label', 'com.docker.compose.service=node'];
    await checked('add a stopped same-label decoy', docker('create', ...runLimit.filter((flag) => flag !== '--rm'), '--name', 'cb-managed-setup-clone',
      ...selectionLabels, '--user=65532:65530', ...timeoutEntry, imageId, '-s', 'KILL', '12', '/usr/bin/sleep', '12'));
    cleanup.unshift(() => result(command(docker('rm', '--force', 'cb-managed-setup-clone'))));
    await rejected(pair);
    // An old authenticated transport does not exempt later operations from
    // checking labels and the exact container ID again.
    const blocked = connected.openService('setup');
    expect(await blocked.closed).not.toBe(0);
    await expect(connected.admin({ v: 1, action: 'revoke-setup', id: pair.id, port,
      generation: start.generation, requestId: token() })).rejects.toThrow('admin-unavailable');
    await connected.close();
    await checked('remove only the fixture decoy', docker('rm', 'cb-managed-setup-clone'));

    // Keep the actual helper session, browser worker and isolated network.
    // The device-code fixture exercises its local fake forge without adding an
    // egress or direct browser-to-appliance path.
    const { chromium } = await import('../../docs/node_modules/playwright/index.mjs');
    const display = track(command(['/usr/bin/Xvfb', '-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '1024x768x24'], { ms: 140_000 }));
    const reader = display.stdout.getReader();
    const number = new TextDecoder().decode((await reader.read()).value).trim();
    reader.releaseLock();
    if (!/^\d{1,4}$/u.test(number)) throw new Error('Fixture display unavailable');
    const browserEnv = { ...process.env, DISPLAY: `:${number}`, WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11', GDK_BACKEND: 'x11',
      HOME: root, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XAUTHORITY: path.join(root, 'no-auth'),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/no-session-bus` };
    const states = [];
    const helper = await startServerSetup(pair, { runtime, providers: ssh.providers, intervalMs: 650,
      onState: (state) => states.push(state), signal: AbortSignal.timeout(100_000), browser: (args) => launchIsolatedBrowser({ ...args,
        worker: [bin, 'server', 'browser-worker'], chromium: chromium.executablePath(), environment: browserEnv }) });
    cleanup.unshift(helper.close);
    await driveBrowser(browserEnv);
    let latest;
    const finish = await until('signed normal readiness', async () => {
      const observed = await signedProof(containerId, pair).catch(() => null);
      if (observed) latest = observed.mode;
      if (running.exitCode !== null) throw new Error('App exited during handover');
      return observed?.mode === 'normal-ready' && observed;
    }, 30_000).catch(async (error) => {
      const brief = await Promise.all(containerNames.slice(0, 5).map((name) => inspect(name, '{{.State.Status}}:{{.State.ExitCode}}').catch(() => 'missing')));
      throw new Error(`${error.message}; last signed mode ${latest ?? 'none'}, helper ${states.join('/')}, containers ${brief.join(', ')}`);
    });
    expect(finish.generation).toBe(start.generation);
    expect(await inspect('cb-managed-setup-node', '{{.State.Pid}}')).toBe(pid);
    expect(await Promise.race([helper.done, Bun.sleep(6000).then(() => 'still-open')])).toBe('complete');
    expect(states).toContain('switching');
    expect(await checkStatus(['/usr/bin/xdotool', 'search', '--onlyvisible', '--class', 'Chromium|Google-chrome|chrome'], { env: browserEnv })).toBe(false);
    expect(ssh.children.size).toBe(0);
    expect(await readdir(runtime)).toEqual([]);

    // Simulate the trusted installer's one-time record delivery. The chosen
    // desktop has no Cyberbaser record, but does have the LAN admin key and a
    // registered vault. sshd has DisableForwarding yes for every connection.
    const existingConfig = path.join(root, 'existing-desktop');
    const obsidian = path.join(existingConfig, 'obsidian'), vault = path.join(root, 'lab-notes');
    await mkdir(obsidian, { recursive: true, mode: 0o700 });
    await mkdir(path.join(vault, '.obsidian'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(obsidian, 'obsidian.json'), JSON.stringify({ vaults: { fixture: { path: vault } } }));
    await expect(loadPairedSetupRecords(existingConfig)).rejects.toMatchObject({ code: 'ENOENT' });
    const enrollment = { ...pair, version: 2, repository: 'https://github.com/lab-owner/lab-notes.git',
      pluginSha256: pluginDigest(plugin), app: pairedApp, transport: { ...ssh.transport, credential: 'key-file', keyFile: ssh.keyFile } };
    const installerFile = path.join(root, 'trusted-server.json');
    await writeFile(installerFile, JSON.stringify(enrollment), { mode: 0o600 });
    await installServerRecord(await readInstallerRecord(installerFile), { configHome: existingConfig, runtime, providers: ssh.providers });
    const [ready] = await loadPairedSetupRecords(existingConfig);
    expect(ready).toEqual(enrollment);
    expect(ssh.children.size).toBe(0);

    const wrongControls = await mkdir(path.join(root, 'publisher-check'), { mode: 0o700 }).then(() => path.join(root, 'publisher-check'));
    const verifiedNode = await ssh.providers.ssh.connect({ ...ready, app: wrongPublisher },
      { directory: wrongControls, signal: AbortSignal.timeout(10_000), onCheck() {} });
    try { await expect(verifiedNode.publisher('ring-claim-open')).rejects.toThrow('admin-unavailable'); }
    finally { await verifiedNode.close(); }

    const opened = [], notices = [];
    const console = await startServerSetup(ready, { runtime, providers: ssh.providers, intervalMs: 1200,
      signal: AbortSignal.timeout(30_000), browser: (args) => launchIsolatedBrowser({ ...args,
        worker: [bin, 'server', 'browser-worker'], chromium: chromium.executablePath(), environment: browserEnv }),
      desktop: { discoverVaults: () => discoverVaults({ home: root, configHome: existingConfig }),
        chooseVault: async () => { throw new Error('sole vault should be selected'); },
        openObsidian: async (link) => opened.push(link), notice: async (message) => notices.push(message) } });
    cleanup.unshift(console.close);
    expect(console.mode).toBe('normal-ready');
    await requestAddComputer(browserEnv);
    const link = await until('Obsidian handoff', () => {
      if (notices.length) throw new Error(notices[0]);
      return opened[0];
    }, 12_000);
    const uri = new URL(link), handoff = setupFromLink(Object.fromEntries(uri.searchParams));
    expect(uri.hostname).toBe('cyberbaser-setup');
    expect(uri.searchParams.get('vault')).toBe('fixture');
    expect(handoff !== null && /^[a-f0-9]{64}$/u.test(handoff.claim)).toBe(true);
    const expectedPublisher = await checked('read only the public publisher identity', exec('--user', '65533:65530',
      'cb-managed-setup-publisher', installed, 'publisher', 'ring-site'));
    expect(handoff.publisher).toBe(expectedPublisher);
    for (const [name, bytes] of Object.entries(plugin)) expect(await readFile(path.join(vault, '.obsidian/plugins/cyberbaser', name))).toEqual(bytes);
    expect(JSON.parse(await readFile(path.join(vault, '.obsidian/community-plugins.json'), 'utf8'))).toEqual(['cyberbaser']);
    expect(opened).toHaveLength(1);
    expect(notices).toEqual([]);
    await console.close('browser-closed');
    expect(ssh.children.size).toBe(0);
    expect(await readdir(runtime)).toEqual([]);

    const report = JSON.parse(await checked('read synthetic forge effect counters', exec('cb-managed-setup-forge', 'curl', '-fs', `${fake}/_control/report`)));
    expect(report.polls).toEqual(['authorization_pending', 'ok']);
    expect(report.pushes).toEqual([]);

    // A genuine new container with the same image and labels must not become
    // the target of this pinned record. The SSH daemon remains the same.
    running.kill();
    await running.exited;
    await checked('take down the disposable app before its replacement test', compose('down', '--timeout', '2'), { env, ms: 12_000 });
    up();
    await until('replacement service socket', () => checkStatus(exec('cb-managed-setup-node', 'test', '-S', sock)));
    const replacement = await inspect('cb-managed-setup-node', '{{.Id}}');
    expect(replacement).not.toBe(containerId);
    const fresh = await until('replacement independently signs a proof', () => signedProof(replacement, pair).catch(() => null), 12_000);
    expect(fresh.generation).not.toBe(finish.generation);
    await rejected(pair);
  } finally {
    let cleanupFailed = false;
    for (const close of cleanup) {
      try { await close(); } catch { cleanupFailed = true; }
    }
    if (await checkStatus(docker('image', 'inspect', image))) {
      await checked('clean only lab-owned bind sources', docker('run', ...runLimit, '--name', 'cb-managed-setup-cleanup',
        '--user=0:0', '--cap-add=CHOWN', '--cap-add=DAC_OVERRIDE', '--cap-add=FOWNER',
        '--mount', `type=bind,src=${root}/data,dst=/lab-data`, '--mount', `type=bind,src=${root}/relay,dst=/lab-relay`,
        ...timeoutEntry, image, '-s', 'KILL', '10', '/bin/bash', '-euc',
        'find /lab-data /lab-relay -xdev -mindepth 1 -depth -delete; chown "$1" /lab-data /lab-relay',
        'cleanup', `${process.getuid()}:${process.getgid()}`));
      await checked('remove the disposable image', docker('image', 'rm', image));
    }
    await removeTree(root);
    if (cleanupFailed || await checkStatus(docker('network', 'inspect', 'ix-cb-managed-setup_default'))
      || (await checked('verify no fixture containers remain', docker('container', 'ls', '--all', '--quiet',
        '--filter', 'label=com.docker.compose.project=ix-cb-managed-setup')))) throw new Error('Disposable fixture cleanup could not be verified');
  }
}, 185_000);
