import net from 'node:net';
import { spawn } from 'node:child_process';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exactKeys, isToken } from '../../apps/owner-alpha/src/setup-management.js';
import { TRUENAS_SETUP_PORT, trueNasSetupApp, trueNasSetupCommands } from './setup-truenas.js';
import { PLUGIN_FILE_LIMIT, repositoryKey } from './setup-vault.js';

const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validPort = (v) => Number.isInteger(v) && v > 1023 && v < 65534;
const hostKey = (v) => typeof v === 'string' && /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(v);
const installed = '/opt/cyberbaser/bin/cyberbaser';
const REMOTE = Object.freeze({ hold: `${installed} server hold`, service: `${installed} server stream`, admin: `${installed} server admin`,
  'plugin-manifest': `${installed} server plugin-manifest`, 'plugin-main': `${installed} server plugin-main`, 'plugin-style': `${installed} server plugin-style`,
  'ring-claim-open': `/usr/bin/sudo -n -- ${installed} publisher ring-claim-open`,
  'ring-site': `/usr/bin/sudo -n -- ${installed} publisher ring-site` });
export const PLUGIN_OPERATIONS = Object.freeze({ 'manifest.json': 'plugin-manifest', 'main.js': 'plugin-main', 'styles.css': 'plugin-style' });
const SITE_SLUG = /^[a-z][a-z0-9-]{0,31}$/u;
// The fixed per-site form of a publisher administration command. The site
// name is checked against a strict pattern; it is the only added argument.
function siteCommand(remote, action, site) {
  if (!SITE_SLUG.test(site) || typeof remote[action] !== 'string') throw new Error('unsupported-publisher-action');
  return `${remote[action]} --site ${site}`;
}
const TAIL_CHECK = /^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9]{6,128}$/;

export function setupRecord(value) {
  const fields = 'version,name,id,publicKey,port,transport,app';
  const paired = value?.version === 2;
  if (!exactKeys(value, paired ? `${fields},repository,pluginSha256` : fields) || !(paired || value.version === 1)
    || typeof value.name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(value.name)
    || !isToken(value.id) || typeof value.publicKey !== 'string' || !/^MCowBQYDK2VwAyEA[A-Za-z0-9_-]{43}$/.test(value.publicKey)
    || !validPort(value.port) || (paired && (!repositoryKey(value.repository) || typeof value.pluginSha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(value.pluginSha256)))) throw new Error('invalid-setup-record');
  const app = value.app === 'native' ? value.app : trueNasSetupApp(value.app, paired);
  if (app !== 'native' && value.port !== TRUENAS_SETUP_PORT) throw new Error('invalid-truenas-setup-port');
  const t = value.transport;
  if (!t || !['ssh', 'tailscale-ssh'].includes(t.provider) || !hostKey(t.hostKey)
    || typeof t.login !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(t.login)) throw new Error('invalid-setup-route');
  if (t.provider === 'ssh') {
    const fileKey = paired && t.credential === 'key-file';
    if (!exactKeys(t, `provider,host,port,hostKey,login,credential${fileKey ? ',keyFile' : ''}`) || typeof t.host !== 'string'
      || (!dnsName.test(t.host) && !net.isIPv4(t.host)) || !validPort(t.port) && t.port !== 22
      || (!fileKey && t.credential !== 'agent') || (fileKey && (typeof t.keyFile !== 'string' || t.keyFile.length > 1024
        || !path.isAbsolute(t.keyFile) || path.normalize(t.keyFile) !== t.keyFile || /[%\u0000-\u001f\u007f]/u.test(t.keyFile)))) {
      throw new Error('invalid-ssh-route');
    }
  } else if (!exactKeys(t, 'provider,tailnet,peer,hostKey,login,credential') || typeof t.tailnet !== 'string'
    || !dnsName.test(t.tailnet) || !t.tailnet.endsWith('.ts.net') || typeof t.peer !== 'string'
    || !/^[A-Za-z0-9]{8,64}$/.test(t.peer) || t.credential !== 'tailnet') throw new Error('invalid-tailnet-route');
  return Object.freeze({ ...value, app, transport: Object.freeze({ ...t }) });
}

export function tailscaleCheck(line) {
  const url = typeof line === 'string' ? line.trim() : '';
  return TAIL_CHECK.test(url) ? url : null;
}

