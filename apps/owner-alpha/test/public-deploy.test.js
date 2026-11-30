// Public deployment (design/public-deployment.mdx): the Cloudflare Workers
// static-assets provider through the shared conformance suite, the leak
// check, the config switch, the snapshot, the publisher's sealed credential
// entry, its own build of the approved commit, the deploy queue and the job's
// public phase. Fakes only: no network, no Cloudflare.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJsonArtifactOnce } from '../src/artifacts.js';
import { computePolicyRevision, hasPublicSite, validateOwnerAlphaConfig } from '../src/config.js';
import { OwnerAlphaError } from '../src/errors.js';
import { initializeDurableJob, loadDurableJob, transitionDurableJob } from '../src/job-state.js';
import { pipelineArtifactPaths } from '../src/pipeline.js';
import { readPublicRecord, resumePublicPhase, runPublicPhase } from '../src/public-phase.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicJobDeployer } from '../src/publisher/public-deploy/job.js';
import { checkPublicFile, checkPublicSnapshot } from '../src/publisher/public-deploy/leak-check.js';
import cloudflare, { assetHash, versionMessage } from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { PINNED_QUARTZ_COMMIT, PINNED_QUARTZ_REF } from '../src/quartz-renderer.js';
import { snapshotSiteOutput } from '../src/site-files.js';
import { defineStoreContext, resolveStorePath } from '../src/store.js';
import { publicDeploySealContext, sealFor, validateAdminIntent } from '../../../packages/signed-intent/src/admin-intent.js';
import { ed25519FromSeed, receiptBody, signStatement } from '../../../packages/signed-intent/src/index.js';
import { verifyPublisherStatement } from '../../../packages/signed-intent/src/webcrypto.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { CLEAN_SITE, expectCode, publicDeployConformance, snapshotOf } from './public-deploy-conformance.js';

const EXAMPLE = new URL('../owner-alpha.example.json', import.meta.url);
const cleanup = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temporary(name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `pd-${name}-`));
  cleanup.push(root);
  return root;
}

publicDeployConformance('cloudflare-workers-assets', () => {
  const fake = createFakeCloudflare();
  return { provider: cloudflare, fake: { ...fake, activationPattern: /\/deployments$/u,
    badTarget: { accountId: 'not-hex', script: 'cyberchief' }, missingTarget: { accountId: fake.accountId, script: 'someone-else' } } };
});

async function connected(root, fake) {
  const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: cloudflare.name, http: fake.http,
    sleep: async () => {}, liveDelayMs: 0 });
  await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
  return service;
}

