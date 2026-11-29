import net from 'node:net';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exactKeys, isToken } from '../../apps/owner-alpha/src/setup-management.js';
import { TRUENAS_SETUP_PORT, trueNasSetupApp, trueNasSetupCommands } from './setup-truenas.js';

const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validPort = (v) => Number.isInteger(v) && v > 1023 && v < 65534;
const hostKey = (v) => typeof v === 'string' && /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(v);
const REMOTE = Object.freeze({ hold: '/opt/cyberbaser/bin/cyberbaser server hold',
  service: '/opt/cyberbaser/bin/cyberbaser server stream', admin: '/opt/cyberbaser/bin/cyberbaser server admin' });
const TAIL_CHECK = /^https:\/\/login\.tailscale\.com\/a\/[a-zA-Z0-9]{6,128}$/;

export function setupRecord(value) {
  if (!exactKeys(value, 'version,name,id,publicKey,port,transport,app') || value.version !== 1
    || typeof value.name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(value.name)
    || !isToken(value.id) || !/^MCowBQYDK2VwAyEA[A-Za-z0-9_-]{43}$/.test(value.publicKey)
    || !validPort(value.port)) throw new Error('invalid-setup-record');
  const app = value.app === 'native' ? value.app : trueNasSetupApp(value.app);
  if (app !== 'native' && value.port !== TRUENAS_SETUP_PORT) throw new Error('invalid-truenas-setup-port');
  const t = value.transport;
  if (!t || !['ssh', 'tailscale-ssh'].includes(t.provider) || !hostKey(t.hostKey)
    || typeof t.login !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(t.login)) throw new Error('invalid-setup-route');
  if (t.provider === 'ssh') {
    if (!exactKeys(t, 'provider,host,port,hostKey,login,credential') || typeof t.host !== 'string'
      || (!dnsName.test(t.host) && !net.isIPv4(t.host)) || !validPort(t.port) && t.port !== 22 || t.credential !== 'agent') {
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

async function read(stream, max) {
  let size = 0;
  const chunks = [];
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) throw new Error('invalid-management-reply');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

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
  function operation(action) {
    if (closed || signal.aborted || master.child.exitCode !== null) throw new Error('ssh-disconnected');
    // ProxyCommand=false prevents a multiplex client from making any new TCP
    // connection if the one authenticated master is missing or dies mid-open.
    const run = spawn([...base, '-o', 'ControlMaster=no', '-o', 'ProxyCommand=/usr/bin/false', ...dest, remote[action]], { signal });
    children.add(run);
    run.child.stderr.resume();
    run.done.then(() => children.delete(run));
    return run;
  }
  return Object.freeze({
    closed: master.done,
    openService(service) {
      if (service !== 'setup') throw new Error('unsupported-service');
      const run = operation('service');
      return { input: run.child.stdin, output: run.child.stdout, closed: run.done, close: () => run.child.kill() };
    },
    async admin(action) {
      if (!['issue-setup', 'revoke-setup'].includes(action?.action)) throw new Error('unsupported-admin-action');
      const run = operation('admin');
      const timer = setTimeout(() => run.child.kill(), 5000).unref();
      try {
        run.child.stdin.end(`${JSON.stringify(action)}\n`);
        const out = await read(run.child.stdout, 2048);
        if (await run.done !== 0) throw new Error('admin-unavailable');
        return JSON.parse(out);
      } finally { clearTimeout(timer); run.child.kill(); }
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
