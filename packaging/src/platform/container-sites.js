// Added sites in the TrueNAS app. The node writes the site registry and each
// added site's config; the reconciler copies them to the publisher, checking
// every path against the site's fixed layout; the publisher runs one
// gatekeeper per added site in its one process. The first site keeps its
// original files, config and gatekeeper (container-config.js).
import { constants, lstatSync } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_CONFIG_BYTES, validateOwnerAlphaConfig } from '../../../apps/owner-alpha/src/config.js';
import { LEGACY_SLUG, repositoryKey, siteLayout, SITE_ROOTS, validateRegistry } from '../../../apps/owner-alpha/src/sites/registry.js';

const NODE = 65532;
const PUBLISHER = 65533;
const SHARE = 65530;
const OPEN_PRIVATE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_REGISTRY_BYTES = 64 * 1024;

async function readPrivate(file, uid, gid, limit) {
  let handle;
  try { handle = await open(file, OPEN_PRIVATE); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (gid !== null && stat.gid !== gid)
      || (stat.mode & 0o077) !== 0 || stat.size > limit) throw new Error('unsafe site file');
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error('oversized site file');
    return bytes.subarray(0, size);
  } finally { await handle.close(); }
}

async function writeOwned(file, bytes, uid, gid) {
  const before = await readPrivate(file, uid, gid, Math.max(MAX_CONFIG_BYTES, MAX_REGISTRY_BYTES)).catch(() => null);
  if (before?.equals(bytes)) return false;
  const temporary = path.join(path.dirname(file), `.site-${randomUUID()}`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.chown(uid, gid); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
  } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
  return true;
}

