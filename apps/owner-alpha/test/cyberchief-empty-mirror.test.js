// Answers the mirror question from real code and verifies the empty-mirror fix:
//   - push.git (layout.publisherRepository) is required to have NO refs and NO
//     objects; createIsolatedPush refuses to start if push.git is non-empty.
//   - Publish current version reads layout.mirror (notes.git, config.publisher.mirror),
//     NOT push.git.
//   - When notes.git is empty, status stays offline (head: null), while
//     redeploy-challenge has the publisher fetch config.repository.branch from
//     config.repository.remote.url using its existing forge access, check the
//     repository, branch and commit object, populate notes.git, and report the head.
//   - Wrong repository or missing branch is refused with publication-evidence-missing.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { startOwnerServices } from '../src/publisher/owner-services.js';
import { createMirror } from '../src/publisher/mirror.js';
import { createIsolatedPush } from '../src/publisher/repository.js';
import { createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicJobDeployer } from '../src/publisher/public-deploy/job.js';
import { removeTree } from '../src/safe-remove.js';
import { expectRejected } from './async-assert.js';
import { createFakeCloudflare } from './fake-cloudflare.js';

const example = JSON.parse(await Bun.file(new URL('../owner-alpha.example.json', import.meta.url)).text());
const clean = [];
afterEach(async () => { for (const dispose of clean.splice(0).reverse()) await dispose(); });

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  },
}).trim();

async function makeEmptyMirrorFixture({
  configuredRepo = 'cybersader/cyberchief',
  boundRepo = 'cybersader/cyberchief',
  configuredBranch = 'main',
  remoteBranches = ['main'],
  defaultBranch = 'main',
} = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-mirror-fix-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));

  // push.git is prepared with zero refs and zero objects.
  const checkout = path.join(root, 'checkout');
  await mkdir(path.join(checkout, '.git', 'objects'), { recursive: true });
  const pushGit = path.join(root, 'push.git');
  await createIsolatedPush({ repository: pushGit, checkout, uid: process.getuid() });

  // Upstream fake GitHub remote.
  const upstreamRemote = path.join(root, 'github-remote.git');
  const seed = path.join(root, 'seed');
  await mkdir(path.join(seed, 'pub'), { recursive: true });
  git(seed, 'init', '-q', '-b', defaultBranch);
  await writeFile(path.join(seed, 'publish.yml'), 'allow:\n  - "pub/**"\n');
  await writeFile(path.join(seed, 'pub', 'Hello.md'), '# Hello\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', `Commit on ${defaultBranch}`);
  const heads = { [defaultBranch]: git(seed, 'rev-parse', 'HEAD') };
  git(root, 'init', '-q', '--bare', upstreamRemote);
  git(seed, 'push', '-q', upstreamRemote, `${defaultBranch}:refs/heads/${defaultBranch}`);
  for (const branch of remoteBranches) {
    if (branch === defaultBranch) continue;
    git(seed, 'checkout', '-q', '-b', branch);
    await writeFile(path.join(seed, 'pub', 'Hello.md'), `# Hello from ${branch}\n`);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', `Commit on ${branch}`);
    heads[branch] = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'push', '-q', upstreamRemote, `${branch}:refs/heads/${branch}`);
  }
  git(root, '--git-dir', upstreamRemote, 'symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`);

  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { mode: 0o700 });
  const gitShim = path.join(binDir, 'git');
  await writeFile(gitShim, `#!/usr/bin/env bash
set -euo pipefail
args=()
for a in "$@"; do
  if [ "$a" = "https://github.com/${boundRepo}.git" ]; then
    args+=(${JSON.stringify(upstreamRemote)})
  elif [ "$a" = "protocol.file.allow=never" ]; then
    args+=("protocol.file.allow=always")
  else
    args+=("$a")
  fi
done
exec /usr/bin/git "\${args[@]}"
`, { mode: 0o700 });

  let credentialCalls = 0;
  const forgeAccess = {
    boundCredential: async () => {
      credentialCalls += 1;
      return {
        repository: boundRepo,
        remoteUrl: `https://github.com/${boundRepo}.git`,
        username: 'x-access-token',
        password: 'synthetic-password',
      };
    },
  };

  const mirrorParent = path.join(root, 'mirror-parent');
  await mkdir(mirrorParent, { mode: 0o750 });
  const mirrorDir = path.join(mirrorParent, 'notes.git');
  const mirror = await createMirror({
    directory: mirrorDir,
    uid: process.getuid(),
    forgeAccess,
    environment: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });

  const ipcDir = path.join(root, 'ipc');
  await mkdir(ipcDir, { mode: 0o700 });
  const socketPath = path.join(ipcDir, 'pub.sock');
  const owners = await startOwnerServices({
    owners: { directory: path.join(root, 'owners'), checkpointDirectory: path.join(root, 'ck') },
    socketPath,
    log: () => {},
  });
  clean.push(() => owners.close());

  const fakeCf = createFakeCloudflare({ publicBaseUrl: 'https://cyberchief.example/' });
  const service = await createPublicDeploy({
    directory: path.join(root, 'deploy'),
    providerName: 'cloudflare-workers-assets',
    expectedBaseUrl: 'https://cyberchief.example/',
    http: fakeCf.http,
    sleep: async () => {},
    liveDelayMs: 0,
  });
  await service.saveCredential({ token: fakeCf.token, target: fakeCf.target, publicBaseUrl: 'https://cyberchief.example/' });

  const config = validateOwnerAlphaConfig({
    ...example,
    repository: {
      ...example.repository,
      checkout,
      remote: { name: 'origin', url: `https://github.com/${configuredRepo}.git` },
      branch: configuredBranch,
    },
    workflow: { provider: 'private-site', branch: configuredBranch },
    live: { baseUrl: 'https://cyberchief.example/' },
    publisher: { socketPath, mirror: mirrorDir },
    publicSite: { provider: 'cloudflare-workers-assets' },
  });
  const deployJob = createPublicJobDeployer({
    config,
    context: null,
    service,
    mirror,
    ownerKeys: owners.ownerKeys,
    workDirectory: path.join(root, 'public-build'),
  });
  const deployControl = await startDeployControl({ socketPath, service, ownerKeys: owners.ownerKeys, site: 'cyberchief', deployJob });
  clean.push(() => deployControl.close());

  return { root, pushGit, mirrorDir, mirror, socketPath, heads, credentialCalls: () => credentialCalls };
}

