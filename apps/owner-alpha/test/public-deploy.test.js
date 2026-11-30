// Public deployment (design/public-deployment.mdx): the Cloudflare Workers
// static-assets provider through the shared conformance suite, the leak
// check, the config switch, the publisher's sealed credential entry and job
// check, and the job's public phase. Fakes only: no network, no Cloudflare.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJsonArtifactOnce } from '../src/artifacts.js';
import { computePolicyRevision, hasPublicSite, validateOwnerAlphaConfig } from '../src/config.js';
import { OwnerAlphaError } from '../src/errors.js';
import { initializeDurableJob, loadDurableJob, transitionDurableJob } from '../src/job-state.js';
import { pipelineArtifactPaths } from '../src/pipeline.js';
import { listPublicArtifact, publicArtifactStorePath } from '../src/public-artifact.js';
import { readPublicRecord, resumePublicPhase, runPublicPhase } from '../src/public-phase.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicJobDeployer } from '../src/publisher/public-deploy/job.js';
import { checkPublicArtifact, checkPublicFile } from '../src/publisher/public-deploy/leak-check.js';
import cloudflare, { assetHash, versionMessage } from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { PUBLIC_SITE_ARTIFACT_TYPE } from '../src/site.js';
import { defineStoreContext, resolveStorePath } from '../src/store.js';
import { publicDeploySealContext, sealFor, validateAdminIntent } from '../../../packages/signed-intent/src/admin-intent.js';
import { ed25519FromSeed, signStatement } from '../../../packages/signed-intent/src/index.js';
import { verifyPublisherStatement } from '../../../packages/signed-intent/src/webcrypto.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { CLEAN_SITE, expectCode, publicDeployConformance, writeSite } from './public-deploy-conformance.js';

const EXAMPLE = new URL('../owner-alpha.example.json', import.meta.url);
const COMMIT = 'c'.repeat(40);
const cleanup = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temporary(name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `pd-${name}-`));
  cleanup.push(root);
  return root;
}

publicDeployConformance('cloudflare-workers-assets', () => {
  const fake = createFakeCloudflare();
  return { provider: cloudflare, fake: { ...fake, badTarget: { accountId: 'not-hex', script: 'cyberchief' },
    missingTarget: { accountId: fake.accountId, script: 'someone-else' } } };
});

