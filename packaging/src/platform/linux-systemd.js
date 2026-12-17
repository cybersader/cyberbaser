// Linux install: two system accounts, owner-only state, hardened systemd units.
//
//   /opt/cyberbaser                    program and its read-only files (root)
//   /var/lib/cyberbaser                node only (config, Iroh keys, caches)      cyberbaser 0700
//   /var/lib/cyberbaser-shared         what the publisher may read                root:cyberbaser-share 0750
//     workspace/  job store, bound at /opt/cyberbaser/.workspace                  cyberbaser:cyberbaser-share 0770
//     notes/      the node's copy of the notes (Git checkout)                     cyberbaser:cyberbaser-share 0770
//     mirror/     the publisher's plain copy of the repository (bare Git):        cyberbaser-publisher:cyberbaser-share 0750
//                 the publisher alone fetches and writes it; the node reads it
//   /var/lib/cyberbaser-publisher      publisher only (forge key, push repo)      cyberbaser-publisher 0700
//     owners/   the owner keys that may approve a publish, the publisher's own
//               key and the one-time first-device code (signed publish).
//               Never copied from or to the node config.
//   /run/cyberbaser-publisher          publisher sockets, reachable by the group  0710
//
// Both services run with the share group as their primary group, so what the
// node shares is created in it (no set-group-ID directories). Private
// directories are mode 0700 whatever their group: neither account can read
// the other's.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync, lstatSync, readdirSync } from 'node:fs';
import { chmod, chown, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_ACCOUNTS, INSTALL_RECORD, groupEntry, readInstallRecord, userEntry } from '../accounts.js';
import { resolveReach } from '../../../apps/owner-alpha/src/core/reach.js';
import { CONTAINER_CONFIG } from './container-config.js';
import { validEnrollUid } from '../../../apps/owner-alpha/src/publisher/owner-control.js';
import { removeTree } from '../../../apps/owner-alpha/src/safe-remove.js';

export const LAYOUT = Object.freeze({
  appRoot: '/opt/cyberbaser',
  program: '/opt/cyberbaser/bin/cyberbaser',
  libexec: '/opt/cyberbaser/libexec',
  recordDir: '/etc/cyberbaser',
  record: INSTALL_RECORD,
  nodeHome: '/var/lib/cyberbaser',
  shared: '/var/lib/cyberbaser-shared',
  workspace: '/var/lib/cyberbaser-shared/workspace',
  // First-run setup keeps its state owner-only; the notes copy it makes must
  // live in the shared directory so the publisher can read the commits.
  setup: '/var/lib/cyberbaser/setup',
  notes: '/var/lib/cyberbaser-shared/notes',
  mirrorParent: '/var/lib/cyberbaser-shared/mirror',
  mirror: '/var/lib/cyberbaser-shared/mirror/notes.git',
  publisherForge: '/var/lib/cyberbaser-publisher/forge',
  publisherOwners: '/var/lib/cyberbaser-publisher/owners',
  publisherRingCheckpoint: '/var/lib/cyberbaser-publisher-checkpoint',
  publisherHome: '/var/lib/cyberbaser-publisher',
  publisherRun: '/run/cyberbaser-publisher',
  publisherSocket: '/run/cyberbaser-publisher/publisher.sock',
  nodeRun: '/run/cyberbaser',
  config: '/var/lib/cyberbaser/config/owner-alpha.json',
  layoutFile: '/var/lib/cyberbaser/layout.json',
  publisherConfig: '/var/lib/cyberbaser-publisher/owner-alpha.json',
  // The site's own renderer (install --renderer), copied here and owned by the
  // node: outside every checkout and the program, not writable by anyone else.
  renderers: '/var/lib/cyberbaser/renderers',
  unitDir: '/etc/systemd/system',
});

export const UNITS = Object.freeze(['cyberbaser-node.service', 'cyberbaser-publisher.service',
  'cyberbaser-config.path', 'cyberbaser-config-apply.service']);
const DEFAULT_PORT = 4317;
// A shared, already registered GitHub App's public client ID (device flow), if
// any. None: setup creates the owner's own app from a manifest instead, so
// install needs no client ID. --github-client-id still selects a hand-registered app.
export const GITHUB_CLIENT_ID = null;
const ACCOUNTS = DEFAULT_ACCOUNTS;

function say(text) { process.stdout.write(`${text}\n`); }

