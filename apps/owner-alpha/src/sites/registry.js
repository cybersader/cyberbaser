// The server's list of sites. One install hosts many admin-added sites; each
// site is today's single-site node and gatekeeper, started with its own paths.
// The registry is server administration, never a publish authority: a site's
// publishes are approved only by its own owner ring at its own gatekeeper.
//
// The site that existed before multi-site support becomes site 1 with the
// "legacy" layout: its files, ports, Iroh identity, publisher key, GitHub
// consent and job store stay exactly where they were. New sites use the
// "cell" layout below, inside the volumes the app already mounts.
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const REGISTRY_VERSION = 1;
export const MAX_SITES = 32;
export const LEGACY_SLUG = 'site-1';
export const SLUG_RE = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;
export const SITE_STATES = Object.freeze(['setting-up', 'waiting-for-owner', 'ready', 'paused', 'removed']);
export const RUNNERS = Object.freeze(['node-render']);
const LABEL_RE = /^[\p{L}\p{N}][\p{L}\p{N} '._-]{0,47}$/u;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} '._-]{0,47}$/u;
const REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_REGISTRY_BYTES = 64 * 1024;
const FIRST_PORT_LIMIT = 65000;

// Fixed container roots. Cells live inside the same mounted volumes as the
// legacy site, so adding a site adds no mount, dataset or container.
export const SITE_ROOTS = Object.freeze({
  appRoot: '/opt/cyberbaser',
  nodeHome: '/var/lib/cyberbaser',
  nodeConfig: '/var/lib/cyberbaser/config',
  notes: '/var/lib/cyberbaser-shared/notes',
  mirrorParent: '/var/lib/cyberbaser-shared/mirror',
  nodeRun: '/run/cyberbaser',
  publisherHome: '/var/lib/cyberbaser-publisher',
  publisherRun: '/run/cyberbaser-publisher',
  publisherCheckpoint: '/var/lib/cyberbaser-publisher-checkpoint',
  publisherConfig: '/var/lib/cyberbaser-publisher-config',
});
export const REGISTRY_FILE = path.join(SITE_ROOTS.nodeConfig, 'sites.json');
export const PUBLISHER_REGISTRY_FILE = path.join(SITE_ROOTS.publisherConfig, 'sites.json');
export const RENDER_LEASE_FILE = path.join(SITE_ROOTS.nodeRun, 'render.lock');