describe('Cloudflare Workers static assets specifics', () => {
  test('asset hashes are 32 hex digits over the base64 text and extension; the version note fits Cloudflare\'s limit', () => {
    const bytes = Buffer.from('<html></html>');
    const expected = createHash('sha256').update(bytes.toString('base64')).update('html').digest('hex').slice(0, 32);
    expect(assetHash(bytes, 'index.html')).toBe(expected);
    expect(assetHash(bytes, 'index.htm')).not.toBe(expected);
    const message = versionMessage(COMMIT, `sha256:${'d'.repeat(64)}`);
    expect(message.length).toBeLessThanOrEqual(100);
    expect(message).toBe(`cyberbaser ${COMMIT} ${'d'.repeat(47)}`);
  });

  test('every request goes to the one bound account and Worker; the provider never creates a Worker or a route', async () => {
    const fake = createFakeCloudflare();
    const root = await temporary('cf-bound');
    const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: cloudflare.name, http: fake.http,
      sleep: async () => {}, liveDelayMs: 0 });
    await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
    await service.deploy({ siteDir: await writeSite(path.join(root, 'site'), CLEAN_SITE), commit: COMMIT, expectedBaseUrl: fake.publicBaseUrl });
    const api = fake.calls.filter((call) => call.url.startsWith('https://api.cloudflare.com/'));
    for (const call of api) {
      expect(call.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${fake.accountId}/`)).toBe(true);
      expect(call.url).not.toMatch(/\/routes|\/domains|\/subdomain/u);
      if (call.url.includes('/workers/scripts/')) expect(call.url).toMatch(/\/workers\/scripts\/cyberchief\//u);
      expect(call.method === 'PUT' && /\/workers\/scripts\/[^/]+$/u.test(call.url)).toBe(false);
    }
    // Only the public address is fetched outside the API.
    for (const call of fake.calls.filter((entry) => !entry.url.startsWith('https://api.cloudflare.com/'))) {
      expect(call.url.startsWith(fake.publicBaseUrl)).toBe(true);
    }
  });

  test('token and target shapes are checked before any request', () => {
    expect(() => cloudflare.validateToken('short')).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: 'x', extra: 1 })).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: '../x' })).toThrow(OwnerAlphaError);
    expect(cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: 'cyberchief' })).toEqual({ accountId: 'a'.repeat(32), script: 'cyberchief' });
  });
});

describe('leak check', () => {
  const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://100.70.1.2:4317'], tailnetSuffixes: ['.home.arpa'] };
  const refused = (file, text, code) => expect(() => checkPublicFile(file, Buffer.from(text), policy)).toThrow(expect.objectContaining({ code }));
  test.each([
    ['index.html', '<a href="http://127.0.0.1:4318/x">x</a>', 'leak-private-address'],
    ['index.html', 'host 10.1.2.3 here', 'leak-private-address'],
    ['a.js', 'fetch("http://172.20.0.5/")', 'leak-private-address'],
    ['a.css', 'url(http://192.168.0.9/a.png)', 'leak-private-address'],
    ['index.html', 'ts 100.101.102.103', 'leak-private-address'],
    ['index.html', 'link-local 169.254.1.1', 'leak-private-address'],
    ['index.html', 'http://localhost:4317/', 'leak-localhost'],
    ['index.html', 'desktop.tail910574.ts.net', 'leak-tailnet-name'],
    ['index.html', 'nas.home.arpa', 'leak-tailnet-name'],
    ['index.html', '<script>document.cookie="cb_owner_x=1"</script>', 'leak-owner-marker'],
    ['index.html', '<p data-cb-node="3">x</p>', 'leak-owner-marker'],
    ['a.js', 'process.env.CYBERBASER_OWNER_ORIGIN', 'leak-owner-marker'],
    ['index.html', '<link rel="canonical" href="https://other.example/x">', 'leak-canonical-address'],
    ['index.html', '<meta property="og:url" content="https://evil.example/">', 'leak-canonical-address'],
  ])('%s with %s is refused', (file, text, code) => refused(file, text, code));

  test('paths: provenance, markdown, dotfiles and unknown types are refused; .well-known is allowed', () => {
    refused('posts/a.provenance.json', '{}', 'leak-provenance-file');
    refused('posts/a.md', '# a', 'leak-markdown-source');
    refused('.env', 'x', 'leak-dotfile');
    refused('static/.git/config', 'x', 'leak-dotfile');
    refused('run.sh', 'x', 'leak-file-type');
    refused('noextension', 'x', 'leak-file-type');
    expect(() => checkPublicFile('.well-known/security.txt', Buffer.from('Contact: mailto:x@example.com'), policy)).not.toThrow();
  });

  test('clean public pages pass, including public addresses and version numbers', () => {
    for (const [file, text] of [['index.html', '<link rel="canonical" href="https://cyberchief.example/">8.8.8.8 v1.10.0.5 v2.4.1'],
      ['a.css', 'body{color:#100}'], ['img.png', '\u0000\u0001 10.0.0.1 binary is not scanned']]) {
      expect(() => checkPublicFile(file, Buffer.from(text), policy)).not.toThrow();
    }
  });

  test('size and count limits are enforced, and links are refused', async () => {
    const root = await temporary('leak-limits');
    const site = await writeSite(path.join(root, 'site'), CLEAN_SITE);
    expect((await checkPublicArtifact(site, policy)).files).toHaveLength(4);
    await expectCode(() => checkPublicArtifact(site, policy, { limits: { maxFiles: 3, maxFileBytes: 1e6, maxTotalBytes: 1e6, maxPathBytes: 512 } }),
      'public-artifact-too-many-files');
    await expectCode(() => checkPublicArtifact(site, policy, { limits: { maxFiles: 10, maxFileBytes: 10, maxTotalBytes: 1e6, maxPathBytes: 512 } }),
      'public-artifact-file-too-large');
    await expectCode(() => checkPublicArtifact(site, policy, { limits: { maxFiles: 10, maxFileBytes: 1e6, maxTotalBytes: 50, maxPathBytes: 512 } }),
      'public-artifact-too-large');
    const { symlink } = await import('node:fs/promises');
    await symlink('/etc/hostname', path.join(site, 'host.txt'));
    await expectCode(() => checkPublicArtifact(site, policy), 'public-artifact-not-regular');
  });
});

async function publicConfig(root, overrides = {}) {
  const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  raw.live = { baseUrl: 'https://cyberchief.example/' };
  raw.workflow = { provider: 'private-site', branch: raw.repository.branch };
  raw.publisher = { socketPath: path.join(root, 'run', 'publisher.sock') };
  raw.publicSite = { provider: 'cloudflare-workers-assets' };
  return { ...raw, ...overrides };
}

describe('config', () => {
  test('a public website needs the private-site publication and a publisher, and enters the policy revision', async () => {
    const root = await temporary('config');
    const raw = await publicConfig(root);
    const config = validateOwnerAlphaConfig(raw);
    expect(hasPublicSite(config)).toBe(true);
    const { publicSite, ...withoutPublic } = raw;
    expect(publicSite.provider).toBe('cloudflare-workers-assets');
    expect(computePolicyRevision(raw)).not.toBe(computePolicyRevision(withoutPublic));
    expect(hasPublicSite(validateOwnerAlphaConfig(withoutPublic))).toBe(false);
    const { publisher, ...noPublisher } = raw;
    expect(publisher).toBeDefined();
    await expectCode(() => validateOwnerAlphaConfig(noPublisher), 'public-site-needs-publisher');
    const original = JSON.parse(await readFile(EXAMPLE, 'utf8'));
    await expectCode(() => validateOwnerAlphaConfig({ ...original, publicSite: { provider: 'cloudflare-workers-assets' } }), 'public-site-unsupported');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'Cloud Flare' } }), 'invalid-config');
    // A credential can never sit in node config: it is refused outright.
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'cloudflare-workers-assets', token: 'x' } }), 'credentials-forbidden');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'cloudflare-workers-assets', script: 'x' } }), 'unknown-config-key');
  });
});

// A gatekeeper stand-in: a real Ed25519 identity for its statements, and an
// administrator admission that checks the intent's shape, kind and site
// (the real one also checks site 1's ring signature; owner-ring tests cover it).
function fakeGatekeeper(site) {
  const seed = randomBytes(32);
  const publisher = Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex');
  const used = new Set();
  return {
    publisher,
    signStatement: (body) => signStatement(body, seed),
    async admitAdminRequest(record, kind) {
      const intent = validateAdminIntent(record.intent);
      if (intent.kind !== kind || intent.subject.site !== site || used.has(intent.nonce) || record.signature !== 'signed') {
        throw new OwnerAlphaError('owner-ring-refused', 'refused');
      }
      used.add(intent.nonce);
      return { intent, digest: 'x', keyId: intent.keyId };
    },
  };
}

function intent(kind, subject) {
  const now = Date.now();
  return { v: 1, kind, admin: 'e'.repeat(64), keyId: 'f'.repeat(64), nonce: randomBytes(32).toString('base64url'), issuedAt: now,
    expiresAt: now + 60_000, subject };
}

const LEGAL_PATH = ['preflighting', 'checking', 'rendering', 'ready-to-apply', 'applying', 'source-applied', 'committing', 'committed',
  'pushing', 'pushed', 'discovering-run', 'run-bound', 'monitoring-deployment', 'deployment-succeeded', 'verifying-live', 'live-confirmed',
  'rebuilding-local', 'completed'];

async function storeFixture(root, config, { commit = COMMIT, upTo = 'completed', jobId = 'OA-public-1', at = '2026-11-30T10:00:00.000Z' } = {}) {
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('git', ['init', '-q', root]); } catch { /* already */ }
  await writeFile(path.join(root, '.gitignore'), '.workspace/\n');
  const context = defineStoreContext({ projectRoot: root, workspaceRoot: path.join(root, config.workspace.root),
    storeRoot: path.join(root, config.workspace.store) });
  const options = { maxBytes: config.limits.maxArtifactBytes };
  await initializeDurableJob(context, { jobId, policyRevision: computePolicyRevision(config), at, ...options });
  for (const next of LEGAL_PATH.slice(0, LEGAL_PATH.indexOf(upTo) + 1)) {
    await transitionDurableJob(context, jobId, next, { at, reason: 'fixture', ...options });
  }
  const paths = pipelineArtifactPaths(jobId);
  const wrap = (artifactType, result) => ({ schemaVersion: 1, artifactType, jobId, result });
  await createJsonArtifactOnce(context, paths.committed, wrap('owner-alpha-committed-effect', { status: 'committed', commit }), options);
  await createJsonArtifactOnce(context, paths.pushed, wrap('owner-alpha-pushed-effect', { status: 'pushed', commit, remoteRef: commit,
    branch: config.repository.branch, remote: config.repository.remote.name }), options);
  return { context, jobId, options };
}

async function writeArtifact(context, jobId, config, { commit = COMMIT, files = CLEAN_SITE } = {}) {
  const root = resolveStorePath(context, publicArtifactStorePath(jobId));
  await writeSite(path.join(root, 'site'), files);
  const listing = await listPublicArtifact(path.join(root, 'site'));
  const manifest = { schemaVersion: 1, artifactType: PUBLIC_SITE_ARTIFACT_TYPE, commit, publicBaseUrl: config.live.baseUrl,
    renderer: { name: 'cyberchief', mode: 'public' }, artifactDigest: listing.artifactDigest, files: listing.files };
  await writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

describe('publisher: sealed credential entry and the job check', () => {
  async function publisherFixture() {
    const root = await temporary('publisher');
    const raw = await publicConfig(root);
    const config = validateOwnerAlphaConfig(raw);
    const fake = createFakeCloudflare({ publicBaseUrl: config.live.baseUrl });
    const service = await createPublicDeploy({ directory: path.join(root, 'publisher-home', 'deploy'), providerName: cloudflare.name,
      http: fake.http, sleep: async () => {}, liveDelayMs: 0 });
    const store = await storeFixture(root, config);
    const gatekeeper = fakeGatekeeper('cyberchief');
    let mirrorHead = COMMIT;
    const deployJob = createPublicJobDeployer({ config, context: store.context, service, mirror: { head: async () => ({ head: mirrorHead }) } });
    await mkdir(path.dirname(config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const control = await startDeployControl({ socketPath: config.publisher.socketPath, service, ownerKeys: gatekeeper, deployJob,
      site: 'cyberchief' });
    const ask = (op, fields = {}) => deployRequest({ socketPath: config.publisher.socketPath, op, ...fields });
    return { root, config, fake, service, store, gatekeeper, control, ask, setMirror: (value) => { mirrorHead = value; } };
  }

  async function connectRecord(f, { tamper = null } = {}) {
    const statement = await f.ask('seal-key');
    expect(statement.body.kind).toBe('public-deploy-seal-key');
    expect(await verifyPublisherStatement(statement.body, statement.signature, f.gatekeeper.publisher)).toBe(true);
    const chosen = { site: 'cyberchief', provider: cloudflare.name, target: f.fake.target, publicBaseUrl: f.config.live.baseUrl,
      sealTo: statement.body.sealTo };
    const sealed = await sealFor(chosen.sealTo, new TextEncoder().encode(f.fake.token), publicDeploySealContext(chosen));
    const subject = { ...chosen, sealed, ...(tamper ?? {}) };
    return { intent: intent('public-deploy-connect', subject), signature: 'signed' };
  }

  test('the token is sealed to the gatekeeper, opened only there, verified and saved; status never shows it', async () => {
    const f = await publisherFixture();
    try {
      const record = await connectRecord(f);
      expect(JSON.stringify(record)).not.toContain(f.fake.token);
      const status = await f.ask('connect', { record });
      expect(status.connection).toBe('connected');
      expect(JSON.stringify(status)).not.toContain(f.fake.token);
      // The same signed request cannot be used twice.
      await expectCode(() => f.ask('connect', { record }), 'deploy-refused');
    } finally { await f.control.close(); }
  });

  test('a sealed token cannot be re-pointed at another target, and a seal key is used once', async () => {
    const f = await publisherFixture();
    try {
      const swapped = await connectRecord(f, { tamper: { target: { accountId: f.fake.accountId, script: 'other' } } });
      await expectCode(() => f.ask('connect', { record: swapped }), 'deploy-refused');
      const wrongKind = await connectRecord(f);
      wrongKind.intent = intent('public-deploy-rollback', { site: 'cyberchief' });
      await expectCode(() => f.ask('connect', { record: wrongKind }), 'deploy-refused');
      const otherSite = await connectRecord(f, { tamper: { site: 'cyberbase' } });
      await expectCode(() => f.ask('connect', { record: otherSite }), 'deploy-refused');
      expect((await f.ask('status')).connection).toBe('not-connected');
    } finally { await f.control.close(); }
  });

  test('deploy takes a job ID only, and only a completed, newest, matching job goes public', async () => {
    const f = await publisherFixture();
    try {
      await f.ask('connect', { record: await connectRecord(f) });
      await expectCode(() => f.ask('deploy', { jobId: f.store.jobId }), 'public-artifact-missing');
      await writeArtifact(f.store.context, f.store.jobId, f.config, { commit: 'd'.repeat(40) });
      await expectCode(() => f.ask('deploy', { jobId: f.store.jobId }), 'public-artifact-missing');
      await rm(resolveStorePath(f.store.context, publicArtifactStorePath(f.store.jobId)), { recursive: true });
      await writeArtifact(f.store.context, f.store.jobId, f.config);
      f.setMirror('d'.repeat(40));
      await expectCode(() => f.ask('deploy', { jobId: f.store.jobId }), 'public-deploy-superseded');
      f.setMirror(COMMIT);
      const live = await f.ask('deploy', { jobId: f.store.jobId });
      expect(live).toMatchObject({ state: 'public-live', commit: COMMIT });
      expect(f.fake.activeVersion()).toBe(live.versionId);
      // The bytes changed after the node described them: refused.
      await writeFile(path.join(resolveStorePath(f.store.context, publicArtifactStorePath(f.store.jobId)), 'site', 'index.html'), '<html>changed</html>');
      await expectCode(() => f.ask('deploy', { jobId: f.store.jobId }), 'public-artifact-changed');
      await expectCode(() => f.ask('deploy', { jobId: 'OA-nope' }), 'publisher-job-not-admitted');
      // Rollback needs the administrator's signed request.
      await expectCode(() => f.ask('rollback', { record: { intent: intent('public-deploy-rollback', { site: 'cyberchief' }), signature: 'bad' } }),
        'deploy-refused');
    } finally { await f.control.close(); }
  });

  test('a job that is not completed is not deployed', async () => {
    const root = await temporary('incomplete');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const store = await storeFixture(root, config, { upTo: 'live-confirmed' });
    const deployJob = createPublicJobDeployer({ config, context: store.context, service: { deploy: async () => { throw new Error('must not'); } } });
    await expectCode(() => deployJob(store.jobId), 'publisher-job-not-admitted');
  });
});

describe('the job\'s public phase', () => {
  async function phaseFixture(options = {}) {
    const root = await temporary('phase');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const store = await storeFixture(root, config, options);
    return { root, config, ...store };
  }
  const built = (manifest) => async ({ outputRoot, commit }) => {
    await writeSite(path.join(outputRoot, 'site'), CLEAN_SITE);
    return { commit, artifactDigest: 'sha256:x', files: [{}, {}], ...manifest };
  };

  test('a completed job renders, deploys and records public-live; the artifact is removed afterwards', async () => {
    const f = await phaseFixture();
    const seen = [];
    const result = await runPublicPhase({ config: f.config, context: f.context, projectRoot: f.root, jobId: f.jobId }, {
      mutationLock: false, buildPublicSite: built({}), deployPublic: async (input) => { seen.push(input); return { versionId: 'v2', previousVersionId: 'v1', confirmedPages: ['index.html'] }; } });
    expect(result).toMatchObject({ state: 'public-live', commit: COMMIT, versionId: 'v2', previousVersionId: 'v1', code: null });
    expect(seen).toEqual([{ socketPath: f.config.publisher.socketPath, jobId: f.jobId }]);
    expect((await readPublicRecord(f.context, f.jobId)).state).toBe('public-live');
    await expect(readFile(path.join(resolveStorePath(f.context, publicArtifactStorePath(f.jobId)), 'manifest.json'))).rejects.toThrow();
    // Already live: nothing runs again.
    const again = await runPublicPhase({ config: f.config, context: f.context, projectRoot: f.root, jobId: f.jobId }, {
      mutationLock: false, buildPublicSite: async () => { throw new Error('must not'); }, deployPublic: async () => { throw new Error('must not'); } });
    expect(again.state).toBe('public-live');
  });

  test('a public failure is recorded and never changes the completed job; Retry runs it again', async () => {
    const f = await phaseFixture();
    const failed = await runPublicPhase({ config: f.config, context: f.context, projectRoot: f.root, jobId: f.jobId }, {
      mutationLock: false, buildPublicSite: built({}),
      deployPublic: async () => { throw new OwnerAlphaError('public-deploy-unauthorized', 'reconnect'); } });
    expect(failed).toMatchObject({ state: 'public-deploy-failed', code: 'public-deploy-unauthorized', attempts: 1 });
    expect((await loadDurableJob(f.context, f.jobId)).state).toBe('completed');
    const retried = await resumePublicPhase({ config: f.config, context: f.context, projectRoot: f.root }, {
      mutationLock: false, buildPublicSite: built({}), deployPublic: async () => ({ versionId: 'v3' }) });
    expect(retried).toMatchObject({ state: 'public-live', attempts: 2 });
  });

  test('a newer commit supersedes an older job instead of failing it', async () => {
    const f = await phaseFixture();
    const result = await runPublicPhase({ config: f.config, context: f.context, projectRoot: f.root, jobId: f.jobId }, {
      mutationLock: false, buildPublicSite: async () => { throw new OwnerAlphaError('public-build-head-mismatch', 'newer'); },
      deployPublic: async () => { throw new Error('must not'); } });
    expect(result).toMatchObject({ state: 'superseded', code: 'public-build-head-mismatch' });
  });

  test('a job that is not completed, or a site without a public website, has no public phase', async () => {
    const f = await phaseFixture({ upTo: 'rebuilding-local' });
    expect(await runPublicPhase({ config: f.config, context: f.context, projectRoot: f.root, jobId: f.jobId }, {
      mutationLock: false, buildPublicSite: async () => { throw new Error('must not'); } })).toBeNull();
    const { publicSite, ...raw } = await publicConfig(f.root);
    expect(publicSite).toBeDefined();
    expect(await runPublicPhase({ config: validateOwnerAlphaConfig(raw), context: f.context, projectRoot: f.root, jobId: f.jobId })).toBeNull();
  });
});
