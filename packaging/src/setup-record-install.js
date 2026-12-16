import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { privateDirectory, privateFile, recordKey } from '../../apps/owner-alpha/src/setup-management.js';
import { verifyServerRecord } from './setup-session.js';
import { setupRecord } from './setup-transport.js';
import { boundedFile } from './setup-vault.js';

const defaults = () => process.env.XDG_CONFIG_HOME || path.join(process.env.HOME, '.config');
function configPath(configHome) {
  if (!path.isAbsolute(configHome) || configHome !== path.normalize(configHome)) throw new Error('private-config-required');
  return path.join(configHome, 'cyberbaser');
}

export async function loadPairedSetupRecords(configHome = defaults()) {
  const root = configPath(configHome), location = path.join(root, 'servers');
  await privateDirectory(root);
  await privateDirectory(location);
  const files = await readdir(location);
  if (files.length > 64) throw new Error('too-many-records');
  const records = await Promise.all(files.filter((f) => /^[a-z0-9-]+\.json$/.test(f)).map(async (f) =>
    setupRecord(JSON.parse(await privateFile(path.join(location, f))))));
  if (new Set(records.map((r) => r.id)).size !== records.length) throw new Error('duplicate-record');
  return records;
}

export async function readInstallerRecord(file) {
  const record = setupRecord(JSON.parse(await boundedFile(file, 8192, { local: false })));
  if (record.version !== 2) throw new Error('installed-server-record-required');
  return record;
}

// `value` comes from the trusted installer's artifact. SSH and the instance
// prove those pins, not who supplied them. No discovery/TOFU or HTTP import.
export async function installServerRecord(value, { configHome = defaults(), ...connection }) {
  const root = configPath(configHome), location = path.join(root, 'servers');
  const record = setupRecord(value);
  if (record.version !== 2) throw new Error('installed-server-record-required');
  await verifyServerRecord(record, connection);
  await mkdir(configHome, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const config = await lstat(configHome);
  if (!config.isDirectory() || config.uid !== process.getuid() || (config.mode & 0o022)) throw new Error('private-config-required');
  await privateDirectory(root, true);
  await privateDirectory(location, true);
  const records = await loadPairedSetupRecords(configHome);
  if (records.some((existing) => existing.id === record.id)) throw new Error('server-already-added');
  if (records.length >= 64) throw new Error('too-many-records');
  const temporary = path.join(location, `.incoming-${randomUUID()}`);
  const target = path.join(location, `${recordKey(record)}.json`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`);
    await handle.sync();
    await handle.close();
    // Create once: a second import never replaces an existing pin.
    await link(temporary, target);
  } finally {
    await handle.close();
    await unlink(temporary);
  }
  return record;
}