function run(command, args, { allowFail = false, input, cwd, env } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', input, cwd, env });
  if (result.error || (result.status !== 0 && !allowFail)) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim().slice(-300)}`);
  }
  return result;
}

function which(name) {
  for (const directory of ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin']) {
    const candidate = path.join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function parse(args, known) {
  const options = { yes: false, dryRun: false, purge: false, seed: null, port: DEFAULT_PORT, clientId: null, githubOrigin: null, relay: null,
    reach: null, renderer: null, rendererName: null, rendererCommit: null, rendererFingerprint: null, site: null, resume: false,
    managedSetup: false, ownerRing: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--yes' && known.includes(arg)) options.yes = true;
    else if (arg === '--dry-run' && known.includes(arg)) options.dryRun = true;
    else if (arg === '--purge' && known.includes(arg)) options.purge = true;
    // Finish an install that stopped before it wrote its record (made by this installer).
    else if (arg === '--resume' && known.includes(arg)) options.resume = true;
    else if (arg === '--managed-setup' && known.includes(arg)) options.managedSetup = true;
    else if (arg === '--owner-ring' && known.includes(arg)) options.ownerRing = true;
    else if (arg === '--quartz-seed' && known.includes(arg) && args[i + 1]) options.seed = path.resolve(args[++i]);
    else if (arg === '--port' && known.includes(arg) && /^\d{2,5}$/u.test(args[i + 1] ?? '')) options.port = Number(args[++i]);
    else if (arg === '--github-client-id' && known.includes(arg) && /^[A-Za-z0-9._-]{8,64}$/u.test(args[i + 1] ?? '')) options.clientId = args[++i];
    // GitHub Enterprise, or a stand-in GitHub for tests: the web and API origin.
    else if (arg === '--github-origin' && known.includes(arg) && /^https?:\/\/[A-Za-z0-9.:[\]-]+$/u.test(args[i + 1] ?? '')) options.githubOrigin = args[++i];
    else if (arg === '--renderer' && known.includes(arg) && args[i + 1]) options.renderer = path.resolve(args[++i]);
    else if (arg === '--renderer-name' && known.includes(arg) && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(args[i + 1] ?? '')) options.rendererName = args[++i];
    else if (arg === '--renderer-quartz-commit' && known.includes(arg) && /^[0-9a-f]{40}$/u.test(args[i + 1] ?? '')) options.rendererCommit = args[++i];
    // A comma-separated list, or @<file> with one entry per line.
    else if (arg === '--renderer-fingerprint' && known.includes(arg) && args[i + 1]) options.rendererFingerprint = args[++i];
    // private: the website is the node's own private site, no public deployment.
    else if (arg === '--site' && known.includes(arg) && ['private', 'public'].includes(args[i + 1] ?? '')) options.site = args[++i];
    else if (arg === '--iroh-relay' && known.includes(arg) && /^(none|n0|https:\/\/\S+|http:\/\/127\.0\.0\.1:\d{1,5}\/)$/u.test(args[i + 1] ?? '')) options.relay = args[++i];
    else if (arg === '--reach' && known.includes(arg)) {
      if (options.reach !== null) throw new Error('--reach must be given once');
      options.reach = args[++i] ?? '';
      resolveReach(options.reach);
    } else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

// Ask for the admin password once, by re-running this same command as root.
function elevate(mode, args, programPath) {
  const graphical = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  const pkexec = which('pkexec');
  const sudo = which('sudo');
  const tool = graphical && pkexec ? pkexec : sudo ?? pkexec;
  if (tool === null) {
    process.stderr.write('Cyberbaser needs administrator rights to install a background service, and neither pkexec nor sudo is available.\n');
    return 1;
  }
  say(`Cyberbaser needs the administrator password once to ${mode === 'install' ? 'install' : 'remove'} its background service (asking through ${path.basename(tool)}).`);
  const result = spawnSync(tool, [programPath, mode, ...args], { stdio: 'inherit' });
  return result.status ?? 1;
}

function exists(target) {
  try { lstatSync(target); return true; } catch { return false; }
}

/** Accounts left by an earlier run of this installer: system accounts with its homes. */
function resumable() {
  const node = userEntry(ACCOUNTS.node);
  const publisher = userEntry(ACCOUNTS.publisher);
  const homeOf = (entry) => entry?.fields?.[5];
  return (!node || homeOf(node) === LAYOUT.nodeHome) && (!publisher || homeOf(publisher) === LAYOUT.publisherHome);
}

/** What of ours, or of something else, is already on this machine. */
export function survey() {
  const record = readInstallRecord();
  const found = [];
  for (const target of [LAYOUT.appRoot, LAYOUT.nodeHome, LAYOUT.shared, LAYOUT.publisherHome, LAYOUT.publisherRingCheckpoint]) {
    if (exists(target)) found.push(target);
  }
  for (const unit of UNITS) if (exists(path.join(LAYOUT.unitDir, unit))) found.push(path.join(LAYOUT.unitDir, unit));
  for (const name of [ACCOUNTS.node, ACCOUNTS.publisher]) if (userEntry(name)) found.push(`account ${name}`);
  if (groupEntry(ACCOUNTS.group)) found.push(`group ${ACCOUNTS.group}`);
  return { record, found };
}

async function ensureDirectory(target, { owner, group, mode }) {
  if (exists(target)) {
    const metadata = lstatSync(target);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`${target} is not a real directory`);
  } else {
    await mkdir(target, { mode: 0o700 });
  }
  await chown(target, owner, group);
  // chmod(1), not fs.chmod: the set-group-ID bit must survive.
  run('chmod', [mode.toString(8), target]);
}

async function writeOwned(file, contents, { owner = 0, group = 0, mode = 0o644 } = {}) {
  const temporary = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(contents);
    await handle.chown(owner, group);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
}

async function unitTexts() {
  const { UNIT_TEXTS, HARDENING } = await import('../units.js');
  return Object.fromEntries(Object.entries(UNIT_TEXTS).map(([name, text]) => [name, text.replace('@HARDENING@', HARDENING.trim())]));
}

function nologin() {
  return ['/usr/sbin/nologin', '/sbin/nologin', '/bin/false'].find((candidate) => existsSync(candidate));
}

function ensureAccounts() {
  if (!groupEntry(ACCOUNTS.group)) run('groupadd', ['--system', ACCOUNTS.group]);
  const shell = nologin();
  for (const [name, home, comment] of [[ACCOUNTS.node, LAYOUT.nodeHome, 'Cyberbaser node'],
    [ACCOUNTS.publisher, LAYOUT.publisherHome, 'Cyberbaser publisher']]) {
    if (!userEntry(name)) {
      run('useradd', ['--system', '--user-group', '--no-create-home', '--home-dir', home, '--shell', shell, '--comment', comment, name]);
    }
    run('usermod', ['--append', '--groups', ACCOUNTS.group, name]);
  }
  return {
    node: userEntry(ACCOUNTS.node).id,
    nodeGroup: groupEntry(ACCOUNTS.node).id,
    publisher: userEntry(ACCOUNTS.publisher).id,
    publisherGroup: groupEntry(ACCOUNTS.publisher).id,
    share: groupEntry(ACCOUNTS.group).id,
  };
}

// Use the node's identity and security profile, but only temporary write
// paths. The probe must not open ports, mount live data, or edit old units.
async function probeStagedRenderer(fresh, custom) {
  const unit = (await unitTexts())[UNITS[0]];
  const properties = unit.split('\n').filter((line) =>
    /^(User|Group|UMask|InaccessiblePaths|RestrictNamespaces)=/u.test(line));
  const { HARDENING } = await import('../units.js');
  properties.push(...HARDENING.trim().split('\n').filter((line) => /^[A-Za-z]+=/.test(line)));
  const scratch = path.join(fresh, '.renderer-probe');
  await mkdir(scratch, { mode: 0o700 });
  try {
    const workspace = path.join(scratch, 'build');
    const output = path.join(scratch, 'output');
    for (const dir of [scratch, workspace, output]) {
      if (dir !== scratch) await mkdir(dir, { mode: 0o700 });
      await chown(dir, userEntry(ACCOUNTS.node).id, groupEntry(ACCOUNTS.group).id);
    }
    const launcher = path.join(fresh, 'libexec', 'render-offline');
    run('systemd-run', ['--quiet', '--wait', '--pipe', '--collect',
      ...properties.flatMap((property) => ['-p', property]),
      '-p', `ReadWritePaths=${scratch}`, '-p', 'RuntimeMaxSec=20s', '-p', 'TimeoutStopSec=5s', '--',
      ...(custom ? ['/usr/bin/unshare', '--user', '--map-root-user', '--net', '--'] : []),
      launcher, workspace, output, '--', '/usr/bin/true']);
  } finally {
    await removeTree(scratch);
  }
}

// Build the new program tree beside the old one, then swap it in whole.
async function installProgram(programPath, seed, { beforeSwap, custom }) {
  const fresh = `${LAYOUT.appRoot}.new-${randomBytes(4).toString('hex')}`;
  const previous = `${LAYOUT.appRoot}.old-${randomBytes(4).toString('hex')}`;
  await mkdir(fresh, { mode: 0o755 });
  try {
    const { RESOURCES_TAR, RENDER_LAUNCHER } = await import('../resources.js');
    const tarball = path.join(fresh, '.resources.tar');
    await writeFile(tarball, Buffer.from(await Bun.file(RESOURCES_TAR).arrayBuffer()), { mode: 0o600 });
    run('tar', ['--no-same-owner', '-C', fresh, '-xf', tarball]);
    await rm(tarball);
    for (const directory of ['bin', 'libexec', '.workspace', 'vendor']) await mkdir(path.join(fresh, directory), { mode: 0o755 });
    await writeFile(path.join(fresh, 'bin', 'cyberbaser'), Buffer.from(await Bun.file(programPath).arrayBuffer()), { mode: 0o755 });
    await writeFile(path.join(fresh, 'libexec', 'render-offline'), Buffer.from(await Bun.file(RENDER_LAUNCHER).arrayBuffer()), { mode: 0o755 });
    // The renderer scripts call `node` and `bun`; both are this program's own runtime.
    for (const name of ['node', 'bun']) {
      await writeFile(path.join(fresh, 'libexec', name), `#!/bin/sh\nBUN_BE_BUN=1 exec ${LAYOUT.program} "$@"\n`, { mode: 0o755 });
    }
    // The node checks its store is Git-ignored inside its project root.
    run('git', ['init', '-q', fresh]);
    let seedNote;
    if (seed !== null) {
      const { unpackSeed } = await import('../quartz-seed.js');
      const staging = path.join(fresh, 'vendor', 'quartz');
      await mkdir(staging, { mode: 0o755 });
      await unpackSeed(seed, staging);
      seedNote = 'renderer bundle installed and verified';
    } else if (exists(path.join(LAYOUT.appRoot, 'vendor', 'quartz'))) {
      seedNote = 'renderer bundle kept';
    } else {
      seedNote = 'renderer bundle missing: the private site cannot build until you run install again with --quartz-seed <file>';
    }
    run('chmod', ['-R', 'a+rX,go-w', fresh]);
    try { await probeStagedRenderer(fresh, custom); } catch (error) {
      throw new Error(`Renderer preflight failed (Landlock ABI 6 or newer and a compatible node service profile are required); the running install was not changed. ${error.message}`);
    }
    await beforeSwap();
    if (seedNote === 'renderer bundle kept') {
      await rename(path.join(LAYOUT.appRoot, 'vendor', 'quartz'), path.join(fresh, 'vendor', 'quartz'));
    }
    if (exists(LAYOUT.appRoot)) await rename(LAYOUT.appRoot, previous);
    await rename(fresh, LAYOUT.appRoot);
    await removeTree(previous);
    return seedNote;
  } catch (error) {
    await removeTree(fresh);
    throw error;
  }
}

