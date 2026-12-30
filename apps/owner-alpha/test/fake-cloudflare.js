// An in-memory Cloudflare for the Workers static-assets provider: the REST
// endpoints the provider calls (token verify, script settings, upload
// session, bucket upload, versions, deployments) and the public website
// itself (GET on the public address serves the active version's files).
// No network. Faults can be queued: an HTTP status or an oversized body.
import { createHash } from 'node:crypto';

const API = 'https://api.cloudflare.com/client/v4';
const encoder = new TextEncoder();
const json = (status, value, headers = {}) => ({ status, headers, body: encoder.encode(JSON.stringify(value)) });
const ok = (result) => json(200, { success: true, errors: [], messages: [], result });
const problem = (status, code = 10000) => json(status, { success: false, errors: [{ code, message: 'refused' }], result: null });

export function createFakeCloudflare({ accountId = 'a'.repeat(32), scripts = ['cyberchief'], token = 'T'.repeat(40),
  publicBaseUrl = 'https://cyberchief.example/', bucketSize = 2 } = {}) {
  const assets = new Map();
  const sessions = new Map();
  const completions = new Map();
  const versions = new Map();
  const deployments = new Map(scripts.map((name) => [name, []]));
  // A new Worker answers on workers.dev and on preview addresses (Cloudflare's defaults).
  const subdomains = new Map(scripts.map((name) => [name, { enabled: true, previews_enabled: true }]));
  const faults = [];
  const calls = [];
  const hooks = { dropAfter: null, omitCompletion: false, pauseUpload: null, next: null };
  let serial = 0;
  const id = (prefix) => `${prefix}${String(++serial).padStart(8, '0')}`;
  const versionId = () => createHash('sha256').update(`version-${++serial}`).digest('hex').slice(0, 32);
  const active = (script) => deployments.get(script)?.[0]?.versions[0]?.version_id ?? null;

  async function api(request, url) {
    const pathname = url.pathname.replace('/client/v4', '');
    const auth = request.headers?.authorization ?? '';
    const account = new RegExp(`^/accounts/${accountId}(/.*)$`, 'u').exec(pathname);
    if (!account) return problem(404, 7003);
    const rest = account[1];
    if (rest === '/workers/assets/upload' && request.method === 'POST') {
      const session = sessions.get(auth.replace(/^Bearer /u, ''));
      if (!session || url.searchParams.get('base64') !== 'true') return problem(401, 10001);
      for (const [hash, value] of request.body.entries()) {
        if (!session.pending.has(hash)) return problem(400, 10002);
        assets.set(hash, Buffer.from(await value.text(), 'base64'));
        session.pending.delete(hash);
      }
      if (session.pending.size > 0) return json(202, { success: true, errors: [], result: {} });
      const completion = id('completion-');
      completions.set(completion, session.manifest);
      if (hooks.omitCompletion) { hooks.omitCompletion = false; return json(201, { success: true, errors: [], result: {} }); }
      return json(201, { success: true, errors: [], result: { jwt: completion } });
    }
    if (auth !== `Bearer ${token}`) return problem(401, 10000);
    if (rest === '/tokens/verify' && request.method === 'GET') return ok({ id: 'tok', status: 'active' });
    const scriptMatch = /^\/workers\/scripts\/([^/]+)(\/.*)?$/u.exec(rest);
    if (!scriptMatch) return problem(404, 7003);
    const [, script, sub = ''] = scriptMatch;
    if (!deployments.has(script)) return problem(404, 10007);
    if (sub === '/settings' && request.method === 'GET') return ok({ bindings: [] });
    if (sub === '/subdomain' && request.method === 'GET') return ok({ ...subdomains.get(script) });
    if (sub === '/subdomain' && request.method === 'POST') {
      const body = JSON.parse(request.body);
      if (hooks.subdomainAnswer) { const answer = hooks.subdomainAnswer; hooks.subdomainAnswer = null; return ok(answer); }
      if (typeof body.enabled !== 'boolean') return problem(400, 10023);
      subdomains.set(script, { enabled: body.enabled, previews_enabled: body.previews_enabled ?? subdomains.get(script).previews_enabled });
      return ok({ ...subdomains.get(script) });
    }
    if (sub === '/assets-upload-session' && request.method === 'POST') {
      const { manifest } = JSON.parse(request.body);
      const missing = [...new Set(Object.values(manifest).map((entry) => entry.hash))].filter((hash) => !assets.has(hash));
      const buckets = [];
      for (let i = 0; i < missing.length; i += bucketSize) buckets.push(missing.slice(i, i + bucketSize));
      if (buckets.length === 0) {
        const completion = id('completion-');
        completions.set(completion, manifest);
        return ok({ jwt: completion, buckets: [] });
      }
      const jwt = id('session-');
      sessions.set(jwt, { manifest, pending: new Set(missing) });
      return ok({ jwt, buckets });
    }
    if (sub === '/versions' && request.method === 'POST') {
      const metadata = JSON.parse(await request.body.get('metadata').text());
      const manifest = completions.get(metadata.assets?.jwt);
      if (!manifest) return problem(400, 10021);
      completions.delete(metadata.assets.jwt);
      const vid = versionId();
      versions.set(vid, { script, manifest, annotations: metadata.annotations ?? {}, config: metadata.assets.config });
      return ok({ id: vid, number: versions.size });
    }
    const versionMatch = /^\/versions\/([0-9a-f-]+)$/u.exec(sub);
    if (versionMatch && request.method === 'GET') {
      const version = versions.get(versionMatch[1]);
      return version && version.script === script ? ok({ id: versionMatch[1], annotations: version.annotations }) : problem(404, 10007);
    }
    if (sub === '/deployments' && request.method === 'POST') {
      const body = JSON.parse(request.body);
      const vid = body.versions?.[0]?.version_id;
      if (!versions.has(vid) || versions.get(vid).script !== script || body.versions[0].percentage !== 100) return problem(400, 10022);
      const deployment = { id: id('deployment-'), versions: [{ version_id: vid, percentage: 100 }], annotations: body.annotations };
      deployments.get(script).unshift(deployment);
      return ok({ id: deployment.id });
    }
    if (sub === '/deployments' && request.method === 'GET') return ok({ deployments: deployments.get(script) });
    return problem(404, 7003);
  }

  // The public website: the first script's active version, auto trailing slash.
  function site(url) {
    const vid = active(scripts[0]);
    if (vid === null) return { status: 404, headers: {}, body: new Uint8Array(0) };
    const { manifest } = versions.get(vid);
    const route = decodeURIComponent(url.pathname);
    const candidates = route.endsWith('/') ? [`${route}index.html`] : [route, `${route}.html`, `${route}/index.html`];
    for (const candidate of candidates) {
      const entry = manifest[candidate];
      if (entry) return { status: 200, headers: { 'content-type': 'text/html' }, body: new Uint8Array(assets.get(entry.hash)) };
    }
    return { status: 404, headers: {}, body: new Uint8Array(0) };
  }

  async function http(request) {
    calls.push({ method: request.method, url: request.url });
    if (hooks.next) { const next = hooks.next; hooks.next = null; await next(request); }
    if (hooks.failMatching && request.method === hooks.failMatching.method && hooks.failMatching.pattern.test(new URL(request.url).pathname)) {
      const { status } = hooks.failMatching;
      hooks.failMatching = null;
      return json(status, { success: false, errors: [{ code: 1 }] });
    }
    const fault = faults.shift();
    if (fault?.status !== undefined) return json(fault.status, { success: false, errors: [{ code: 1 }] }, fault.headers ?? {});
    if (fault?.oversize) return { status: 200, headers: {}, body: new Uint8Array(2 * 1024 * 1024) };
    if (fault?.network) throw Object.assign(new Error('network'), { code: 'ECONNRESET' });
    const url = new URL(request.url);
    if (hooks.pauseUpload && request.method === 'POST' && url.pathname.endsWith('/workers/assets/upload')) {
      const pause = hooks.pauseUpload;
      hooks.pauseUpload = null;
      pause.arrived();
      await pause.released;
    }
    if (request.url.startsWith(API)) {
      const drop = hooks.dropAfter;
      if (drop && request.method === drop.method && drop.pattern.test(url.pathname)) {
        hooks.dropAfter = drop.count > 1 ? { ...drop, count: drop.count - 1 } : null;
        await api(request, url);
        throw new Error('connection reset after the change was applied');
      }
      return api(request, url);
    }
    if (request.url.startsWith(publicBaseUrl)) return site(url);
    throw new Error(`unexpected request ${request.url}`);
  }

  return {
    http,
    calls,
    token,
    accountId,
    publicBaseUrl,
    target: { accountId, script: scripts[0] },
    fail(status, count = 1, headers = {}) { for (let i = 0; i < count; i += 1) faults.push({ status, headers }); },
    oversize() { faults.push({ oversize: true }); },
    networkDown(count = 1) { for (let i = 0; i < count; i += 1) faults.push({ network: true }); },
    /** The next `count` matching requests take effect, but the answer is lost. */
    dropAnswer(method, pattern, count = 1) { hooks.dropAfter = { method, pattern, count }; },
    /** The Worker's workers.dev and preview settings, as Cloudflare holds them. */
    subdomain: (script = scripts[0]) => ({ ...subdomains.get(script) }),
    setSubdomain: (settings, script = scripts[0]) => { subdomains.set(script, { ...subdomains.get(script), ...settings }); },
    /** The next subdomain POST answers with exactly this body (its change is not applied). */
    answerSubdomainPost: (body) => { hooks.subdomainAnswer = body; },
    /** The upload completes with status 201 but no completion token. */
    omitCompletion() { hooks.omitCompletion = true; },
    /** Someone splits traffic in the dashboard: half the old live version, half another. */
    splitTraffic() {
      const live = active(scripts[0]);
      const other = [...versions.keys()].find((vid) => vid !== live) ?? live;
      deployments.get(scripts[0]).unshift({ id: id('deployment-'), versions: [{ version_id: live, percentage: 50 }, { version_id: other, percentage: 50 }] });
    },
    /** Someone makes another existing version live outside Cyberbaser. */
    activateOther(versionId) {
      deployments.get(scripts[0]).unshift({ id: id('deployment-'), versions: [{ version_id: versionId, percentage: 100 }] });
    },
    /** The next request matching method and path answers with this status. */
    failMatching(method, pattern, status) { hooks.failMatching = { method, pattern, status }; },
    /** Run once on the next request, before it is answered (for example a change made during a backoff). */
    onNextRequest(callback) { hooks.next = callback; },
    /** Hold the next bucket upload until released. */
    pauseUpload() {
      let arrived;
      let release;
      const reached = new Promise((resolve) => { arrived = resolve; });
      const released = new Promise((resolve) => { release = resolve; });
      hooks.pauseUpload = { arrived, released };
      return { reached, release };
    },
    // Counts the conformance suite reads.
    versionCount: () => versions.size,
    uploadedCount: () => assets.size,
    activeVersion: () => active(scripts[0]),
    deploymentCount: () => deployments.get(scripts[0]).length,
    /** A Cloudflare-side change outside Cyberbaser: a different version goes live. */
    serve(path) { return site(new URL(path, publicBaseUrl)); },
  };
}
