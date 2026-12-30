import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const PLUGIN_FILES = Object.freeze(['manifest.json', 'main.js', 'styles.css']);
export const PLUGIN_DIR = 'packaging/obsidian-plugin';
export const PLUGIN_FILE_LIMIT = 12 * 1024 * 1024;
const pluginId = 'cyberbaser';
const uid = () => process.getuid();
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const run = promisify(execFile);

// Host and repository both matter; SSH and HTTPS for the same forge are aliases.
export function repositoryKey(value, defaultHost) {
  if (typeof value !== 'string' || value.length > 512) return null;
  const match = /^(?:(?:https:\/\/|ssh:\/\/git@)([a-z0-9.-]+)\/|git@([a-z0-9.-]+):)?([a-z0-9._-]+)\/([a-z0-9._-]+?)(?:\.git)?$/i.exec(value);
  if (!match) return null;
  const host = (match[1] ?? match[2] ?? defaultHost)?.toLowerCase();
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')
    || [match[3], match[4]].some((segment) => segment === '.' || segment === '..')) return null;
  // GitHub treats the repository path as case-insensitive. Don't assume other forges do.
  const repo = `${match[3]}/${match[4]}`;
  return `${host}/${host === 'github.com' ? repo.toLowerCase() : repo}`;
}

export async function boundedFile(file, limit, { local = true } = {}) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (local && (info.uid !== uid() || info.nlink !== 1 || (info.mode & 0o022))) || info.size > limit) {
      throw new Error('unsafe-local-file');
    }
    const chunks = [];
    let size = 0;
    while (true) {
      const bytes = Buffer.alloc(Math.min(64 * 1024, limit + 1 - size));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, size);
      if (!bytesRead) return Buffer.concat(chunks, size);
      size += bytesRead;
      if (size > limit) throw new Error('unsafe-local-file');
      chunks.push(bytes.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
}

const ABSENT = Symbol('absent');
async function maybeFile(file, limit) {
  try { return await boundedFile(file, limit); }
  catch (error) { if (error.code === 'ENOENT') return ABSENT; throw error; }
}

async function diskVault(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory
    || directory === '/' || /[\u0000-\u001f\u007f]/u.test(directory)) return false;
  try {
    // Refuse symlink aliases. Vault discovery never writes outside the selected vault.
    if (await realpath(directory) !== directory) return false;
    for (const candidate of [directory, path.join(directory, '.obsidian')]) {
      const info = await lstat(candidate);
      if (!info.isDirectory() || info.uid !== uid() || (info.mode & 0o022)) return false;
    }
    return true;
  } catch { return false; }
}

