// Several sites in the one node process. The first site runs exactly as
// before (site 1, the legacy layout). Every added site runs beside it with its
// own config, ports, cookie, job store, Iroh identity and device registry, so
// a device paired to one site has no record anywhere else and its requests
// name only that site's Iroh node.
//
// The administrator (the signed-in owner of site 1) adds sites and invites
// their owners. Nothing here publishes or approves: each site's publishes are
// approved only by its own owner's devices at its own gatekeeper.
import { constants, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';
import { openSiteRegistry, runnableSites, siteLayout, SITE_ROOTS } from './registry.js';

export const MAX_CONSOLE_SITES = 8;

async function privateDirectory(dir, mode) {
  await mkdir(dir, { mode }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(dir);
  if (!info.isDirectory() || (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
    throw Object.assign(new Error('unsafe-site-directory'), { code: 'unsafe-site-directory' });
  }
  await chmod(dir, mode);
}

/** The directories a new site needs, with the single-site owners' modes. */
export async function prepareSiteDirectories(site, roots = SITE_ROOTS) {
  const layout = siteLayout(site, roots);
  if (layout.layout === 'legacy') return layout;
  for (const [dir, mode] of [[path.join(roots.nodeHome, 'sites'), 0o700], [layout.nodeHome, 0o700],
    ...layout.nodeState.map((d) => [d, 0o700]),
    [path.join(roots.nodeConfig, 'sites'), 0o700], [layout.configDirectory, 0o700],
    [path.join(roots.notes, 'sites'), 0o770], [layout.notes, 0o770],
    [path.join(roots.appRoot, '.workspace', 'sites'), 0o770], [path.dirname(layout.workspace), 0o770],
    [layout.workspace, 0o710], [path.join(layout.workspace, 'store'), 0o710], [path.join(layout.workspace, 'store', 'jobs'), 0o770]]) {
    await privateDirectory(dir, mode);
  }
  return layout;
}

/** The setup layout an added site's first-run setup writes its config from. */
export function siteSetupLayout(site, { roots = SITE_ROOTS, relay = 'n0', reach = 'direct' } = {}) {
  const layout = siteLayout(site, roots);
  return Object.freeze({
    listen: { host: '127.0.0.1', port: layout.port },
    ownerRing: true,
    reviewSocket: layout.reviewSocket,
    irohStateDirectory: layout.iroh,
    forgeStateDirectory: layout.publisherForge,
    configFile: layout.config,
    checkout: layout.checkout,
    mirror: layout.mirror,
    clientId: null,
    publication: 'private-site',
    relay, reach,
    workspaceRoot: layout.workspaceRoot,
    setupCookieName: `cb_setup_${site.slug.replaceAll('-', '_')}`,
  });
}

async function writePrivateJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, file);
}

/**
 * Starts and tracks every added site. `startSite({ site, layout, setupLayout })`
 * returns a running site: { origin, readerOrigin, mode: 'setup' | 'normal',
 * issueOwnerInvitation(), setupLink?(), stop() }. Injected for tests.
 */
export async function startSiteHost({ firstPort, registry = openSiteRegistry(), startSite, roots = SITE_ROOTS,
  network = {}, log = () => {} }) {
  if (typeof startSite !== 'function') throw new TypeError('startSite is required');
  // Migration: the running single site becomes site 1 in place. Create-once;
  // nothing is moved, and its paths, ports and identity stay as they were.
  await registry.migrateLegacy({ port: firstPort });
  const running = new Map();
  const failed = new Set();

  async function launch(site) {
    if (site.layout === 'legacy' || running.has(site.slug)) return;
    const layout = await prepareSiteDirectories(site, roots);
    const setupLayout = siteSetupLayout(site, { roots, ...network });
    try {
      running.set(site.slug, await startSite({ site, layout, setupLayout, onConfigured: () => log(`site ${site.slug} is set up`) }));
      failed.delete(site.slug);
    } catch (error) {
      failed.add(site.slug);
      log(`site ${site.slug} could not start${error?.code ? `: ${error.code}` : ''}`);
    }
  }

  async function reconcile() {
    const sites = runnableSites(await registry.read());
    const wanted = new Set(sites.map((s) => s.slug));
    for (const [slug, site] of running) {
      if (!wanted.has(slug)) { running.delete(slug); await site.stop(); }
    }
    for (const site of sites) await launch(site);
  }
  await reconcile();

  const live = (slug) => {
    const site = running.get(slug);
    if (!site) throw Object.assign(new Error('site-not-running'), { code: 'site-not-running' });
    return site;
  };

  return Object.freeze({
    registry,
    async list() {
      const current = await registry.read();
      return current.sites.filter((s) => s.state !== 'removed').map((s) => Object.freeze({
        slug: s.slug, label: s.label, layout: s.layout, state: s.state, repository: s.repository,
        owners: s.owners.map((o) => o.name), port: s.ports.owner,
        mode: s.layout === 'legacy' ? 'normal' : running.get(s.slug)?.mode ?? (failed.has(s.slug) ? 'failed' : 'stopped'),
      }));
    },
    async addSite({ label, repository, owner = null }) {
      const current = await registry.read();
      if (current.sites.filter((s) => s.state !== 'removed' && s.layout === 'cell').length >= MAX_CONSOLE_SITES) {
        throw Object.assign(new Error('site-limit'), { code: 'site-limit' });
      }
      const site = await registry.addSite({ label, repository, owner });
      await reconcile();
      return site;
    },
    async setPaused(slug, paused) {
      const site = await registry.setState(slug, paused ? 'paused' : 'ready');
      await reconcile();
      return site;
    },
    /** The administrator's single-use, 30-minute owner pairing code for one site. */
    async inviteOwner(slug) {
      const site = await registry.site(slug);
      const invitation = await live(slug).issueOwnerInvitation();
      if (site.state === 'setting-up') await registry.setState(slug, 'waiting-for-owner');
      return Object.freeze({ slug, label: site.label, code: invitation.code, expiresAt: invitation.expiresAt });
    },
    /** A one-time setup link for an added site still connecting its repository. */
    setupLink(slug) {
      const site = live(slug);
      if (site.mode !== 'setup' || typeof site.setupLink !== 'function') throw Object.assign(new Error('site-set-up'), { code: 'site-set-up' });
      return site.setupLink();
    },
    /** Which running site answers an exact Host (owner or reader port), or null. */
    siteForHost(host) {
      for (const site of running.values()) {
        if (host === new URL(site.origin).host || (site.readerOrigin && host === new URL(site.readerOrigin).host)) return site;
      }
      return null;
    },
    reconcile,
    async stop() {
      for (const site of running.values()) await site.stop();
      running.clear();
    },
  });
}

/**
 * Forward one management-stream request to the added site whose own address
 * it names. The site's own Host, Origin, session and CSRF checks still apply:
 * the request reaches its listener unchanged.
 */
export async function forwardToSite(site, request) {
  const url = new URL(request.url);
  const target = new URL(`${url.pathname}${url.search}`, url.host === new URL(site.origin).host ? site.origin : site.readerOrigin);
  const init = { method: request.method, headers: request.headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = await request.arrayBuffer();
  const reply = await fetch(target, init);
  const headers = new Headers(reply.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(request.method === 'HEAD' ? null : await reply.arrayBuffer(), { status: reply.status, headers });
}

/**
 * The production `startSite`: an added site's own first-run setup until its
 * repository is connected, then its own node, both in this process.
 */
export async function startProductionSite({ site, layout, setupLayout, onConfigured }) {
  if (existsSync(layout.config)) {
    const { runOwnerAlphaServer } = await import('../server.js');
    const runtime = await runOwnerAlphaServer({ configFile: layout.config });
    return Object.freeze({ mode: 'normal', origin: runtime.ownerOrigin, readerOrigin: runtime.readerOrigin ?? null,
      issueOwnerInvitation: runtime.issueOwnerInvitation, stop: () => runtime.stop(true) });
  }
  const { openDeviceStore } = await import('../core/device-store.js');
  const { createPairingManager, OWNER_INVITATION_TTL_MS } = await import('../core/pairing.js');
  const { irohConfigFromLayout, ownerConfigFromSetup, runFirstRun } = await import('../first-run.js');
  const { bindIrohNode, loadNodeSecret, PAIR_ALPN, startIrohCarrier } = await import('../iroh-carrier.js');
  await writePrivateJson(layout.layoutFile, setupLayout);
  const irohConfig = irohConfigFromLayout(setupLayout);
  let carrier = null;
  let pairing = null;
  const reach = async (ownerId) => {
    const store = await openDeviceStore({ directory: path.join(layout.iroh, 'devices'), ownerId, parentDirectory: layout.iroh });
    pairing = createPairingManager({ ownerId, store });
    const secretKey = await loadNodeSecret(layout.iroh);
    const binding = await bindIrohNode({ secretKey, config: irohConfig, alpns: [PAIR_ALPN] }).finally(() => secretKey.fill(0));
    const refuse = new Proxy({}, { get: () => async () => { throw Object.assign(new Error('setting up'), { code: 'node-setting-up' }); } });
    carrier = startIrohCarrier({ ...binding, commands: refuse, verifier: { forChannel: () => ({}) }, pairing });
    pairing.attachNode({ nodeId: carrier.nodeId, ticket: carrier.ticket });
    return { store, pairing };
  };
  const setup = await runFirstRun({ stateDirectory: layout.setup, port: layout.port, publisherSocket: layout.publisherSocket, reach,
    checkout: layout.checkout, mirror: layout.mirror, ownerRing: true, publication: 'private-site', cookieName: setupLayout.setupCookieName,
    readerAddress: `http://127.0.0.1:${layout.port + 1}/` });
  let node = null;
  let stopped = false;
  const handle = {
    mode: 'setup', origin: setup.origin, readerOrigin: null,
    setupLink: () => setup.setupLink(),
    issueOwnerInvitation: async () => {
      if (node) return node.issueOwnerInvitation();
      const started = pairing?.start({ kind: 'owner-device', access: 'full', label: 'Site owner', confirm: 'in-hand', ttlMs: OWNER_INVITATION_TTL_MS });
      if (!started) throw Object.assign(new Error('pairing-unavailable'), { code: 'pairing-unavailable' });
      return { code: started.code, expiresAt: started.expiresAt };
    },
    async stop() { stopped = true; await Promise.all([setup.stop(true), carrier?.close().catch(() => {}), node?.stop(true)]); },
  };
  setup.completed.then(async ({ state, session }) => {
    const { config } = ownerConfigFromSetup(state, { ...setupLayout, publisherSocket: layout.publisherSocket });
    await writePrivateJson(layout.config, config);
    await carrier?.close().catch(() => {});
    await Promise.race([setup.readyPage, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
    await setup.stopHttp(false);
    if (stopped) return;
    const { runOwnerAlphaServer } = await import('../server.js');
    node = await runOwnerAlphaServer({ configFile: layout.config, adoptSession: session, pendingStarter: state.notes.starterCommit ?? null });
    Object.assign(handle, { mode: 'normal', origin: node.ownerOrigin, readerOrigin: node.readerOrigin ?? null });
    onConfigured?.();
  }).catch(() => {});
  return handle;
}
