// The host exposes only two private Unix bridges to the browser namespace.
// No host TCP port is bound. The namespace has loopback and no network device
// connected to the host; outbound GitHub HTTPS uses a narrow CONNECT bridge.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isToken } from '../../apps/owner-alpha/src/setup-management.js';

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, resolve);
  });
}

export async function socketBridge(directory, file, connect) {
  const clients = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    client.on('error', () => client.destroy());
    if (clients.size >= 32) return client.destroy();
    clients.add(client);
    client.once('close', () => clients.delete(client));
    try { connect(client); } catch { client.destroy(); }
  });
  await listen(server, path.join(directory, file));
  return async () => {
    for (const client of clients) client.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
}

export function bridgeStream(client, remote) {
  remote.output.on('error', () => client.destroy());
  remote.input.on('error', () => client.destroy());
  remote.closed.then(() => { if (!client.destroyed && !remote.output.readableEnded) client.destroy(); });
  client.once('close', () => remote.close());
  client.pipe(remote.input);
  remote.output.pipe(client);
  client.resume();
  remote.output.resume(); // the challenge reader paused the SSH stdout
}

const GITHUB = new Set(['github.com:443', 'github.githubassets.com:443', 'avatars.githubusercontent.com:443']);
function publicIpv4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return net.isIPv4(ip) && a > 0 && a < 224 && ![10, 127].includes(a)
    && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254)
    && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 || b === 88 && c === 99))
    && !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113);
}

export function githubConnect(client) {
  let header = Buffer.alloc(0);
  const timer = setTimeout(() => client.destroy(), 12_000).unref();
  client.once('close', () => clearTimeout(timer));
  client.on('data', async function first(chunk) {
    if (header.length + chunk.length > 8192) return client.destroy();
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf('\r\n\r\n');
    if (end === -1) return;
    client.off('data', first);
    client.pause();
    const request = /^CONNECT ([a-z.]+:443) HTTP\/1\.[01]\r\n/.exec(header.toString('ascii'));
    if (!request || !GITHUB.has(request[1])) return client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    try {
      const { address } = await lookup(request[1].slice(0, -4), { family: 4 });
      if (!publicIpv4(address) || client.destroyed) return client.destroy();
      const upstream = net.connect({ host: address, port: 443 });
      upstream.on('error', () => client.destroy());
      client.once('close', () => upstream.destroy());
      upstream.once('connect', () => {
        clearTimeout(timer);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(header.subarray(end + 4));
        header = null;
        client.pipe(upstream);
        upstream.pipe(client);
      });
    } catch { client.destroy(); }
  });
}

export function sandboxArgs(directory, command, { network = false } = {}) {
  // Setuid wrappers are not a supported backend. PID isolation and parent
  // death handling reap Chromium descendants without global process matching.
  return ['/usr/bin/bwrap', '--unshare-user', ...(network ? [] : ['--unshare-net']), '--unshare-pid', '--unshare-ipc', '--die-with-parent',
    '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--proc', '/proc', '--bind', directory, directory,
    '--setenv', 'TMPDIR', directory, '--setenv', 'XDG_CACHE_HOME', path.join(directory, 'cache'),
    '--chdir', directory, '--', ...command];
}

export async function bindBrowserLoops({ directory, port, fixturePort = null, extraPorts = [] }) {
  const sockets = new Set(), servers = [];
  async function bind(localPort, file) {
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      const remote = net.connect({ path: path.join(directory, file), allowHalfOpen: true });
      sockets.add(client);
      client.on('error', () => client.destroy());
      remote.on('error', () => client.destroy());
      client.once('close', () => { sockets.delete(client); remote.destroy(); });
      client.pipe(remote);
      remote.pipe(client);
    });
    await listen(server, { host: '127.0.0.1', port: localPort, exclusive: true });
    servers.push(server);
    return server.address().port;
  }
  const close = () => {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
  };
  try {
    await bind(port, 'browser.sock');
    const proxyPort = await bind(0, 'github.sock');
    if (fixturePort !== null) await bind(fixturePort, 'fixture.sock');
    for (const extra of extraPorts) await bind(extra, 'browser.sock');
    return { proxyPort, close };
  } catch (error) { close(); throw error; }
}

const chromiumLocations = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable'];
export async function findChromium() {
  for (const file of chromiumLocations) {
    try { if ((await lstat(file)).isFile() || (await lstat(file)).isSymbolicLink()) return file; } catch { /* next */ }
  }
  throw new Error('supported-browser-required');
}