async function installState(ids, { port, clientId, relay, reach, renderer = null, publication = null, enrollUid = null, managedSetup = false, ownerRing = false }) {
  // The node's checks expect its directories in its own (primary) group.
  await ensureDirectory(LAYOUT.nodeHome, { owner: ids.node, group: ids.share, mode: 0o700 });
  for (const name of ['home', 'cache', 'config', 'iroh', 'setup', 'renderers']) {
    await ensureDirectory(path.join(LAYOUT.nodeHome, name), { owner: ids.node, group: ids.share, mode: 0o700 });
  }
  // The program and renderer files belong to root; Git refuses to read a
  // repository owned by someone else unless the account marks it safe. The
  // renderer passes only HOME through, so this lives in the node's own config.
  const gitconfig = path.join(LAYOUT.nodeHome, 'home', '.gitconfig');
  const asNode = (args) => run('setpriv', ['--reuid', String(ids.node), '--regid', String(ids.share), '--clear-groups',
    '--', 'git', 'config', '--file', gitconfig, ...args], { allowFail: true,
    // As the node account: its own home and a directory it can read. The
    // administrator's working directory (often a private home) and HOME are not.
    cwd: LAYOUT.nodeHome, env: { PATH: '/usr/bin:/bin', HOME: path.join(LAYOUT.nodeHome, 'home') } });
  const safe = (asNode(['--get-all', 'safe.directory']).stdout ?? '').split('\n');
  for (const directory of [LAYOUT.appRoot, path.join(LAYOUT.appRoot, 'vendor', 'quartz'), LAYOUT.mirror]) {
    const added = safe.includes(directory) ? null : asNode(['--add', 'safe.directory', directory]);
    if (added && added.status !== 0) {
      throw new Error(`could not write the node account Git settings: ${(added.stderr || added.error?.message || '').trim().slice(-300)}`);
    }
  }
  await ensureDirectory(LAYOUT.shared, { owner: 0, group: ids.share, mode: 0o750 });
  await ensureDirectory(LAYOUT.workspace, { owner: ids.node, group: ids.share, mode: 0o770 });
  // The path to the job records, made now so nothing can create it owner-only
  // first: traversable by the group down to jobs/, which the group shares.
  for (const [relative, mode] of [['owner-alpha', 0o710], ['owner-alpha/store', 0o710], ['owner-alpha/store/jobs', 0o770]]) {
    const target = path.join(LAYOUT.workspace, relative);
    if (!exists(target)) await ensureDirectory(target, { owner: ids.node, group: ids.share, mode });
  }
  await ensureDirectory(LAYOUT.notes, { owner: ids.node, group: ids.share, mode: 0o770 });
  // Written by the publisher only; the node reads it through the share group.
  await ensureDirectory(LAYOUT.mirrorParent, { owner: ids.publisher, group: ids.share, mode: 0o750 });
  await ensureDirectory(LAYOUT.publisherHome, { owner: ids.publisher, group: ids.publisherGroup, mode: 0o700 });
  if (managedSetup) {
    // Fixed operator action, run as the node account; no key is generated by
    // the renderer or read from a listening HTTP port. Reinstall keeps the key.
    run('setpriv', ['--reuid', String(ids.node), '--regid', String(ids.share), '--clear-groups', '--',
      LAYOUT.program, 'server', 'provision'], { cwd: LAYOUT.nodeHome, env: { PATH: '/usr/bin:/bin', HOME: LAYOUT.nodeHome } });
  }
  // What first-run setup needs to write the node config (see bin/cyberbaser-setup.js).
  const layout = {
    listen: { host: '127.0.0.1', port },
    enrollPort: enrollUid === null ? null : enrollPagePort(port),
    ...(ownerRing ? { ownerRing } : {}),
    reviewSocket: path.join(LAYOUT.nodeRun, 'review.sock'),
    irohStateDirectory: path.join(LAYOUT.nodeHome, 'iroh'),
    forgeStateDirectory: path.join(LAYOUT.publisherHome, 'forge'),
    configFile: LAYOUT.config,
    // Where the notes copy must go so the publisher can read it (see the design page).
    checkout: path.join(LAYOUT.notes, 'notes'),
    // The publisher's copy of the repository the node copies from and reads the remote branch in.
    mirror: LAYOUT.mirror,
    clientId,
    ...(managedSetup ? { managedSetup: true } : {}),
    ...(relay ? { relay } : {}),
    reach,
    // private-site: setup offers the node's own private site first (--site private).
    ...(publication ? { publication } : {}),
    // The site's own renderer, copied by install --renderer.
    ...(renderer ? { renderer } : {}),
  };
  // Rewritten on each install (it holds no secret), so an update brings new fields.
  await writeOwned(LAYOUT.layoutFile, `${JSON.stringify(layout, null, 2)}\n`, { owner: ids.node, group: ids.share, mode: 0o600 });
}

