// Public deployment provider: Cloudflare Workers static assets
// (design/public-deployment.mdx). Plain REST calls through an injected HTTP
// client; no wrangler, no CLI configuration read from any directory.
//
// Deploy, for one already-existing assets-only Worker
// (https://developers.cloudflare.com/workers/static-assets/direct-upload/):
//   1. upload(): POST .../workers/scripts/:script/assets-upload-session with
//      the full manifest (path, 32-hex hash, size); upload only the buckets
//      Cloudflare asks for, with the session token; require the completion
//      token (status 201 with a jwt; with no buckets the session token is the
//      completion token); POST .../workers/scripts/:script/versions with it
//      and the assets config, annotated with the commit and artifact digest.
//   2. activate(): POST .../workers/scripts/:script/deployments, that version
//      at 100%. The service journals history before calling it.
// Restoring a kept version is activate() again; nothing is uploaded.
// The token needs exactly Workers Scripts: Edit on the one account. It is
// never created, listed or returned here, and the provider never creates a
// Worker or a route: a missing script is a refusal.
import { createHash } from 'node:crypto';
import { OwnerAlphaError, fail } from '../../../errors.js';

export const NAME = 'cloudflare-workers-assets';
const API = 'https://api.cloudflare.com/client/v4';
const ACCOUNT = /^[0-9a-f]{32}$/u;
const SCRIPT = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/u;
const TOKEN = /^[A-Za-z0-9_-]{20,200}$/u;
const VERSION = /^[0-9a-f-]{8,64}$/u;
export const MAX_API_RESPONSE_BYTES = 1024 * 1024;
const MESSAGE_PREFIX = 'cyberbaser ';
const ASSETS_CONFIG = Object.freeze({ html_handling: 'auto-trailing-slash', not_found_handling: '404-page' });
const COMPATIBILITY_DATE = '2025-01-01';
// Content types Cloudflare stores with each uploaded asset.
const TYPES = Object.freeze({ html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
  json: 'application/json', xml: 'application/xml', txt: 'text/plain', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg',
  wav: 'audio/wav', webmanifest: 'application/manifest+json', map: 'application/json', rss: 'application/rss+xml',
  atom: 'application/atom+xml', csv: 'text/csv', wasm: 'application/wasm' });

