// Public deployment, held by the publisher (design/public-deployment.mdx).
//
// One vendor-neutral interface over a registry of providers, the same pattern
// as ForgeAccess and the intake bot check. A provider module is
//   { name, label, validateTarget(target), validateToken(token),
//     create({ token, target, publicBaseUrl, http }) ->
//       { describeTarget(), verify(), deploy({ files, readFile, commit, artifactDigest }),
//         current(), rollback(versionId) } }
// and is proven by the shared conformance suite
// (test/public-deploy-conformance.js). Adding a host is one module plus a
// registry entry plus that suite.
//
// This service adds what every provider shares: the credential at rest
// (0600, the publisher's own uid, never returned), the leak check on the
// exact bytes uploaded, retries, the live check, and public-state.json
// (what is live, and the previous version for rollback).
//
// The interface, as the console and the node see it:
//   status()                               -> plain status, never a credential
//   saveCredential({ token, target, publicBaseUrl }) -> status (after one read-only check)
//   describeTarget()                       -> { provider, target, publicBaseUrl } | null
//   deploy({ snapshot, commit, expectedBaseUrl, expectedTarget, revalidate }) -> what went live
//   current()                              -> the provider's live version
//   rollback({ target, expectedActive, restore }) -> re-activate exactly that recorded version
//   reconcile()                            -> settle an activation whose answer was lost
//   disconnect()
//
// Rollback history is journaled before every activation: public-state.json
// gets `pending` (the version live before, the version about to go live)
// first, then the activation runs, then `live` and `previous` are written.
// A lost answer or a crash in between is settled by reconcile(), which asks
// the provider which version is actually live.
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { OwnerAlphaError, fail } from '../../errors.js';
import { checkPublicSnapshot } from './leak-check.js';
import cloudflareWorkersAssets from './providers/cloudflare-workers-assets.js';

export const PUBLIC_DEPLOY_PROVIDERS = new Map([[cloudflareWorkersAssets.name, cloudflareWorkersAssets]]);
export const CREDENTIAL_FILE = 'credential.json';
export const STATE_FILE = 'public-state.json';
// Publisher-held push authorizations (written when the publisher itself pushes).
export const AUTHORIZATIONS_FILE = 'push-authorizations.json';
// The site's restore generation: one durable, monotonic counter, independent
// of the credential and of public-state.json. A restore increments it; a
// disconnect, reconnect or new target never resets it. Every push
// authorization and every signed redeploy names the generation it belongs to.
export const GENERATION_FILE = 'generation.json';
const MAX_AUTHORIZATIONS = 64;
// Codes the console and the job record may show. Anything else is 'public-deploy-failed'.
export const PUBLIC_DEPLOY_CODES = Object.freeze(['public-deploy-not-connected', 'public-deploy-busy', 'public-deploy-unauthorized', 'public-deploy-rate-limited',
  'public-deploy-unavailable', 'public-deploy-target-missing', 'public-deploy-target-invalid', 'public-deploy-token-invalid',
  'public-deploy-refused', 'public-deploy-response-invalid', 'public-deploy-response-too-large', 'public-deploy-live-mismatch',
  'public-deploy-no-previous', 'public-deploy-address-mismatch', 'public-deploy-provider-unknown', 'public-deploy-failed',
  'leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin', 'leak-owner-marker', 'leak-provenance-file',
  'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address', 'public-artifact-too-many-files',
  'public-artifact-too-large', 'public-artifact-file-too-large', 'public-artifact-not-regular', 'public-artifact-path-refused',
  'public-artifact-missing', 'public-artifact-changed', 'public-deploy-superseded', 'public-deploy-version-mismatch',
  'leak-private-name', 'leak-unsafe-path', 'leak-file-metadata', 'leak-unsafe-markup', 'leak-invalid-public-edit-link', 'public-deploy-state-ambiguous', 'publisher-unsafe-deploy-state',
  'public-deploy-withdrawn', 'public-deploy-not-authorized', 'renderer-pin-missing', 'renderer-digest-mismatch', 'renderer-build-failed']);
