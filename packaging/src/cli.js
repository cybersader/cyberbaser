#!/usr/bin/env bun
// The one Cyberbaser program. Each mode wraps an existing entry point unchanged;
// this file only selects it, checks the account it runs under, and fixes argv.
import { appRoot, isCompiled } from './runtime.js';
import path from 'node:path';
import { accountProblem, readInstallRecord } from './accounts.js';
import { platformFor } from './platform/index.js';
import { REACH_USAGE, resolveReach } from '../../apps/owner-alpha/src/core/reach.js';

export const VERSION = '0.1.0';

// Repository-relative entry points, wrapped as they are.
export const ENTRIES = Object.freeze({
  node: 'apps/owner-alpha/src/server.js',
  publisher: 'apps/owner-alpha/bin/owner-alpha-publisher.js',
  intake: 'apps/account-free-intake/bin/server.js',
  pair: 'apps/owner-alpha/bin/cyberbaser-pair.js',
  setup: 'apps/owner-alpha/bin/cyberbaser-setup.js',
});

const HELP = {
  main: `Cyberbaser ${VERSION}: one program for the owner node and its helpers.

Usage: cyberbaser <mode> [arguments]

  node <config>                      Run the owner node (web app, Iroh, review).
  publisher <config> <socket> <repo> Run the publisher, the only part that holds
                                     the forge key. Options: --socket-group <name>
  publisher save-token <config> <owner/name>
                                     Save a pasted token (read from standard input).
  publisher enroll-arm               Activate the provisioned Site 1 enrollment policy once.
  publisher enroll-window [minutes]  Open device starts for 15 minutes (maximum 30).
  publisher enroll-link              Print public launch link and server profile.
  publisher enroll-status            Show redacted Site 1 enrollment state.
  publisher admin-setup <policy> <host-key> <socket|docker:id>
                                     Confirm the first administrator from the trusted host.
  publisher approve-registration <policy> <host-key> <socket|docker:id> <code>
                                     Approve one passkey from the trusted host.
  auth serve                         Run the private passkey backend.
  publisher enroll-code              Show a new code to set up the first device
                                     that approves publishing (administrator).
  publisher reset-owners             Remove every device that can publish and show
                                     a new code and recovery code (administrator).
  intake --config <file>             Run the suggestion intake (the node starts it).
  pair <code or link> [--state <file>]
                                     Pair this machine's agent with an owner node.
  server enrollment-profile <policy> <ticket>
                                     Export a public server descriptor.
  server enroll-link <ref>           Print only the two non-secret launch links.
  server admin-setup <policy> <host-key> <socket>
                                     Confirm the first administrator on the local host.
  server approve-registration <policy> <host-key> <socket> <code>
                                     Compare and approve one passkey on the host.
  server setup                       Open a paired Cyberbaser server (desktop).
  server add                         Open the trusted Add server dialog (desktop).
  install                            Install as a background service (asks for the
                                     admin password once).
  uninstall [--purge]                Remove the service; keeps your data unless --purge.
  status                             Show what is installed and running.
  version                            Print the version.

Run "cyberbaser <mode> --help" for one mode.`,
  node: 'Usage: cyberbaser node <config-file>\nRuns the owner node from one owner-only JSON config. Installed: runs as the "cyberbaser" account.',
  publisher: 'Usage: cyberbaser publisher <config-file> <socket-path> <bare-repository> [--socket-group <group>]\n       cyberbaser publisher save-token <config-file> <owner/name>   (token on standard input)\n       cyberbaser publisher enroll-arm | enroll-window [minutes] | enroll-link | enroll-status   (Site 1 ring only)\n       cyberbaser publisher admin-setup <policy> <host-key> <socket|docker:id>\n       cyberbaser publisher approve-registration <policy> <host-key> <socket|docker:id> <code>\n       cyberbaser publisher enroll-code | reset-owners   (administrator; legacy installs only)\n       cyberbaser publisher ring-site | ring-import [<genesis fingerprint>]   (administrator; ring installs only, public history on standard input)\nThe only process that holds forge credentials. Installed: runs as the "cyberbaser-publisher" account.',
  auth: 'Usage: cyberbaser auth serve\nRequires the private passkey policy, secrets, state and Unix sockets.',
  intake: 'Usage: cyberbaser intake --config <absolute-config-file>\nThe suggestion intake. The node starts it beside itself; it runs as the node account.',
  pair: 'Usage: cyberbaser pair <code or obsidian:// link> [--state <absolute new file>]\nPairs an agent on this machine with an owner node; confirm the four words on the owner screen.',
  install: `Usage: cyberbaser install [--yes] [--dry-run] [--quartz-seed <archive>] [--port <n>] [--github-client-id <id>] [--github-origin <url>] [--iroh-relay none|n0|<https url>|http://127.0.0.1:<port>/]
         [--reach ${REACH_USAGE}] [--site private|public] [--renderer <dir> --renderer-name <name> --renderer-quartz-commit <sha> --renderer-fingerprint <a,b,c | @file>]
Installs Cyberbaser as a background service. Asks for the admin password once (pkexec or sudo).
Creates the accounts "cyberbaser" (node) and "cyberbaser-publisher" (publisher), owner-only state, and the services.
--github-client-id: a GitHub App you registered by hand (device flow). Without it, setup creates your own app on GitHub.
--reach: phone/agent ingress for first-run setup and the installed node (default: direct).
--site private: the website is the node's own private site; nothing is deployed to the web.
--managed-setup: experimental native fixture mode for a new install; setup invitations use private management only.
--owner-ring: experimental native fixture mode for a fresh install; publishing requires a client-created key ring.
--renderer: the site's own renderer, copied into the node's state and owned by the node account.`,
  uninstall: 'Usage: cyberbaser uninstall [--purge] [--yes] [--dry-run]\nStops and removes the services and program files. Keeps your data and accounts unless --purge.',
  status: 'Usage: cyberbaser status\nShows what is installed, which services run, and the local address.',
  server: 'Usage: cyberbaser server setup | add | enrollment-profile <policy> <ticket> | enroll-link <ref> | admin-setup <policy> <host-key> <socket> | approve-registration <policy> <host-key> <socket> <code>\nOpen a paired server or add an existing server from the trusted installer.',
};

