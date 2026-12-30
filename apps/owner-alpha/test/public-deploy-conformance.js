// The conformance suite every public deployment provider must pass
// (design/public-deployment.mdx). A provider contributes one module and a
// fake of its host, then calls publicDeployConformance(); nothing here knows
// which host it is.
//
// harness() returns { provider, fake } where fake has:
//   http, token, target, publicBaseUrl,
//   badTarget (a shape the provider refuses), missingTarget (valid but absent),
//   fail(status, count, headers), oversize(), networkDown(count),
//   dropAnswer(method, pathPattern, count), activationPattern (the request that makes a version live),
//   splitTraffic() (traffic split across two versions), activateOther(versionId) (a change made elsewhere),
//   failMatching(method, pathPattern, status), uploadPattern (the request that starts an upload),
//   versionCount(), uploadedCount(), activeVersion(), calls
import { afterEach, describe, expect, test } from 'bun:test';
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OwnerAlphaError } from '../src/errors.js';
import { CREDENTIAL_FILE, STATE_FILE, createPublicDeploy } from '../src/publisher/public-deploy/index.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const COMMIT_C = 'c'.repeat(40);

export async function expectCode(action, code) {
  try { await action(); }
  catch (error) {
    expect(error).toBeInstanceOf(OwnerAlphaError);
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`expected ${code}`);
}

export const CLEAN_SITE = Object.freeze({
  'index.html': '<!doctype html><html><head><link rel="canonical" href="https://cyberchief.example/"></head><body>Home</body></html>',
  'posts/first.html': '<!doctype html><html><body>First post</body></html>',
  'static/site.css': 'body{color:#222}',
  '404.html': '<!doctype html><html><body>Not found</body></html>',
});

/** An in-memory snapshot, as the publisher's own render produces. */
export function snapshotOf(files) {
  return Object.entries(files).map(([relativePath, contents]) => ({ path: relativePath, bytes: Buffer.from(contents) }));
}