async function writeRecord(record) {
  await mkdir(LAYOUT.recordDir, { recursive: true, mode: 0o755 });
  // Readable by the services: the node and publisher read the port from it.
  await chmod(LAYOUT.recordDir, 0o755);
  await writeOwned(LAYOUT.record, `${JSON.stringify(record, null, 2)}\n`);
}

function systemctl(...args) { return run('systemctl', args, { allowFail: true }); }

// The publisher's loopback page for the first-device code: the node's port + 2.
export function enrollPagePort(port) { return port + 2; }

// Signed publish: as the publisher account, open the first-device window and
// make the recovery code, then print both here, on the administrator's
// terminal. The node never sees them.
function printEnrollment(ids, port, enrollUid) {
  const result = spawnSync('setpriv', ['--reuid', String(ids.publisher), '--regid', String(ids.share), '--clear-groups', '--',
    LAYOUT.program, 'publisher', 'enroll-code'], { stdio: ['ignore', 'inherit', 'inherit'], cwd: LAYOUT.publisherHome,
    env: { PATH: '/usr/bin:/bin', HOME: LAYOUT.publisherHome } });
  if (result.status !== 0) {
    say('The publishing setup code could not be made; run "cyberbaser publisher enroll-code" as administrator.');
    return;
  }
  if (enrollUid !== null) say(`The same code is shown on this computer at http://127.0.0.1:${enrollPagePort(port)}/enroll (not to the web app).`);
}