function refuse(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

export function slugFromLabel(label) {
  if (typeof label !== 'string' || !LABEL_RE.test(label)) refuse('invalid-site-name');
  const slug = label.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').replace(/^[0-9-]+/u, '').slice(0, 32).replace(/-+$/u, '');
  if (!SLUG_RE.test(slug)) refuse('invalid-site-name');
  return slug;
}

export function validRepository(value) {
  return typeof value === 'string' && REPOSITORY_RE.test(value) && !value.endsWith('.git') && !value.includes('..');
}

/**
 * One repository's identity, case-normalised: "owner/name" from either the
 * registry form or a GitHub remote URL. Null for anything else.
 */
export function repositoryKey(value) {
  if (typeof value !== 'string') return null;
  let name = value;
  const remote = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/u.exec(value);
  if (remote) name = remote[1];
  return validRepository(name) ? name.toLowerCase() : null;
}

// Every site owns a block of four ports: owner, reader, the suggestion form
// (owner + 2) and one spare. Blocks never overlap and are never reused.
export const PORT_BLOCK = 4;
function validPort(port) { return Number.isSafeInteger(port) && port >= 1024 && port <= 65534 && port !== 80; }

function validateSite(site) {
  if (!exact(site, ['slug', 'label', 'layout', 'state', 'ports', 'publisher', 'owners', 'runner', 'repository', 'createdAt'])
    || typeof site.slug !== 'string' || !SLUG_RE.test(site.slug)
    || typeof site.label !== 'string' || !LABEL_RE.test(site.label)
    || !['legacy', 'cell'].includes(site.layout) || !SITE_STATES.includes(site.state)
    || !exact(site.ports, ['owner', 'reader']) || !validPort(site.ports.owner) || site.ports.reader !== site.ports.owner + 1
    || !(site.publisher === null || (typeof site.publisher === 'string' && HEX64.test(site.publisher)))
    || !Array.isArray(site.owners) || site.owners.length > 8
    || site.owners.some((o) => !exact(o, ['name', 'ringId']) || typeof o.name !== 'string' || !NAME_RE.test(o.name)
      || !(o.ringId === null || (typeof o.ringId === 'string' && HEX64.test(o.ringId))))
    || !RUNNERS.includes(site.runner)
    || !(site.repository === null || validRepository(site.repository))
    || !Number.isSafeInteger(site.createdAt) || site.createdAt < 0) refuse('invalid-site-registry');
  return site;
}

/** A parsed registry, or a refusal. Ports and slugs are unique and never reused. */
export function validateRegistry(value) {
  if (!exact(value, ['v', 'nextPort', 'sites']) || value.v !== REGISTRY_VERSION || !validPort(value.nextPort)
    || !Array.isArray(value.sites) || value.sites.length < 1 || value.sites.length > MAX_SITES) refuse('invalid-site-registry');
  value.sites.forEach(validateSite);
  const legacy = value.sites.filter((s) => s.layout === 'legacy');
  if (legacy.length > 1 || (legacy.length === 1 && value.sites[0] !== legacy[0])) refuse('invalid-site-registry');
  const slugs = new Set(value.sites.map((s) => s.slug));
  const ports = value.sites.flatMap((s) => Array.from({ length: PORT_BLOCK }, (_, i) => s.ports.owner + i));
  if (slugs.size !== value.sites.length || new Set(ports).size !== ports.length
    || value.sites.some((s) => s.ports.owner + PORT_BLOCK > value.nextPort)) refuse('invalid-site-registry');
  // One repository belongs to at most one site, compared case-insensitively.
  const repositories = value.sites.filter((s) => s.state !== 'removed' && s.repository !== null).map((s) => repositoryKey(s.repository));
  if (new Set(repositories).size !== repositories.length) refuse('invalid-site-registry');
  return value;
}

/**
 * Every path one site uses, in the same shape as the single-site LAYOUT. Only
 * these paths are granted to the site's process by its Landlock rules.
 */
export function siteLayout(site, roots = SITE_ROOTS) {
  validateSite(site);
  if (site.layout === 'legacy') {
    return Object.freeze({
      slug: site.slug, layout: 'legacy', port: site.ports.owner,
      nodeHome: roots.nodeHome,
      nodeState: Object.freeze(['home', 'cache', 'iroh', 'setup', 'renderers'].map((c) => path.join(roots.nodeHome, c))),
      setup: path.join(roots.nodeHome, 'setup'),
      iroh: path.join(roots.nodeHome, 'iroh'),
      renderers: path.join(roots.nodeHome, 'renderers'),
      configDirectory: roots.nodeConfig,
      config: path.join(roots.nodeConfig, 'owner-alpha.json'),
      layoutFile: path.join(roots.nodeRun, 'layout.json'),
      workspaceRoot: '.workspace/owner-alpha',
      workspace: path.join(roots.appRoot, '.workspace/owner-alpha'),
      notes: roots.notes,
      checkout: path.join(roots.notes, 'notes'),
      mirrorParent: roots.mirrorParent,
      mirror: path.join(roots.mirrorParent, 'notes.git'),
      nodeRun: roots.nodeRun,
      reviewSocket: path.join(roots.nodeRun, 'review.sock'),
      publisherRun: roots.publisherRun,
      publisherSocket: path.join(roots.publisherRun, 'publisher.sock'),
      publisherHome: roots.publisherHome,
      publisherForge: path.join(roots.publisherHome, 'forge'),
      publisherOwners: path.join(roots.publisherHome, 'owners'),
      publisherRepository: path.join(roots.publisherHome, 'push.git'),
      publisherRingCheckpoint: roots.publisherCheckpoint,
      publisherConfig: path.join(roots.publisherConfig, 'owner-alpha.json'),
      cookieName: null,
    });
  }
  const s = site.slug;
  const nodeHome = path.join(roots.nodeHome, 'sites', s);
  // A cell's sockets sit in its own state directory, not beside the first
  // site's sockets, so the first site's write access never reaches them.
  const nodeRun = path.join(nodeHome, 'run');
  const publisherHome = path.join(roots.publisherHome, 'sites', s);
  const publisherRun = path.join(roots.publisherRun, 'sites', s);
  const notes = path.join(roots.notes, 'sites', s);
  const mirrorParent = path.join(roots.mirrorParent, 'sites', s);
  const workspaceRoot = `.workspace/sites/${s}/owner-alpha`;
  return Object.freeze({
    slug: s, layout: 'cell', port: site.ports.owner,
    nodeHome,
    nodeState: Object.freeze(['home', 'cache', 'iroh', 'setup', 'renderers', 'run'].map((c) => path.join(nodeHome, c))),
    setup: path.join(nodeHome, 'setup'),
    iroh: path.join(nodeHome, 'iroh'),
    renderers: path.join(nodeHome, 'renderers'),
    configDirectory: path.join(roots.nodeConfig, 'sites', s),
    config: path.join(roots.nodeConfig, 'sites', s, 'owner-alpha.json'),
    layoutFile: path.join(nodeHome, 'layout.json'),
    workspaceRoot,
    workspace: path.join(roots.appRoot, workspaceRoot),
    notes,
    checkout: path.join(notes, 'notes'),
    mirrorParent,
    mirror: path.join(mirrorParent, 'notes.git'),
    nodeRun,
    reviewSocket: path.join(nodeRun, 'review.sock'),
    publisherRun,
    publisherSocket: path.join(publisherRun, 'publisher.sock'),
    publisherHome,
    publisherForge: path.join(publisherHome, 'forge'),
    publisherOwners: path.join(publisherHome, 'owners'),
    publisherRepository: path.join(publisherHome, 'push.git'),
    // The public website's deploy credential and state (public-deploy/): the gatekeeper's own.
    publisherDeploy: path.join(publisherHome, 'deploy'),
    // The publisher's own public build scratch (it renders the public site itself).
    publisherPublicBuild: path.join(publisherHome, 'public-build'),
    // Inside the gatekeeper's own directory (the first site's checkpoint
    // directory is a whole volume it may write). A separate dataset for cell
    // checkpoints, out of state-history restores, is a later step.
    publisherRingCheckpoint: path.join(publisherHome, 'checkpoint'),
    publisherConfig: path.join(roots.publisherConfig, 'sites', s, 'owner-alpha.json'),
    cookieName: `cb_owner_${s.replaceAll('-', '_')}`,
  });
}

/** The cell slug a workspace root names, or null for the legacy root. */
export function slugFromWorkspaceRoot(root) {
  if (root === '.workspace/owner-alpha') return null;
  const match = /^\.workspace\/sites\/([a-z0-9-]{1,32})\/owner-alpha$/u.exec(root ?? '');
  if (!match || !SLUG_RE.test(match[1])) refuse('invalid-workspace-root');
  return match[1];
}

const READ_SWAP_ATTEMPTS = 20;

async function readRegistryFile(file, attempts = READ_SWAP_ATTEMPTS) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
      const info = await handle.stat();
      // No name left: a writer replaced the registry between open and stat.
      // Read the new file; every other surprise still refuses.
      if (info.nlink === 0 && attempt + 1 < attempts) continue;
      if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 || info.size > MAX_REGISTRY_BYTES
        || (typeof process.getuid === 'function' && info.uid !== process.getuid())) refuse('unsafe-site-registry');
      const text = await handle.readFile('utf8');
      return validateRegistry(JSON.parse(text));
    } finally { await handle.close(); }
  }
  refuse('unsafe-site-registry');
}

