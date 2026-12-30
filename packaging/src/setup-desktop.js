import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open } from 'node:fs/promises';
import path from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { privateDirectory, recordKey } from '../../apps/owner-alpha/src/setup-management.js';
import { findChromium, launchIsolatedBrowser, sandboxArgs, socketBridge } from './setup-browser.js';
import { showInvitation } from './setup-invite.js';
import { startServerSetup } from './setup-session.js';
import { tailscaleCheck } from './setup-transport.js';
import { installServerRecord, loadPairedSetupRecords, readInstallerRecord } from './setup-record-install.js';
import { discoverVaults } from './setup-vault.js';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';

export { loadPairedSetupRecords } from './setup-record-install.js';
const TITLE = 'Cyberbaser';
function launch(command, args) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  child.on('error', () => {});
  return { child, exit: new Promise((resolve) => child.once('close', resolve)) };
}
function dialog(mode, text, buttons = []) {
  return launch('/usr/bin/zenity', [mode, `--title=${TITLE}`, '--no-markup', `--text=${text}`, ...buttons]);
}
const actions = (yes, no) => [`--ok-label=${yes}`, `--cancel-label=${no}`];
// A reason for the log that can never carry a link, code or path: only a
// short machine code survives, anything else is reduced to the error class.
export function failureReason(error) {
  const code = typeof error?.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(error.code) ? error.code : null;
  const message = typeof error?.message === 'string' && /^[a-z0-9-]{1,64}$/u.test(error.message) ? error.message : null;
  return [message, code].filter(Boolean).join(' ') || (error?.name === 'Error' ? 'error' : String(error?.name ?? 'error').slice(0, 64));
}
const logFailure = (step, error) => process.stderr.write(`cyberbaser setup: ${step} failed: ${failureReason(error)}\n`);

async function choose(records) {
  if (records.length === 1) return records[0];
  const { child, exit } = launch('/usr/bin/zenity', ['--list', `--title=${TITLE}`, '--column=ID', '--hide-column=1',
    '--column=Installed server', '--print-column=1', ...records.flatMap((r) => [r.id, r.name])]);
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data) => { if (text.length < 128) text += data; });
  return await exit === 0 ? records.find((r) => r.id === text.trim()) : null;
}

async function output(run, signal) {
  let text = '';
  const abort = () => run.child.kill();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  run.child.stdout.setEncoding('utf8');
  run.child.stdout.on('data', (chunk) => {
    text += chunk;
    if (text.length > 8192) abort();
  });
  try { return await run.exit === 0 && !signal?.aborted && text.length <= 8192 ? text.trimEnd() : null; }
  finally { signal?.removeEventListener('abort', abort); }
}

function chooseFile({ title, directory = false, signal }) {
  return output(launch('/usr/bin/zenity', ['--file-selection', `--title=${title}`,
    ...(directory ? ['--directory'] : ['--file-filter=Cyberbaser server record | *.json'])]), signal);
}

async function chooseVault(candidates, site, { signal }) {
  const another = 'another-folder';
  if (candidates.length) {
    const selection = await output(launch('/usr/bin/zenity', ['--list', `--title=${TITLE}`, '--no-markup',
      `--text=Which Obsidian vault holds ${site}?`, '--ok-label=Use vault', '--column=ID', '--hide-column=1',
      '--column=Vault', '--column=Match', '--print-column=1', '--',
      ...candidates.flatMap(({ directory, match }, i) => [String(i), directory, match ? 'Matches this site' : '']),
      another, 'Choose another folder…', '']), signal);
    if (selection === null) return null;
    if (selection !== another) return /^\d+$/u.test(selection) ? candidates[Number(selection)] ?? null : null;
  } else {
    const confirmed = await output(dialog('--question', 'No Obsidian vault was found. Choose a folder or open one as a vault in Obsidian.',
      actions('Choose a folder…', 'Cancel')), signal);
    if (confirmed === null) return null;
  }
  const folder = await chooseFile({ title: 'Choose your Obsidian vault', directory: true, signal });
  if (folder === null) return null;
  const matched = (await discoverVaults()).find((vault) => vault.directory === folder);
  if (!matched) throw new Error('vault-unavailable');
  return matched;
}