function setupLink(since) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const log = run('journalctl', ['--unit', 'cyberbaser-node.service', '--since', since, '--output', 'cat', '--no-pager'], { allowFail: true }).stdout ?? '';
    const lines = log.split('\n').filter((line) => line.startsWith('Cyberbaser setup: '));
    if (lines.length > 0) return lines.at(-1).slice('Cyberbaser setup: '.length);
    Bun.sleepSync(500);
  }
  return null;
}

function plan(options) {
  return [
    `create system accounts "${ACCOUNTS.node}" (node and intake) and "${ACCOUNTS.publisher}" (publisher), and the group "${ACCOUNTS.group}"`,
    `install the program and its files in ${LAYOUT.appRoot}${options.seed ? ' with the verified renderer bundle' : ''}`,
    ...(options.renderer ? [`copy the renderer ${options.renderer} to ${LAYOUT.renderers}/${options.rendererName ?? '<name>'}, owned by "${ACCOUNTS.node}"`] : []),
    ...(options.site === 'private' ? ['set up a private site: the node builds and serves it, nothing is deployed to the web'] : []),
    ...(options.reach !== null ? [`set first-run phone and agent reach to ${options.reach}`] : []),
    ...(options.managedSetup ? ['provision an instance identity and issue setup invitations only through private server management'] : []),
    ...(options.ownerRing ? ['require a client-created owner key ring; store its checkpoint outside publisher history restores'] : []),
    `create owner-only state in ${LAYOUT.nodeHome} and ${LAYOUT.publisherHome}, and the shared job store, notes copy and publisher mirror in ${LAYOUT.shared}`,
    options.clientId ? `sign in to GitHub with the app ${options.clientId} (device code)`
      : 'let setup create your own Cyberbaser GitHub App on github.com (you click Create, then Install)',
    `install the services ${UNITS.join(', ')} in ${LAYOUT.unitDir}, then enable and start them`,
  ];
}