export const DESKTOP_BINDING = 'cyberbaserDesktop';
export const ADD_COMPUTER = 'add-this-computer';
export const INVITE_OWNER = 'invite-owner';
const SITE_SLUG = /^[a-z][a-z0-9-]{0,31}$/u;
// The only actions a console page can ask for: one fixed word, or the fixed
// invite word with one site name. Nothing else crosses this pipe.
export function desktopAction(payload) {
  if (payload === ADD_COMPUTER) return ADD_COMPUTER;
  if (typeof payload !== 'string' || payload.length > 1024) return null;
  try {
    const value = JSON.parse(payload);
    if (value?.action === ADD_COMPUTER) return ADD_COMPUTER;
    if (value?.action === INVITE_OWNER && Object.keys(value).length === 2 && typeof value.site === 'string' && SITE_SLUG.test(value.site)) {
      return `${INVITE_OWNER} ${value.site}`;
    }
    return null;
  } catch { return null; }
}
export function isDesktopActionLine(line) {
  return line === ADD_COMPUTER || (typeof line === 'string' && line.startsWith(`${INVITE_OWNER} `) && SITE_SLUG.test(line.slice(INVITE_OWNER.length + 1)));
}
// Added sites take the next blocks of four ports after the first site's
// (owner, reader, suggestion form, spare; see the site registry). The console
// reaches each owner and reader address through the same verified stream.
export const CONSOLE_SITES = 8;
export const sitePorts = (port) => Array.from({ length: CONSOLE_SITES }, (_, i) => port + 4 * (i + 1))
  .flatMap((owner) => [owner, owner + 1]).filter((p) => p < 65535);

