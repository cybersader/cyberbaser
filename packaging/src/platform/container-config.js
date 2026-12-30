// The container reconciler sees only two dedicated config volume roots. Their
// ancestors are fixed directories on the immutable image, not node state.
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readdirSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { MAX_CONFIG_BYTES, validateOwnerAlphaConfig } from '../../../apps/owner-alpha/src/config.js';

export const CONTAINER_CONFIG = '/var/lib/cyberbaser-publisher-config/owner-alpha.json';
const SOURCE_DIRECTORY = '/var/lib/cyberbaser/config';
const DESTINATION_DIRECTORY = '/var/lib/cyberbaser-publisher-config';
const FILE = 'owner-alpha.json';
const NODE = 65532;
const PUBLISHER = 65533;
const SHARE = 65530;
const OPEN_PRIVATE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// A valid atomic replacement changes this identity, unlike repeated scans of
// identical bytes. Compare from before publisher mode selection to cover a
// copy that races startup. Ignore a missing destination once running: input
// removal can never legitimately remove the checked copy.
export function containerConfigGeneration(file = CONTAINER_CONFIG, uid = PUBLISHER, gid = SHARE) {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (st === undefined) return null;
  if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(uid) || st.gid !== BigInt(gid)
      || (st.mode & 0o7777n) !== 0o600n || st.size > BigInt(MAX_CONFIG_BYTES)) throw new Error('unsafe config generation');
  return `${st.dev}:${st.ino}:${st.ctimeNs}`;
}

// The site registry copy and each added site's config copy also restart the
// publisher when they change, so a new site's gatekeeper starts.
export function siteConfigFiles(directory = DESTINATION_DIRECTORY) {
  const files = [`${directory}/sites.json`];
  try {
    for (const slug of readdirSync(`${directory}/sites`)) {
      if (/^[a-z][a-z0-9-]{0,31}$/u.test(slug)) files.push(`${directory}/sites/${slug}/owner-alpha.json`);
    }
  } catch { /* single site */ }
  return files;
}

export function watchContainerConfig({ onChange, file = CONTAINER_CONFIG, interval = 1000, extraFiles = () => siteConfigFiles() }) {
  const generations = () => [file, ...extraFiles()].map((entry) => `${entry}=${containerConfigGeneration(entry)}`).join('\n');
  const baseline = containerConfigGeneration(file);
  let siteBaseline;
  try { siteBaseline = generations(); } catch { siteBaseline = null; }
  const timer = setInterval(() => {
    let pending;
    try { pending = containerConfigGeneration(file); }
    catch { return; } // No verified new generation. Keep the running one.
    if (pending !== null && pending !== baseline) { clearInterval(timer); onChange(); return; }
    let sites;
    try { sites = generations(); } catch { return; }
    if (siteBaseline !== null && sites !== siteBaseline) { clearInterval(timer); onChange(); }
  }, interval);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function openDirectory(directory, uid, gid) {
  const handle = await open(directory, OPEN_PRIVATE | constants.O_DIRECTORY);
  try {
    const stat = await handle.stat();
    if (stat.uid !== uid || stat.gid !== gid || (stat.mode & 0o7777) !== 0o700) throw new Error('unsafe config directory');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readPrivate(file, uid, gid) {
  let handle;
  try { handle = await open(file, OPEN_PRIVATE); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.gid !== gid
      || (stat.mode & 0o7777) !== 0o600 || stat.size > MAX_CONFIG_BYTES) throw new Error('unsafe config file');
    // Bound the read even if the node changes the length after fstat.
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_CONFIG_BYTES) throw new Error('oversized config file');
    return bytes.subarray(0, size);
  } finally { await handle.close(); }
}

function validateContainerPolicy(bytes) {
  const config = validateOwnerAlphaConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  // Never let the node select a publisher-private filesystem path or a forge
  // credential provider. This image's supported publication form is private.
  if (config.workflow.provider !== 'private-site' || config.repository.checkout !== '/var/lib/cyberbaser-shared/notes/notes'
    || config.workspace.store !== '.workspace/owner-alpha/store'
    || config.publisher?.socketPath !== '/run/cyberbaser-publisher/publisher.sock'
    || config.publisher?.mirror !== '/var/lib/cyberbaser-shared/mirror/notes.git'
    || config.forgeAccess?.provider !== 'github-app' || config.forgeAccess?.stateDirectory !== '/var/lib/cyberbaser-publisher/forge') {
    throw new Error('config does not match the container publisher layout');
  }
}

// Internal parameters exist for focused filesystem tests, not CLI flags.
// Host supervisor serializes calls and owns restart and its acknowledgement.
export async function reconcileContainerConfig({ source = SOURCE_DIRECTORY, destination = DESTINATION_DIRECTORY,
  nodeUid = NODE, publisherUid = PUBLISHER, gid = SHARE } = {}) {
  const from = await openDirectory(source, nodeUid, gid);
  let to;
  try {
    to = await openDirectory(destination, publisherUid, gid);
    // Both directories stay open through the complete operation; no future
    // lookup follows a renamed or symlinked directory from the original path.
    const input = `/proc/self/fd/${from.fd}/${FILE}`;
    const outputDir = `/proc/self/fd/${to.fd}`;
    const output = `${outputDir}/${FILE}`;
    const before = await readPrivate(output, publisherUid, gid);
    const bytes = await readPrivate(input, nodeUid, gid);
    if (bytes === null) {
      if (before !== null) throw new Error('node config disappeared after setup');
      return 'missing';
    }
    validateContainerPolicy(bytes);
    if (!before?.equals(bytes)) {
      const temp = `${outputDir}/.config-${randomUUID()}`;
      const file = await open(temp, 'wx', 0o600);
      try {
        try {
          await file.writeFile(bytes);
          await file.chown(publisherUid, gid);
          await file.sync();
        } finally { await file.close(); }
        await rename(temp, output);
        await to.sync();
      } finally { await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
    }
    // Added sites: the registry and each added site's own config.
    const { reconcileSiteConfigs } = await import('./container-sites.js');
    const sites = source === SOURCE_DIRECTORY ? await reconcileSiteConfigs() : 'single-site';
    const hash = createHash('sha256').update(bytes);
    return (sites === 'single-site' ? hash : hash.update(sites)).digest('hex');
  } finally {
    await to?.close();
    await from.close();
  }
}