export async function install(args, { programPath, compiled }) {
  let options;
  try {
    options = parse(args, ['--yes', '--dry-run', '--quartz-seed', '--port', '--github-client-id', '--github-origin', '--iroh-relay',
      '--reach', '--renderer', '--renderer-name', '--renderer-quartz-commit', '--renderer-fingerprint', '--site', '--resume', '--managed-setup', '--owner-ring']);
  }
  catch (error) { process.stderr.write(`${error.message}\n`); return 2; }
  // An administrator's private umask (often 077 with sudo or pkexec) must not
  // make the service directories unreadable to the services themselves.
  process.umask(0o022);
  if (options.dryRun) {
    say('cyberbaser install would:');
    for (const step of plan(options)) say(`  - ${step}`);
    return 0;
  }
  if (!compiled) { process.stderr.write('Install runs from the built program (bun packaging/build.js).\n'); return 1; }
  if (process.getuid() !== 0) return elevate('install', args, programPath);
  if (!exists('/run/systemd/system')) { process.stderr.write('This machine does not run systemd; use the container image instead.\n'); return 1; }
  const missing = ['systemctl', 'systemd-run', 'journalctl', 'useradd', 'groupadd', 'usermod', 'git', 'flock', 'rsync', 'bash', 'tar',
    ...(options.seed ? ['zstd'] : []),
    // A renderer's build runs offline in its own network namespace, and the
    // Quartz renderers apply their patches with patch(1).
    ...(options.renderer ? ['unshare', 'patch'] : [])].filter((name) => which(name) === null);
  if (missing.length > 0) { process.stderr.write(`Missing programs: ${missing.join(', ')}. Install them and try again.\n`); return 1; }
  if (options.seed !== null && !exists(options.seed)) { process.stderr.write(`No renderer bundle at ${options.seed}.\n`); return 1; }

  const { record, found } = survey();
  if (record === null && found.length > 0 && options.resume && !resumable()) {
    process.stderr.write('Not resuming: the accounts found do not have the homes this installer gives them.\n');
    return 1;
  }
  if (record === null && found.length > 0 && !options.resume) {
    process.stderr.write(`Found an existing setup this installer did not make, so nothing was changed:\n${found.map((item) => `  - ${item}`).join('\n')}\n`);
    return 1;
  }
  if (options.managedSetup && record !== null && record.managedSetup !== true) {
    process.stderr.write('Managed setup is only supported on a new install. Existing servers need a verified adoption path. Nothing was changed.\n');
    return 1;
  }
  if (options.ownerRing && ((record !== null && record.ownerRing !== true) || (record === null && found.length > 0))) {
    process.stderr.write('Owner key rings are supported on fresh installs only. Existing owner authority was not changed.\n');
    return 1;
  }
  const ownerRing = options.ownerRing || record?.ownerRing === true;
  const managedSetup = options.managedSetup || record?.managedSetup === true;
  // Null: setup creates the owner's own GitHub App from a manifest (publisher state).
  const clientId = options.clientId ?? record?.github?.clientId ?? GITHUB_CLIENT_ID;
  const githubOrigin = options.githubOrigin ?? record?.github?.origin ?? null;
  const publication = options.site === 'private' ? 'private-site' : options.site === 'public' ? null : record?.publication ?? null;
  let rendererRequest = null;
  if (options.renderer !== null) {
    const { QUARTZ_SEED } = await import('../quartz-seed.js');
    const { parseFingerprint, inspectRendererSource } = await import('../renderer-install.js');
    try {
      if (!options.rendererName) throw new Error('--renderer needs --renderer-name <name>');
      if (options.rendererCommit !== QUARTZ_SEED.commit) throw new Error(`--renderer-quartz-commit must be the pinned Quartz commit ${QUARTZ_SEED.commit}`);
      const fingerprint = parseFingerprint(options.rendererFingerprint ?? '');
      inspectRendererSource(options.renderer, { fingerprint, quartzCommit: options.rendererCommit });
      rendererRequest = { source: options.renderer, name: options.rendererName, quartzCommit: options.rendererCommit, fingerprint };
    } catch (error) {
      process.stderr.write(`The renderer was not installed, so nothing was changed: ${error.message}\n`);
      return 1;
    }
  }
  if (options.reach !== null && exists(LAYOUT.config)) {
    process.stderr.write(`Setup already finished; change iroh.reach in ${LAYOUT.config}, then restart the node. Nothing was changed.\n`);
    return 1;
  }
  const relay = options.relay ?? record?.irohRelay ?? null;
  const reach = options.reach ?? (Object.hasOwn(record ?? {}, 'reach') ? record.reach : 'direct');
  try { resolveReach(reach); }
  catch (error) { process.stderr.write(`Invalid install record: ${error.message}\n`); return 1; }
  const updating = record?.state === 'installed';
  // The privileged installer records the invoking desktop account, not the
  // process making a subsequent network request. An unattended root install
  // without an invoking account leaves the browser route closed.
  const caller = process.env.PKEXEC_UID ?? process.env.SUDO_UID;
  const proposedUid = record?.enrollUid ?? (/^[1-9]\d*$/u.test(caller ?? '') ? Number(caller) : null);
  const enrollUid = desktopEnrollUid(proposedUid);

  // Recorded before the first change, so an install that stops part-way is
  // recognised as this installer's own on the next run.
  if (record === null) {
    await writeRecord({ version: 1, state: 'installing', accounts: { node: ACCOUNTS.node, publisher: ACCOUNTS.publisher },
      group: ACCOUNTS.group, appRoot: LAYOUT.appRoot, port: options.port, enrollUid, reach, ...(relay ? { irohRelay: relay } : {}),
      ...(managedSetup ? { managedSetup } : {}), ...(ownerRing ? { ownerRing } : {}), startedAt: new Date().toISOString() });
  }
  const since = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const currentConfig = exists(LAYOUT.config) ? await Bun.file(LAYOUT.config).json() : null;
  const custom = currentConfig ? Boolean(currentConfig.renderer) : Boolean(rendererRequest ?? record?.renderer);
  let ids = updating ? null : ensureAccounts();
  const seedNote = await installProgram(programPath, options.seed, { custom, beforeSwap() {
    if (updating) {
      ids = ensureAccounts();
      systemctl('stop', ...UNITS);
    }
  } });
  let renderer = record?.renderer ?? null;
  if (rendererRequest !== null) {
    await ensureDirectory(LAYOUT.nodeHome, { owner: ids.node, group: ids.share, mode: 0o700 });
    await ensureDirectory(LAYOUT.renderers, { owner: ids.node, group: ids.share, mode: 0o700 });
    const { installRenderer } = await import('../renderer-install.js');
    renderer = await installRenderer({ ...rendererRequest, parent: LAYOUT.renderers, owner: ids.node, group: ids.share });
    say(`Renderer "${renderer.name}" copied to ${renderer.directory}.`);
    if (exists(LAYOUT.config)) say('Setup already finished: the node config keeps its renderer section; edit it to switch renderers.');
  }
  await installState(ids, { port: options.port, clientId, relay, reach, renderer, publication, enrollUid, managedSetup, ownerRing });
  if (ownerRing) await ensureDirectory(LAYOUT.publisherRingCheckpoint, { owner: ids.publisher, group: ids.publisherGroup, mode: 0o700 });
  const units = await unitTexts();
  for (const [name, text] of Object.entries(units)) await writeOwned(path.join(LAYOUT.unitDir, name), text);
  await writeRecord({ version: 1, state: 'installed', accounts: { node: ACCOUNTS.node, publisher: ACCOUNTS.publisher },
    group: ACCOUNTS.group, appRoot: LAYOUT.appRoot, port: options.port, enrollUid, reach,
    github: { ...(clientId ? { clientId } : {}), ...(githubOrigin ? { origin: githubOrigin } : {}) }, ...(relay ? { irohRelay: relay } : {}),
    ...(publication ? { publication } : {}), ...(renderer ? { renderer } : {}), ...(managedSetup ? { managedSetup } : {}),
    ...(ownerRing ? { ownerRing } : {}), installedAt: record?.installedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString() });
  systemctl('daemon-reload');
  if (ownerRing) say('Publishing is paused until you pin the first device’s public key-ring history.');
  else printEnrollment(ids, options.port, enrollUid);
  const enabled = systemctl('enable', '--now', 'cyberbaser-node.service', 'cyberbaser-config.path');
  // The publisher runs from the start: in setup mode (sign-in, repository
  // choice, the mirror, the starter publish.yml) until the node config exists.
  systemctl('enable', '--now', 'cyberbaser-publisher.service');
  if (enabled.status !== 0) { process.stderr.write('The services were installed but did not start; see: journalctl -u cyberbaser-node\n'); return 1; }
  say(`Installed (${seedNote}).`);
  if (exists(LAYOUT.config)) {
    say(`Cyberbaser is running: http://127.0.0.1:${options.port}/`);
    return 0;
  }
  if (managedSetup) {
    say('First-run invitations are available only through the paired desktop helper.');
    return 0;
  }
  const link = setupLink(since);
  say(link === null ? 'The node is starting; run "cyberbaser status" for the setup address.' : `Open this to finish setup: ${link}`);
  return 0;
}