test('empty notes.git: status stays offline, redeploy-challenge fetches configured branch once and reports head while push.git stays empty', async () => {
  const f = await makeEmptyMirrorFixture();
  expect(await readdir(path.join(f.pushGit, 'refs', 'heads'))).toEqual([]);
  expect(await f.mirror.head()).toBeNull();

  // status never triggers a network fetch.
  const st = await deployRequest({ socketPath: f.socketPath, op: 'status' });
  expect(st.head).toBeNull();
  expect(f.credentialCalls()).toBe(0);

  // redeploy-challenge fetches main into notes.git and returns a signed challenge for that exact head.
  const challenge = await deployRequest({ socketPath: f.socketPath, op: 'redeploy-challenge' });
  expect(challenge.body).toMatchObject({
    site: 'cyberchief',
    commit: f.heads.main,
    subject: 'Commit on main',
  });
  expect(f.credentialCalls()).toBe(1);
  // push.git remains empty by design.
  expect(await readdir(path.join(f.pushGit, 'refs', 'heads'))).toEqual([]);
  expect(await readdir(path.join(f.pushGit, 'objects', 'pack'))).toEqual([]);

  // A second redeploy-challenge reads the populated mirror offline without fetching again.
  const second = await deployRequest({ socketPath: f.socketPath, op: 'redeploy-challenge' });
  expect(second.body.commit).toBe(f.heads.main);
  expect(f.credentialCalls()).toBe(1);
}, 30_000);

test('empty notes.git: fetches a non-default configured branch and refuses wrong repository or missing branch', async () => {
  // 1. Non-default configured branch ("publish") while remote HEAD is "main".
  const fBranch = await makeEmptyMirrorFixture({
    configuredBranch: 'publish',
    remoteBranches: ['main', 'publish'],
    defaultBranch: 'main',
  });
  const ch = await deployRequest({ socketPath: fBranch.socketPath, op: 'redeploy-challenge' });
  expect(ch.body).toMatchObject({ commit: fBranch.heads.publish, subject: 'Commit on publish' });
  expect(ch.body.commit).not.toBe(fBranch.heads.main);

  // 2. Wrong bound repository is refused before writing to the mirror.
  const fWrongRepo = await makeEmptyMirrorFixture({
    configuredRepo: 'cybersader/cyberchief',
    boundRepo: 'other-owner/wrong-repo',
  });
  await expectRejected(deployRequest({ socketPath: fWrongRepo.socketPath, op: 'redeploy-challenge' }), { code: 'publication-evidence-missing' });
  expect(await fWrongRepo.mirror.head()).toBeNull();

  // 3. Configured branch missing on remote is refused.
  const fMissingBranch = await makeEmptyMirrorFixture({
    configuredBranch: 'nonexistent-branch',
    remoteBranches: ['main'],
  });
  await expectRejected(deployRequest({ socketPath: fMissingBranch.socketPath, op: 'redeploy-challenge' }), { code: 'publication-evidence-missing' });
  expect(await fMissingBranch.mirror.head()).toBeNull();
}, 30_000);