// Used by the installed services and container entrypoint, not listed in help.
const INTERNAL = Object.freeze(['truenas-auth', 'service-node', 'service-publisher', 'sync-publisher-config', 'sync-container-publisher-config', 'watch-container-publisher-config', 'validate-reach']);

function out(text) { process.stdout.write(`${text}\n`); }

// Spawned by the node as `<program> <app>/apps/account-free-intake/bin/server.js --config <file>`.
function spawnedEntry(argument) {
  if (typeof argument !== 'string' || !path.isAbsolute(argument)) return null;
  for (const [mode, entry] of Object.entries(ENTRIES)) {
    if (argument === path.join(appRoot(), entry)) return mode;
  }
  return null;
}

async function runEntry(mode, args) {
  const entry = ENTRIES[mode];
  if (!isCompiled()) {
    // From source: run the entry file itself, exactly as before.
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '..', '..', entry), ...args],
      { stdio: ['inherit', 'inherit', 'inherit'] });
    process.exitCode = await child.exited;
    return;
  }
  // Compiled: the wrapped module reads process.argv.slice(2) (or [2], [3], ...).
  process.argv.splice(2, process.argv.length - 2, ...args);
  globalThis.__cyberbaserEntry = entry;
  switch (mode) {
    case 'node': await import('../../apps/owner-alpha/src/server.js'); break;
    case 'publisher': await import('../../apps/owner-alpha/bin/owner-alpha-publisher.js'); break;
    case 'intake': await import('../../apps/account-free-intake/bin/server.js'); break;
    case 'pair': await import('../../apps/owner-alpha/bin/cyberbaser-pair.js'); break;
    case 'setup': await import('../../apps/owner-alpha/bin/cyberbaser-setup.js'); break;
    default: throw new Error('unknown entry');
  }
}

// The publisher with a socket group: the same CLI function with one extra option.
async function runPublisherWithGroup(args) {
  const index = args.indexOf('--socket-group');
  const group = args[index + 1];
  const rest = args.filter((_, i) => i !== index && i !== index + 1);
  if (rest.length !== 3 || !group) {
    process.stderr.write(`${HELP.publisher}\n`);
    process.exitCode = 1;
    return;
  }
  const { groupId } = await import('./accounts.js');
  const socketGroup = groupId(group);
  if (socketGroup === null) {
    process.stderr.write('cyberbaser publisher: unknown socket group\n');
    process.exitCode = 1;
    return;
  }
  const { runPublisherCli } = await import('../../apps/owner-alpha/bin/owner-alpha-publisher.js');
  try {
    await runPublisherCli({ configFile: rest[0], socketPath: rest[1], repository: rest[2],
      ...(isCompiled() ? { projectRoot: appRoot() } : {}), socketGroup });
  } catch (error) {
    process.stderr.write(`owner-alpha publisher failed${error?.code ? `: ${error.code}` : ''}\n`);
    process.exitCode = 1;
  }
}