async function ownedDirectory(dir, uid, gid, mode) {
  await mkdir(dir, { mode }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error('unsafe site directory');
  if (info.uid !== uid || info.gid !== gid) {
    // Only a directory this step just created (root-owned, empty) is adopted.
    // Set its mode while root still owns it: the reconciler has no FOWNER, so
    // it cannot change the mode of a directory another account owns.
    const { readdir, chown } = await import('node:fs/promises');
    if (info.uid !== 0 || (await readdir(dir)).length !== 0) throw new Error('unsafe site directory');
    await chmod(dir, mode);
    await chown(dir, uid, gid);
    return;
  }
  // Already owned by its account: accept the wanted mode or a stricter one;
  // anything that grants more than the wanted mode is refused, not repaired.
  if ((info.mode & 0o7777 & ~mode) !== 0) throw new Error('unsafe site directory mode');
}

/**
 * Every security-relevant path in an added site's config must be that site's
 * own fixed path. The node can never point a site at another site's (or the
 * first site's) checkout, mirror, socket, store or GitHub credential.
 */
export function validateSiteConfig(bytes, site, roots = SITE_ROOTS) {
  const layout = siteLayout(site, roots);
  const config = validateOwnerAlphaConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  if (layout.layout !== 'cell' || config.workflow.provider !== 'private-site'
    || config.repository.checkout !== layout.checkout
    || site.repository === null || repositoryKey(config.repository.remote.url) !== repositoryKey(site.repository)
    || config.workspace.root !== layout.workspaceRoot
    || config.publisher?.socketPath !== layout.publisherSocket
    || config.publisher?.mirror !== layout.mirror
    || config.iroh?.stateDirectory !== layout.iroh
    || config.listen.port !== layout.port
    || config.forgeAccess?.provider !== 'github-app' || config.forgeAccess?.stateDirectory !== layout.publisherForge) {
    throw new Error('config does not match the site layout');
  }
  return config;
}

/**
 * Root, networkless: copy the registry and each added site's config to the
 * publisher's config volume. Returns a digest of what was copied.
 */
export async function reconcileSiteConfigs({ source = SITE_ROOTS.nodeConfig, destination = SITE_ROOTS.publisherConfig,
  roots = SITE_ROOTS, nodeUid = NODE, publisherUid = PUBLISHER, gid = SHARE } = {}) {
  const registryBytes = await readPrivate(path.join(source, 'sites.json'), nodeUid, gid, MAX_REGISTRY_BYTES);
  if (registryBytes === null) return 'single-site';
  const registry = validateRegistry(JSON.parse(registryBytes.toString('utf8')));
  const digest = createHash('sha256').update(registryBytes);
  await writeOwned(path.join(destination, 'sites.json'), registryBytes, publisherUid, gid);
  const cells = registry.sites.filter((site) => site.layout === 'cell' && site.state !== 'removed');
  if (cells.length > 0) await ownedDirectory(path.join(destination, 'sites'), publisherUid, gid, 0o700);
  // No added site may publish to the first site's repository or another
  // added site's, whatever the registry says.
  const legacyBytes = await readPrivate(path.join(source, 'owner-alpha.json'), nodeUid, gid, MAX_CONFIG_BYTES).catch(() => null);
  let legacyRemote = null;
  try { legacyRemote = legacyBytes === null ? null : repositoryKey(JSON.parse(legacyBytes.toString('utf8')).repository?.remote?.url); }
  catch { legacyRemote = null; }
  const claimed = new Map(registry.sites.filter((s) => s.layout === 'legacy' && s.repository !== null).map((s) => [repositoryKey(s.repository), s.slug]));
  if (legacyRemote !== null) claimed.set(legacyRemote, LEGACY_SLUG);
  // One bad site config never stops the others; the failures are reported after.
  const refused = [];
  for (const site of cells) {
    try {
      const bytes = await readPrivate(path.join(source, 'sites', site.slug, 'owner-alpha.json'), nodeUid, gid, MAX_CONFIG_BYTES);
      if (bytes === null) continue;
      const config = validateSiteConfig(bytes, site, roots);
      const remote = repositoryKey(config.repository.remote.url);
      if (remote === null || (claimed.has(remote) && claimed.get(remote) !== site.slug)) throw new Error('repository-in-use');
      claimed.set(remote, site.slug);
      await ownedDirectory(path.join(destination, 'sites', site.slug), publisherUid, gid, 0o700);
      await writeOwned(path.join(destination, 'sites', site.slug, 'owner-alpha.json'), bytes, publisherUid, gid);
      digest.update(site.slug).update(bytes);
    } catch { refused.push(site.slug); }
  }
  if (refused.length > 0) {
    throw Object.assign(new Error(`site configs not copied: ${refused.join(', ')}`), { code: 'site-config-refused', sites: refused });
  }
  return digest.digest('hex');
}

/** The publisher's copy of the registry, or null on a single-site install. */
export async function publisherRegistry({ file = path.join(SITE_ROOTS.publisherConfig, 'sites.json'), uid = process.getuid() } = {}) {
  const bytes = await readPrivate(file, uid, null, MAX_REGISTRY_BYTES);
  return bytes === null ? null : validateRegistry(JSON.parse(bytes.toString('utf8')));
}

/** One added site's gatekeeper directories, made private on first use. */
export async function addedSiteGatekeeper(slug, { roots = SITE_ROOTS, registry = null } = {}) {
  const current = registry ?? await publisherRegistry();
  const site = current?.sites.find((entry) => entry.slug === slug && entry.layout === 'cell' && entry.state !== 'removed');
  if (!site) throw Object.assign(new Error('site-not-found'), { code: 'site-not-found' });
  const layout = siteLayout(site, roots);
  const uid = process.getuid();
  const gid = process.getgid();
  for (const [dir, mode] of [[path.join(roots.publisherHome, 'sites'), 0o700], [layout.publisherHome, 0o700],
    [layout.publisherForge, 0o700], [layout.publisherOwners, 0o700], [layout.publisherRingCheckpoint, 0o700], [layout.publisherDeploy, 0o700], [layout.publisherPublicBuild, 0o700],
    [path.join(roots.publisherRun, 'sites'), 0o710], [layout.publisherRun, 0o710],
    [path.join(roots.mirrorParent, 'sites'), 0o750], [layout.mirrorParent, 0o750]]) {
    await ownedDirectory(dir, uid, gid, mode);
  }
  return Object.freeze({ site, ...layout });
}

/**
 * The gatekeeper key of one added site, read by the publisher process from
 * that gatekeeper's own state (never from the node). Site 1's gatekeeper
 * certifies it so the administrator's device can seal a deploy token to it.
 */
export async function addedGatekeeperIdentity(slug, { registry = null } = {}) {
  const current = registry ?? await publisherRegistry();
  const site = current?.sites.find((entry) => entry.slug === slug && entry.layout === 'cell' && entry.state !== 'removed');
  if (!site) return null;
  const { readGatekeeperIdentity } = await import('../../../apps/owner-alpha/src/publisher/owner-keys.js');
  return readGatekeeperIdentity(siteLayout(site).publisherOwners);
}

/** True when an added site's config copy is one private file of the publisher. */
export function siteConfigReady(layout) {
  const info = lstatSync(layout.publisherConfig, { throwIfNoEntry: false });
  return info !== undefined && info.isFile() && info.nlink === 1 && (info.mode & 0o077) === 0;
}

/**
 * In the publisher process: one gatekeeper per added site, each holding only
 * that site's GitHub credential and trusting only that site's owner ring.
 * A site without a config copy runs its setup gatekeeper (GitHub sign-in).
 * `adminRing`: site 1's ring directories. Each added gatekeeper reads that
 * ring only to let the server administrator open its first-device claim,
 * sealed to their device; it never lets site 1's ring publish here.
 */
export async function startAddedGatekeepers({ appRoot, socketGroup, http, signal, adminRing = null, log = () => {} }) {
  const registry = await publisherRegistry();
  if (registry === null) return [];
  const publisherCli = await import('../../../apps/owner-alpha/bin/owner-alpha-publisher.js');
  const running = [];
  for (const site of registry.sites.filter((entry) => entry.layout === 'cell' && !['removed', 'paused'].includes(entry.state))) {
    let layout;
    try { layout = await addedSiteGatekeeper(site.slug, { registry }); }
    catch { log(`site ${site.slug}: gatekeeper directories unavailable`); continue; }
    const owners = { directory: layout.publisherOwners, checkpointDirectory: layout.publisherRingCheckpoint,
      ...(adminRing === null ? {} : { admin: { ring: adminRing, site: site.slug } }) };
    const run = siteConfigReady(layout)
      ? publisherCli.runPublisherCli({ configFile: layout.publisherConfig, socketPath: layout.publisherSocket,
        repository: layout.publisherRepository, projectRoot: appRoot, socketGroup, owners, signal, ...(http ? { forgeOptions: { http } } : {}),
        // Used only when the site's config names a public website.
        publicDeploy: { directory: layout.publisherDeploy, buildDirectory: layout.publisherPublicBuild, site: site.slug } })
      : publisherCli.runSetupForgeCli({ socketPath: layout.publisherSocket, stateDirectory: layout.publisherForge, clientId: null,
        mirror: layout.mirror, checkout: layout.checkout, socketGroup, http, owners, signal });
    running.push(run.catch((error) => log(`site ${site.slug}: gatekeeper stopped${error?.code ? `: ${error.code}` : ''}`)));
  }
  return running;
}