async function writeRegistryFile(file, registry, { createOnly = false } = {}) {
  validateRegistry(registry);
  const bytes = `${JSON.stringify(registry, null, 2)}\n`;
  if (bytes.length > MAX_REGISTRY_BYTES) refuse('site-registry-full');
  const directory = path.dirname(file);
  const temp = path.join(directory, `.sites-${randomUUID()}`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    if (createOnly) {
      // Create once: link fails if a registry already exists.
      const { link } = await import('node:fs/promises');
      await link(temp, file);
    } else await rename(temp, file);
    const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await dir.sync(); } finally { await dir.close(); }
  } finally { await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
}

function legacyEntry(port, repository, clock) {
  return { slug: LEGACY_SLUG, label: 'First site', layout: 'legacy', state: 'ready',
    ports: { owner: port, reader: port + 1 }, publisher: null, owners: [], runner: 'node-render', repository,
    createdAt: clock() };
}

// The registry form of site 1's repository, from its config's remote.
function legacyRepository(remote) {
  if (remote === null || remote === undefined) return null;
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/u.exec(remote);
  const name = match ? match[1] : remote;
  if (!validRepository(name)) refuse('invalid-repository');
  return name;
}

/**
 * The registry API. Only the server supervisor writes it; every change is a
 * whole-file atomic replacement made one at a time.
 */
