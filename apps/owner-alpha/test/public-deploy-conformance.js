// The conformance suite every public deployment provider must pass
// (design/public-deployment.mdx). A provider contributes one module and a
// fake of its host, then calls publicDeployConformance(); nothing here knows
// which host it is.
//
// harness() returns { provider, fake } where fake has:
//   http, token, target, publicBaseUrl,
//   badTarget (a shape the provider refuses), missingTarget (valid but absent),
//   fail(status, count, headers), oversize(), networkDown(count),
//   versionCount(), uploadedCount(), activeVersion()
import { afterEach, describe, expect, test } from 'bun:test';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OwnerAlphaError } from '../src/errors.js';
import { CREDENTIAL_FILE, STATE_FILE, createPublicDeploy } from '../src/publisher/public-deploy/index.js';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

export async function expectCode(action, code) {
  try { await action(); }
  catch (error) {
    expect(error).toBeInstanceOf(OwnerAlphaError);
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error(`expected ${code}`);
}

export async function writeSite(root, files) {
  await rm(root, { recursive: true, force: true });
  for (const [relativePath, contents] of Object.entries(files)) {
    const file = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return root;
}

export const CLEAN_SITE = Object.freeze({
  'index.html': '<!doctype html><html><head><link rel="canonical" href="https://cyberchief.example/"></head><body>Home</body></html>',
  'posts/first.html': '<!doctype html><html><body>First post</body></html>',
  'static/site.css': 'body{color:#222}',
  '404.html': '<!doctype html><html><body>Not found</body></html>',
});

export function publicDeployConformance(name, harness) {
  describe(`public deployment provider conformance: ${name}`, () => {
    const cleanup = [];
    afterEach(async () => { await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

    async function setup() {
      const root = await mkdtemp(path.join(os.tmpdir(), 'public-deploy-conformance-'));
      cleanup.push(root);
      const { provider, fake } = harness();
      const slept = [];
      const providers = new Map([[provider.name, provider]]);
      const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: provider.name, providers,
        http: fake.http, sleep: async (ms) => { slept.push(ms); }, now: () => 1_800_000_000_000, liveDelayMs: 0, liveAttempts: 2,
        policy: { ownerOrigins: ['http://127.0.0.1:4317'] } });
      const site = await writeSite(path.join(root, 'site'), CLEAN_SITE);
      const connect = () => service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
      const deploy = (commit = COMMIT_A) => service.deploy({ siteDir: site, commit, expectedBaseUrl: fake.publicBaseUrl });
      return { root, site, service, fake, slept, connect, deploy };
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
      // At rest: one private file of this uid, in a private directory.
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
      expect(first.state).toBe('public-live');
      expect(first.reused).toBe(false);
      expect(first.confirmedPages.length).toBeGreaterThan(0);
      expect(s.fake.activeVersion()).toBe(first.versionId);
      const versions = s.fake.versionCount();
      const uploaded = s.fake.uploadedCount();
      const again = await s.deploy();
      expect(again.reused).toBe(true);
      expect(again.versionId).toBe(first.versionId);
      expect(s.fake.versionCount()).toBe(versions);
      expect(s.fake.uploadedCount()).toBe(uploaded);
      const status = await s.service.status();
      expect(status.live).toMatchObject({ commit: COMMIT_A, versionId: first.versionId });
      expect(JSON.parse(await readFile(path.join(s.root, 'deploy', STATE_FILE), 'utf8')).live.commit).toBe(COMMIT_A);
    });

    test('a changed build uploads only what changed and records the previous version; rollback restores it', async () => {
      const s = await setup();
      await s.connect();
      const first = await s.deploy();
      const uploaded = s.fake.uploadedCount();
      await writeFile(path.join(s.site, 'posts', 'first.html'), '<!doctype html><html><body>First post, edited</body></html>');
      const second = await s.deploy(COMMIT_B);
      expect(second.previousVersionId).toBe(first.versionId);
      expect(s.fake.uploadedCount()).toBe(uploaded + 1);
      expect(second.confirmedPages).toEqual(['posts/first.html']);
      const restored = await s.service.rollback();
      expect(s.fake.activeVersion()).toBe(first.versionId);
      expect(restored.live).toMatchObject({ commit: COMMIT_A, versionId: first.versionId, restored: true });
      expect(restored.previous).toMatchObject({ commit: COMMIT_B, versionId: second.versionId });
    });

    test('rate limits and outages are retried at most three times; a refused token is never retried', async () => {
      const s = await setup();
      await s.connect();
      s.fake.fail(429, 1, { 'retry-after': '7' });
      expect((await s.deploy()).attempts).toBe(2);
      expect(s.slept).toContain(7000);
      await writeFile(path.join(s.site, 'static', 'site.css'), 'body{color:#333}');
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

    test('a build that leaks a private address is refused before anything is uploaded', async () => {
      const s = await setup();
      await s.connect();
      await writeFile(path.join(s.site, 'posts', 'first.html'), '<html><body>see http://192.168.1.20:4317/</body></html>');
      const versions = s.fake.versionCount();
      const calls = s.fake.calls.length;
      await expectCode(() => s.deploy(), 'leak-private-address');
      expect(s.fake.calls.length).toBe(calls);
      expect(s.fake.versionCount()).toBe(versions);
    });

    test('a deploy to another public address than the connected one is refused', async () => {
      const s = await setup();
      await s.connect();
      await expectCode(() => s.service.deploy({ siteDir: s.site, commit: COMMIT_A, expectedBaseUrl: 'https://elsewhere.example/' }),
        'public-deploy-address-mismatch');
    });

    test('disconnect removes the credential; nothing deploys afterwards', async () => {
      const s = await setup();
      await s.connect();
      await s.service.disconnect();
      expect((await s.service.status()).connection).toBe('not-connected');
      expect((await readdir(path.join(s.root, 'deploy'))).includes(CREDENTIAL_FILE)).toBe(false);
      await expectCode(() => s.deploy(), 'public-deploy-not-connected');
      await expectCode(() => s.service.rollback(), 'public-deploy-not-connected');
    });
  });
}
