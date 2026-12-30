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
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { openSiteRegistry, runnableSites, siteLayout, SITE_ROOTS } from './registry.js';
import { startupFailure } from './startup-failure.js';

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
    // The setup wizard's own cookie name, so the administrator's site 1
    // sign-in on the same host is never replaced (cookies ignore ports).
    // The setup session is never carried into the finished site: the
    // administrator manages sites but holds no owner session on them.
    setupCookieName: `cb_setup_${site.slug.replaceAll('-', '_')}`,
  });
}

const TEMP_RE = /^\.(owner-alpha|layout)\.json\.[0-9a-f]{16}\.tmp$/u;

/** Remove only this writer's leftover temporary files: regular, ours, by exact name. */
export async function removeStaleTemporaries(directory) {
  let names;
  try { names = await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let removed = 0;
  for (const name of names.filter((entry) => TEMP_RE.test(entry))) {
    const target = path.join(directory, name);
    const info = await lstat(target).catch(() => null);
    if (info?.isFile() && (typeof process.getuid !== 'function' || info.uid === process.getuid())) {
      await unlink(target).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      removed += 1;
    }
  }
  return removed;
}

export async function writePrivateJson(file, value) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
  } finally { await unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
}

const safeCode = (error) => (typeof error?.code === 'string' && /^[a-z0-9-]{1,48}$/u.test(error.code) ? error.code : 'unexpected-error');

/**
 * Starts and tracks every added site. `startSite({ site, layout, setupLayout })`
 * returns a running site: { origin, readerOrigin, mode: 'setup' | 'normal',
 * issueOwnerInvitation(), setupLink?(), openAdminClaim?(record), closeAdminClaim?(record),
 * ownerRingFingerprint?(), stop() }. Injected for tests.
 */