export function openSiteRegistry({ file = REGISTRY_FILE, clock = Date.now } = {}) {
  let queue = Promise.resolve();
  const serial = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  async function current() {
    const registry = await readRegistryFile(file);
    if (registry === null) refuse('site-registry-missing');
    return registry;
  }
  async function change(mutate) {
    return serial(async () => {
      const registry = structuredClone(await current());
      const result = mutate(registry);
      await writeRegistryFile(file, registry);
      return result;
    });
  }
  const find = (registry, slug) => {
    const site = registry.sites.find((s) => s.slug === slug && s.state !== 'removed');
    if (!site) refuse('site-not-found');
    return site;
  };
  return Object.freeze({
    file,
    read: () => readRegistryFile(file),
    /**
     * Migration for an install made before multi-site support: write the one
     * legacy entry, create-once. Nothing is moved and nothing else is written.
     * Site 1's repository is recorded from its config so no added site can
     * claim it. An existing registry is otherwise returned unchanged.
     */
    migrateLegacy: ({ port, repository = null }) => serial(async () => {
      if (!validPort(port) || port + PORT_BLOCK >= FIRST_PORT_LIMIT) refuse('invalid-site-port');
      const name = legacyRepository(repository);
      const existing = await readRegistryFile(file);
      if (existing !== null) {
        const first = existing.sites[0];
        if (first.layout !== 'legacy') return existing;
        if (first.ports.owner !== port) refuse('legacy-port-changed');
        if (name === null || repositoryKey(first.repository) === repositoryKey(name)) return existing;
        if (first.repository !== null) refuse('legacy-repository-changed');
        const updated = structuredClone(existing);
        updated.sites[0].repository = name;
        await writeRegistryFile(file, updated); // refuses if an added site already holds it
        return await current();
      }
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const registry = { v: REGISTRY_VERSION, nextPort: port + PORT_BLOCK, sites: [legacyEntry(port, name, clock)] };
      try { await writeRegistryFile(file, registry, { createOnly: true }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      return await current();
    }),
    // An added site always names its repository: that is what its gatekeeper
    // may push to, and no other site may hold it.
    addSite: ({ label, repository = null, owner = null }) => change((registry) => {
      const slug = slugFromLabel(label);
      if (registry.sites.some((s) => s.slug === slug)) refuse('site-exists');
      if (registry.sites.filter((s) => s.state !== 'removed').length >= MAX_SITES) refuse('site-limit');
      if (!validRepository(repository)) refuse('invalid-repository');
      if (repository !== null && registry.sites.some((s) => s.state !== 'removed' && repositoryKey(s.repository) === repositoryKey(repository))) {
        refuse('repository-in-use');
      }
      if (owner !== null && (typeof owner !== 'string' || !NAME_RE.test(owner))) refuse('invalid-owner-name');
      const portOwner = registry.nextPort;
      if (portOwner + PORT_BLOCK >= FIRST_PORT_LIMIT) refuse('site-ports-exhausted');
      const site = { slug, label, layout: 'cell', state: 'setting-up', ports: { owner: portOwner, reader: portOwner + 1 },
        publisher: null, owners: owner === null ? [] : [{ name: owner, ringId: null }], runner: 'node-render', repository,
        createdAt: clock() };
      registry.nextPort = portOwner + PORT_BLOCK;
      registry.sites.push(site);
      return structuredClone(site);
    }),
    // Check the expected state inside the write queue: a slow build must not
    // undo a pause, removal or other transition made while it was starting.
    setState: (slug, state, { from } = {}) => serial(async () => {
      if (!SITE_STATES.includes(state)) refuse('invalid-site-state');
      const registry = await current();
      const site = find(registry, slug);
      if (site.layout === 'legacy' && state === 'removed') refuse('legacy-site-kept');
      if (from !== undefined && site.state !== from) return structuredClone(site);
      site.state = state;
      await writeRegistryFile(file, registry);
      return structuredClone(site);
    }),
    site: async (slug) => structuredClone(find(await current(), slug)),
  });
}

/** The sites a supervisor runs: every site that is not paused or removed. */
export function runnableSites(registry) {
  return validateRegistry(registry).sites.filter((s) => !['paused', 'removed'].includes(s.state));
}