const extensionOf = (relativePath) => {
  const name = relativePath.split('/').at(-1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
};

/**
 * The 32-hex content address of one asset: SHA-256 over its base64 text and
 * extension (wrangler uses BLAKE3 over the same input; Cloudflare stores the
 * hash it is given, so the first deploy re-uploads files once).
 */
export function assetHash(bytes, relativePath) {
  return createHash('sha256').update(Buffer.from(bytes).toString('base64')).update(extensionOf(relativePath)).digest('hex').slice(0, 32);
}

/** The version annotation: one line naming the commit and the artifact digest. */
export function versionMessage(commit, artifactDigest) {
  return `${MESSAGE_PREFIX}${commit} ${artifactDigest.slice('sha256:'.length, 'sha256:'.length + 47)}`;
}

export function validateTarget(target) {
  if (target === null || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join(',') !== 'accountId,script'
    || typeof target.accountId !== 'string' || !ACCOUNT.test(target.accountId)
    || typeof target.script !== 'string' || !SCRIPT.test(target.script)) {
    fail('public-deploy-target-invalid', 'a Cloudflare target is an account ID (32 hex digits) and an existing Worker name');
  }
  return Object.freeze({ accountId: target.accountId, script: target.script });
}

export function validateToken(token) {
  if (typeof token !== 'string' || !TOKEN.test(token)) fail('public-deploy-token-invalid', 'that does not look like a Cloudflare API token');
  return token;
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function envelope(response) {
  if (!response || !Number.isSafeInteger(response.status)) fail('public-deploy-response-invalid', 'Cloudflare gave no answer');
  const body = response.body instanceof Uint8Array ? response.body : new Uint8Array(0);
  if (body.length > MAX_API_RESPONSE_BYTES) fail('public-deploy-response-too-large', 'Cloudflare answered with too much data');
  if (response.status === 401 || response.status === 403) fail('public-deploy-unauthorized', 'the Cloudflare token was refused; connect a new token');
  if (response.status === 429) {
    const retryAfter = Number(response.headers?.['retry-after'] ?? NaN);
    fail('public-deploy-rate-limited', 'Cloudflare asked to slow down', Number.isFinite(retryAfter) ? { retryAfterSeconds: retryAfter } : {});
  }
  if (response.status >= 500) fail('public-deploy-unavailable', 'Cloudflare is unavailable', { status: response.status });
  let value;
  try { value = JSON.parse(decoder.decode(body)); } catch { fail('public-deploy-response-invalid', 'Cloudflare answered with something unreadable'); }
  if (response.status === 404) fail('public-deploy-target-missing', 'the Worker does not exist; create it in Cloudflare first');
  if (response.status >= 400 || value?.success !== true) {
    fail('public-deploy-refused', 'Cloudflare refused the request', { status: response.status,
      errors: Array.isArray(value?.errors) ? value.errors.slice(0, 3).map((error) => Number(error?.code) || 0) : [] });
  }
  return value.result;
}

/**
 * create({ token, target, publicBaseUrl, http }). `http(request)` performs one
 * request { method, url, headers, body } and resolves { status, headers, body:
 * Uint8Array }; the transport bounds the body it reads.
 */
export function create({ token, target, publicBaseUrl, http }) {
  validateToken(token);
  const bound = validateTarget(target);
  if (typeof http !== 'function') throw new TypeError('the Cloudflare provider needs an HTTP client');
  const account = `${API}/accounts/${bound.accountId}`;
  const script = `${account}/workers/scripts/${bound.script}`;
  const auth = { authorization: `Bearer ${token}` };
  const call = async (method, url, { body, headers = {}, bearer = null } = {}) => {
    let response;
    try {
      response = await http({ method, url, headers: { ...(bearer === null ? auth : { authorization: `Bearer ${bearer}` }), ...headers }, body });
    } catch (error) {
      // A transport failure is retryable; its text never leaves this module.
      if (error instanceof OwnerAlphaError) throw error;
      fail('public-deploy-unavailable', 'Cloudflare could not be reached');
    }
    return envelope(response);
  };
  const json = (value) => ({ body: JSON.stringify(value), headers: { 'content-type': 'application/json' } });

  async function current() {
    const result = await call('GET', `${script}/deployments`);
    const deployments = Array.isArray(result?.deployments) ? result.deployments : [];
    const latest = deployments[0];
    if (latest === undefined) return null;
    // Traffic split across versions (a gradual rollout made elsewhere) is not
    // one live version: the caller must not guess which one counts.
    const versions = Array.isArray(latest?.versions) ? latest.versions : [];
    const full = versions.length === 1 && versions[0]?.percentage === 100 ? versions[0] : null;
    if (!full || typeof full.version_id !== 'string' || !VERSION.test(full.version_id)) {
      return Object.freeze({ versionId: null, split: true, deploymentId: typeof latest?.id === 'string' ? latest.id : null });
    }
    const version = await call('GET', `${script}/versions/${full.version_id}`);
    const message = version?.annotations?.['workers/message'];
    const match = typeof message === 'string' ? /^cyberbaser ([0-9a-f]{40}) ([0-9a-f]{47})$/u.exec(message) : null;
    return Object.freeze({ versionId: full.version_id, deploymentId: typeof latest.id === 'string' ? latest.id : null,
      commit: match?.[1] ?? null, artifactDigestPrefix: match?.[2] ?? null });
  }

  async function activate(versionId, message) {
    if (typeof versionId !== 'string' || !VERSION.test(versionId)) fail('public-deploy-version-invalid', 'no such version');
    const result = await call('POST', `${script}/deployments`, json({ strategy: 'percentage',
      versions: [{ version_id: versionId, percentage: 100 }], annotations: { 'workers/message': message } }));
    return typeof result?.id === 'string' ? result.id : null;
  }

  return Object.freeze({
    name: NAME,
    describeTarget: () => Object.freeze({ provider: NAME, target: bound, publicBaseUrl }),
    /** One read-only check: the token is active and the bound Worker exists. Never creates anything. */
    async verify() {
      const verified = await call('GET', `${account}/tokens/verify`);
      if (verified?.status !== 'active') fail('public-deploy-unauthorized', 'the Cloudflare token is not active');
      await call('GET', `${script}/settings`);
      return { ok: true };
    },
    current,
    /** True when a version's note names exactly this commit and artifact. */
    matches(version, commit, artifactDigest) {
      return version !== null && version !== undefined && version.commit === commit
        && `${MESSAGE_PREFIX}${version.commit} ${version.artifactDigestPrefix}` === versionMessage(commit, artifactDigest);
    },
    /**
     * Upload the artifact and make a version, without activating it.
     * files: [{ path, size, sha256 }]; readFile(path) -> the snapshot's bytes.
     * Unchanged files are not uploaded again (Cloudflare leaves them out of
     * the buckets). After any upload Cloudflare must return the completion
     * token (status 201 with a jwt); without it nothing is made.
     */
    async upload({ files, readFile, commit, artifactDigest }) {
      const message = versionMessage(commit, artifactDigest);
      const manifest = {};
      const byHash = new Map();
      for (const file of files) {
        const bytes = readFile(file.path);
        const hash = assetHash(bytes, file.path);
        manifest[`/${file.path}`] = { hash, size: bytes.length };
        if (!byHash.has(hash)) byHash.set(hash, file.path);
      }
      const session = await call('POST', `${script}/assets-upload-session`, json({ manifest }));
      if (typeof session?.jwt !== 'string' || session.jwt.length === 0) fail('public-deploy-response-invalid', 'Cloudflare gave no upload session');
      const buckets = Array.isArray(session.buckets) ? session.buckets : [];
      // No buckets: everything is already uploaded and the session token is the completion token.
      let completion = buckets.length === 0 ? session.jwt : null;
      let uploaded = 0;
      for (const bucket of buckets) {
        if (!Array.isArray(bucket) || bucket.some((hash) => !byHash.has(hash))) fail('public-deploy-response-invalid', 'Cloudflare asked for a file it was not offered');
        const form = new FormData();
        for (const hash of bucket) {
          const relativePath = byHash.get(hash);
          form.append(hash, new Blob([readFile(relativePath).toString('base64')], { type: TYPES[extensionOf(relativePath)] ?? 'application/octet-stream' }), hash);
          uploaded += 1;
        }
        const response = await http({ method: 'POST', url: `${account}/workers/assets/upload?base64=true`,
          headers: { authorization: `Bearer ${session.jwt}` }, body: form }).catch((error) => {
          if (error instanceof OwnerAlphaError) throw error;
          fail('public-deploy-unavailable', 'Cloudflare could not be reached');
        });
        const result = envelope(response);
        if (response.status === 201) {
          if (typeof result?.jwt !== 'string' || result.jwt.length === 0) fail('public-deploy-response-invalid', 'Cloudflare finished the upload without a completion token');
          completion = result.jwt;
        }
      }
      if (completion === null) fail('public-deploy-response-invalid', 'Cloudflare did not confirm the upload was complete');
      const metadata = { compatibility_date: COMPATIBILITY_DATE, assets: { jwt: completion, config: ASSETS_CONFIG },
        annotations: { 'workers/message': message } };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
      const version = await call('POST', `${script}/versions`, { body: form });
      const versionId = version?.id;
      if (typeof versionId !== 'string' || !VERSION.test(versionId)) fail('public-deploy-response-invalid', 'Cloudflare made no version');
      return Object.freeze({ versionId, uploaded, message });
    },
    /** Whether the Worker answers on workers.dev and on per-version preview addresses. */
    async exposure() {
      const result = await call('GET', `${script}/subdomain`);
      // Each setting is true or false only when Cloudflare says so explicitly; anything else is unknown (null).
      const flag = (value) => (typeof value === 'boolean' ? value : null);
      return Object.freeze({ workersDev: flag(result?.enabled), previews: flag(result?.previews_enabled) });
    },
    /**
     * Turn preview addresses off, leaving workers.dev as it is (current.workersDev
     * must be known). Returns what Cloudflare answered, each setting true, false
     * or null (not stated), and whether workers.dev came back as asked.
     */
    async disablePreviews(current) {
      if (typeof current?.workersDev !== 'boolean') fail('public-deploy-response-invalid', 'workers.dev setting unknown; not changing it blindly');
      const result = await call('POST', `${script}/subdomain`, json({ enabled: current.workersDev, previews_enabled: false }));
      const flag = (value) => (typeof value === 'boolean' ? value : null);
      return Object.freeze({ workersDev: flag(result?.enabled), previews: flag(result?.previews_enabled),
        workersDevKept: result?.enabled === current.workersDev });
    },
    /** Make one existing version live at 100%. Idempotent. */
    async activate(versionId, message = `${MESSAGE_PREFIX}activate`) {
      return Object.freeze({ versionId, deploymentId: await activate(versionId, message) });
    },
  });
}

export default Object.freeze({ name: NAME, label: 'Cloudflare Workers', validateTarget, validateToken, create });