export async function discoverVaults({ home = process.env.HOME, configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config') } = {}) {
  const vaults = [];
  for (const registry of [path.join(configHome, 'obsidian', 'obsidian.json'),
    path.join(home, '.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json')]) {
    const raw = await maybeFile(registry, 512 * 1024);
    if (raw === ABSENT) continue;
    const data = JSON.parse(raw.toString('utf8'));
    if (!plain(data?.vaults) || Object.keys(data.vaults).length > 128) throw new Error('vault-registry-unavailable');
    for (const [id, v] of Object.entries(data.vaults)) {
      if (!/^[a-z0-9_-]{1,64}$/iu.test(id) || !await diskVault(v?.path)) continue;
      if (vaults.some((known) => known.directory === v.path)) continue;
      vaults.push({ id, directory: v.path, open: v.open === true, flatpak: registry.includes('/.var/app/') });
    }
  }
  return vaults;
}

async function matchesRepository(vault, expected) {
  const directory = vault.directory;
  try {
    const gitDir = path.join(directory, '.git');
    const info = await lstat(gitDir);
    if (info.isDirectory() && info.uid === uid() && !(info.mode & 0o022)) {
      const config = path.join(gitDir, 'config');
      if (await maybeFile(config, 64 * 1024) !== ABSENT) {
        const { stdout } = await run('/usr/bin/git', ['config', '--file', config, '--no-includes', '--get-all', 'remote.origin.url'],
          { cwd: '/', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, timeout: 2000, maxBuffer: 4096 });
        const remotes = stdout.trim().split('\n');
        if (remotes.length === 1 && repositoryKey(remotes[0]) === expected) return true;
      }
    }
  } catch { /* without reliable local evidence, try the model or ask */ }
  try {
    const metadata = path.join(directory, '.cyberbaser');
    if (!(await lstat(metadata)).isDirectory()) return false;
    const model = await boundedFile(path.join(metadata, 'model.yml'), 64 * 1024);
    // This is only a discovery hint. Accept one unambiguous plain repository
    // scalar, not arbitrary YAML evaluation or a path derived from the model.
    const rows = [...model.toString('utf8').matchAll(/^repository:[\t ]+([^\s#]+)[\t ]*(?:#.*)?$/gmu)];
    return rows.length === 1 && repositoryKey(rows[0][1], expected.split('/')[0]) === expected;
  } catch { return false; }
}

export async function rankVaults(vaults, repository) {
  const key = repositoryKey(repository);
  const ranked = await Promise.all(vaults.map(async (vault) => ({ ...vault, match: !!key && await matchesRepository(vault, key) })));
  const matches = ranked.filter((vault) => vault.match);
  const automatic = matches.length === 1 ? matches[0] : ranked.length === 1 ? ranked[0] : null;
  return { automatic, candidates: ranked.sort((a, b) => Number(b.match) - Number(a.match)) };
}

// Fixed files and a canonical, length-unambiguous digest. The expected digest
// is part of the trusted installer record, never an HTTP or remote claim reply.
export function pluginDigest(files) {
  const hash = createHash('sha256');
  for (const name of PLUGIN_FILES) {
    const bytes = files[name];
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > PLUGIN_FILE_LIMIT) throw new Error('invalid-plugin');
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

export async function readPluginRelease(directory) {
  const files = {};
  for (const name of PLUGIN_FILES) files[name] = await boundedFile(path.join(directory, name), PLUGIN_FILE_LIMIT, { local: false });
  validatePluginRelease(files);
  return files;
}

export function validatePluginRelease(files, expected) {
  const digest = pluginDigest(files);
  if (expected !== undefined && digest !== expected) throw new Error('plugin-integrity');
  let manifest;
  try { manifest = JSON.parse(files['manifest.json'].toString('utf8')); } catch { throw new Error('invalid-plugin'); }
  if (manifest?.id !== pluginId || typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/iu.test(manifest.version)) {
    throw new Error('invalid-plugin');
  }
  return digest;
}

async function pinnedDir(directory, handles, create = false) {
  if (create) await mkdir(directory, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  handles.push(handle);
  const info = await handle.stat();
  if (info.uid !== uid() || (info.mode & 0o022)) throw new Error('unsafe-vault');
  return `/proc/self/fd/${handle.fd}`;
}

async function replaceFile(file, bytes, mode = 0o600) {
  const temporary = path.join(path.dirname(file), `.cyberbaser-${randomUUID()}`);
  try {
    await writeFile(temporary, bytes, { mode, flag: 'wx' });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function installVaultPlugin(vault, files, expected) {
  validatePluginRelease(files, expected);
  if (!await diskVault(vault.directory)) throw new Error('unsafe-vault');
  const handles = [];
  try {
    const base = await pinnedDir(vault.directory, handles);
    const config = await pinnedDir(`${base}/.obsidian`, handles);
    const enabledFile = `${config}/community-plugins.json`;
    const raw = await maybeFile(enabledFile, 128 * 1024);
    const enabled = raw === ABSENT ? [] : JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(enabled) || !enabled.every((id) => typeof id === 'string')) throw new Error('unsafe-vault');
    const plugins = await pinnedDir(`${config}/plugins`, handles, true);
    const target = await pinnedDir(`${plugins}/${pluginId}`, handles, true);
    // Preflight all destinations before changing any file; preserve data.json,
    // other plugins, and existing list order. Never follow a destination symlink.
    const previous = {};
    for (const name of PLUGIN_FILES) previous[name] = await maybeFile(`${target}/${name}`, PLUGIN_FILE_LIMIT);
    let changed = false;
    for (const name of PLUGIN_FILES) {
      if (previous[name] !== ABSENT && previous[name].equals(files[name])) continue;
      await replaceFile(`${target}/${name}`, files[name]);
      changed = true;
    }
    if (!enabled.includes(pluginId)) {
      await replaceFile(enabledFile, `${JSON.stringify([...enabled, pluginId], null, 2)}\n`);
      changed = true;
    }
    return { reload: changed && vault.open };
  } finally { for (const handle of handles.reverse()) await handle.close(); }
}
