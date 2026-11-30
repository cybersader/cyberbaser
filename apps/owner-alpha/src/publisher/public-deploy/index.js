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
//   deploy({ siteDir, commit })            -> what went live
//   current()                              -> the provider's live version
//   rollback()                             -> re-activate the recorded previous version
//   disconnect()
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { OwnerAlphaError, fail } from '../../errors.js';
import { readArtifactFile } from '../../public-artifact.js';
import { checkPublicArtifact } from './leak-check.js';
import cloudflareWorkersAssets from './providers/cloudflare-workers-assets.js';

export const PUBLIC_DEPLOY_PROVIDERS = new Map([[cloudflareWorkersAssets.name, cloudflareWorkersAssets]]);
export const CREDENTIAL_FILE = 'credential.json';
export const STATE_FILE = 'public-state.json';
// Codes the console and the job record may show. Anything else is 'public-deploy-failed'.
export const PUBLIC_DEPLOY_CODES = Object.freeze(['public-deploy-not-connected', 'public-deploy-busy', 'public-deploy-unauthorized', 'public-deploy-rate-limited',
  'public-deploy-unavailable', 'public-deploy-target-missing', 'public-deploy-target-invalid', 'public-deploy-token-invalid',
  'public-deploy-refused', 'public-deploy-response-invalid', 'public-deploy-response-too-large', 'public-deploy-live-mismatch',
  'public-deploy-no-previous', 'public-deploy-address-mismatch', 'public-deploy-provider-unknown', 'public-deploy-failed',
  'leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin', 'leak-owner-marker', 'leak-provenance-file',
  'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address', 'public-artifact-too-many-files',
  'public-artifact-too-large', 'public-artifact-file-too-large', 'public-artifact-not-regular', 'public-artifact-path-refused',
  'public-artifact-missing', 'public-artifact-changed']);
const RETRYABLE = new Set(['public-deploy-rate-limited', 'public-deploy-unavailable']);
const RECONNECT = new Set(['public-deploy-unauthorized']);
// At most three attempts within ten minutes: waits of 30 s and 2 min.
export const RETRY_DELAYS_MS = Object.freeze([30_000, 120_000]);
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_LIVE_PAGES = 8;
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