const RETRYABLE = new Set(['public-deploy-rate-limited', 'public-deploy-unavailable']);
const RECONNECT = new Set(['public-deploy-unauthorized']);
// At most three attempts within ten minutes: waits of 30 s and 2 min.
export const RETRY_DELAYS_MS = Object.freeze([30_000, 120_000]);
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_LIVE_PAGES = 8;
// How many files a report lists (the digest always covers all of them).
export const MAX_REPORTED_FILES = 200;
const report = (frozen) => ({ artifactDigest: frozen.artifactDigest, fileCount: frozen.files.length,
  files: frozen.files.slice(0, MAX_REPORTED_FILES).map(({ path: name, size, sha256 }) => ({ path: name, size, sha256 })),
  filesTruncated: frozen.files.length > MAX_REPORTED_FILES });
const MAX_LIVE_BYTES = 8 * 1024 * 1024;
const HTTPS_BASE = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[^\s?#]*\/)?$/u;

export function publicDeployCode(error) {
  return error instanceof OwnerAlphaError && PUBLIC_DEPLOY_CODES.includes(error.code) ? error.code : 'public-deploy-failed';
}

export function validPublicBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 200 || !HTTPS_BASE.test(value)) return false;
  try { const url = new URL(value); return url.toString() === value && !url.username && !url.password; } catch { return false; }
}

async function privateDirectory(directory, uid) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory) {
    fail('publisher-unsafe-deploy-state', 'the public deployment directory must be one absolute path');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || (uid !== null && metadata.uid !== uid) || (metadata.mode & 0o077) !== 0) {
    fail('publisher-unsafe-deploy-state', 'the public deployment directory must be private to the publisher');
  }
}

export async function readPrivate(file, uid, attempts = 20) {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error?.code === 'ENOENT') return null; fail('publisher-unsafe-deploy-state', 'public deployment state is unreadable'); }
  try {
    const metadata = await handle.stat();
    // No name left: a writer replaced the file between open and stat. Read the
    // new one. Every other surprise still refuses.
    if (metadata.nlink === 0 && attempts > 1) return await readPrivate(file, uid, attempts - 1);
    if (!metadata.isFile() || metadata.nlink !== 1 || (uid !== null && metadata.uid !== uid) || (metadata.mode & 0o077) !== 0
      || metadata.size > MAX_STATE_BYTES) fail('publisher-unsafe-deploy-state', 'public deployment state must be a private file');
    return JSON.parse(await handle.readFile('utf8'));
  } catch (error) {
    if (error instanceof OwnerAlphaError) throw error;
    fail('publisher-unsafe-deploy-state', 'public deployment state is unreadable');
  } finally { await handle.close(); }
}

async function writePrivate(file, value) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try { await handle.writeFile(`${JSON.stringify(value)}\n`); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
    // The rename is durable only once the directory entry is.
    const directory = await open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await unlink(temporary).catch(() => {}); }
}

/** The page address a static host serves for one HTML file (auto trailing slash). */
export function pageAddress(publicBaseUrl, relativePath) {
  let route = relativePath.replace(/(^|\/)index\.html?$/u, '$1').replace(/\.html?$/u, '');
  route = route.split('/').map(encodeURIComponent).join('/');
  return new URL(route, publicBaseUrl).toString();
}

/** The default HTTP client: fetch with a timeout and a bounded body. */
export function createFetchHttp({ timeoutMs = 60_000, maxBytes = MAX_LIVE_BYTES, fetchImpl = globalThis.fetch } = {}) {
  return async function http({ method, url, headers = {}, body }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      try { response = await fetchImpl(url, { method, headers, body, signal: controller.signal, redirect: 'follow' }); }
      catch { fail('public-deploy-unavailable', 'the public host could not be reached'); }
      const chunks = [];
      let size = 0;
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) { await reader.cancel().catch(() => {}); fail('public-deploy-response-too-large', 'the answer was too large'); }
        chunks.push(value);
      }
      const out = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
      return { status: response.status, headers: Object.fromEntries(response.headers), body: out };
    } finally { clearTimeout(timer); }
  };
}