export async function uninstall(args, { programPath }) {
  let options;
  try { options = parse(args, ['--yes', '--dry-run', '--purge']); }
  catch (error) { process.stderr.write(`${error.message}\n`); return 2; }
  if (options.dryRun) {
    say(`cyberbaser uninstall would stop and remove the services and ${LAYOUT.appRoot}${options.purge
      ? `, then delete all Cyberbaser data and the accounts` : `, and keep your data in ${LAYOUT.nodeHome}, ${LAYOUT.shared} and ${LAYOUT.publisherHome}`}.`);
    return 0;
  }
  if (process.getuid() !== 0) return elevate('uninstall', args, programPath);
  const { record, found } = survey();
  if (record === null) {
    if (found.length === 0) { say('Cyberbaser is not installed.'); return 0; }
    process.stderr.write(`Found a setup this installer did not make, so nothing was removed:\n${found.map((item) => `  - ${item}`).join('\n')}\n`);
    return 1;
  }
  systemctl('disable', '--now', ...UNITS);
  for (const unit of UNITS) await rm(path.join(LAYOUT.unitDir, unit), { force: true });
  systemctl('daemon-reload');
  await removeTree(LAYOUT.appRoot);
  if (options.purge) {
    for (const target of [LAYOUT.nodeHome, LAYOUT.shared, LAYOUT.publisherHome,
      ...(record.ownerRing === true ? [LAYOUT.publisherRingCheckpoint] : [])]) await removeTree(target);
    for (const name of [ACCOUNTS.publisher, ACCOUNTS.node]) if (userEntry(name)) run('userdel', [name], { allowFail: true });
    if (groupEntry(ACCOUNTS.group)) run('groupdel', [ACCOUNTS.group], { allowFail: true });
    await removeTree(LAYOUT.recordDir);
    say('Cyberbaser and all its data were removed.');
  } else {
    await writeRecord({ ...record, state: 'removed', removedAt: new Date().toISOString() });
    say(`Cyberbaser was removed. Your data and its two accounts are kept in ${LAYOUT.nodeHome}, ${LAYOUT.shared} and ${LAYOUT.publisherHome}; "cyberbaser uninstall --purge" deletes them.`);
  }
  return 0;
}

export async function status() {
  const { record, found } = survey();
  if (record === null) {
    say(found.length === 0 ? 'Cyberbaser is not installed.' : `Not installed by this program, but found: ${found.join(', ')}`);
    return found.length === 0 ? 0 : 1;
  }
  say(`Cyberbaser ${record.state === 'installed' ? 'installed' : record.state === 'installing' ? 'partly installed (run install again to finish)' : 'removed (data kept)'} in ${record.appRoot}`);
  say(`Accounts: node "${record.accounts.node}", publisher "${record.accounts.publisher}", group "${record.group}"`);
  for (const unit of UNITS) {
    const state = run('systemctl', ['is-active', unit], { allowFail: true }).stdout.trim() || 'unknown';
    say(`  ${unit}: ${state}`);
  }
  if (record.state === 'installed') {
    if (record.managedSetup === true && !existsSync(LAYOUT.config)) {
      say('First-run invitations are available only through the paired desktop helper.');
      return 0;
    }
    say(existsSync(LAYOUT.config) || process.getuid() !== 0
      ? `Address: http://127.0.0.1:${record.port}/`
      : `Setup not finished: ${setupLink('-1h') ?? `http://127.0.0.1:${record.port}/setup`}`);
  }
  return 0;
}

// Internal: the node service entry. First-run setup until the config exists.
export function nodeServiceArgs({ truenas = false } = {}) {
  const record = readInstallRecord();
  return existsSync(LAYOUT.config)
    ? { mode: 'node', args: [LAYOUT.config, ...(record?.managedSetup === true
      ? ['--managed-setup', path.join(LAYOUT.setup, 'management'), String(record.port)] : [])] }
    : { mode: 'setup', args: [LAYOUT.setup, String(record?.port ?? DEFAULT_PORT), LAYOUT.publisherSocket,
      truenas ? `${LAYOUT.nodeRun}/layout.json` : LAYOUT.layoutFile] };
}

// Internal: the installed publisher service. Setup mode (no push, sign-in,
// mirror and the one starter file) until its copy of the node config exists;
// then the normal publisher. The config path unit restarts it when setup ends.
export function ownerRingInstalled(record = readInstallRecord()) {
  if (record && Object.hasOwn(record, 'ownerRing') && typeof record.ownerRing !== 'boolean') {
    throw new Error('Invalid installed owner-ring setting.');
  }
  if (record?.ownerRing === true) return true;
  if (exists(LAYOUT.publisherRingCheckpoint)) {
    // The container layout can reserve an empty mount even for legacy installs.
    // Never ignore an initialized checkpoint, including its lock.
    const target = LAYOUT.publisherRingCheckpoint;
    const info = lstatSync(target);
    if (record?.state !== 'container' || !info.isDirectory()
      || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700 || readdirSync(target).length !== 0) {
      throw new Error('Owner ring checkpoint exists without its installed ring setting.');
    }
  }
  return false;
}

export function requireContainerRingCheckpoint(record = readInstallRecord()) {
  if (record?.state !== 'container' || record.ownerRing !== true) return;
  const install = lstatSync(INSTALL_RECORD);
  if (!install.isFile() || install.uid !== 0 || install.gid !== 0 || install.nlink !== 1 || (install.mode & 0o7777) !== 0o644) {
    throw new Error('Unsafe container install record.');
  }
  const target = LAYOUT.publisherRingCheckpoint;
  const info = lstatSync(target);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.gid !== groupEntry(ACCOUNTS.group)?.id
    || (info.mode & 0o7777) !== 0o700 || spawnSync('/usr/bin/mountpoint', ['-q', '--', target]).status !== 0) {
    throw new Error('The publisher requires a separate, private checkpoint mount.');
  }
}

