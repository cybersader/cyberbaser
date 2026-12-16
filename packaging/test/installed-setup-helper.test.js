// Opt-in: a native systemd install in networkless Fedora, pinned OpenSSH,
// and the production helper session with its packaged Chromium worker on a
// disposable Xvfb display. No readiness stub or browser egress exception.
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { launchIsolatedBrowser } from '../src/setup-browser.js';
import { loadPairedSetupRecords } from '../src/setup-desktop.js';
import { startServerSetup } from '../src/setup-session.js';
import { setupProviders } from '../src/setup-transport.js';
import { lstat, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';
import { PROOF_PATH, token, verifySetupProof } from '../../apps/owner-alpha/src/setup-management.js';

const seed = process.env.CYBERBASER_QUARTZ_SEED_ARCHIVE;
const enabled = process.env.CYBERBASER_INSTALLED_SETUP_TEST === '1';
const repo = path.resolve(import.meta.dir, '../..');
const image = 'localhost/cyberbaser-install-test:fedora44';
const installed = '/opt/cyberbaser/bin/cyberbaser';
const port = 4317;

function run(argv, { env = process.env, ms = 12_000 } = {}) {
  return Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    signal: AbortSignal.timeout(ms) });
}
async function result(child) {
  const [status, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { status, text: text.trim() };
}
async function checked(label, argv, options) {
  const { status, text } = await result(run(argv, options));
  if (status !== 0) {
    const stage = text.split('\n').filter((line) => /^fixture-install-(?:line=\d+|reason=[A-Za-z 0-9=_/:-]+)$/u.test(line)).join('; ');
    throw new Error(`${label} failed (exit ${status}${stage ? `; ${stage}` : ''})`);
  }
  return text;
}
async function until(label, fn, ms = 15_000) {
  const limit = Date.now() + ms;
  do {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(100);
  } while (Date.now() < limit);
  throw new Error(`Fixture timed out: ${label}`);
}
const shellWord = (text) => `'${text.replaceAll("'", "'\\''")}'`;

function socketReady(file) { return lstat(file).then((s) => s.isSocket(), () => false); }
async function ephemeralPort() {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop(true);
  return port;
}
async function connectable(port) {
  return new Promise((resolve) => {
    const conn = net.connect(port, '127.0.0.1');
    conn.once('connect', () => { conn.destroy(); resolve(true); });
    conn.once('error', () => resolve(false));
  });
}

test.skipIf(!enabled)('packaged desktop helper waits for the installed native node and then disconnects', async () => {
  if (!seed || !(await lstat(seed)).isFile()) throw new Error('Set CYBERBASER_QUARTZ_SEED_ARCHIVE to the pinned seed archive');
  const { chromium } = await import('../../docs/node_modules/playwright/index.mjs');
  const chrome = chromium.executablePath();
  if (!(await lstat(chrome)).isFile()) throw new Error('Install the project Playwright Chromium first');
  // Unix socket paths must be short. Everything here is disposable; a
  // container lifetime is also enforced by Podman if the parent is killed.
  const root = await mkdtemp('/tmp/cb-native-');
  const name = `cb-managed-${path.basename(root).slice(-6).toLowerCase()}`;
  const bin = path.join(root, 'cyberbaser');
  const dist = path.join(root, 'dist');
  const runtime = path.join(root, 'run');
  const config = path.join(root, 'config');
  const records = path.join(config, 'cyberbaser', 'servers');
  const host = path.join(root, 'host');
  const key = path.join(root, 'client');
  const auth = path.join(root, 'agent.sock');
  const fixture = path.join(import.meta.dir, 'container', 'managed-setup-fixture.sh');
  const exec = (...args) => ['podman', 'exec', name, ...args];
  const asNode = (action) => ['setpriv', '--reuid=cyberbaser', '--regid=cyberbaser-share', '--clear-groups', '--', installed, 'server', action];
  const cleanup = [];
  const track = (child) => { cleanup.unshift(async () => { child.kill(); await child.exited; }); return child; };
  try {
    await Promise.all([mkdir(dist), mkdir(runtime, { mode: 0o700 }), mkdir(records, { recursive: true, mode: 0o700 })]);
    // Keep the build's embedded resources out of the shared worktree's dist.
    const packaging = path.join(repo, 'packaging');
    await checked('compile packaged runtime', ['/usr/bin/bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev',
      '--bind', root, root, '--overlay-src', packaging, '--tmp-overlay', packaging,
      '--bind', dist, path.join(packaging, 'dist'), '--setenv', 'TMPDIR', root, '--',
      process.execPath, path.join(repo, 'packaging/build.js'), '--outfile', bin], { ms: 45_000 });
    cleanup.unshift(() => result(run(['podman', 'rm', '-f', '--ignore', name])));
    await checked('start disposable systemd fixture', ['podman', 'run', '--detach', '--name', name, '--pull=never', '--network=none',
      '--systemd=always', '--security-opt=label=disable', '--cap-add=SYS_ADMIN', '--cap-add=SYS_PTRACE',
      '--memory=1450m', '--memory-swap=1450m',
      '--cpus=2', '--pids-limit=1024', '--cgroup-parent=heavy-builds.slice', '--timeout=175', '--stop-timeout=3',
      '--volume', `${bin}:/test/cyberbaser:ro`, '--volume', `${path.resolve(seed)}:/test/quartz-seed.tar.zst:ro`,
      '--volume', `${path.join(dist, 'render-offline')}:/test/render-offline:ro`,
      '--volume', `${fixture}:/test/fixture.sh:ro`,
      '--volume', `${path.join(repo, 'apps/owner-alpha/test/fake-github.js')}:/test/fake-github.mjs:ro`, image], { ms: 25_000 });
    await checked('install managed native node', exec('/usr/bin/timeout', '-s', 'KILL', '55', '/bin/bash', '/test/fixture.sh'), { ms: 58_000 });
    await until('managed private socket', async () => (await result(run(exec('test', '-S', '/var/lib/cyberbaser/setup/management/service.sock')))).status === 0);
    const publicIdentity = JSON.parse(await checked('read installer identity', exec(...asNode('provision'))));
    const nodePid = () => checked('read systemd node PID', exec('systemctl', 'show', '--value', '-p', 'MainPID', 'cyberbaser-node.service'));
    const before = await nodePid();
    expect(Number(before)).toBeGreaterThan(0);

    // Observe signed modes independently, via the exact installed connector.
    async function proof() {
      const nonce = token();
      const child = Bun.spawn(['podman', 'exec', '-i', name, ...asNode('stream')], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
        signal: AbortSignal.timeout(5000) });
      child.stdin.write(`GET ${PROOF_PATH}?${nonce} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      child.stdin.flush();
      const { text, status } = await result(child);
      if (status !== 0 || !text.startsWith('HTTP/1.1 200 OK\r\n')) throw new Error(`Installed proof request failed (${status})`);
      const frame = JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4));
      return verifySetupProof(frame, { ...publicIdentity, port }, nonce);
    }
    const start = await proof();
    expect(start.mode).toBe('setup');
    expect((await result(run(exec('curl', '-fs', '--max-time', '2', `http://127.0.0.1:${port}/setup`)))).status).not.toBe(0);

    // The fixture SSH credential can only run three constant commands in this
    // one disposable container. The helper sees the ordinary installed paths.
    for (const file of [host, key]) await checked('generate fixture SSH key', ['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', file]);
    const sshPort = await ephemeralPort();
    const login = userInfo().username;
    const dispatch = path.join(root, 'dispatch');
    const reached = path.join(root, 'reached');
    await writeFile(dispatch, `#!/bin/sh\ncase "$SSH_ORIGINAL_COMMAND" in\n${['hold', 'stream', 'admin'].map((action) =>
      `  ${shellWord(`${installed} server ${action}`)}) printf '%s\\n' ${action} >> ${shellWord(reached)}; exec ${['/usr/bin/podman', 'exec', '-i', name, ...asNode(action)].map(shellWord).join(' ')};;`).join('\n')}\n  *) exit 1;;\nesac\n`, { mode: 0o700 });
    const sshd = path.join(root, 'sshd.conf');
    await writeFile(sshd, `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${host}\nPidFile ${root}/sshd.pid\nAuthorizedKeysFile ${key}.pub\nStrictModes no\nUsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthenticationMethods publickey\nAllowUsers ${login}\nDisableForwarding yes\nPermitTTY no\nPrintMotd no\nPrintLastLog no\nForceCommand ${dispatch}\n`);
    track(run(['/usr/bin/sshd', '-D', '-e', '-f', sshd], { ms: 180_000 }));
    track(run(['/usr/bin/ssh-agent', '-D', '-a', auth], { ms: 180_000 }));
    await until('fixture SSH agent', () => socketReady(auth));
    await until('fixture SSH daemon', () => connectable(sshPort));
    const env = { ...process.env, SSH_AUTH_SOCK: auth };
    await checked('load fixture SSH key', ['/usr/bin/ssh-add', key], { env });
    const hostKey = (await readFile(`${host}.pub`, 'utf8')).split(' ').slice(0, 2).join(' ');
    await writeFile(path.join(records, 'fixture.json'), JSON.stringify({ version: 1, name: 'Fixture server', ...publicIdentity,
      port, app: 'native', transport: { provider: 'ssh', host: '127.0.0.1', port: sshPort, hostKey, login, credential: 'agent' } }), { mode: 0o600 });

    const display = track(run(['/usr/bin/Xvfb', '-displayfd', '1', '-nolisten', 'tcp', '-screen', '0', '1024x768x24'], { ms: 180_000 }));
    const displayReader = display.stdout.getReader();
    const number = new TextDecoder().decode((await displayReader.read()).value).trim();
    displayReader.releaseLock();
    if (!/^\d{1,4}$/u.test(number)) throw new Error('Fixture display was not allocated');
    Object.assign(env, { DISPLAY: `:${number}`, WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11', GDK_BACKEND: 'x11',
      HOME: root, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XAUTHORITY: path.join(root, 'no-auth'),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/no-session-bus` });
    // Host Chromium comes from the project cache (not /usr/bin). Invoke the
    // real helper session with the compiled private browser worker directly.
    const controller = new AbortController();
    const sshChildren = new Set();
    const providers = setupProviders({ spawn(argv) {
      const child = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] });
      child.once('error', () => {});
      child.stdin.on('error', () => {});
      const done = new Promise((resolve) => child.once('close', (code) => { sshChildren.delete(child); resolve(code); }));
      sshChildren.add(child);
      return { child, done };
    } });
    const [pair] = await loadPairedSetupRecords(config);
    const states = [];
    const helper = await startServerSetup(pair, { runtime, providers, signal: controller.signal, intervalMs: 250,
      onState: (state) => states.push(state), browser: (args) => launchIsolatedBrowser({ ...args,
        worker: [bin, 'server', 'browser-worker'], chromium: chrome, environment: env }) });
    cleanup.unshift(helper.close);
    const xd = (label, ...args) => checked(label, ['/usr/bin/xdotool', ...args], { env, ms: 5000 });
    const window = async (title, cls) => (await result(run(['/usr/bin/xdotool', 'search', '--onlyvisible', cls, title], { env, ms: 3000 })))
      .text.split('\n').find((id) => /^\d+$/u.test(id));
    const id = await until('actual helper opens Chromium Start setup', () => window('^Start setup', '--name'));
    // The virtual display has no other browser. Drive real page buttons via
    // the address bar; test expressions never read secrets or add authorities.
    async function evaluate(code) {
      await xd('focus fixture Chromium', 'windowfocus', id);
      await xd('focus address bar', 'key', '--clearmodifiers', 'ctrl+l');
      await xd('type fixture command', 'type', '--delay', '1', `javascript:void(${code.replaceAll('\n', ' ')})`);
      await Bun.sleep(75);
      await xd('run fixture command', 'key', '--clearmodifiers', 'Return');
    }
    async function click(selector, label) {
      const condition = label ? `e.textContent.trim()===${JSON.stringify(label)}&&` : '';
      await evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>${condition}!e.disabled&&e.offsetParent)?.click()`);
    }
    async function step(action) { await click(`[data-action="${action}"]`); }
    const page = async (label, title) => until(label, () => window(title, '--name'));
    await click('#setup-start button');
    await page('setup session after deliberate Start click', '^Welcome');
    await Bun.sleep(200);
    await step('start');
    await page('wizard moves to Connect GitHub', '^Connect GitHub');
    // Set a recognizable title from the real DOM, without reading browser
    // cookies, process arguments, form inputs, or the helper's private pipe.
    async function has(label, expression, timeout) {
      await until(label, async () => {
        await evaluate(`(${expression})&&(document.title="Fixture ${label}")`);
        return window(`^Fixture ${label}`, '--name');
      }, timeout);
    }
    await has('github', 'document.querySelector("#setup")?.dataset.step==="github"&&Array.from(document.querySelectorAll("#forge-panel button")).some(e=>e.textContent.trim()==="Connect GitHub")');
    try {
      await until('device code', async () => {
        await evaluate(`document.querySelector('.forge-code')?(document.title='Fixture device code'):
          Array.from(document.querySelectorAll('#forge-panel button')).find(e=>!e.disabled&&e.textContent.trim()==='Connect GitHub')?.click()`);
        return window('^Fixture device code', '--name');
      });
      await has('repository', 'document.querySelector("#forge-search")&&document.querySelector("[role=option]")', 22_000);
    } catch {
      const report = JSON.parse(await checked('check fixture forge progress', exec('curl', '-fs', 'http://127.0.0.1:48080/_control/report')));
      const polls = Array.isArray(report.polls) ? report.polls.filter((s) => ['authorization_pending', 'ok'].includes(s)) : [];
      const began = Array.isArray(report.routes) && report.routes.some((r) => /\/login\/device\/code$/u.test(r));
      await evaluate('document.title=document.querySelector(".forge-problem")?"Fixture error":"Fixture no error"');
      const state = (await window('^Fixture error', '--name')) ? 'error displayed' : 'no observed error';
      throw new Error(`Fixture did not reach repository picker (device request: ${began}; synthetic polls: ${polls.join(', ') || 'none'}; ${state})`);
    }
    await has('usable repository', 'document.querySelector("[role=option][aria-selected=true]:not([aria-disabled=true])")');
    await evaluate('document.querySelector("#forge-search").focus()');
    await xd('select fixture repository', 'key', 'Return');
    await has('selection', 'document.querySelector(".forge-confirm")');
    await click('.forge-confirm button', 'Use this repository');
    await has('connected', 'Array.from(document.querySelectorAll("[data-action=continue]")).some(e=>!e.disabled&&e.offsetParent)');
    await step('continue');
    await has('notes', 'document.querySelector("#setup")?.dataset.step==="notes"&&document.querySelector("#setup")?.dataset.notesPhase==="ready"', 35_000);
    await step('continue');
    await has('website', 'document.querySelector("#setup")?.dataset.step==="website"');
    await step('private');
    await has('phone', 'document.querySelector("#setup")?.dataset.step==="phone"');
    await step('skip');
    await has('agent', 'document.querySelector("#setup")?.dataset.step==="agent"');
    await step('skip');
    let finish;
    try {
      finish = await until('authenticated installed runtime normal ready', async () => {
        const observed = await proof().catch(() => null);
        return observed?.mode === 'normal-ready' && observed;
      }, 32_000);
    } catch {
      const journal = await checked('read native handover diagnostic', exec('journalctl', '-u', 'cyberbaser-node.service', '--no-pager', '-o', 'cat'));
      const reasons = [...new Set(journal.match(/(?:Cyberbaser could not start after setup(?:: [a-z0-9-]+)?|owner-alpha failed(?:: [a-z0-9-]+)?|Cyberbaser could not resume an earlier job|status=\d+\/[A-Z]+|[a-z-]+-invalid|renderer-offline-failed|Could not enforce renderer Landlock isolation)/gu))];
      throw new Error(`Installed handover did not reach ready (same PID: ${await nodePid() === before}; ${reasons.join(', ') || 'no known failure reported'})`);
    }
    expect(finish.generation === start.generation).toBe(true);
    expect(await nodePid()).toBe(before);
    expect(await Promise.race([helper.done, Bun.sleep(8_000).then(() => 'still-open')])).toBe('complete');
    expect(states).toContain('switching');
    expect(await window('Chromium|Google-chrome|chrome', '--class')).toBeUndefined();
    expect(sshChildren.size).toBe(0);
    expect(await readdir(runtime)).toEqual([]);
    const report = JSON.parse(await checked('check fixture forge effects', exec('curl', '-fs', 'http://127.0.0.1:48080/_control/report')));
    expect(report.polls).toEqual(['authorization_pending', 'ok']);
    expect(report.pushes).toEqual([]);
    const ownerStatus = await checked('read normal owner HTTP status without a session',
      exec('curl', '-sS', '--max-time', '3', '-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${port}/owner/review`));
    expect(ownerStatus).toBe('403');
    expect(await nodePid()).toBe(before);

    // The installed service's cold normal branch also retains this instance
    // key, but a restarted node must not present itself as the old generation.
    await checked('restart the disposable normal node', exec('systemctl', 'restart', 'cyberbaser-node.service'));
    const restarted = await until('installed cold normal readiness', async () => {
      const current = await proof().catch(() => null);
      return current?.mode === 'normal-ready' && current;
    });
    expect(restarted.generation !== start.generation).toBe(true);
    expect(await nodePid()).not.toBe(before);
  } finally {
    for (const close of cleanup) await close();
    await removeTree(root);
  }
}, 180_000);
