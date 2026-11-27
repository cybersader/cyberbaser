import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { privateDirectory, privateFile, recordKey } from '../../apps/owner-alpha/src/setup-management.js';
import { findChromium, launchIsolatedBrowser, socketBridge } from './setup-browser.js';
import { startServerSetup } from './setup-session.js';
import { setupRecord, tailscaleCheck } from './setup-transport.js';

const TITLE = 'Set up my server';
function launch(command, args) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  child.on('error', () => {});
  return { child, exit: new Promise((resolve) => child.once('close', resolve)) };
}
function dialog(mode, text, buttons = []) {
  return launch('/usr/bin/zenity', [mode, `--title=${TITLE}`, '--no-markup', `--text=${text}`, ...buttons]);
}
const actions = (yes, no) => [`--ok-label=${yes}`, `--cancel-label=${no}`];

async function choose(records) {
  if (records.length === 1) return records[0];
  const { child, exit } = launch('/usr/bin/zenity', ['--list', `--title=${TITLE}`, '--column=ID', '--hide-column=1',
    '--column=Installed server', '--print-column=1', ...records.flatMap((r) => [r.id, r.name])]);
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data) => { if (text.length < 128) text += data; });
  return await exit === 0 ? records.find((r) => r.id === text.trim()) : null;
}

export async function loadPairedSetupRecords(configHome = process.env.XDG_CONFIG_HOME || path.join(process.env.HOME, '.config')) {
  if (!path.isAbsolute(configHome) || configHome !== path.normalize(configHome)) throw new Error('private-config-required');
  const root = path.join(configHome, 'cyberbaser');
  const location = path.join(root, 'servers');
  await privateDirectory(root);
  await privateDirectory(location);
  const files = await readdir(location);
  if (files.length > 64) throw new Error('too-many-records');
  const records = await Promise.all(files.filter((f) => /^[a-z0-9-]+\.json$/.test(f)).map(async (f) =>
    setupRecord(JSON.parse(await privateFile(path.join(location, f))))));
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new Error('duplicate-record');
  return records;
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
    await dialog('--info', 'No server has been added. Use Add installed server in the trusted installer to verify and add one.', ['--ok-label=Close']).exit;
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
    try { await privateDirectory(directory); await rm(directory, { recursive: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await mkdir(directory, { mode: 0o700 });
    owned = true;
    const chromium = await findChromium();
    stopFocus = await socketBridge(directory, 'focus.sock', (socket) => { attempt?.focus(); socket.end(); });
    let retry;
    do {
      retry = false;
      let check = null;
      const controller = new AbortController();
      const cancelAttempt = () => controller.abort();
      stop.signal.addEventListener('abort', cancelAttempt, { once: true });
      try {
        attempt = await startServerSetup(record, { runtime: directory, signal: controller.signal,
          browser: (args) => launchIsolatedBrowser({ ...args, worker, chromium }),
          onCheck(url) {
            if (!tailscaleCheck(url) || check !== null) return;
            check = dialog('--question', `Confirm the secure connection to ${record.name} with Tailscale.`, actions('Confirm with Tailscale', 'Cancel'));
            pendingDialog = check;
            void check.exit.then((code) => {
              if (code === 0 && !controller.signal.aborted) launch('/usr/bin/xdg-open', [url]);
              else if (code === 1) controller.abort();
            });
          },
        });
        check?.child.kill();
        pendingDialog = dialog('--question', `Setup for ${record.name} is open in a separate browser. If your setup sign-in ended, reconnect to resume.`,
          actions('Reconnect', 'Disconnect'));
        const result = await Promise.race([attempt.done, pendingDialog.exit.then((code) => code === 0 ? 'reconnect' : 'cancelled')]);
        pendingDialog.child.kill();
        await attempt.close(result);
        if (result === 'complete' && !stop.signal.aborted) {
          pendingDialog = dialog('--info', `${record.name} is set up and running. The setup connection is closed.`);
          await pendingDialog.exit;
        } else if (result === 'reconnect') retry = true;
        else if (['dropped', 'expired', 'handover-timeout'].includes(result) && !stop.signal.aborted) {
          pendingDialog = dialog('--question', 'The setup connection closed. Saved setup progress is still on your server.', actions('Reconnect', 'Close'));
          retry = await pendingDialog.exit === 0;
        }
      } catch {
        check?.child.kill();
        if (!controller.signal.aborted) {
          pendingDialog = dialog('--question', 'Cyberbaser couldn’t verify and open this server. No weaker connection was tried. If the server changed, use the trusted installer to repair the record.',
            actions('Reconnect', 'Close'));
          retry = await pendingDialog.exit === 0;
        }
      } finally {
        stop.signal.removeEventListener('abort', cancelAttempt);
        attempt = null;
      }
    } while (retry && !stop.signal.aborted);
  } catch {
    if (!stop.signal.aborted) await dialog('--error', 'Set up my server needs a supported local browser and a private runtime. Nothing was opened in your normal browser.').exit;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    try {
      await stopFocus?.();
      if (owned) await rm(directory, { recursive: true, force: true });
    } finally { await lock?.close(); }
  }
}