export function publisherServiceMode(record = readInstallRecord()) {
  const github = record?.github ?? {};
  // Signed publish: where the owner keys live (never from the config copy) and the first-device page port.
  const signed = { owners: LAYOUT.publisherOwners, ...(ownerRingInstalled(record)
    ? { checkpointDirectory: LAYOUT.publisherRingCheckpoint }
    : { enrollPort: enrollPagePort(record?.port ?? DEFAULT_PORT) }) };
  const configFile = record?.state === 'container' ? CONTAINER_CONFIG : LAYOUT.publisherConfig;
  if (existsSync(configFile)) {
    return { mode: 'publisher', configFile, socketPath: LAYOUT.publisherSocket,
      repository: path.join(LAYOUT.publisherHome, 'push.git'), github, ...signed };
  }
  return { mode: 'setup', socketPath: LAYOUT.publisherSocket, stateDirectory: LAYOUT.publisherForge, clientId: github.clientId ?? null,
    mirror: LAYOUT.mirror, checkout: path.join(LAYOUT.notes, 'notes'), github, ...signed };
}

export function desktopEnrollUid(uid, node = userEntry(ACCOUNTS.node), publisher = userEntry(ACCOUNTS.publisher)) {
  return validEnrollUid(uid) && uid !== 0 && uid !== node?.id && uid !== publisher?.id ? uid : null;
}

export async function runPublisherService({ appRoot, signal = null }) {
  const record = readInstallRecord();
  const plan = publisherServiceMode(record);
  requireContainerRingCheckpoint(record);
  const { groupId } = await import('../accounts.js');
  const socketGroup = groupId(ACCOUNTS.group);
  const { createGithubHttp } = await import('../../../apps/owner-alpha/src/publisher/forge-access.js');
  const http = plan.github.origin ? createGithubHttp({ apiBaseUrl: plan.github.origin, webBaseUrl: plan.github.origin }) : undefined;
  const publisherCli = await import('../../../apps/owner-alpha/bin/owner-alpha-publisher.js');
  // Signed publish, enforced: the owner-key list is the publisher's own state.
  const enrollUid = record?.state === 'container' ? process.getuid() : desktopEnrollUid(record?.enrollUid);
  const { installedEnrollment } = await import('../../../apps/owner-alpha/src/publisher/owner-services.js');
  const owners = { directory: plan.owners, enrollment: installedEnrollment(), ...(plan.checkpointDirectory === undefined
    ? { enrollPort: plan.enrollPort, authorizedUids: enrollUid === null ? [] : [enrollUid] }
    : { checkpointDirectory: plan.checkpointDirectory,
      // Site 1's gatekeeper certifies added sites' gatekeeper keys (public website sealing).
      ...(record?.state === 'container' ? { siteGatekeepers: async (slug) => (await import('./container-sites.js')).addedGatekeeperIdentity(slug) } : {}) }) };
  // Added sites' gatekeepers run beside the first site's, in this process.
  const added = record?.state === 'container'
    ? await (await import('./container-sites.js')).startAddedGatekeepers({ appRoot, socketGroup, http, signal,
      adminRing: plan.checkpointDirectory === undefined ? null : { directory: plan.owners, checkpointDirectory: plan.checkpointDirectory },
      log: (line) => process.stdout.write(`Sites: ${line}\n`) })
    : [];
  if (plan.mode === 'publisher') {
    await publisherCli.runPublisherCli({ configFile: plan.configFile, socketPath: plan.socketPath, repository: plan.repository,
      projectRoot: appRoot, socketGroup, owners, signal, ...(http ? { forgeOptions: { http } } : {}) });
  } else {
    // No client ID: setup creates the GitHub App from a manifest; the publisher keeps it.
    await publisherCli.runSetupForgeCli({ socketPath: plan.socketPath, stateDirectory: plan.stateDirectory, clientId: plan.clientId,
      mirror: plan.mirror, checkout: plan.checkout, socketGroup, http, owners, signal });
  }
  await Promise.allSettled(added);
  return 0;
}

// Internal, root, before the publisher starts: copy the node config into the
// publisher's own owner-only file. The source must be one regular file owned
// by the node account; it is never followed through a link. No node config
// yet means setup: there is nothing to copy and the publisher runs in setup mode.
export async function syncPublisherConfig() {
  if (process.getuid() !== 0) { process.stderr.write('sync-publisher-config runs as root from the publisher service\n'); return 1; }
  const node = userEntry(ACCOUNTS.node);
  const publisher = userEntry(ACCOUNTS.publisher);
  const share = groupEntry(ACCOUNTS.group);
  if (!node || !publisher || !share) { process.stderr.write('Cyberbaser accounts are missing\n'); return 1; }
  if (!exists(LAYOUT.config)) {
    await rm(LAYOUT.publisherConfig, { force: true });
    return 0;
  }
  let handle;
  try {
    handle = await open(LAYOUT.config, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.uid !== node.id || (metadata.mode & 0o077) !== 0
      || metadata.size > 1024 * 1024) throw new Error('node config is not one private regular file of the node account');
    const text = await handle.readFile('utf8');
    JSON.parse(text);
    await writeOwned(LAYOUT.publisherConfig, text, { owner: publisher.id, group: share.id, mode: 0o600 });
    return 0;
  } catch (error) {
    process.stderr.write(`publisher config not copied: ${error.message}\n`);
    return 1;
  } finally {
    await handle?.close();
  }
}

