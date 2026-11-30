// One step of the two-account public deploy test (public-deploy.sh). Each
// step runs as one account: the node (job records) or the publisher (mirror,
// renderer, credential, build and deploy). Prints one JSON line.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createJsonArtifactOnce } from '../../src/artifacts.js';
import { computePolicyRevision, validateOwnerAlphaConfig } from '../../src/config.js';
import { initializeDurableJob, transitionDurableJob } from '../../src/job-state.js';
import { pipelineArtifactPaths } from '../../src/pipeline.js';
import { createPublicDeploy } from '../../src/publisher/public-deploy/index.js';
import { createPublicJobDeployer } from '../../src/publisher/public-deploy/job.js';
import cloudflare from '../../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { PINNED_QUARTZ_COMMIT } from '../../src/quartz-renderer.js';
import { createConfiguredRenderer, rendererTreeDigest } from '../../src/renderer-slot.js';
import { createPublisherStoreContext, defineStoreContext } from '../../src/store.js';
import { ed25519FromSeed, receiptBody, signStatement } from '../../../../packages/signed-intent/src/index.js';
import { createFakeCloudflare } from '../fake-cloudflare.js';

const PROJECT = '/mnt/project';
const PUBLISHER = '/mnt/publisher';
const SHARED = '/mnt/shared';
const JOB = 'OA-two-uid-1';
const BUILD = `#!/usr/bin/env bash
set -euo pipefail
content="$1"; out="$2"
mkdir -p "$out/pub"
printf '<!doctype html><html><body><a href="/pub/Page">Page</a></body></html>' > "$out/index.html"
printf '<!doctype html><html><body>%s</body></html>' "$(cat "$content/pub/Page.md")" > "$out/pub/Page.html"
printf 'mode=%s origin=%s uid=%s' "\${CYBERBASER_EDIT_LINK_MODE:-}" "\${CYBERBASER_OWNER_ORIGIN:-}" "$(id -u)" > "$PWD/build-env.txt"
`;

const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