// No generic CDP exposed on the outer pipe. The page can ask for one fixed
// native action; neither arbitrary input nor results/claims cross this pipe.
export async function runBrowserWorker({ directory, port, chromium, mode = 'setup' }) {
  if (!['setup', 'normal-ready'].includes(mode)) throw new Error('invalid-browser-mode');
  const origin = `http://127.0.0.1:${port}`;
  const profile = path.join(directory, 'profile');
  await mkdir(profile, { mode: 0o700 });
  const loops = await bindBrowserLoops({ directory, port, extraPorts: mode === 'normal-ready' ? sitePorts(port) : [] });
  const browser = spawn(chromium, ['--remote-debugging-pipe', `--user-data-dir=${profile}`, '--incognito',
    `--proxy-server=http://127.0.0.1:${loops.proxyPort}`, '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-crash-reporter', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check',
    '--disable-session-crashed-bubble', '--password-store=basic', 'about:blank'],
  // Chromium can initialize platform state (including Crashpad) before it
  // reads the nominated user-data directory. Keep that state private too.
  { env: { ...process.env, XDG_CONFIG_HOME: path.join(profile, 'config') },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  browser.on('error', () => {});
  const ended = new Promise((resolve) => browser.once('close', resolve));
  let sequence = 0, buffer = '', attached, mainFrame, navigated = false, readyForAction = false, nextAction = 0;
  const expected = new Map(), contexts = new Set();
  let confirmConsole;
  function event({ sessionId, method, params }) {
    if (mode !== 'normal-ready' || !attached || sessionId !== attached || !params) return;
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      if (params.frame.id !== mainFrame) contexts.clear();
      mainFrame = params.frame.id;
    } else if (method === 'Network.responseReceived' && params.type === 'Document' && params.frameId === mainFrame
      && params.response.url === `${origin}/owner/devices`) {
      confirmConsole?.(params.response.status === 200);
    } else if (method === 'Runtime.executionContextCreated') {
      const context = params.context;
      if (context.origin === origin && context.auxData?.isDefault === true && context.auxData.frameId === mainFrame) {
        contexts.add(context.id);
      }
    } else if (method === 'Runtime.executionContextDestroyed') contexts.delete(params.executionContextId);
    else if (method === 'Runtime.executionContextsCleared') contexts.clear();
    else if (method === 'Runtime.bindingCalled' && readyForAction && performance.now() >= nextAction && params.name === DESKTOP_BINDING
      && contexts.has(params.executionContextId) && desktopAction(params.payload) !== null) {
      nextAction = performance.now() + 500;
      process.stdout.write(`${desktopAction(params.payload)}\n`);
    }
  }
  browser.stdio[3].on('error', () => browser.kill());
  browser.stdio[4].on('error', () => browser.kill());
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', (text) => {
    buffer += text;
    if (buffer.length > 131072) return browser.kill();
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      let msg;
      try { msg = JSON.parse(buffer.slice(0, end)); } catch { return browser.kill(); }
      buffer = buffer.slice(end + 1);
      if (msg.id === undefined) event(msg);
      else expected.get(msg.id)?.(msg.error ? null : msg.result);
    }
  });
  async function cdp(method, params, sessionId) {
    const id = ++sequence;
    const reply = await new Promise((resolve) => {
      const timer = setTimeout(() => { expected.delete(id); resolve(null); }, 8000).unref();
      expected.set(id, (msg) => { clearTimeout(timer); expected.delete(id); resolve(msg); });
      browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
    if (reply === null) throw new Error('browser-control-failed');
    return reply;
  }
  const input = createInterface({ input: process.stdin });
  input.once('close', () => browser.kill());
  ended.then(() => { input.close(); process.stdin.destroy(); });
  try {
    const { targetInfos } = await cdp('Target.getTargets');
    const blank = targetInfos.find((t) => t.type === 'page' && t.url === 'about:blank');
    if (!blank) throw new Error('blank-browser-required');
    attached = (await cdp('Target.attachToTarget', { targetId: blank.targetId, flatten: true })).sessionId;
    if (mode === 'normal-ready') {
      await cdp('Page.enable', {}, attached);
      mainFrame = (await cdp('Page.getFrameTree', {}, attached)).frameTree.frame.id;
      await cdp('Runtime.enable', {}, attached);
      await cdp('Runtime.addBinding', { name: DESKTOP_BINDING }, attached);
      await cdp('Network.enable', {}, attached);
    }
    process.stdout.write('ready\n');
    for await (const line of input) {
      if (line === 'focus') { await cdp('Page.bringToFront', {}, attached); continue; }
      if (navigated || !isToken(line)) throw new Error('invalid-browser-action');
      navigated = true;
      const route = mode === 'normal-ready' ? '/owner/sign-in' : '/setup/start';
      const authenticated = mode === 'normal-ready' ? new Promise((resolve) => { confirmConsole = resolve; }) : null;
      const result = await cdp('Page.navigate', { url: `${origin}${route}?token=${line}` }, attached);
      if (result.errorText) throw new Error('browser-navigation-failed');
      if (authenticated) {
        let timer;
        try {
          const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000).unref(); });
          if (!await Promise.race([authenticated, timedOut])) throw new Error('browser-signin-failed');
        } finally { clearTimeout(timer); confirmConsole = null; }
        await cdp('Network.disable', {}, attached);
      }
      process.stdout.write('opened\n');
      readyForAction = true;
    }
  } finally {
    input.close();
    browser.kill();
    loops.close();
    await ended;
  }
}

export async function launchIsolatedBrowser({ directory, port, chromium, worker, environment = process.env, mode = 'setup', onAction = () => {} }) {
  const info = await lstat('/usr/bin/bwrap');
  if (!info.isFile() || (info.mode & 0o6000) !== 0) throw new Error('private-browser-unavailable');
  const [program, ...args] = sandboxArgs(directory, [...worker, directory, String(port), chromium, ...(mode === 'setup' ? [] : [mode])]);
  const child = spawn(program, args, { env: environment, stdio: ['pipe', 'pipe', 'ignore'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const done = new Promise((resolve) => child.once('close', resolve));
  const input = createInterface({ input: child.stdout });
  const iterator = input[Symbol.asyncIterator]();
  const expectLine = async (line) => {
    const timer = setTimeout(() => child.kill(), 12_000).unref();
    try { if ((await iterator.next()).value !== line) throw new Error('private-browser-unavailable'); }
    finally { clearTimeout(timer); }
  };
  try { await expectLine('ready'); }
  catch (error) { child.kill(); await done; throw error; }
  return { closed: done, focus: () => child.stdin.write('focus\n'), async open(ticket) {
    if (!isToken(ticket)) throw new Error('invalid-browser-ticket');
    child.stdin.write(`${ticket}\n`);
    await expectLine('opened');
    if (mode === 'normal-ready') void (async () => {
      for (;;) {
        const line = await iterator.next();
        if (line.done) return;
        if (!isDesktopActionLine(line.value)) throw new Error('invalid-browser-event');
        onAction(line.value);
      }
    })().catch(() => child.kill());
  }, async close() { child.stdin.end(); child.kill(); await done; } };
}