/**
 * directory: the publisher's own deploy state for this site, never node config.
 * providerName: the site's configured provider. policy: { ownerOrigins, tailnetSuffixes }
 * for the leak check, plus publicEdit: { editorOrigin, site } when this site's
 * pages link to its public editor. http, sleep and now are injectable (tests use fakes only).
 */
export async function createPublicDeploy({ directory, providerName, providers = PUBLIC_DEPLOY_PROVIDERS, policy = {}, expectedBaseUrl = null, http = createFetchHttp(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, uid = typeof process.getuid === 'function' ? process.getuid() : null,
  liveAttempts = 5, liveDelayMs = 6_000 }) {
  const provider = providers.get(providerName);
  if (!provider) fail('public-deploy-provider-unknown', 'that public deployment provider is not installed');
  await privateDirectory(directory, uid);
  const credentialFile = path.join(directory, CREDENTIAL_FILE);
  const stateFile = path.join(directory, STATE_FILE);
  let busy = false;

  async function credential() {
    const stored = await readPrivate(credentialFile, uid);
    if (stored === null) return null;
    if (stored?.v !== 1 || stored.provider !== provider.name || !validPublicBaseUrl(stored.publicBaseUrl)) {
      fail('publisher-unsafe-deploy-state', 'the saved public deployment credential is not valid');
    }
    return { token: provider.validateToken(stored.token), target: provider.validateTarget(stored.target), publicBaseUrl: stored.publicBaseUrl };
  }
  const blank = () => ({ v: 2, connection: 'not-connected', live: null, previous: null, pending: null, lastAttempt: null, restoreWatermark: null });
  const readState = async () => ({ ...blank(), ...((await readPrivate(stateFile, uid)) ?? {}) });
  const save = (state) => writePrivate(stateFile, state);
  const client = (saved) => provider.create({ ...saved, http });
  const generationFile = path.join(directory, GENERATION_FILE);
  // Generation 0 is written when the site's deploy state is first created.
  // A missing counter in state that already exists is a fault, never first use.
  async function generation() {
    const stored = await readPrivate(generationFile, uid);
    if (stored === null) fail('publisher-unsafe-deploy-state', 'the restore generation is missing; restore it from a backup before publishing');
    if (stored?.v !== 1 || !Number.isSafeInteger(stored.generation) || stored.generation < 0) {
      fail('publisher-unsafe-deploy-state', 'the restore generation is not valid');
    }
    return stored.generation;
  }
  async function advanceGeneration() {
    const next = (await generation()) + 1;
    await writePrivate(generationFile, { v: 1, generation: next, at: now() });
    return next;
  }
  {
    const present = async (name) => (await readPrivate(path.join(directory, name), uid).catch(() => 'unreadable')) !== null;
    if (!(await present(GENERATION_FILE))) {
      const initialized = await present(STATE_FILE) || await present(CREDENTIAL_FILE) || await present(AUTHORIZATIONS_FILE);
      if (initialized) fail('publisher-unsafe-deploy-state', 'the restore generation is missing from existing public website state');
      await writePrivate(generationFile, { v: 1, generation: 0, at: now() });
    }
  }
  const required = async () => {
    const saved = await credential();
    if (saved === null) fail('public-deploy-not-connected', 'no public website is connected');
    return saved;
  };

  async function exclusive(task) {
    if (busy) fail('public-deploy-busy', 'a public deployment is already running for this site');
    busy = true;
    try { return await task(); } finally { busy = false; }
  }

  // beforeRetry(): runs after every backoff, before the next attempt. It
  // re-reads the live version and throws when it changed under us, or returns
  // { done: value } when the change already happened (a lost answer).
  async function withRetries(task, state, beforeRetry = null) {
    for (let attempt = 1; ; attempt += 1) {
      try { return { value: await task(), attempts: attempt }; }
      catch (error) {
        const code = publicDeployCode(error);
        if (RECONNECT.has(code)) { state.connection = 'needs-new-token'; await save(state); }
        if (!RETRYABLE.has(code) || attempt > RETRY_DELAYS_MS.length) { error.attempts = attempt; throw error; }
        const hinted = Number(error?.details?.retryAfterSeconds) * 1000;
        await sleep(Number.isFinite(hinted) && hinted > 0 ? Math.min(hinted, MAX_RETRY_AFTER_MS) : RETRY_DELAYS_MS[attempt - 1]);
        if (beforeRetry !== null) {
          const checked = await beforeRetry();
          if (checked && Object.hasOwn(checked, 'done')) return { value: checked.done, attempts: attempt + 1 };
        }
      }
    }
  }

  // The live version must still be the one this attempt started from.
  const expectLive = (provided, expected, alreadyDone = null) => async () => {
    const live = await provided.current();
    if (live?.split) fail('public-deploy-state-ambiguous', 'the public website serves more than one version');
    if (alreadyDone !== null && live?.versionId === alreadyDone) return { done: { versionId: alreadyDone, deploymentId: live.deploymentId ?? null } };
    if ((live?.versionId ?? null) !== (expected ?? null)) fail('public-deploy-version-mismatch', 'the public website changed during this attempt');
    return null;
  };

  // A pending activation whose answer never came: the provider says which
  // version is live, and the journal says what that means for history.
  // Anything else live (another version, or traffic split between versions)
  // is ambiguous: the journal is kept and the operation refused, never cleared.
  async function settle(state, provided) {
    if (state.pending === null) return state;
    const { value: active } = await withRetries(() => provided.current(), state);
    const pending = state.pending;
    const activeId = active?.versionId ?? null;
    if (active?.split || (activeId !== pending.intended.versionId && activeId !== (pending.before?.versionId ?? null))) {
      fail('public-deploy-state-ambiguous', 'the public website is not in a state this server recorded; check it in Cloudflare');
    }
    if (activeId === pending.intended.versionId) {
      if (pending.kind === 'rollback') {
        state.previous = pending.before;
        state.live = { ...pending.intended, deployedAt: pending.at, confirmedAt: null, restored: true };
        state.restoreWatermark = { withdrawnCommit: pending.before?.commit ?? null, at: pending.at };
      } else {
        state.previous = pending.before ?? state.previous;
        state.live = { ...pending.intended, deployedAt: pending.at, confirmedAt: null };
      }
    }
    state.pending = null;
    await save(state);
    return state;
  }

  const leakPolicy = (saved) => ({ publicBaseUrl: saved.publicBaseUrl, ownerOrigins: policy.ownerOrigins ?? [],
    tailnetSuffixes: policy.tailnetSuffixes ?? [], ...(policy.publicEdit === undefined ? {} : { publicEdit: policy.publicEdit }) });

  // The changed pages are sampled. requiredPaths (snapshot paths, such as the
  // page an approved edit changed) are always checked on top of the sample. A
  // path that is not in this build cannot be checked, so it is not in the
  // returned list either.
  async function confirmLive(publicBaseUrl, frozen, previousFiles, requiredPaths = []) {
    const html = frozen.files.filter((file) => /\.html?$/u.test(file.path));
    const changed = html.filter((file) => previousFiles?.[file.path] !== file.sha256);
    const sampled = (changed.length > 0 ? changed : html.filter((file) => /(^|\/)index\.html?$/u.test(file.path)).slice(0, 1).concat(html.slice(0, 1)))
      .slice(0, MAX_LIVE_PAGES);
    const pages = sampled.concat(frozen.files.filter((file) => requiredPaths.includes(file.path) && !sampled.includes(file)));
    if (pages.length === 0) return [];
    let last = 'public-deploy-live-mismatch';
    for (let attempt = 0; attempt < liveAttempts; attempt += 1) {
      if (attempt > 0) await sleep(liveDelayMs);
      let ok = true;
      for (const page of pages) {
        const url = pageAddress(publicBaseUrl, page.path);
        if (!url.startsWith(publicBaseUrl)) fail('public-deploy-live-mismatch', 'a page address left the public site');
        let response;
        try { response = await http({ method: 'GET', url, headers: { 'cache-control': 'no-cache' } }); }
        catch (error) { last = publicDeployCode(error); ok = false; break; }
        if (response?.status !== 200 || !(response.body instanceof Uint8Array) || Buffer.compare(Buffer.from(response.body), frozen.read(page.path)) !== 0) {
          last = 'public-deploy-live-mismatch';
          ok = false;
          break;
        }
      }
      if (ok) return pages.map((page) => page.path);
    }
    fail(last, 'the public website does not show the new pages yet');
  }

  // Defense in depth: a Worker version can be reachable on its own preview
  // address, and the Worker on workers.dev, besides the custom domain. Preview
  // addresses are turned off (allowed by the Workers Scripts Edit token);
  // workers.dev is left as it is and reported, since turning it off changes
  // how the site is reached. Anything not confirmed is reported, not assumed.
  async function guardExposure(provided) {
    const checkedAt = now();
    const unknown = { previews: 'unknown', workersDev: 'unknown', checkedAt };
    if (typeof provided.exposure !== 'function') return unknown;
    const word = (value) => (value === true ? 'on' : value === false ? 'off' : 'unknown');
    let seen;
    try { seen = await provided.exposure(); } catch { return unknown; }
    let previews = word(seen.previews);
    let workersDev = word(seen.workersDev);
    let workersDevChanged = false;
    // Previews not confirmed off are turned off, but only when workers.dev is
    // known, so its setting is kept exactly as it was.
    if (previews !== 'off' && workersDev !== 'unknown' && typeof provided.disablePreviews === 'function') {
      try {
        const after = await provided.disablePreviews(seen);
        previews = word(after.previews);
        workersDev = word(after.workersDev);
        workersDevChanged = after.workersDevKept !== true;
      } catch { previews = previews === 'off' ? 'off' : previews === 'on' ? 'on' : 'unknown'; }
    }
    return { previews, workersDev, ...(workersDevChanged ? { workersDevChanged: true } : {}), checkedAt };
  }
  const warningsOf = (exposure) => [
    ...(exposure?.previews === 'on' ? ['preview-urls-enabled'] : []),
    ...(exposure?.previews === 'unknown' ? ['preview-urls-unknown'] : []),
    ...(exposure?.workersDev === 'on' ? ['workers-dev-enabled'] : []),
    ...(exposure?.workersDev === 'unknown' ? ['workers-dev-unknown'] : []),
    ...(exposure?.workersDevChanged ? ['workers-dev-changed'] : []),
  ];

  const describeVersion = (version) => (version === null ? null : { commit: version.commit ?? null, versionId: version.versionId,
    artifactDigest: version.artifactDigest ?? null });

  const api = Object.freeze({
    provider: provider.name,
    async status() {
      const saved = await credential().catch(() => null);
      const state = await readState();
      return Object.freeze({
        provider: provider.name,
        label: provider.label,
        connection: saved === null ? 'not-connected' : state.connection === 'needs-new-token' ? 'needs-new-token' : 'connected',
        target: saved?.target ?? null,
        publicBaseUrl: saved?.publicBaseUrl ?? null,
        live: state.live === null ? null : { commit: state.live.commit, versionId: state.live.versionId, artifactDigest: state.live.artifactDigest,
          deployedAt: state.live.deployedAt, confirmedAt: state.live.confirmedAt ?? null, restored: state.live.restored === true },
        previous: describeVersion(state.previous),
        activationUnconfirmed: state.pending !== null,
        warnings: state.exposure ? warningsOf(state.exposure) : [],
        withdrawnCommit: state.restoreWatermark?.withdrawnCommit ?? null,
        generation: await generation(),
        lastAttempt: state.lastAttempt,
      });
    },
    async describeTarget() {
      const saved = await credential();
      return saved === null ? null : client(saved).describeTarget();
    },
    /** Verify with one read-only check, then store. The token is never returned or logged. */
    async saveCredential({ token, target, publicBaseUrl }) {
      return exclusive(async () => {
        const saved = { token: provider.validateToken(token), target: provider.validateTarget(target), publicBaseUrl };
        if (!validPublicBaseUrl(publicBaseUrl) || (expectedBaseUrl !== null && publicBaseUrl !== expectedBaseUrl)) {
          fail('public-deploy-address-mismatch', 'the public address must match this site\'s configured address');
        }
        await client(saved).verify();
        const previous = await credential().catch(() => null);
        await writePrivate(credentialFile, { v: 1, provider: provider.name, ...saved, savedAt: now() });
        const state = await readState();
        const sameTarget = previous !== null && JSON.stringify(previous.target) === JSON.stringify(saved.target)
          && previous.publicBaseUrl === saved.publicBaseUrl;
        const next = sameTarget ? { ...state, connection: 'connected' } : { ...blank(), connection: 'connected' };
        next.exposure = await guardExposure(client(saved));
        await save(next);
        return api.status();
      });
    },
    async disconnect() {
      return exclusive(async () => {
        await unlink(credentialFile).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
        const state = await readState();
        await save({ ...state, connection: 'not-connected' });
        return {};
      });
    },
    async current() {
      return client(await required()).current();
    },
    /** The site's current restore generation (signed into every redeploy). */
    generation,
    /**
     * Record that this publisher itself pushed `commit` for `jobId` (or a
     * page bundle, jobId null) under `policyRevision` while this public
     * website was connected. Only such a record lets the commit go public.
     */
    async authorizePush({ jobId = null, commit, policyRevision }) {
      const saved = await credential().catch(() => null);
      if (saved === null) return null;
      const file = path.join(directory, AUTHORIZATIONS_FILE);
      const stored = (await readPrivate(file, uid)) ?? { v: 1, entries: [] };
      // The restore epoch: a restore later on withdraws every authorization made before it.
      const entry = { jobId, commit, policyRevision, target: { provider: provider.name, target: saved.target, publicBaseUrl: saved.publicBaseUrl },
        generation: await generation(), at: now() };
      const entries = [...(Array.isArray(stored.entries) ? stored.entries : []).filter((e) => !(e.commit === commit && e.jobId === jobId)), entry]
        .slice(-MAX_AUTHORIZATIONS);
      await writePrivate(file, { v: 1, entries });
      return entry;
    },
    /** The publisher-held authorization for this job and commit under the current policy and target, or null. */
    async pushAuthorization({ jobId, commit, policyRevision }) {
      const saved = await credential().catch(() => null);
      if (saved === null) return null;
      const stored = await readPrivate(path.join(directory, AUTHORIZATIONS_FILE), uid);
      const target = JSON.stringify({ provider: provider.name, target: saved.target, publicBaseUrl: saved.publicBaseUrl });
      const current = await generation();
      // An entry without a generation (made before generations existed) never counts.
      return (stored?.entries ?? []).find((entry) => entry.commit === commit && (entry.jobId === null || entry.jobId === jobId)
        && entry.policyRevision === policyRevision && JSON.stringify(entry.target) === target
        && Number.isSafeInteger(entry.generation) && entry.generation === current) ?? null;
    },
    /** Settle a journaled activation (on start, and before every deploy or rollback). */
    async reconcile() {
      return exclusive(async () => {
        const saved = await credential();
        if (saved === null) return api.status();
        await settle(await readState(), client(saved));
        return api.status();
      });
    },
    /**
     * snapshot: [{ path, bytes }] the publisher rendered itself. It is frozen,
     * leak-checked, uploaded and live-checked as one set of bytes.
     * expectedTarget: the target the authorization named. revalidate(): the
     * caller's own checks. Both run under the deployment lock at the start,
     * before upload, before activation and before every retry; a failure
     * stops the deploy and nothing (more) is activated.
     * requiredPaths: snapshot paths the live check must include; compare them
     * with confirmedPages in the result.
     */
    /** Check only: leak-check and digest the snapshot; nothing is uploaded or changed. */
    async inspect({ snapshot }) {
      const saved = await required();
      const frozen = checkPublicSnapshot(snapshot, leakPolicy(saved));
      return Object.freeze({ state: 'checked', ...report(frozen) });
    },
    async deploy({ snapshot, commit, expectedBaseUrl, expectedTarget = null, revalidate = async () => {}, redeploy = false,
      expectArtifactDigest = null, requiredPaths = [] }) {
      return exclusive(async () => {
        const saved = await required();
        if (expectedBaseUrl !== saved.publicBaseUrl) fail('public-deploy-address-mismatch', 'the connected public address is not this site\'s address');
        // Authority is checked again here, under the deployment lock, and
        // before every upload and activation attempt: the exact target the
        // authorization named (a reconnect elsewhere aborts), and the caller's
        // own checks (mirror head, restores).
        const sameTarget = async () => {
          if (expectedTarget === null) return;
          const current = await credential();
          const named = JSON.stringify(expectedTarget);
          if (current === null || JSON.stringify({ provider: provider.name, target: current.target, publicBaseUrl: current.publicBaseUrl }) !== named) {
            fail('public-deploy-not-authorized', 'the public website was reconnected elsewhere since this was approved');
          }
        };
        const recheck = async () => { await sameTarget(); await revalidate(); };
        await recheck();
        let state = await readState();
        const attemptAt = now();
        let attempts = 1;
        let artifactDigest = null;
        try {
          const frozen = checkPublicSnapshot(snapshot, leakPolicy(saved));
          artifactDigest = frozen.artifactDigest;
          // expectArtifactDigest (a signed redeploy): decided before any request
          // to the host, so a mismatch never creates an upload session or a
          // version (a version can be reachable on its own preview address).
          if (expectArtifactDigest !== null && expectArtifactDigest !== artifactDigest) {
            state.lastAttempt = { commit, artifactDigest, state: 'artifact-mismatch', at: attemptAt, attempts, code: null };
            await save(state);
            return Object.freeze({ state: 'artifact-mismatch', commit, expected: expectArtifactDigest, liveVersionId: state.live?.versionId ?? null,
              ...report(frozen) });
          }
          const files = Object.fromEntries(frozen.files.map((file) => [file.path, file.sha256]));
          const provided = client(saved);
          state = await settle(state, provided);
          const { value: active } = await withRetries(() => provided.current(), state);
          if (active?.split) fail('public-deploy-state-ambiguous', 'the public website serves more than one version');
          // Preview addresses off before anything is uploaded (warn when they cannot be).
          state.exposure = await guardExposure(provided);
          await save(state);
          const recorded = (version) => (version === null ? null
            : state.live?.versionId === version.versionId ? state.live
              : state.previous?.versionId === version.versionId ? state.previous : { versionId: version.versionId, commit: version.commit ?? null });
          let versionId;
          let uploaded = 0;
          let reused = false;
          if (provided.matches(active, commit, artifactDigest)) {
            // Already live (a retry after a lost answer): keep the history as it is.
            versionId = active.versionId;
            reused = true;
            await recheck();
            if (state.live?.versionId !== versionId) {
              if (state.live !== null) state.previous = state.live;
              state.live = { commit, versionId, artifactDigest, files, deployedAt: now(), confirmedAt: null };
              await save(state);
            }
          } else {
            await recheck();
            const result = await withRetries(() => provided.upload({ files: frozen.files, readFile: (relativePath) => frozen.read(relativePath),
              commit, artifactDigest }), state, async () => { await recheck(); return expectLive(provided, active?.versionId)(); });
            attempts = result.attempts;
            versionId = result.value.versionId;
            uploaded = result.value.uploaded;
            // Journal first: what was live and what is about to be, before activating.
            state.pending = { kind: 'deploy', at: now(), before: recorded(active),
              intended: { commit, versionId, artifactDigest, files } };
            await save(state);
            await recheck();
            await withRetries(() => provided.activate(versionId, result.value.message), state, async () => {
              const live = await expectLive(provided, active?.versionId, versionId)();
              if (live !== null) return live;
              await recheck();
              return null;
            });
            state.previous = state.pending.before ?? state.previous;
            state.live = { ...state.pending.intended, deployedAt: now(), confirmedAt: null };
            state.pending = null;
            state.connection = 'connected';
            await save(state);
          }
          const previousFiles = state.previous?.files ?? null;
          const confirmed = await confirmLive(saved.publicBaseUrl, frozen, previousFiles, requiredPaths);
          state.live.confirmedAt = now();
          // A newer approved commit, or the administrator's redeploy, ends a restore.
          state.restoreWatermark = null;
          state.lastAttempt = { commit, artifactDigest, state: 'public-live', at: attemptAt, attempts, code: null, ...(redeploy ? { redeploy: true } : {}) };
          await save(state);
          return Object.freeze({ state: 'public-live', commit, versionId, previousVersionId: state.previous?.versionId ?? null, artifactDigest,
            reused, uploaded, confirmedPages: confirmed, attempts });
        } catch (error) {
          const code = publicDeployCode(error);
          // A pending journal entry stays: reconcile() settles it against the provider.
          state.lastAttempt = { commit, artifactDigest, state: 'public-deploy-failed', at: attemptAt, attempts: error?.attempts ?? attempts, code };
          await save(state).catch(() => {});
          throw error instanceof OwnerAlphaError && PUBLIC_DEPLOY_CODES.includes(error.code) ? error
            : new OwnerAlphaError('public-deploy-failed', 'the public website was not updated');
        }
      });
    },
    /**
     * Re-activate exactly one recorded version. The request names the target,
     * the version expected to be live now and the version to restore; any
     * difference (a deploy happened since it was signed) refuses it.
     */
    async rollback({ target, expectedActive, restore }) {
      return exclusive(async () => {
        const saved = await required();
        if (JSON.stringify(provider.validateTarget(target)) !== JSON.stringify(saved.target)) {
          fail('public-deploy-version-mismatch', 'that restore was for another public website');
        }
        let state = await readState();
        const provided = client(saved);
        state = await settle(state, provided);
        if (state.previous === null) fail('public-deploy-no-previous', 'there is no earlier public version to restore');
        const { value: active } = await withRetries(() => provided.current(), state);
        if (active?.split) fail('public-deploy-state-ambiguous', 'the public website serves more than one version');
        if (active?.versionId !== expectedActive || state.live?.versionId !== expectedActive || state.previous.versionId !== restore) {
          fail('public-deploy-version-mismatch', 'the public website changed since this restore was asked for');
        }
        state.pending = { kind: 'rollback', at: now(), before: state.live, intended: state.previous };
        // The restore decision withdraws every push authorization made before
        // it, durably and before anything is activated.
        await advanceGeneration();
        await save(state);
        await withRetries(() => provided.activate(restore, 'cyberbaser rollback'), state, expectLive(provided, expectedActive, restore));
        state.live = { ...state.pending.intended, deployedAt: now(), confirmedAt: null, restored: true };
        state.previous = state.pending.before;
        // After a restore only a newer approved commit, or an explicit
        // administrator redeploy, may go live again.
        state.restoreWatermark = { withdrawnCommit: state.pending.before?.commit ?? null, at: now() };
        state.pending = null;
        state.lastAttempt = { commit: state.live.commit, artifactDigest: state.live.artifactDigest, state: 'public-restored', at: now(),
          attempts: 1, code: null };
        await save(state);
        return api.status();
      });
    },
  });
  return api;
}