async function readPrivate(file, uid) {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error?.code === 'ENOENT') return null; fail('publisher-unsafe-deploy-state', 'public deployment state is unreadable'); }
  try {
    const metadata = await handle.stat();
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
 * for the leak check. http, sleep and now are injectable (tests use fakes only).
 */
export async function createPublicDeploy({ directory, providerName, providers = PUBLIC_DEPLOY_PROVIDERS, policy = {}, http = createFetchHttp(),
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
  const readState = async () => (await readPrivate(stateFile, uid)) ?? { v: 1, connection: 'not-connected', live: null, previous: null, lastAttempt: null };
  const client = (saved) => provider.create({ ...saved, http });

  async function exclusive(task) {
    if (busy) fail('public-deploy-busy', 'a public deployment is already running for this site');
    busy = true;
    try { return await task(); } finally { busy = false; }
  }

  async function withRetries(task, state) {
    for (let attempt = 1; ; attempt += 1) {
      try { return { value: await task(), attempts: attempt }; }
      catch (error) {
        const code = publicDeployCode(error);
        if (RECONNECT.has(code)) { state.connection = 'needs-new-token'; await writePrivate(stateFile, state); }
        if (!RETRYABLE.has(code) || attempt > RETRY_DELAYS_MS.length) { error.attempts = attempt; throw error; }
        const hinted = Number(error?.details?.retryAfterSeconds) * 1000;
        await sleep(Number.isFinite(hinted) && hinted > 0 ? Math.min(hinted, MAX_RETRY_AFTER_MS) : RETRY_DELAYS_MS[attempt - 1]);
      }
    }
  }

  async function confirmLive(publicBaseUrl, siteDir, files, previousFiles) {
    const html = files.filter((file) => /\.html?$/u.test(file.path));
    const changed = html.filter((file) => previousFiles?.[file.path] !== file.sha256);
    const pages = (changed.length > 0 ? changed : html.filter((file) => /(^|\/)index\.html?$/u.test(file.path)).slice(0, 1).concat(html.slice(0, 1)))
      .slice(0, MAX_LIVE_PAGES);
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
        const expected = await readArtifactFile(siteDir, page.path);
        if (response?.status !== 200 || !(response.body instanceof Uint8Array) || Buffer.compare(Buffer.from(response.body), expected) !== 0) {
          last = 'public-deploy-live-mismatch';
          ok = false;
          break;
        }
      }
      if (ok) return pages.map((page) => page.path);
    }
    fail(last, 'the public website does not show the new pages yet');
  }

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
        previous: state.previous === null ? null : { commit: state.previous.commit, versionId: state.previous.versionId },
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
        if (!validPublicBaseUrl(publicBaseUrl)) fail('public-deploy-address-mismatch', 'the public address must be one https:// address ending in /');
        await client(saved).verify();
        const previous = await credential().catch(() => null);
        await writePrivate(credentialFile, { v: 1, provider: provider.name, ...saved, savedAt: now() });
        const state = await readState();
        // A different target starts a new history; the same target keeps it.
        const sameTarget = previous !== null && JSON.stringify(previous.target) === JSON.stringify(saved.target)
          && previous.publicBaseUrl === saved.publicBaseUrl;
        await writePrivate(stateFile, sameTarget ? { ...state, connection: 'connected' }
          : { v: 1, connection: 'connected', live: null, previous: null, lastAttempt: null });
        return api.status();
      });
    },
    async disconnect() {
      return exclusive(async () => {
        await unlink(credentialFile).catch((error) => { if (error?.code !== 'ENOENT') throw error; });
        const state = await readState();
        await writePrivate(stateFile, { ...state, connection: 'not-connected' });
        return {};
      });
    },
    async current() {
      const saved = await credential();
      if (saved === null) fail('public-deploy-not-connected', 'no public website is connected');
      return client(saved).current();
    },
    /**
     * Leak-check the exact bytes, deploy, then check the changed pages are
     * live. siteDir: the public build; commit: the approved, pushed commit;
     * expectedBaseUrl: the site's public address from its own config.
     */
    async deploy({ siteDir, commit, expectedBaseUrl, expectedArtifactDigest = null }) {
      return exclusive(async () => {
        const saved = await credential();
        if (saved === null) fail('public-deploy-not-connected', 'no public website is connected');
        if (expectedBaseUrl !== saved.publicBaseUrl) fail('public-deploy-address-mismatch', 'the connected public address is not this site\'s address');
        const state = await readState();
        const attemptAt = now();
        const record = async (lastAttempt) => { state.lastAttempt = lastAttempt; await writePrivate(stateFile, state); };
        try {
          const { files, artifactDigest } = await checkPublicArtifact(siteDir, { publicBaseUrl: saved.publicBaseUrl,
            ownerOrigins: policy.ownerOrigins ?? [], tailnetSuffixes: policy.tailnetSuffixes ?? [] });
          // The bytes read now must be the bytes the node described.
          if (expectedArtifactDigest !== null && expectedArtifactDigest !== artifactDigest) {
            fail('public-artifact-changed', 'the public build changed after it was described');
          }
          const provided = client(saved);
          const { value: deployed, attempts } = await withRetries(() => provided.deploy({ files, commit, artifactDigest,
            readFile: (relativePath) => readArtifactFile(siteDir, relativePath) }), state);
          const deployedAt = now();
          const previousFiles = state.live?.files ?? null;
          const confirmed = await confirmLive(saved.publicBaseUrl, siteDir, files, previousFiles);
          const live = { commit, versionId: deployed.versionId, deploymentId: deployed.deploymentId, artifactDigest, deployedAt,
            confirmedAt: now(), files: Object.fromEntries(files.map((file) => [file.path, file.sha256])) };
          const previousVersionId = deployed.previousVersionId ?? state.live?.versionId ?? null;
          if (!deployed.reused && previousVersionId !== null && previousVersionId !== deployed.versionId) {
            state.previous = { commit: state.live?.versionId === previousVersionId ? state.live.commit : null, versionId: previousVersionId,
              artifactDigest: state.live?.versionId === previousVersionId ? state.live.artifactDigest : null,
              files: state.live?.versionId === previousVersionId ? state.live.files : null };
          }
          state.live = live;
          state.connection = 'connected';
          await record({ commit, artifactDigest, state: 'public-live', at: attemptAt, attempts, code: null });
          return Object.freeze({ state: 'public-live', commit, versionId: live.versionId, deploymentId: live.deploymentId,
            previousVersionId: state.previous?.versionId ?? null, artifactDigest, reused: deployed.reused === true,
            uploaded: deployed.uploaded ?? null, confirmedPages: confirmed, attempts });
        } catch (error) {
          const code = publicDeployCode(error);
          await record({ commit, artifactDigest: null, state: 'public-deploy-failed', at: attemptAt, attempts: error?.attempts ?? 1, code })
            .catch(() => {});
          throw error instanceof OwnerAlphaError && PUBLIC_DEPLOY_CODES.includes(error.code) ? error
            : new OwnerAlphaError('public-deploy-failed', 'the public website was not updated');
        }
      });
    },
    /** Re-activate the recorded previous version without re-uploading anything. */
    async rollback() {
      return exclusive(async () => {
        const saved = await credential();
        if (saved === null) fail('public-deploy-not-connected', 'no public website is connected');
        const state = await readState();
        if (state.previous === null) fail('public-deploy-no-previous', 'there is no earlier public version to restore');
        const { value: restored } = await withRetries(() => client(saved).rollback(state.previous.versionId), state);
        const live = state.live;
        state.live = { ...state.previous, deploymentId: restored.deploymentId, deployedAt: now(), confirmedAt: null, restored: true };
        state.previous = live;
        state.lastAttempt = { commit: state.live.commit, artifactDigest: state.live.artifactDigest, state: 'public-restored', at: now(),
          attempts: 1, code: null };
        await writePrivate(stateFile, state);
        return api.status();
      });
    },
  });
  return api;
}