// Signed publish administration, as the publisher account. Root re-runs itself
// as that account, so the files stay the publisher's own.
const ENROLL_ADMIN = new Set(['enroll-arm', 'enroll-window', 'enroll-link', 'enroll-status']);
const OWNER_ADMIN = new Set([...ENROLL_ADMIN, 'enroll-code', 'reset-owners', 'ring-site', 'ring-import', 'ring-claim-open']);

// Not a socket operation. The process runs under the installed publisher UID.
export async function publisherEnrollmentCommand(options, command, parameter, env = process.env) {
  if (!options.enrollment || !ENROLL_ADMIN.has(command) || (parameter !== undefined
    && (command !== 'enroll-window' || !/^(?:[1-9]|[12][0-9]|30)$/u.test(parameter)))) throw new Error('invalid enrollment arguments');
  const { createOwnerRing } = await import('../../apps/owner-alpha/src/publisher/owner-ring.js');
  const { enrollment: gate, publisher } = await createOwnerRing(options);
  if (command === 'enroll-arm') await gate.arm(env.CYBERBASER_SETUP_POLICY_DIGEST);
  if (command === 'enroll-window') await gate.openWindow(parameter === undefined ? 15 : Number(parameter));
  const status = await gate.operatorStatus();
  if (command !== 'enroll-link') return status;
  const { loadBootstrapPolicy } = await import('../../apps/owner-alpha/src/publisher/enrollment-policy.js');
  const { enrollmentLinks, publicEnrollmentProfile } = await import('../../apps/owner-alpha/src/publisher/enrollment-host.js');
  const { policy } = await loadBootstrapPolicy(options.enrollment.source, publisher);
  if (!status.window || !['oidc-device', 'passkey'].includes(status.mode)) throw new Error('no enrollment window');
  const { profile, fingerprint } = await publicEnrollmentProfile(policy, env.CYBERBASER_ENROLLMENT_TICKET, env.CYBERBASER_ENROLLMENT_RELAY || null);
  return { link: enrollmentLinks(profile.ref).browser, profile, fingerprint };
}

async function runOwnerAdmin([command, parameter, ...extra]) {
  try {
    const { LAYOUT, ownerRingInstalled, requireContainerRingCheckpoint } = await import('./platform/linux-systemd.js');
    // An added site's gatekeeper on a server with several sites: `--site <name>`.
    const site = ['ring-site', 'ring-claim-open'].includes(command) && parameter === '--site' && extra.length === 1 ? extra[0] : null;
    if ((site === null && extra.length > 0) || (['ring-site', 'ring-claim-open'].includes(command) && parameter !== undefined && site === null)) {
      throw new Error('invalid owner arguments');
    }
    const record = readInstallRecord();
    const ring = ownerRingInstalled(record);
    if (ring !== (command.startsWith('ring-') || ENROLL_ADMIN.has(command))) throw new Error('wrong installed owner authority');
    requireContainerRingCheckpoint(record);
    const { enrollCodeCli, importOwnerRingCli } = await import('../../apps/owner-alpha/bin/owner-alpha-publisher.js');
    let ringOptions = { directory: LAYOUT.publisherOwners, checkpointDirectory: LAYOUT.publisherRingCheckpoint };
    if (site !== null) {
      const { addedSiteGatekeeper } = await import('./platform/container-sites.js');
      const layout = await addedSiteGatekeeper(site);
      ringOptions = { directory: layout.publisherOwners, checkpointDirectory: layout.publisherRingCheckpoint };
    }
    if (ring && site === null) {
      const { installedEnrollment } = await import('../../apps/owner-alpha/src/publisher/owner-services.js');
      ringOptions.enrollment = installedEnrollment();
    }
    if (ENROLL_ADMIN.has(command)) {
      out(JSON.stringify(await publisherEnrollmentCommand(ringOptions, command, parameter)));
    } else if (command === 'ring-site' || command === 'ring-claim-open') {
      const { createOwnerRing } = await import('../../apps/owner-alpha/src/publisher/owner-ring.js');
      const gatekeeper = await createOwnerRing(ringOptions);
      out(command === 'ring-site' ? gatekeeper.publisher : JSON.stringify(await gatekeeper.openClaim()));
    } else if (command === 'ring-import') {
      await importOwnerRingCli({ ...ringOptions, pin: parameter });
    } else {
      await enrollCodeCli({ directory: parameter ?? LAYOUT.publisherOwners, reset: command === 'reset-owners' });
    }
  } catch (error) {
    const reason = error?.code === 'owner-ring-refused' ? error.details?.reason : error?.code;
    process.stderr.write(`Owner administration refused${reason ? `: ${reason}` : ''}. Check the installed key authority and arguments.\n`);
    process.exitCode = 1;
  }
}