async function config() {
  const raw = JSON.parse(await readFile(new URL('../../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.repository.checkout = path.join(PROJECT, 'vault');
  raw.live = { baseUrl: 'https://cyberchief.example/' };
  raw.workflow = { provider: 'private-site', branch: raw.repository.branch };
  raw.publisher = { socketPath: path.join(PUBLISHER, 'run', 'publisher.sock'), mirror: path.join(PUBLISHER, 'mirror.git') };
  raw.publicSite = { provider: 'cloudflare-workers-assets' };
  const renderer = path.join(PUBLISHER, 'renderer');
  raw.renderer = { name: 'cyberchief', directory: renderer, quartzCommit: PINNED_QUARTZ_COMMIT, fingerprint: ['build'],
    ...(process.env.RENDERER_DIGEST ? { digest: process.env.RENDERER_DIGEST } : {}) };
  return raw;
}

const storeOf = (cfg) => defineStoreContext({ projectRoot: PROJECT, workspaceRoot: path.join(PROJECT, cfg.workspace.root),
  storeRoot: path.join(PROJECT, cfg.workspace.store) });

async function main(step) {
  if (step === 'mirror') {
    const branch = (await config()).repository.branch;
    const vault = path.join(PUBLISHER, 'vault-src');
    await mkdir(path.join(vault, 'pub'), { recursive: true });
    await writeFile(path.join(vault, 'publish.yml'), 'allow:\n  - "pub/**"\n');
    await writeFile(path.join(vault, 'pub', 'Page.md'), '# Page\n\nApproved words.\n');
    git(vault, 'init', '-q', '-b', branch);
    git(vault, 'add', '-A');
    git(vault, 'commit', '-q', '-m', 'first');
    git(PUBLISHER, 'init', '-q', '--bare', 'mirror.git');
    git(PUBLISHER, '--git-dir', 'mirror.git', 'fetch', '-q', vault, `+refs/heads/${branch}:refs/heads/${branch}`);
    const commit = git(vault, 'rev-parse', 'HEAD');
    await writeFile(path.join(SHARED, 'commit'), commit, { mode: 0o640 });
    // The renderer package, installed for the publisher's own account.
    const renderer = path.join(PUBLISHER, 'renderer');
    await mkdir(renderer, { mode: 0o700 });
    await writeFile(path.join(renderer, 'build'), BUILD, { mode: 0o700 });
    await writeFile(path.join(SHARED, 'renderer-digest'), await rendererTreeDigest(renderer), { mode: 0o640 });
    say({ step, commit });
    return;
  }
  const cfgRaw = await config();
  const pinned = async () => validateOwnerAlphaConfig({ ...cfgRaw, renderer: { ...cfgRaw.renderer,
    digest: (await readFile(path.join(SHARED, 'renderer-digest'), 'utf8')).trim() } });
  if (step === 'node-job') {
    const commit = (await readFile(path.join(SHARED, 'commit'), 'utf8')).trim();
    await mkdir(path.join(PROJECT, 'vault'), { mode: 0o750 });
    for (const dir of ['.workspace', '.workspace/owner-alpha']) await mkdir(path.join(PROJECT, dir), { mode: 0o750 });
    git(PROJECT, 'init', '-q');
    await writeFile(path.join(PROJECT, '.gitignore'), '.workspace/\n');
    const cfg = await pinned();
    const context = storeOf(cfg);
    const options = { maxBytes: cfg.limits.maxArtifactBytes };
    const at = '2026-11-30T10:00:00.000Z';
    await initializeDurableJob(context, { jobId: JOB, policyRevision: computePolicyRevision(cfg), at, ...options });
    for (const next of ['preflighting', 'checking', 'rendering', 'ready-to-apply', 'applying', 'source-applied', 'committing', 'committed',
      'pushing']) await transitionDurableJob(context, JOB, next, { at, reason: 'fixture', ...options });
    await createJsonArtifactOnce(context, pipelineArtifactPaths(JOB).committed, { schemaVersion: 1, artifactType: 'owner-alpha-committed-effect',
      jobId: JOB, result: { status: 'committed', commit } }, options);
    say({ step, uid: process.getuid() });
    return;
  }
  if (step === 'publisher-push') {
    // The publisher's push: its own signed receipt in the shared job record.
    const commit = (await readFile(path.join(SHARED, 'commit'), 'utf8')).trim();
    const cfg = await pinned();
    const context = await createPublisherStoreContext(storeOf(cfg), cfg.repository.checkout);
    const seed = randomBytes(32);
    await writeFile(path.join(PUBLISHER, 'seed'), seed, { mode: 0o600 });
    const body = receiptBody({ intentDigest: 'a'.repeat(64), keyId: 'b'.repeat(64), provider: 'device', commit, remote: cfg.repository.remote.url,
      branch: cfg.repository.branch, remoteHeadBefore: commit, remoteHeadAfter: commit, at: 1 });
    await createJsonArtifactOnce(context, pipelineArtifactPaths(JOB).pushed, { schemaVersion: 1, artifactType: 'owner-alpha-pushed-effect', jobId: JOB,
      result: { status: 'pushed', commit, remoteRef: commit, branch: cfg.repository.branch, remote: cfg.repository.remote.name,
        publisherReceiptBase64: Buffer.from(JSON.stringify({ body, signature: signStatement(body, seed) })).toString('base64') } },
      { maxBytes: cfg.limits.maxArtifactBytes });
    say({ step, uid: process.getuid() });
    return;
  }
  if (step === 'node-complete') {
    const cfg = await pinned();
    const context = storeOf(cfg);
    for (const next of ['pushed', 'discovering-run', 'run-bound', 'monitoring-deployment', 'deployment-succeeded', 'verifying-live',
      'live-confirmed', 'rebuilding-local', 'completed']) {
      await transitionDurableJob(context, JOB, next, { at: '2026-11-30T10:00:00.000Z', reason: 'fixture', maxBytes: cfg.limits.maxArtifactBytes });
    }
    say({ step, uid: process.getuid() });
    return;
  }
  if (step === 'publisher-deploy') {
    const cfg = await pinned();
    const context = await createPublisherStoreContext(storeOf(cfg), cfg.repository.checkout);
    const seed = await readFile(path.join(PUBLISHER, 'seed'));
    const publisher = Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex');
    const fake = createFakeCloudflare({ publicBaseUrl: cfg.live.baseUrl });
    const directory = path.join(PUBLISHER, 'deploy');
    const service = await createPublicDeploy({ directory, providerName: cloudflare.name, http: fake.http, sleep: async () => {}, liveDelayMs: 0 });
    await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: cfg.live.baseUrl });
    const mirror = { head: async () => ({ branch: cfg.repository.branch, head: git(PUBLISHER, '--git-dir', 'mirror.git', 'rev-parse', `refs/heads/${cfg.repository.branch}`) }) };
    const deployJob = createPublicJobDeployer({ config: cfg, context, service, mirror, ownerKeys: { publisher },
      workDirectory: path.join(PUBLISHER, 'public-build'), render: createConfiguredRenderer(cfg.renderer, { launcher: '/opt/bun/render-offline' }) });
    const live = await deployJob(JOB);
    const deployStat = await stat(directory);
    const credentialStat = await stat(path.join(directory, 'credential.json'));
    say({ step, uid: process.getuid(), state: live.state, commit: live.commit, page: Buffer.from(fake.serve('/pub/Page').body).toString(),
      deployMode: deployStat.mode & 0o777, deployUid: deployStat.uid, credentialMode: credentialStat.mode & 0o777,
      scratchLeft: (await readdir(path.join(PUBLISHER, 'public-build'))).length });
    return;
  }
  if (step === 'node-probe') {
    let credential = 'readable';
    try { await readFile(path.join(PUBLISHER, 'deploy', 'credential.json')); } catch (error) { credential = error.code; }
    let home = 'listable';
    try { await readdir(PUBLISHER); } catch (error) { home = error.code; }
    say({ step, uid: process.getuid(), credential, home });
  }
}

main(process.argv[2]).catch((error) => { say({ step: process.argv[2], error: error?.code ?? String(error?.message ?? error), syscall: error?.syscall, path: error?.path, detail: error?.details }); process.exit(1); });