function start(argv, options = {}) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  child.on('error', () => {});
  child.stdin?.on('error', () => {});
  const done = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  return { child, done };
}

async function readBytes(stream, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw new Error('invalid-management-reply');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
const read = async (stream, max) => (await readBytes(stream, max)).toString('utf8');

async function command(argv, signal) {
  const run = start(argv, { signal });
  run.child.stdin.end();
  run.child.stderr.resume();
  try {
    const out = await read(run.child.stdout, 4 * 1024 * 1024);
    if (await run.done !== 0) throw new Error('tailnet-metadata-unavailable');
    return JSON.parse(out);
  } finally { run.child.kill(); }
}

export async function selectTailscalePeer(route, signal, query = command) {
  const status = await query(['/usr/bin/tailscale', 'status', '--json'], signal);
  if (status.BackendState !== 'Running' || status.CurrentTailnet?.MagicDNSSuffix !== route.tailnet) throw new Error('wrong-tailnet');
  const identified = Object.values(status.Peer ?? {}).filter((p) => p.ID === route.peer);
  if (identified.length !== 1 || identified[0].Online !== true) throw new Error('wrong-tailnet-peer');
  const peer = identified[0];
  const tailAddr = (ip) => net.isIPv4(ip) && /^100\./.test(ip) && +ip.split('.')[1] >= 64 && +ip.split('.')[1] <= 127;
  const addresses = peer.TailscaleIPs?.filter(tailAddr);
  if (addresses?.length !== 1) throw new Error('wrong-tailnet-address');
  const [address] = addresses;
  const { Node: node } = await query(['/usr/bin/tailscale', 'whois', '--json', address], signal);
  if (node?.StableID !== route.peer || node.Key !== peer.PublicKey || !node.Addresses?.includes(`${address}/32`)
    || !Array.isArray(node.Hostinfo?.sshHostKeys) || !node.Hostinfo.sshHostKeys.includes(route.hostKey)) throw new Error('wrong-tailnet-host-key');
  return address;
}

async function pinnedSession(route, address, port, directory, onCheck, signal, spawn = start, remote = REMOTE) {
  const known = path.join(directory, 'known_hosts'), control = path.join(directory, 'ssh');
  await writeFile(known, `cyberbaser-pinned ${route.hostKey}\n`, { mode: 0o600, flag: 'wx' });
  const base = ['/usr/bin/ssh', '-F', '/dev/null', '-T', '-S', control, '-p', String(port),
    '-o', 'HostKeyAlias=cyberbaser-pinned', '-o', `UserKnownHostsFile=${known}`, '-o', 'GlobalKnownHostsFile=none',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'HostKeyAlgorithms=ssh-ed25519',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'PermitLocalCommand=no',
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '-o', 'NumberOfPasswordPrompts=0', '-o', 'IdentityFile=none'];
  if (route.provider === 'tailscale-ssh') base.push('-o', 'IdentityAgent=none');
  if (route.credential === 'key-file') {
    const info = await lstat(route.keyFile);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) || await realpath(route.keyFile) !== route.keyFile) {
      throw new Error('private-ssh-key-required');
    }
    // No automatic attempt using some other credential, and still no forwarding.
    base.push('-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-i', route.keyFile);
  }
  const dest = ['--', `${route.login}@${address}`];
  const master = spawn([...base, '-M', '-o', 'ControlPersist=no', ...dest, remote.hold], { signal });
  let errorLine = '', checkSent = false;
  master.child.stderr.setEncoding('utf8');
  master.child.stderr.on('data', (text) => {
    for (const ch of text) {
      if (ch === '\n') {
        const url = tailscaleCheck(errorLine);
        if (route.provider === 'tailscale-ssh' && url !== null && !checkSent) {
          checkSent = true;
          onCheck(url);
        }
        errorLine = '';
      } else if (errorLine.length < 512) errorLine += ch;
      else errorLine = '\u0000';
    }
  });
  const children = new Set();
  let closed = false;
  const close = async () => {
    closed = true;
    const active = [...children];
    for (const run of [...active, master]) { run.child.stdin.destroy(); run.child.kill(); }
    await Promise.all([master.done, ...active.map((run) => run.done)]);
  };
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      master.done.then(() => reject(new Error('ssh-authentication-failed')));
      master.child.stdout.setEncoding('utf8');
      master.child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output === 'cyberbaser-setup-v1\n') { resolve(); output = ''; }
        else if (output.length > 32 || !'cyberbaser-setup-v1\n'.startsWith(output)) {
          reject(new Error('unsupported-management-adapter')); master.child.kill();
        }
      });
    });
  } catch (error) { await close(); throw error; }
  function operation(action, captureError = false) {
    if (!Object.hasOwn(remote, action)) throw new Error('unsupported-management-operation');
    if (closed || signal.aborted || master.child.exitCode !== null) throw new Error('ssh-disconnected');
    // ProxyCommand=false prevents a multiplex client from making any new TCP
    // connection if the one authenticated master is missing or dies mid-open.
    const run = spawn([...base, '-o', 'ControlMaster=no', '-o', 'ProxyCommand=/usr/bin/false', ...dest, remote[action]], { signal });
    children.add(run);
    if (!captureError) run.child.stderr.resume();
    run.done.then(() => children.delete(run));
    return run;
  }
  async function typedRead(action, limit, { captureError = false, ms = 8_000 } = {}) {
    const run = operation(action, captureError);
    const timer = setTimeout(() => run.child.kill(), ms).unref();
    try {
      run.child.stdin.end();
      const [bytes, stderr, status] = await Promise.all([readBytes(run.child.stdout, limit),
        captureError ? read(run.child.stderr, 2048) : '', run.done]);
      if (status !== 0) {
        if (action === 'ring-claim-open' && /(?:^|\n)Owner administration refused: genesis-already-pinned\.(?: |\n|$)/u.test(stderr)) {
          throw new Error('genesis-already-pinned');
        }
        throw new Error('admin-unavailable');
      }
      return bytes;
    } finally { clearTimeout(timer); run.child.kill(); }
  }
  return Object.freeze({
    closed: master.done,
    openService(service) {
      if (service !== 'setup') throw new Error('unsupported-service');
      const run = operation('service');
      return { input: run.child.stdin, output: run.child.stdout, closed: run.done, close: () => run.child.kill() };
    },
    async admin(action) {
      if (!['issue-setup', 'revoke-setup', 'issue-signin', 'issue-pairing', 'issue-invitation', 'revoke-invitation'].includes(action?.action)) throw new Error('unsupported-admin-action');
      const run = operation('admin');
      const timer = setTimeout(() => run.child.kill(), 5000).unref();
      try {
        run.child.stdin.end(`${JSON.stringify(action)}\n`);
        const out = await read(run.child.stdout, 2048);
        if (await run.done !== 0) throw new Error('admin-unavailable');
        return JSON.parse(out);
      } finally { clearTimeout(timer); run.child.kill(); }
    },
    // `site`: an added site's own gatekeeper on a server with several sites.
    async publisher(action, site = null) {
      if (action !== 'ring-claim-open' && action !== 'ring-site') throw new Error('unsupported-publisher-action');
      if (site !== null && !SITE_SLUG.test(site)) throw new Error('unsupported-publisher-action');
      const operation = site === null ? action : `${action} --site ${site}`;
      if (site !== null && !Object.hasOwn(remote, operation)) remote = { ...remote, [operation]: siteCommand(remote, action, site) };
      const output = (await typedRead(operation, 2048, { captureError: true })).toString('utf8');
      return action === 'ring-site' ? output.trim() : JSON.parse(output);
    },
    pluginFile(name) {
      if (!Object.hasOwn(PLUGIN_OPERATIONS, name)) throw new Error('unsupported-plugin-file');
      return typedRead(PLUGIN_OPERATIONS[name], PLUGIN_FILE_LIMIT, { ms: 15_000 });
    },
    close,
  });
}

export function setupProviders({ spawn, query, remote } = {}) {
  const connect = (record, address, port, { directory, onCheck, signal }) =>
    pinnedSession(record.transport, address, port, directory, onCheck, signal, spawn,
      record.app === 'native' ? remote : trueNasSetupCommands(record.app));
  return Object.freeze({
    ssh: { connect: (record, options) => connect(record, record.transport.host, record.transport.port, options) },
    'tailscale-ssh': { async connect(record, options) {
      const address = await selectTailscalePeer(record.transport, options.signal, query);
      return await connect(record, address, 22, options);
    } },
  });
}