export async function main(argv) {
  const spawned = spawnedEntry(argv[0]);
  if (spawned !== null) return guarded(spawned, argv.slice(1));
  const [mode = 'help', ...args] = argv;
  if (mode === 'help' || mode === '--help' || mode === '-h') { out(HELP.main); return; }
  if (mode === 'version' || mode === '--version') { out(`cyberbaser ${VERSION} (${process.env.CYBERBASER_BUILD_TARGET ?? 'source'})`); return; }
  if (!Object.hasOwn(HELP, mode) && !INTERNAL.includes(mode)) {
    process.stderr.write(`cyberbaser: unknown mode "${mode}"\n\n${HELP.main}\n`);
    process.exitCode = 2;
    return;
  }
  if (!INTERNAL.includes(mode) && (args.includes('--help') || args.includes('-h'))) { out(HELP[mode]); return; }
  if (mode === 'truenas-auth' || mode === 'auth') {
    try {
      if (mode === 'truenas-auth' ? args.length || process.getuid() !== 65531 || process.getgid() !== 65531
        : args.length !== 1 || args[0] !== 'serve') throw new Error('invalid auth service mode');
      process.umask(0o077);
      const { startAuthDaemon } = await import('../../apps/owner-alpha/src/auth/daemon.js');
      const daemon = await startAuthDaemon();
      const stop = async () => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        try { await daemon.close(); } catch { process.exitCode = 1; }
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    } catch { process.stderr.write('Private authentication service refused to start.\n'); process.exitCode = 1; }
    return;
  }
  if ((mode === 'publisher' || mode === 'server') && args[0] === 'admin-setup') {
    try {
      if (args.length !== 4 || (mode === 'server' && args[3].startsWith('docker:'))) throw new Error('invalid setup arguments');
      const { adminSetupOnHost } = await import('./approve-registration.js');
      await adminSetupOnHost(...args.slice(1));
    } catch { process.stderr.write('Administrator setup refused.\n'); process.exitCode = 1; }
    return;
  }
  if (mode === 'publisher' && ['approve-registration', 'registration-exchange'].includes(args[0])) {
    try {
      const { approveOnHost, registrationExchange } = await import('./approve-registration.js');
      if (args[0] === 'approve-registration' && args.length === 5) await approveOnHost(...args.slice(1));
      else if (args[0] === 'registration-exchange' && args.length === 2) await registrationExchange(args[1]);
      else throw new Error('invalid registration arguments');
    } catch { process.stderr.write('Passkey registration approval refused.\n'); process.exitCode = 1; }
    return;
  }
  if (mode === 'server') {
    const [action, ...values] = args;
    try {
      if (action === 'enrollment-profile' && values.length === 2) {
        const { loadHostAnchor } = await import('../../apps/owner-alpha/src/publisher/enrollment-policy.js');
        const { enrollmentProfile } = await import('../../apps/owner-alpha/src/publisher/enrollment-host.js');
        const { policy } = await loadHostAnchor(values[0]);
        const { profile, fingerprint } = await enrollmentProfile(policy, values[1]);
        out(JSON.stringify(profile));
        process.stderr.write(`Convey this fingerprint independently: ${fingerprint}\n`);
      } else if (action === 'enroll-link' && values.length === 1) {
        const { enrollmentLinks } = await import('../../apps/owner-alpha/src/publisher/enrollment-host.js');
        const links = enrollmentLinks(values[0]);
        out(links.browser);
        out(links.app);
      } else if (action === 'approve-registration' && values.length === 4) {
        const { approveOnHost } = await import('./approve-registration.js');
        await approveOnHost(...values);
      } else if (action === 'setup' && values.length === 0) {
        const { desktopServerSetup } = await import('./setup-desktop.js');
        const worker = [...(isCompiled() ? [process.execPath] : [process.execPath, path.join(import.meta.dir, 'cli.js')]),
          'server', 'browser-worker'];
        await desktopServerSetup({ worker });
      } else if (action === 'add' && values.length === 0) {
        const { desktopAddServer } = await import('./setup-desktop.js');
        await desktopAddServer();
      } else if (action === 'browser-worker' && [3, 4].includes(values.length)) {
        const { runBrowserWorker } = await import('./setup-browser.js');
        await runBrowserWorker({ directory: values[0], port: Number(values[1]), chromium: values[2], mode: values[3] });
      } else if (['hold', 'stream', 'admin', 'provision', 'plugin-manifest', 'plugin-main', 'plugin-style'].includes(action) && values.length === 0 && isCompiled()) {
        const { LAYOUT } = await import('./platform/linux-systemd.js');
        const { connectManagementSocket, provisionSetupIdentity, runSetupConnector } = await import('../../apps/owner-alpha/src/setup-management.js');
        const directory = path.join(LAYOUT.setup, 'management');
        const install = readInstallRecord();
        if (accountProblem('node', { record: install }) !== null || process.getuid() === 0) throw new Error('wrong-node-account');
        if (install?.state === 'container' && (install.managedSetup !== true || process.getuid() !== 65532 || process.getgid() !== 65530)) {
          throw new Error('wrong-container-setup-profile');
        }
        if (action.startsWith('plugin-')) {
          const { boundedFile, PLUGIN_DIR, PLUGIN_FILE_LIMIT } = await import('./setup-vault.js');
          const { PLUGIN_OPERATIONS } = await import('./setup-transport.js');
          const file = Object.keys(PLUGIN_OPERATIONS).find((name) => PLUGIN_OPERATIONS[name] === action);
          const bytes = await boundedFile(path.join(appRoot(), PLUGIN_DIR, file), PLUGIN_FILE_LIMIT, { local: false });
          await new Promise((resolve, reject) => process.stdout.write(bytes, (error) => error ? reject(error) : resolve()));
        } else if (action === 'provision') out(JSON.stringify(await provisionSetupIdentity(directory)));
        else if (action === 'hold') {
          const stream = await connectManagementSocket(directory, 'service');
          stream.destroy();
          out('cyberbaser-setup-v1');
          for await (const chunk of process.stdin) { if (chunk.length) throw new Error('invalid-hold-input'); }
        } else await runSetupConnector(directory, action === 'stream' ? 'service' : 'admin');
      } else throw new Error('unsupported-server-action');
    } catch { process.stderr.write('Cyberbaser server action could not complete.\n'); process.exitCode = 1; }
    return;
  }
  if (mode === 'validate-reach') {
    try {
      if (args.length !== 1) throw new Error('Expected one reach setting.');
      out(resolveReach(args[0]).ipv4 ?? '');
    } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
    return;
  }
  if (mode === 'service-node') {
    // The installed node service: first-run setup until the config exists.
    const { nodeServiceArgs } = await import('./platform/linux-systemd.js');
    const install = readInstallRecord();
    const truenas = args.length === 1 && args[0] === '--truenas' && install?.state === 'container';
    if (!truenas && (args.length !== 0 || (install?.state === 'container' && install.managedSetup === true))) {
      process.exitCode = 2;
      return;
    }
    const next = nodeServiceArgs({ truenas });
    // Enrollment is for a provisioned node, never the first-run pairing wizard.
    if (next.mode === 'setup' && process.env.CYBERBASER_NODE_ENROLLMENT_PINS) {
      process.stderr.write('Administrator enrollment requires an existing Site 1 configuration.\n');
      process.exitCode = 1;
      return;
    }
    return guarded(next.mode, next.args);
  }
  if (mode === 'service-publisher') {
    // The installed publisher service: setup mode until its config copy exists.
    const problem = accountProblem('publisher');
    if (problem !== null) { process.stderr.write(`cyberbaser publisher: ${problem}\n`); process.exitCode = 1; return; }
    const { runPublisherService } = await import('./platform/linux-systemd.js');
    let dispose;
    try {
      const controller = new AbortController();
      if (args.length > 0) {
        if (args.length !== 1 || args[0] !== '--container-reload' || readInstallRecord()?.state !== 'container') {
          throw new Error('invalid publisher service mode');
        }
        const { watchContainerConfig } = await import('./platform/container-config.js');
        dispose = watchContainerConfig({ onChange() {
          process.stdout.write('Publisher config changed; restarting.\n');
          controller.abort();
        } });
      }
      process.exitCode = await runPublisherService({ appRoot: appRoot(), signal: controller.signal });
    } catch (error) { process.stderr.write(`cyberbaser publisher failed${error?.code ? `: ${error.code}` : ''}\n`); process.exitCode = 1; }
    finally { dispose?.(); }
    return;
  }
  if (mode === 'watch-container-publisher-config') {
    if (args.length !== 0 || process.getuid?.() !== 0 || readInstallRecord()?.state !== 'container') {
      process.exitCode = 2;
      return;
    }
    const { reconcileContainerConfig } = await import('./platform/container-config.js');
    let active = true;
    let reported = false;
    const stop = () => { active = false; };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
      while (active) {
        try { await reconcileContainerConfig(); reported = false; }
        catch {
          if (!reported) process.stderr.write('Container publisher config was not reconciled.\n');
          reported = true;
        }
        if (active) await Bun.sleep(1000);
      }
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
    return;
  }
  if (mode === 'sync-container-publisher-config') {
    try {
      if (args.length !== 0 || process.getuid?.() !== 0) throw new Error('not the config oneshot');
      const { reconcileContainerConfig } = await import('./platform/container-config.js');
      out(await reconcileContainerConfig());
    } catch {
      // Do not log node-controlled config values or contents.
      process.stderr.write('Container publisher config was not reconciled.\n');
      process.exitCode = 1;
    }
    return;
  }
  if (mode === 'sync-publisher-config') {
    const { syncPublisherConfig } = await import('./platform/linux-systemd.js');
    process.exitCode = await syncPublisherConfig();
    return;
  }
  if (mode === 'publisher' && OWNER_ADMIN.has(args[0]) && process.getuid?.() === 0) {
    // The administrator: run the same command as the publisher account.
    const { userEntry, groupEntry, DEFAULT_ACCOUNTS } = await import('./accounts.js');
    const account = userEntry(DEFAULT_ACCOUNTS.publisher);
    const group = groupEntry(DEFAULT_ACCOUNTS.group);
    if (!account || !group) { process.stderr.write('cyberbaser publisher: not installed on this machine\n'); process.exitCode = 1; return; }
    const { spawnSync } = await import('node:child_process');
    const env = { PATH: '/usr/bin:/bin', HOME: '/var/lib/cyberbaser-publisher' };
    for (const name of ['CYBERBASER_ENROLLMENT_POLICY', 'CYBERBASER_ENROLLMENT_TICKET', 'CYBERBASER_ENROLLMENT_RELAY', 'CYBERBASER_SETUP_POLICY_DIGEST']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const result = spawnSync('setpriv', ['--reuid', String(account.id), '--regid', String(group.id), '--clear-groups', '--',
      process.execPath, ...(isCompiled() ? [] : [path.join(import.meta.dir, 'cli.js')]), 'publisher', ...args],
    { stdio: 'inherit', cwd: '/var/lib/cyberbaser-publisher', env });
    process.exitCode = result.status ?? 1;
    return;
  }
  if (['install', 'uninstall', 'status'].includes(mode)) {
    const platform = platformFor(process.platform);
    process.exitCode = await platform[mode](args, { programPath: process.execPath, compiled: isCompiled() });
    return;
  }
  return guarded(mode, args);
}

async function guarded(mode, args) {
  const problem = accountProblem(mode);
  if (problem !== null) {
    process.stderr.write(`cyberbaser ${mode}: ${problem}\n`);
    process.exitCode = 1;
    return;
  }
  if (mode === 'publisher' && args.includes('--socket-group')) return runPublisherWithGroup(args);
  if (mode === 'publisher' && OWNER_ADMIN.has(args[0])) return runOwnerAdmin(args);
  return runEntry(mode, args);
}

if (import.meta.main) await main(process.argv.slice(2));