export async function startSiteHost({ firstPort, firstRepository = null, registry = openSiteRegistry(), startSite, roots = SITE_ROOTS,
  network = {}, log = () => {} }) {
  if (typeof startSite !== 'function') throw new TypeError('startSite is required');
  // Migration: the running single site becomes site 1 in place. Create-once;
  // nothing is moved, and its paths, ports and identity stay as they were.
  // Its repository is recorded so no added site can claim it.
  await registry.migrateLegacy({ port: firstPort, repository: firstRepository });
  const running = new Map();
  const failed = new Map();

  // A config file alone is not evidence that the site built. Use the same
  // transition for a warm handover, an older registry and a later reload.
  async function configured(site, handle) {
    if (site.state !== 'setting-up' || handle.mode !== 'normal') return;
    let pinned = false;
    try { pinned = await handle.ownerRingState?.() === 'pinned'; } catch { /* no confirmed owner */ }
    if (running.get(site.slug) !== handle) return;
    try { await registry.setState(site.slug, pinned ? 'ready' : 'waiting-for-owner', { from: 'setting-up' }); }
    catch { log(`site ${site.slug} is running but its setup state could not be saved`); }
  }

  // Each added site starts on its own: any failure marks that site failed,
  // with a safe reason, and never reaches site 1 or the other sites.
  async function launch(site) {
    if (site.layout === 'legacy') return;
    if (running.has(site.slug)) return configured(site, running.get(site.slug));
    let handle;
    const onFailed = (error, probe = null) => {
      if (handle && running.get(site.slug) !== handle) return;
      running.delete(site.slug);
      const status = startupFailure(error);
      // A second failed launch during reconciliation must not strand the
      // browser that just completed setup. The probe has its own expiry.
      failed.set(site.slug, { status, probe: probe ?? failed.get(site.slug)?.probe, host: `127.0.0.1:${site.ports.owner}` });
      log(`site ${site.slug} could not start: ${status.problem}: ${status.reason}`);
    };
    try {
      const layout = await prepareSiteDirectories(site, roots);
      await removeStaleTemporaries(layout.configDirectory);
      await removeStaleTemporaries(layout.nodeHome);
      const setupLayout = siteSetupLayout(site, { roots, ...network });
      const onConfigured = async () => {
        if (!handle || running.get(site.slug) !== handle) return;
        log(`site ${site.slug} is set up`);
        await configured(site, handle);
      };
      handle = await startSite({ site, layout, setupLayout, onConfigured, onFailed });
      running.set(site.slug, handle);
      failed.delete(site.slug);
      await configured(site, handle);
    } catch (error) { onFailed(error); }
  }

  async function reconcile() {
    let sites;
    try { sites = runnableSites(await registry.read()); }
    catch (error) { log(`site list unreadable: ${safeCode(error)}`); return; }
    const wanted = new Set(sites.map((s) => s.slug));
    for (const slug of failed.keys()) if (!wanted.has(slug)) failed.delete(slug);
    for (const [slug, site] of running) {
      if (!wanted.has(slug)) { running.delete(slug); await site.stop().catch(() => {}); }
    }
    for (const site of sites) await launch(site);
  }
  await reconcile();

  const invitations = new Map();
  const claimTokens = new Map();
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
        ...failed.get(s.slug)?.status,
      }));
    },
    async addSite({ label, repository, owner = null }) {
      const current = await registry.read();
      if (current.sites.filter((s) => s.state !== 'removed' && s.layout === 'cell').length >= MAX_CONSOLE_SITES) {
        throw Object.assign(new Error('site-limit'), { code: 'site-limit' });
      }
      // Written first; starting it never undoes or hides the write.
      const site = await registry.addSite({ label, repository, owner });
      await reconcile();
      return site;
    },
    async setPaused(slug, paused) {
      if ((await registry.site(slug)).layout !== 'cell') throw Object.assign(new Error('legacy-site-kept'), { code: 'legacy-site-kept' });
      // Resume is also how an administrator retries a failed first build.
      // Let the running site establish readiness, not the button click.
      if (paused) await registry.setState(slug, 'paused');
      else await registry.setState(slug, 'setting-up', { from: 'paused' });
      await reconcile();
      return registry.site(slug);
    },
    /**
     * The administrator's single-use, 30-minute owner pairing code for one
     * site. Refused before any code exists once the site's gatekeeper trusts
     * an owner. One invitation per site is live at a time: a new one closes
     * the last, so repeated clicks cannot fill the pairing limit.
     */
    async inviteOwner(slug) {
      const site = await registry.site(slug);
      const target = live(slug);
      if (typeof target.ownerRingState === 'function' && await target.ownerRingState() === 'pinned') {
        throw Object.assign(new Error('site-has-owner'), { code: 'site-has-owner' });
      }
      if (invitations.has(slug)) { target.cancelOwnerInvitation?.(invitations.get(slug)); invitations.delete(slug); }
      const invitation = await target.issueOwnerInvitation();
      if (typeof invitation.enrollmentId === 'string') invitations.set(slug, invitation.enrollmentId);
      try { if (site.state === 'setting-up') await registry.setState(slug, 'waiting-for-owner', { from: 'setting-up' }); }
      catch (error) { log(`site ${slug} state not updated: ${safeCode(error)}`); }
      return Object.freeze({ slug, label: site.label, code: invitation.code, expiresAt: invitation.expiresAt });
    },
    /**
     * The site's first-device claim for the administrator's signed invitation,
     * sealed by that site's own gatekeeper to the requesting device. The
     * gatekeeper checks the signature against site 1's ring itself.
     */
    async openOwnerClaim(slug, record) {
      const target = live(slug);
      if (typeof target.ownerRingState === 'function' && await target.ownerRingState() === 'pinned') {
        throw Object.assign(new Error('site-has-owner'), { code: 'site-has-owner' });
      }
      const unavailable = () => Object.assign(new Error('invitation-unavailable'), { code: 'invitation-unavailable' });
      if (typeof target.openAdminClaim !== 'function') throw unavailable();
      let opened;
      try { opened = await target.openAdminClaim(record); } catch { throw unavailable(); }
      const { closeToken, ...claim } = opened ?? {};
      if (typeof closeToken !== 'string' || !/^[0-9a-f]{64}$/u.test(closeToken)) throw unavailable();
      // Kept in memory only, to close this exact claim if the invitation fails.
      claimTokens.set(slug, closeToken);
      return claim;
    },
    /**
     * Close the site's open first-device claim: with the administrator's
     * signed revoke when given, otherwise with the token from the claim this
     * node opened. True when a claim was closed.
     */
    async closeOwnerClaim(slug, record = null) {
      const target = live(slug);
      const token = claimTokens.get(slug);
      claimTokens.delete(slug);
      if (typeof target.closeAdminClaim !== 'function' || (record === null && token === undefined)) return false;
      const result = await target.closeAdminClaim(record ?? { closeToken: token });
      return result?.closed === true;
    },
    /** The genesis fingerprint of the ring the site's owner pinned, or null. */
    async ownerRingFingerprint(slug) {
      const target = running.get(slug);
      if (typeof target?.ownerRingFingerprint !== 'function') return null;
      const value = await target.ownerRingFingerprint();
      return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value) ? value : null;
    },
    /** One public website request to an added site's gatekeeper (admin-console.js). */
    async publicDeploy(slug, op, fields = {}) {
      const target = live(slug);
      if (typeof target.publicDeploy !== 'function') throw Object.assign(new Error('public-website-unavailable'), { code: 'public-website-unavailable' });
      return target.publicDeploy(op, fields);
    },
    /** Closes the site's live invitation (the console calls this when the claim fails). */
    revokeInvitation(slug) {
      const enrollmentId = invitations.get(slug);
      invitations.delete(slug);
      if (enrollmentId !== undefined) running.get(slug)?.cancelOwnerInvitation?.(enrollmentId);
      return enrollmentId !== undefined;
    },
    /** A one-time setup link for an added site still connecting its repository. */
    setupLink(slug) {
      const site = live(slug);
      if (site.mode !== 'setup' || typeof site.setupLink !== 'function') throw Object.assign(new Error('site-set-up'), { code: 'site-set-up' });
      return site.setupLink();
    },
    /** Route by exact Host. A failed handover keeps only its owner-port probe. */
    siteForHost(host) {
      for (const site of running.values()) {
        if (host === new URL(site.origin).host || (site.readerOrigin && host === new URL(site.readerOrigin).host)) return site;
      }
      for (const failure of failed.values()) {
        if (failure.probe && host === failure.host) return failure;
      }
      return null;
    },
    reconcile,
    async stop() {
      for (const site of running.values()) await site.stop();
      running.clear();
      failed.clear();
    },
  });
}