export function publicDeployConformance(name, harness) {
  describe(`public deployment provider conformance: ${name}`, () => {
    const cleanup = [];
    afterEach(async () => { await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

    async function setup() {
      const root = await mkdtemp(path.join(os.tmpdir(), 'public-deploy-conformance-'));
      cleanup.push(root);
      const { provider, fake } = harness();
      const slept = [];
      const hooks = { sleep: null };
      const providers = new Map([[provider.name, provider]]);
      const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: provider.name, providers,
        http: fake.http, sleep: async (ms) => { slept.push(ms); if (hooks.sleep) { const run = hooks.sleep; hooks.sleep = null; await run(); } },
        now: () => 1_800_000_000_000, liveDelayMs: 0, liveAttempts: 2,
        policy: { ownerOrigins: ['http://127.0.0.1:4317'] } });
      const site = { ...CLEAN_SITE };
      const connect = () => service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
      const deploy = (commit = COMMIT_A, extra = {}) => service.deploy({ snapshot: snapshotOf(site), commit, expectedBaseUrl: fake.publicBaseUrl, ...extra });
      const state = async () => JSON.parse(await readFile(path.join(root, 'deploy', STATE_FILE), 'utf8'));
      return { root, site, service, fake, slept, hooks, connect, deploy, state };
    }

    test('status is plain before and after connecting, and never carries the credential', async () => {
      const s = await setup();
      expect((await s.service.status()).connection).toBe('not-connected');
      await s.connect();
      const status = await s.service.status();
      expect(status.connection).toBe('connected');
      expect(status.target).toEqual(s.fake.target);
      expect(JSON.stringify(status)).not.toContain(s.fake.token);
      expect(JSON.stringify(await s.service.describeTarget())).not.toContain(s.fake.token);
      const directory = path.join(s.root, 'deploy');
      expect((await lstat(directory)).mode & 0o077).toBe(0);
      expect((await lstat(path.join(directory, CREDENTIAL_FILE))).mode & 0o777).toBe(0o600);
    });

    test('refuses a target of the wrong shape, an absent target and a refused token, creating nothing', async () => {
      const s = await setup();
      await expectCode(() => s.service.saveCredential({ token: s.fake.token, target: s.fake.badTarget, publicBaseUrl: s.fake.publicBaseUrl }),
        'public-deploy-target-invalid');
      const versions = s.fake.versionCount();
      await expectCode(() => s.service.saveCredential({ token: s.fake.token, target: s.fake.missingTarget, publicBaseUrl: s.fake.publicBaseUrl }),
        'public-deploy-target-missing');
      await expectCode(() => s.service.saveCredential({ token: 'X'.repeat(40), target: s.fake.target, publicBaseUrl: s.fake.publicBaseUrl }),
        'public-deploy-unauthorized');
      await expectCode(() => s.service.saveCredential({ token: s.fake.token, target: s.fake.target, publicBaseUrl: 'http://cyberchief.example/' }),
        'public-deploy-address-mismatch');
      expect(s.fake.versionCount()).toBe(versions);
      expect((await s.service.status()).connection).toBe('not-connected');
      await expectCode(() => s.deploy(), 'public-deploy-not-connected');
    });

    test('deploys, checks the pages are live, and re-deploying the same build changes nothing', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      expect(first).toMatchObject({ state: 'public-live', reused: false });
      expect(first.confirmedPages.length).toBeGreaterThan(0);
      expect(s.fake.activeVersion()).toBe(first.versionId);
      const versions = s.fake.versionCount();
      const uploaded = s.fake.uploadedCount();
      const again = await s.deploy();
      expect(again).toMatchObject({ reused: true, versionId: first.versionId });
      expect(s.fake.versionCount()).toBe(versions);
      expect(s.fake.uploadedCount()).toBe(uploaded);
      expect((await s.service.status()).live).toMatchObject({ commit: COMMIT_A, versionId: first.versionId });
    });

    test('a changed build uploads only what changed and records the previous version; restore needs the exact versions', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      const uploaded = s.fake.uploadedCount();
      s.site['posts/first.html'] = '<!doctype html><html><body>First post, edited</body></html>';
      const second = await s.deploy(COMMIT_B);
      expect(second.previousVersionId).toBe(first.versionId);
      expect(s.fake.uploadedCount()).toBe(uploaded + 1);
      expect(second.confirmedPages).toEqual(['posts/first.html']);
      // A restore signed against other versions, or another target, is refused.
      await expectCode(() => s.service.rollback({ target: s.fake.target, expectedActive: first.versionId, restore: second.versionId }),
        'public-deploy-version-mismatch');
      await expectCode(() => s.service.rollback({ target: s.fake.missingTarget, expectedActive: second.versionId, restore: first.versionId }),
        'public-deploy-version-mismatch');
      const restored = await s.service.rollback({ target: s.fake.target, expectedActive: second.versionId, restore: first.versionId });
      expect(s.fake.activeVersion()).toBe(first.versionId);
      expect(restored.live).toMatchObject({ commit: COMMIT_A, versionId: first.versionId, restored: true });
      expect(restored.previous).toMatchObject({ commit: COMMIT_B, versionId: second.versionId });
    });

    test('a restore delivered late, after another deploy, is refused', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      const second = await s.deploy(COMMIT_B);
      // The administrator signed "restore first while second is live" here; the request is delayed.
      const signed = { target: s.fake.target, expectedActive: second.versionId, restore: first.versionId };
      s.site['posts/first.html'] = '<html><body>third</body></html>';
      const third = await s.deploy(COMMIT_C);
      await expectCode(() => s.service.rollback(signed), 'public-deploy-version-mismatch');
      expect(s.fake.activeVersion()).toBe(third.versionId);
    });

    test('a lost activation answer is journaled and settled against the host, keeping rollback history', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      // The activation takes effect but its answer is lost, and the host is
      // unreachable when the retry re-reads it (as if the publisher stopped).
      s.fake.dropAnswer('POST', s.fake.activationPattern, 1);
      s.hooks.sleep = async () => { s.fake.networkDown(3); };
      await expectCode(() => s.deploy(COMMIT_B), 'public-deploy-unavailable');
      // The host did activate it; the journal still knows what was live before.
      const journal = (await s.state()).pending;
      expect(journal).toMatchObject({ kind: 'deploy', before: { versionId: first.versionId } });
      expect(s.fake.activeVersion()).toBe(journal.intended.versionId);
      expect((await s.service.status()).activationUnconfirmed).toBe(true);
      const settled = await s.service.reconcile();
      expect(settled.live).toMatchObject({ commit: COMMIT_B, versionId: journal.intended.versionId });
      expect(settled.previous).toMatchObject({ versionId: first.versionId, commit: COMMIT_A });
      expect(settled.activationUnconfirmed).toBe(false);
      // A retry of the same build now reuses the live version and keeps the history.
      const retried = await s.deploy(COMMIT_B);
      expect(retried).toMatchObject({ reused: true, previousVersionId: first.versionId });
    });

    test('split traffic or an unrecorded live version keeps the journal and refuses, instead of clearing it', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      await s.deploy(COMMIT_B);
      s.site['posts/first.html'] = '<html><body>third</body></html>';
      s.fake.dropAnswer('POST', s.fake.activationPattern, 1);
      s.hooks.sleep = async () => { s.fake.networkDown(3); };
      await expectCode(() => s.deploy(COMMIT_C), 'public-deploy-unavailable');
      const journal = (await s.state()).pending;
      expect(journal).not.toBeNull();
      s.fake.splitTraffic();
      await expectCode(() => s.service.reconcile(), 'public-deploy-state-ambiguous');
      expect((await s.state()).pending).toEqual(journal);
      await expectCode(() => s.deploy(COMMIT_C), 'public-deploy-state-ambiguous');
      // The first version (neither the one before nor the intended one) is live: still ambiguous.
      s.fake.activateOther(first.versionId);
      await expectCode(() => s.service.reconcile(), 'public-deploy-state-ambiguous');
      expect((await s.state()).pending).toEqual(journal);
    });

    test('a retry first re-reads the live version and stops when it changed during the backoff', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      const second = await s.deploy(COMMIT_B);
      s.site['posts/first.html'] = '<html><body>third</body></html>';
      // The upload fails once; while waiting to retry, someone makes the first version live again.
      s.fake.failMatching('POST', s.fake.uploadPattern, 503);
      s.hooks.sleep = async () => { s.fake.activateOther(first.versionId); };
      await expectCode(() => s.deploy(COMMIT_C), 'public-deploy-version-mismatch');
      expect(s.fake.activeVersion()).toBe(first.versionId);
      expect(second.versionId).not.toBe(first.versionId);
    });

    test('a lost activation answer found live on the retry completes the deploy with its history', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      s.fake.dropAnswer('POST', s.fake.activationPattern, 1);
      const second = await s.deploy(COMMIT_B);
      expect(second).toMatchObject({ state: 'public-live', previousVersionId: first.versionId });
      expect(s.fake.activeVersion()).toBe(second.versionId);
    });

    test('a failed live check still records the previous version, so it can be restored', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      // Every public page read fails after activation.
      const originalHttp = s.fake.http;
      let activated = false;
      const { provider } = harness();
      const service = await createPublicDeploy({ directory: path.join(s.root, 'deploy'), providerName: provider.name,
        providers: new Map([[provider.name, provider]]), sleep: async () => {}, liveDelayMs: 0, liveAttempts: 2,
        now: () => 1_800_000_000_000, http: async (request) => {
          if (request.url.startsWith(s.fake.publicBaseUrl) && activated) return { status: 503, headers: {}, body: new Uint8Array(0) };
          const response = await originalHttp(request);
          if (request.method === 'POST' && s.fake.activationPattern.test(new URL(request.url).pathname)) activated = true;
          return response;
        } });
      await expectCode(() => service.deploy({ snapshot: snapshotOf(s.site), commit: COMMIT_B, expectedBaseUrl: s.fake.publicBaseUrl }),
        'public-deploy-live-mismatch');
      const status = await service.status();
      expect(status.live).toMatchObject({ commit: COMMIT_B, confirmedAt: null });
      expect(status.previous).toMatchObject({ versionId: first.versionId, commit: COMMIT_A });
    });

    test('rate limits and outages are retried at most three times; a refused token is never retried', async () => {
      const s = await setup();
      await s.connect();
      s.fake.fail(429, 1, { 'retry-after': '7' });
      expect((await s.deploy()).state).toBe('public-live');
      expect(s.slept).toContain(7000);
      s.site['static/site.css'] = 'body{color:#333}';
      s.fake.networkDown(1);
      s.fake.fail(503, 2);
      const error = await expectCode(() => s.deploy(COMMIT_B), 'public-deploy-unavailable');
      expect(error.attempts).toBe(3);
      expect((await s.service.status()).lastAttempt).toMatchObject({ state: 'public-deploy-failed', code: 'public-deploy-unavailable', attempts: 3 });
      const sleeps = s.slept.length;
      s.fake.fail(401, 1);
      await expectCode(() => s.deploy(COMMIT_B), 'public-deploy-unauthorized');
      expect(s.slept.length).toBe(sleeps);
      expect((await s.service.status()).connection).toBe('needs-new-token');
    });

    test('an oversized answer is refused, not read', async () => {
      const s = await setup();
      await s.connect();
      s.fake.oversize();
      await expectCode(() => s.deploy(), 'public-deploy-response-too-large');
    });

    test('a build that leaks a private address is refused before anything is sent', async () => {
      const s = await setup();
      await s.connect();
      s.site['posts/first.html'] = '<html><body><a href="http://192.168.1.20:4317/">x</a></body></html>';
      const calls = s.fake.calls.length;
      await expectCode(() => s.deploy(), 'leak-private-address');
      expect(s.fake.calls.length).toBe(calls);
    });

    test('a newer commit found just before activation stops the deploy without activating', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      s.site['posts/first.html'] = '<html><body>second</body></html>';
      // The caller's checks pass at the start and before the upload, and fail just before activation.
      let calls = 0;
      await expectCode(() => s.deploy(COMMIT_B, { revalidate: async () => {
        calls += 1;
        if (calls >= 3) throw new OwnerAlphaError('public-deploy-superseded', 'newer');
      } }), 'public-deploy-superseded');
      expect(calls).toBe(3);
      expect(s.fake.activeVersion()).toBe(first.versionId);
      // The journal entry is settled as "not activated".
      expect((await s.service.reconcile()).live.versionId).toBe(first.versionId);
    });

    test('a deploy to another public address than the connected one is refused', async () => {
      const s = await setup();
      await s.connect();
      await expectCode(() => s.service.deploy({ snapshot: snapshotOf(s.site), commit: COMMIT_A, expectedBaseUrl: 'https://elsewhere.example/' }),
        'public-deploy-address-mismatch');
    });

    test('disconnect removes the credential; nothing deploys afterwards', async () => {
      const s = await setup();
      await s.connect();
      await s.service.disconnect();
      expect((await s.service.status()).connection).toBe('not-connected');
      expect((await readdir(path.join(s.root, 'deploy'))).includes(CREDENTIAL_FILE)).toBe(false);
      await expectCode(() => s.deploy(), 'public-deploy-not-connected');
      await expectCode(() => s.service.rollback({ target: s.fake.target, expectedActive: 'a'.repeat(32), restore: 'b'.repeat(32) }),
        'public-deploy-not-connected');
    });
  });
}