async function openObsidian(link, vault) {
  const [command, ...args] = vault.flatpak ? ['/usr/bin/flatpak', 'run', 'md.obsidian.Obsidian', link] : ['/usr/bin/obsidian', link];
  await access(command, constants.X_OK);
  // Launch only the local Obsidian package, not a browser or the desktop's
  // generic URI handler. The link is not passed through a shell or logged.
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

async function authorizationBrowser(chromium, root, url, signal) {
  if (!tailscaleCheck(url) || signal.aborted) return;
  const directory = await mkdtemp(path.join(root, 'auth-'));
  const [command, ...args] = sandboxArgs(directory, [chromium, `--user-data-dir=${directory}/profile`,
    '--incognito', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--no-first-run', url], { network: true });
  let run;
  const abort = () => run?.child.kill();
  try {
    if (signal.aborted) return;
    run = launch(command, args);
    run.child.stdout.resume();
    signal.addEventListener('abort', abort, { once: true });
    await run.exit;
  } finally {
    signal.removeEventListener('abort', abort);
    await removeTree(directory);
  }
}

function confirmAccess(record, chromium, root, controller) {
  let pending, browser;
  const auth = new AbortController();
  const signal = AbortSignal.any([auth.signal, controller.signal]);
  return {
    onCheck(url) {
      if (!tailscaleCheck(url) || pending) return;
      pending = dialog('--question', `Confirm the secure connection to ${record.name} with Tailscale.`, actions('Confirm with Tailscale', 'Cancel'));
      return pending.exit.then((code) => {
        if (code === 0 && !controller.signal.aborted) {
          browser = authorizationBrowser(chromium, root, url, signal).catch(() => controller.abort());
        } else if (code === 1) controller.abort();
      });
    },
    async close() { pending?.child.kill(); auth.abort(); await browser; },
  };
}

export async function desktopAddServer() {
  let root, accessCheck;
  try {
    const file = await chooseFile({ title: 'Add existing Cyberbaser server' });
    if (!file) return false;
    const record = await readInstallerRecord(file);
    const choice = await dialog('--question', `Add ${record.name}? Continue only if this record came from your trusted Cyberbaser installer.`,
      actions('Verify and add server', 'Cancel')).exit;
    if (choice !== 0) return false;
    const base = process.env.XDG_RUNTIME_DIR;
    if (!base || !path.isAbsolute(base) || path.normalize(base) !== base) throw new Error('private-runtime-required');
    await privateDirectory(base);
    // Keep the SSH socket name short even in user-specific runtime directories.
    root = await mkdtemp(path.join(base, 'cb-add-'));
    const controller = new AbortController();
    if (record.transport.provider === 'tailscale-ssh') accessCheck = confirmAccess(record, await findChromium(), root, controller);
    await installServerRecord(record, { runtime: root, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
      onCheck: accessCheck?.onCheck });
    await accessCheck?.close();
    await dialog('--info', `${record.name} was verified and added. Open it from Cyberbaser in your app menu.`).exit;
    return true;
  } catch (error) {
    const message = error.message === 'server-already-added' || error.code === 'EEXIST'
      ? 'That server is already added. Its existing record was not replaced.'
      : 'Cyberbaser couldn’t verify this installed server. No record was added and no weaker connection was tried.';
    await dialog('--error', message).exit;
    return false;
  } finally {
    await accessCheck?.close();
    if (root) await removeTree(root);
  }
}

async function takeLock(root, key) {
  const handle = await open(path.join(root, `lock-${key}`), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) throw new Error('invalid-lock');
    const libc = dlopen('libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    try { if (libc.symbols.flock(handle.fd, 2 | 4) === 0) return handle; }
    finally { libc.close(); }
    await handle.close();
    return null;
  } catch (error) { await handle.close(); throw error; }
}

async function focusExisting(directory) {
  const { connect } = await import('node:net');
  await new Promise((resolve) => {
    const sock = connect(path.join(directory, 'focus.sock'));
    sock.setTimeout(1000, () => sock.destroy());
    sock.once('connect', () => sock.end());
    sock.once('error', resolve);
    sock.once('close', resolve);
  });
}

export async function desktopServerSetup({ worker }) {
  let records;
  try { records = await loadPairedSetupRecords(); }
  catch (error) {
    if (error.code !== 'ENOENT') {
      await dialog('--error', 'Cyberbaser couldn’t verify the installed server record. Repair it through the trusted server installer.').exit;
      return;
    }
    records = [];
  }
  if (records.length === 0) {
    const choice = await dialog('--question', 'This computer doesn’t know your server yet. Add it using a record from your trusted Cyberbaser installer.',
      actions('Add server…', 'Close')).exit;
    if (choice === 0) await desktopAddServer();
    return;
  }
  const record = await choose(records);
  if (!record) return;
  let lock, stopFocus, directory, owned = false, attempt, pendingDialog;
  const stop = new AbortController();
  const cancel = () => { pendingDialog?.child.kill(); stop.abort(); attempt?.close('cancelled').catch(() => {}); };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const base = process.env.XDG_RUNTIME_DIR;
    if (!base || !path.isAbsolute(base) || path.normalize(base) !== base) throw new Error('private-runtime-required');
    await privateDirectory(base);
    const root = path.join(base, 'cb-setup');
    await privateDirectory(root, true);
    const key = recordKey(record);
    directory = path.join(root, key);
    lock = await takeLock(root, key);
    if (!lock) { await focusExisting(directory); return; }
    try { await privateDirectory(directory); await removeTree(directory, { force: false }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await mkdir(directory, { mode: 0o700 });
    owned = true;
    const chromium = await findChromium();
    stopFocus = await socketBridge(directory, 'focus.sock', (socket) => { attempt?.focus(); socket.end(); });
    let retry;
    do {
      retry = false;
      const controller = new AbortController();
      const check = confirmAccess(record, chromium, directory, controller);
      const cancelAttempt = () => controller.abort();
      stop.signal.addEventListener('abort', cancelAttempt, { once: true });
      try {
        attempt = await startServerSetup(record, { runtime: directory, signal: controller.signal,
          browser: (args) => launchIsolatedBrowser({ ...args, worker, chromium }), onCheck: check.onCheck,
          desktop: { chooseVault, openObsidian, notice: (text, { signal }) => output(dialog('--info', text), signal),
            showInvitation: ({ html, signal }) => showInvitation({ html, runtime: directory, chromium, sandboxArgs, signal }) },
        });
        await check.close();
        let result;
        if (attempt.mode === 'normal-ready') result = await attempt.done;
        else {
          pendingDialog = dialog('--question', `Setup for ${record.name} is open in a separate browser. If your setup sign-in ended, reconnect to resume.`,
            actions('Reconnect', 'Disconnect'));
          result = await Promise.race([attempt.done, pendingDialog.exit.then((code) => code === 0 ? 'reconnect' : 'cancelled')]);
          pendingDialog.child.kill();
        }
        await attempt.close(result);
        if (result === 'complete' && !stop.signal.aborted) {
          pendingDialog = dialog('--info', `${record.name} is set up and running. The setup connection is closed.`);
          await pendingDialog.exit;
        } else if (result === 'reconnect') retry = true;
        else if (['dropped', 'expired', 'handover-timeout', 'wrong-instance'].includes(result) && !stop.signal.aborted) {
          const copy = result === 'wrong-instance' ? `Cyberbaser couldn’t verify ${record.name}. No weaker connection was tried.`
            : 'The connection closed. Your progress is saved.';
          pendingDialog = dialog('--question', copy, actions('Reconnect', 'Close'));
          retry = await pendingDialog.exit === 0;
        }
      } catch (error) {
        logFailure('open', error);
        if (!controller.signal.aborted) {
          pendingDialog = dialog('--question', 'Cyberbaser couldn’t verify and open this server. No weaker connection was tried. If the server changed, use the trusted installer to repair the record.',
            actions('Reconnect', 'Close'));
          retry = await pendingDialog.exit === 0;
        }
      } finally {
        await check.close();
        stop.signal.removeEventListener('abort', cancelAttempt);
        attempt = null;
        pendingDialog = null;
      }
    } while (retry && !stop.signal.aborted);
  } catch (error) {
    logFailure('start', error);
    if (!stop.signal.aborted) await dialog('--error', 'Set up my server needs a supported local browser and a private runtime. Nothing was opened in your normal browser.').exit;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    try {
      await stopFocus?.();
      if (owned) await removeTree(directory);
    } finally { await lock?.close(); }
  }
}