/**
 * Forward one management-stream request to the added site whose own address
 * it names. The site's own Host, Origin, session and CSRF checks still apply:
 * the request reaches its listener unchanged.
 */
export async function forwardToSite(site, request) {
  if (site.probe) return site.probe(request, site.status.problem);
  // No listener owns this port during the first build. Don't forward cookies
  // to a vacant port or turn expected probes into connection errors.
  if (site.switching) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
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
export async function startProductionSite({ site, layout, setupLayout, onConfigured, onFailed = () => {} }) {
  // The administrator's sealed claim, from this site's own gatekeeper (both modes).
  const { ownerRequest } = await import('../publisher/owner-control.js');
  const openAdminClaim = (record) => ownerRequest({ socketPath: layout.publisherSocket, op: 'admin-claim-open', record });
  const closeAdminClaim = (record) => ownerRequest({ socketPath: layout.publisherSocket, op: 'admin-claim-close', record });
  const ownerRingFingerprint = async () => {
    const status = await ownerRequest({ socketPath: layout.publisherSocket, op: 'status' });
    return status?.ringState === 'pinned' ? status.head?.ringId ?? null : null;
  };
  // The site's public website (publisher/public-deploy/deploy-control.js): status,
  // a sealing key, and the administrator's signed connect, disconnect and rollback.
  const publicDeploy = async (op, fields = {}) => {
    const { deployRequest } = await import('../publisher/public-deploy/deploy-control.js');
    return deployRequest({ socketPath: layout.publisherSocket, op, ...fields });
  };
  const adminClaims = { openAdminClaim, closeAdminClaim, ownerRingFingerprint, publicDeploy };
  const normal = (runtime) => ({ mode: 'normal', origin: runtime.ownerOrigin, readerOrigin: runtime.readerOrigin ?? null,
    issueOwnerInvitation: runtime.issueOwnerInvitation, cancelOwnerInvitation: runtime.cancelOwnerInvitation,
    ownerRingState: runtime.ownerRingState, ...adminClaims });
  if (existsSync(layout.config)) {
    const { runOwnerAlphaServer } = await import('../server.js');
    const runtime = await runOwnerAlphaServer({ configFile: layout.config });
    return Object.freeze({ ...normal(runtime), stop: () => runtime.stop(true) });
  }
  const { openDeviceStore } = await import('../core/device-store.js');
  const { createPairingManager, OWNER_INVITATION_TTL_MS } = await import('../core/pairing.js');
  const { irohConfigFromLayout, ownerConfigFromSetup, runFirstRun, setupFailureProbe } = await import('../first-run.js');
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
      return { code: started.code, expiresAt: started.expiresAt, enrollmentId: started.enrollmentId };
    },
    cancelOwnerInvitation: (enrollmentId) => {
      if (node) return node.cancelOwnerInvitation(enrollmentId);
      try { pairing?.cancel(enrollmentId); } catch { /* already used or closed */ }
    },
    ownerRingState: async () => (node ? node.ownerRingState() : 'unavailable'),
    ...adminClaims,
    async stop() { stopped = true; await Promise.all([setup.stop(true), carrier?.close().catch(() => {}), node?.stop(true)]); },
  };
  // The setup session ends with setup: the finished site starts with no owner
  // session, so the administrator who connected the repository cannot act as
  // its owner. Its owner signs in from their own paired devices.
  setup.completed.then(async ({ state, session }) => {
    try {
      try {
        const { config } = ownerConfigFromSetup(state, { ...setupLayout, publisherSocket: layout.publisherSocket });
        await writePrivateJson(layout.config, config);
      } finally {
        await carrier?.close().catch(() => {});
        await Promise.race([setup.readyPage, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        handle.switching = true;
        await setup.stopHttp(false);
      }
      if (stopped) return;
      const { runOwnerAlphaServer } = await import('../server.js');
      node = await runOwnerAlphaServer({ configFile: layout.config, pendingStarter: state.notes.starterCommit ?? null });
      if (stopped) return await node.stop(true);
      Object.assign(handle, normal(node), { switching: false });
      await onConfigured?.();
    } catch (error) {
      if (!stopped) onFailed(error, setupFailureProbe({ origin: setup.origin, cookieName: setupLayout.setupCookieName,
        sessionToken: session.sessionToken }));
    }
  });
  return handle;
}