describe('Cloudflare Workers static assets specifics', () => {
  test('asset hashes follow the documented SDK example; the version note fits Cloudflare\'s limit', () => {
    const bytes = Buffer.from('<html></html>');
    expect(assetHash(bytes, 'index.html')).toBe(createHash('sha256').update(bytes.toString('base64')).update('html').digest('hex').slice(0, 32));
    expect(assetHash(bytes, 'index.htm')).not.toBe(assetHash(bytes, 'index.html'));
    const message = versionMessage('c'.repeat(40), `sha256:${'d'.repeat(64)}`);
    expect(message.length).toBeLessThanOrEqual(100);
  });

  test('every request goes to the one bound account and Worker; nothing creates a Worker or a route', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-bound'), fake);
    await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    for (const call of fake.calls.filter((entry) => entry.url.startsWith('https://api.cloudflare.com/'))) {
      expect(call.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${fake.accountId}/`)).toBe(true);
      expect(call.url).not.toMatch(/\/routes|\/domains|\/subdomain/u);
      if (call.url.includes('/workers/scripts/')) expect(call.url).toMatch(/\/workers\/scripts\/cyberchief\//u);
      expect(call.method === 'PUT' && /\/workers\/scripts\/[^/]+$/u.test(call.url)).toBe(false);
    }
    for (const call of fake.calls.filter((entry) => !entry.url.startsWith('https://api.cloudflare.com/'))) {
      expect(call.url.startsWith(fake.publicBaseUrl)).toBe(true);
    }
  });

  test('an upload that finishes without the completion token makes no version', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-completion'), fake);
    fake.omitCompletion();
    await expectCode(() => service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl }),
      'public-deploy-response-invalid');
    expect(fake.versionCount()).toBe(0);
    expect(fake.activeVersion()).toBeNull();
  });

  test('when nothing needs uploading, the session token is the completion token', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-nothing'), fake);
    await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    const uploads = fake.calls.filter((call) => call.url.includes('/workers/assets/upload')).length;
    const second = await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'd'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect(second.uploaded).toBe(0);
    expect(fake.calls.filter((call) => call.url.includes('/workers/assets/upload')).length).toBe(uploads);
    expect(fake.activeVersion()).toBe(second.versionId);
  });

  test('token and target shapes are checked before any request', () => {
    expect(() => cloudflare.validateToken('short')).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: 'x', extra: 1 })).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: '../x' })).toThrow(OwnerAlphaError);
  });
});

describe('leak check', () => {
  const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://100.70.1.2:4317'], tailnetSuffixes: ['.corp.example'] };
  const refused = (file, text, code) => expect(() => checkPublicFile(file, Buffer.from(text), policy)).toThrow(expect.objectContaining({ code }));
  const passes = (file, text) => expect(() => checkPublicFile(file, Buffer.from(text), policy)).not.toThrow();

  test.each([
    ['index.html', '<a href="http://127.0.0.1:4318/x">x</a>', 'leak-private-address'],
    ['index.html', '<img src="//10.1.2.3/a.png">', 'leak-private-address'],
    ['index.html', '<img srcset="/a.png 1x, http://192.168.0.9/b.png 2x">', 'leak-private-address'],
    ['index.html', '<form action="http://100.101.102.103/send">', 'leak-private-address'],
    ['index.html', '<meta http-equiv="refresh" content="0;url=http://169.254.1.1/">', 'leak-private-address'],
    ['index.html', '<a href="http://[::1]:4317/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[fd12:3456::1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[fe80::1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[::ffff:192.168.1.1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://2130706433/">x</a>', 'leak-private-address'],
    ['index.html', '<script>fetch("http://localhost:4317/owner")</script>', 'leak-localhost'],
    ['a.js', 'fetch("http://172.20.0.5/")', 'leak-private-address'],
    ['a.css', 'body{background:url(http://192.168.0.9/a.png)}', 'leak-private-address'],
    ['index.html', '<a href="https://desktop.tail910574.ts.net/">x</a>', 'leak-tailnet-name'],
    ['index.html', '<a href="https://nas.corp.example/">x</a>', 'leak-tailnet-name'],
    ['index.html', '<a href="http://printer.local/">x</a>', 'leak-tailnet-name'],
    ['index.html', 'see http://100.70.1.2:4317/owner', 'leak-owner-origin'],
    ['index.html', '<script>document.cookie="cb_owner_x=1"</script>', 'leak-owner-marker'],
    ['index.html', '<p data-cb-node="3">x</p>', 'leak-owner-marker'],
    ['static/contentIndex.json', '{"x":"CYBERBASER_OWNER_ORIGIN"}', 'leak-owner-marker'],
    ['index.html', '<link rel="canonical" href="https://other.example/x">', 'leak-canonical-address'],
    ['index.html', '<meta property="og:url" content="https://evil.example/">', 'leak-canonical-address'],
  ])('%s with %s is refused', (file, text, code) => refused(file, text, code));

  test('ordinary prose about localhost or a private address example is not blocked', () => {
    passes('posts/router.html', '<p>Open http://192.168.1.1 in your browser, or try localhost:8080 if you run it yourself.</p>');
    passes('posts/router.html', '<pre><code>curl http://10.0.0.1/status</code></pre><p>Never expose localhost.</p>');
    passes('static/contentIndex.json', '{"text":"Open http://192.168.1.1 or localhost"}');
    passes('index.rss', '<description>about 10.0.0.1 and fe80::1</description>');
    passes('index.html', '<link rel="canonical" href="https://cyberchief.example/"><a href="https://example.com/a">a</a> 8.8.8.8 v1.10.0.5');
  });

  test('paths are validated as given and decoded: encoded separators, private names, dotfiles and sources are refused', () => {
    refused('posts/a%2Fb.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/a%5cb.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/%2e%2e/x.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/a\\b.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/cafe\u0301.html', '<html></html>', 'leak-unsafe-path');
    refused('backup/site.sqlite', 'x', 'leak-private-name');
    refused('keys/server.pem', 'x', 'leak-private-name');
    refused('logs/error.log', 'x', 'leak-private-name');
    refused('%2eenv', 'x', 'leak-unsafe-path');
    refused('.env', 'x', 'leak-dotfile');
    refused('static/.git/config', 'x', 'leak-dotfile');
    refused('posts/a.provenance.json', '{}', 'leak-provenance-file');
    refused('posts/a.md', '# a', 'leak-markdown-source');
    refused('run.sh', 'x', 'leak-file-type');
    passes('.well-known/security.txt', 'Contact: mailto:x@example.com');
    passes('posts/caf%C3%A9.html', '<html></html>');
  });

  test('binary metadata is refused, plain images pass', () => {
    const jpegExif = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]), Buffer.from('Exif\u0000\u0000', 'latin1'), Buffer.alloc(8)]);
    const xmp = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/">', 'latin1')]);
    const pngExif = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('\u0000\u0000\u0000\u0004eXIf', 'latin1')]);
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Author (Dad) >> endobj', 'latin1');
    expect(() => checkPublicFile('img/a.jpg', jpegExif, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/b.jpg', xmp, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/c.png', pngExif, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('docs/d.pdf', pdf, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/plain.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]), policy)).not.toThrow();
  });

  test('size and count limits are enforced on the snapshot', () => {
    const snapshot = snapshotOf(CLEAN_SITE);
    expect(checkPublicSnapshot(snapshot, policy).files).toHaveLength(4);
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 3, maxFileBytes: 1e6, maxTotalBytes: 1e6, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-too-many-files' }));
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 10, maxFileBytes: 10, maxTotalBytes: 1e6, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-file-too-large' }));
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 10, maxFileBytes: 1e6, maxTotalBytes: 50, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-too-large' }));
  });
});

describe('the snapshot is the bytes that go out', () => {
  async function site(root) {
    const dir = path.join(root, 'site');
    for (const [name, text] of Object.entries(CLEAN_SITE)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    return dir;
  }

  test('a file changed on disk after the snapshot changes nothing that is scanned, hashed or uploaded', async () => {
    const root = await temporary('snap-change');
    const dir = await site(root);
    const snapshot = await snapshotSiteOutput(dir);
    await writeFile(path.join(dir, 'posts', 'first.html'), '<a href="http://192.168.1.1/">swapped</a>');
    const fake = createFakeCloudflare();
    const service = await connected(root, fake);
    const live = await service.deploy({ snapshot, commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect(live.state).toBe('public-live');
    expect(Buffer.from(fake.serve('/posts/first').body).toString()).toBe(CLEAN_SITE['posts/first.html']);
  });

  test('a directory substituted with a link, or a linked file, is refused while reading', async () => {
    const root = await temporary('snap-substitute');
    const dir = await site(root);
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'secret.html'), 'secret');
    await rename(path.join(dir, 'posts'), path.join(root, 'posts-moved'));
    await symlink(elsewhere, path.join(dir, 'posts'));
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
    await rm(path.join(dir, 'posts'));
    await rename(path.join(root, 'posts-moved'), path.join(dir, 'posts'));
    await symlink('/etc/hostname', path.join(dir, 'host.txt'));
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
    // The site root itself replaced by a link.
    await rm(path.join(dir, 'host.txt'));
    const real = path.join(root, 'site-real');
    await rename(dir, real);
    await symlink(real, dir);
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
  });
});

async function publicConfig(root, overrides = {}) {
  const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  raw.live = { baseUrl: 'https://cyberchief.example/' };
  raw.workflow = { provider: 'private-site', branch: raw.repository.branch };
  raw.publisher = { socketPath: path.join(root, 'run', 'publisher.sock'), mirror: path.join(root, 'mirror.git') };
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
    const { publisher, ...noPublisher } = raw;
    expect(publisher).toBeDefined();
    await expectCode(() => validateOwnerAlphaConfig(noPublisher), 'public-site-needs-publisher');
    const original = JSON.parse(await readFile(EXAMPLE, 'utf8'));
    await expectCode(() => validateOwnerAlphaConfig({ ...original, publicSite: { provider: 'cloudflare-workers-assets' } }), 'public-site-unsupported');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'Cloud Flare' } }), 'invalid-config');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'cloudflare-workers-assets', token: 'x' } }), 'credentials-forbidden');
  });
});

// ---- The publisher's own build of the approved commit, and its job check ----

const LEGAL_PATH = ['preflighting', 'checking', 'rendering', 'ready-to-apply', 'applying', 'source-applied', 'committing', 'committed',
  'pushing', 'pushed', 'discovering-run', 'run-bound', 'monitoring-deployment', 'deployment-succeeded', 'verifying-live', 'live-confirmed',
  'rebuilding-local', 'completed'];

function gatekeeper(site = 'cyberchief') {
  const seed = randomBytes(32);
  const publisher = Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex');
  const used = new Set();
  return {
    publisher,
    seed,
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

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** A vault with one commit, mirrored into a bare repository the publisher owns. */
async function vaultAndMirror(root, config, files = { 'publish.yml': 'allow:\n  - "pub/**"\n', 'pub/Page.md': '# Page\n\nApproved words.\n' }) {
  const vault = path.join(root, 'source-vault');
  await mkdir(vault, { recursive: true });
  git(vault, 'init', '-q', '-b', config.repository.branch);
  const commit = async (changes, message) => {
    for (const [name, text] of Object.entries(changes)) {
      await mkdir(path.dirname(path.join(vault, name)), { recursive: true });
      await writeFile(path.join(vault, name), text);
    }
    git(vault, 'add', '-A');
    git(vault, 'commit', '-q', '-m', message);
    const sha = git(vault, 'rev-parse', 'HEAD');
    git(root, '--git-dir', config.publisher.mirror, 'fetch', '-q', vault, `+refs/heads/${config.repository.branch}:refs/heads/${config.repository.branch}`);
    return sha;
  };
  git(root, 'init', '-q', '--bare', config.publisher.mirror);
  const first = await commit(files, 'first');
  const mirror = { head: async () => ({ branch: config.repository.branch, head: git(root, '--git-dir', config.publisher.mirror, 'rev-parse', `refs/heads/${config.repository.branch}`) }) };
  return { first, commit, mirror };
}

async function completedJob(root, config, keys, commit, { jobId = 'OA-public-1', signed = true, upTo = 'completed', signer = keys } = {}) {
  try { execFileSync('git', ['init', '-q', root]); } catch { /* already */ }
  await writeFile(path.join(root, '.gitignore'), '.workspace/\n');
  const context = defineStoreContext({ projectRoot: root, workspaceRoot: path.join(root, config.workspace.root),
    storeRoot: path.join(root, config.workspace.store) });
  const options = { maxBytes: config.limits.maxArtifactBytes };
  const at = '2026-11-30T10:00:00.000Z';
  await initializeDurableJob(context, { jobId, policyRevision: computePolicyRevision(config), at, ...options });
  for (const next of LEGAL_PATH.slice(0, LEGAL_PATH.indexOf(upTo) + 1)) await transitionDurableJob(context, jobId, next, { at, reason: 'fixture', ...options });
  const paths = pipelineArtifactPaths(jobId);
  const wrap = (artifactType, result) => ({ schemaVersion: 1, artifactType, jobId, result });
  const body = receiptBody({ intentDigest: 'a'.repeat(64), keyId: 'b'.repeat(64), provider: 'device', commit, remote: config.repository.remote.url,
    branch: config.repository.branch, remoteHeadBefore: commit, remoteHeadAfter: commit, at: 1 });
  const receipt = signed ? { publisherReceiptBase64: Buffer.from(JSON.stringify({ body, signature: signStatement(body, signer.seed) })).toString('base64') } : {};
  await createJsonArtifactOnce(context, paths.committed, wrap('owner-alpha-committed-effect', { status: 'committed', commit }), options);
  await createJsonArtifactOnce(context, paths.pushed, wrap('owner-alpha-pushed-effect', { status: 'pushed', commit, remoteRef: commit,
    branch: config.repository.branch, remote: config.repository.remote.name, ...receipt }), options);
  return { context, jobId };
}

// A stand-in for the pinned renderer: it can only see the projection it is given.
const renders = [];
async function fakeRender({ contentDir, outputDir, mode, ownerOrigin }) {
  renders.push({ mode, ownerOrigin });
  const page = await readFile(path.join(contentDir, 'pub', 'Page.md'), 'utf8');
  await mkdir(path.join(outputDir, 'pub'), { recursive: true });
  await writeFile(path.join(outputDir, 'index.html'), '<!doctype html><html><body><a href="/pub/Page">Page</a></body></html>');
  await writeFile(path.join(outputDir, 'pub', 'Page.html'), `<!doctype html><html><body>${page}</body></html>`);
  return { renderer: 'quartz-cyberbase', revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF, outputDir, mode };
}

async function publisher(root) {
  const config = validateOwnerAlphaConfig(await publicConfig(root));
  const fake = createFakeCloudflare({ publicBaseUrl: config.live.baseUrl });
  const keys = gatekeeper();
  const repo = await vaultAndMirror(root, config);
  const service = await connected(root, fake);
  return { config, fake, keys, repo, service };
}

describe('the publisher builds the public site itself from the approved, pushed commit', () => {
  test('it renders the commit from its own mirror in public mode and uploads that, never the node\'s files', async () => {
    const root = await temporary('pub-build');
    const p = await publisher(root);
    const job = await completedJob(root, p.config, p.keys, p.repo.first);
    // A node-written "artifact" with a perfectly consistent manifest, in the place the old design read from.
    const planted = resolveStorePath(job.context, `public/${job.jobId}`);
    await mkdir(path.join(planted, 'site', 'pub'), { recursive: true });
    await writeFile(path.join(planted, 'site', 'index.html'), '<html><body>planted by the node</body></html>');
    await writeFile(path.join(planted, 'manifest.json'), JSON.stringify({ artifactType: 'cyberbaser-public-site', commit: p.repo.first,
      publicBaseUrl: p.config.live.baseUrl, renderer: { mode: 'public' }, artifactDigest: 'sha256:x', files: [] }));
    const deployJob = createPublicJobDeployer({ config: p.config, context: job.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    const live = await deployJob(job.jobId);
    expect(live).toMatchObject({ state: 'public-live', commit: p.repo.first });
    expect(Buffer.from(p.fake.serve('/').body).toString()).not.toContain('planted');
    expect(Buffer.from(p.fake.serve('/pub/Page').body).toString()).toContain('Approved words.');
    expect(renders.at(-1)).toEqual({ mode: 'public', ownerOrigin: null });
  }, 60_000);

  test('missing or foreign push evidence, no mirror, or a newer commit refuses the deploy before any upload', async () => {
    const root = await temporary('pub-refuse');
    const p = await publisher(root);
    const make = (options) => completedJob(root, p.config, p.keys, p.repo.first, options);
    const deployer = (context, extra = {}) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender, ...extra });
    const unsigned = await make({ jobId: 'OA-unsigned', signed: false });
    await expectCode(() => deployer(unsigned.context)('OA-unsigned'), 'publication-evidence-missing');
    const foreign = await make({ jobId: 'OA-foreign', signer: gatekeeper() });
    await expectCode(() => deployer(foreign.context)('OA-foreign'), 'publication-evidence-missing');
    const ok = await make({ jobId: 'OA-ok' });
    await expectCode(() => deployer(ok.context, { mirror: null })('OA-ok'), 'publication-evidence-missing');
    const incomplete = await make({ jobId: 'OA-incomplete', upTo: 'rebuilding-local' });
    await expectCode(() => deployer(incomplete.context)('OA-incomplete'), 'publisher-job-not-admitted');
    await p.repo.commit({ 'pub/Page.md': '# Page\n\nNewer words.\n' }, 'second');
    await expectCode(() => deployer(ok.context)('OA-ok'), 'public-deploy-superseded');
    expect(p.fake.versionCount()).toBe(0);
  }, 60_000);

  test('overlapping approvals: the newer job waits, the older one is superseded before activation, then the newer goes live', async () => {
    const root = await temporary('pub-queue');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a' });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    let drained;
    const allDone = new Promise((resolve) => { drained = resolve; });
    const control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile: path.join(root, 'deploy', 'queue.json'), onDrained: () => drained() });
    try {
      const pause = p.fake.pauseUpload();
      const first = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-a' });
      await pause.reached;
      // Job B is approved and pushed while A is still uploading.
      const second = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond approval.\n' }, 'second');
      await completedJob(root, p.config, p.keys, second, { jobId: 'OA-b' });
      expect(await deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-b' })).toEqual({ state: 'queued', jobId: 'OA-b' });
      expect(JSON.parse(await readFile(path.join(root, 'deploy', 'queue.json'), 'utf8')).jobId).toBe('OA-b');
      pause.release();
      await expect(first).rejects.toMatchObject({ code: 'public-deploy-superseded' });
      await allDone;
      expect((await p.service.status()).live).toMatchObject({ commit: second });
      expect(Buffer.from(p.fake.serve('/pub/Page').body).toString()).toContain('Second approval.');
    } finally { await control.close(); }
  }, 60_000);
});

describe('publisher: sealed credential entry', () => {
  function intent(kind, subject) {
    const now = Date.now();
    return { v: 1, kind, admin: 'e'.repeat(64), keyId: 'f'.repeat(64), nonce: randomBytes(32).toString('base64url'), issuedAt: now,
      expiresAt: now + 60_000, subject };
  }
  async function fixture() {
    const root = await temporary('seal');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const fake = createFakeCloudflare({ publicBaseUrl: config.live.baseUrl });
    const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: cloudflare.name, http: fake.http,
      sleep: async () => {}, liveDelayMs: 0 });
    const keys = gatekeeper();
    await mkdir(path.dirname(config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const control = await startDeployControl({ socketPath: config.publisher.socketPath, service, ownerKeys: keys, site: 'cyberchief',
      deployJob: async () => { throw new Error('not here'); } });
    const ask = (op, fields = {}) => deployRequest({ socketPath: config.publisher.socketPath, op, ...fields });
    const record = async (tamper = {}) => {
      const statement = await ask('seal-key');
      expect(await verifyPublisherStatement(statement.body, statement.signature, keys.publisher)).toBe(true);
      const chosen = { site: 'cyberchief', provider: cloudflare.name, target: fake.target, publicBaseUrl: config.live.baseUrl, sealTo: statement.body.sealTo };
      const sealed = await sealFor(chosen.sealTo, new TextEncoder().encode(fake.token), publicDeploySealContext(chosen));
      return { intent: intent('public-deploy-connect', { ...chosen, sealed, ...tamper }), signature: 'signed' };
    };
    return { root, config, fake, service, keys, control, ask, record, intent };
  }

  test('the token opens only in the gatekeeper, is verified and saved; replays, target swaps and other sites are refused', async () => {
    const f = await fixture();
    try {
      await expectCode(async () => f.ask('connect', { record: await f.record({ target: { accountId: f.fake.accountId, script: 'other' } }) }), 'deploy-refused');
      await expectCode(async () => f.ask('connect', { record: await f.record({ site: 'cyberbase' }) }), 'deploy-refused');
      const good = await f.record();
      expect(JSON.stringify(good)).not.toContain(f.fake.token);
      expect((await f.ask('connect', { record: good })).connection).toBe('connected');
      await expectCode(() => f.ask('connect', { record: good }), 'deploy-refused');
      expect(JSON.stringify(await f.ask('status'))).not.toContain(f.fake.token);
    } finally { await f.control.close(); }
  });

  test('a restore request names the target and both versions', async () => {
    const f = await fixture();
    try {
      await f.ask('connect', { record: await f.record() });
      const first = await f.service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'a'.repeat(40), expectedBaseUrl: f.config.live.baseUrl });
      const second = await f.service.deploy({ snapshot: snapshotOf({ ...CLEAN_SITE, 'posts/first.html': '<html>2</html>' }), commit: 'b'.repeat(40),
        expectedBaseUrl: f.config.live.baseUrl });
      const subject = { site: 'cyberchief', target: f.fake.target, expectedActive: second.versionId, restore: first.versionId };
      expect(() => validateAdminIntent(f.intent('public-deploy-rollback', { site: 'cyberchief' }))).toThrow();
      const restored = await f.ask('rollback', { record: { intent: f.intent('public-deploy-rollback', subject), signature: 'signed' } });
      expect(restored.live.versionId).toBe(first.versionId);
      // Delivered again later, after the state moved on: refused.
      await expectCode(() => f.ask('rollback', { record: { intent: f.intent('public-deploy-rollback', subject), signature: 'signed' } }),
        'public-deploy-version-mismatch');
    } finally { await f.control.close(); }
  });
});

describe('the node\'s public phase only asks the publisher', () => {
  async function phase(upTo = 'completed') {
    const root = await temporary('phase');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const job = await completedJob(root, config, gatekeeper(), 'c'.repeat(40), { upTo });
    return { root, config, ...job };
  }

  test('live, queued, failed and superseded outcomes are recorded and never change the completed job', async () => {
    const f = await phase();
    const run = (deployPublic) => runPublicPhase({ config: f.config, context: f.context, jobId: f.jobId }, { deployPublic });
    expect(await run(async () => ({ state: 'queued', jobId: f.jobId }))).toMatchObject({ state: 'public-queued' });
    expect(await run(async () => { throw new OwnerAlphaError('public-deploy-unauthorized', 'reconnect'); }))
      .toMatchObject({ state: 'public-deploy-failed', code: 'public-deploy-unauthorized', attempts: 2 });
    expect((await loadDurableJob(f.context, f.jobId)).state).toBe('completed');
    const seen = [];
    const live = await resumePublicPhase({ config: f.config, context: f.context }, { deployPublic: async (input) => {
      seen.push(input);
      return { state: 'public-live', commit: 'c'.repeat(40), versionId: 'v2', previousVersionId: 'v1', confirmedPages: ['index.html'] };
    } });
    expect(live).toMatchObject({ state: 'public-live', versionId: 'v2', attempts: 3 });
    expect(seen).toEqual([{ socketPath: f.config.publisher.socketPath, jobId: f.jobId }]);
    expect((await readPublicRecord(f.context, f.jobId)).state).toBe('public-live');
    expect(await run(async () => { throw new Error('must not run'); })).toMatchObject({ state: 'public-live' });
  });

  test('a superseded job is recorded as such; a job that is not completed has no public phase', async () => {
    const f = await phase();
    expect(await runPublicPhase({ config: f.config, context: f.context, jobId: f.jobId }, {
      deployPublic: async () => { throw new OwnerAlphaError('public-deploy-superseded', 'newer'); } })).toMatchObject({ state: 'superseded' });
    const g = await phase('rebuilding-local');
    expect(await runPublicPhase({ config: g.config, context: g.context, jobId: g.jobId }, {
      deployPublic: async () => { throw new Error('must not run'); } })).toBeNull();
  });
});
