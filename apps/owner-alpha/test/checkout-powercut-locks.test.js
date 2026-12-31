// Tests startup cleanup of stale Git lock files in a node-owned checkout
// (shared helper with mirror.js) and recovery from half-finished commits:
//   - Distinguishes exclusively node-owned mirror checkouts from owner-shared
//     desktop checkouts, worktree .git pointers, symlinks, hard-linked files,
//     world-writable checkouts, and active mutation-lock holders.
//   - Recovers cleanly from power cuts at all three commit points:
//     (1) just after index.lock is created during `git add`
//     (2) just before `git commit` writes the commit (staged + HEAD.lock/ref lock)
//     (3) just after `git commit` writes HEAD, before committed.json is written
//     publishing the exact commit once and still refusing unrelated dirty edits.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadOwnerAlphaConfig } from '../src/config.js';
import { acquireFileLock } from '../src/flock.js';
import { clearStaleCheckoutLocks, isNodeManagedCheckout } from '../src/git-locks.js';
import { loadDurableJob } from '../src/job-state.js';
import { createSaveHandler, PIPELINE_MUTATION_LOCK, pipelineArtifactPaths } from '../src/pipeline.js';
import { runOwnerAlphaServer } from '../src/server.js';
import { assertCheckoutReady } from '../src/source.js';
import { prepareStore, storeContextFromConfig } from '../src/store.js';
import { expectRejected } from './async-assert.js';

const cleanup = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function exists(target) {
  return (await lstat(target).catch(() => null)) !== null;
}

async function makeFixture({ withMirror = true, jobId = 'OA-commit-cut' } = {}) {
  const projectRoot = await mkdtemp(path.join(await realpath(os.tmpdir()), 'oa-checkout-lock-'));
  cleanup.push(() => rm(projectRoot, { recursive: true, force: true }));
  const checkout = path.join(projectRoot, 'notes');
  const mirror = path.join(projectRoot, 'mirror.git');
  const socketPath = path.join(projectRoot, 'publisher.sock');
  const configFile = path.join(projectRoot, 'config.json');
  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.repository = { ...raw.repository, checkout, remote: { name: 'origin', url: 'https://github.com/example/fixture.git' } };
  raw.owner.identity = 'example';
  raw.workflow.repository = 'example/fixture';
  raw.live.baseUrl = 'https://example.github.io/fixture/';
  if (withMirror) raw.publisher = { mirror, socketPath };
  else delete raw.publisher;
  await writeFile(configFile, JSON.stringify(raw), { mode: 0o600 });
  const config = await loadOwnerAlphaConfig(configFile);
  const context = storeContextFromConfig(config, projectRoot);

  const git = (...args) => execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8' }).trim();
  const notes = (...args) => git('-C', checkout, ...args);
  git('init', '-q', '--template=');
  await writeFile(path.join(projectRoot, '.gitignore'), '.workspace/\n');
  git('init', '-q', '-b', 'main', '--template=', checkout);
  notes('config', 'user.name', 'Fixture');
  notes('config', 'user.email', 'fixture@example.invalid');
  notes('config', 'commit.gpgSign', 'false');
  notes('remote', 'add', 'origin', raw.repository.remote.url);
  await mkdir(path.join(checkout, 'Notes'));
  await writeFile(path.join(checkout, 'Notes/Page.md'), '# Note\n\nOld value.\n');
  await writeFile(path.join(checkout, 'publish.yml'), 'allow:\n  - "Notes/**"\n');
  notes('add', '.');
  notes('commit', '-qm', 'Fixture base');
  if (withMirror) git('clone', '-q', '--bare', '--', checkout, mirror);
  await prepareStore(context);

  const base = notes('rev-parse', 'HEAD');
  return { projectRoot, checkout, mirror, socketPath, configFile, config, context, git, notes, base, jobId };
}

test('distinguishes node-owned managed checkouts from desktop checkouts, unsafe paths, symlinks, and active locks', async () => {
  // 1. Standalone desktop checkout (no publisher.mirror): NEVER cleared.
  const desktop = await makeFixture({ withMirror: false });
  const desktopLock = path.join(desktop.checkout, '.git', 'index.lock');
  await writeFile(desktopLock, 'owner-git-in-progress', { mode: 0o600 });
  expect(await isNodeManagedCheckout({ config: desktop.config })).toBe(false);
  expect(await clearStaleCheckoutLocks({ config: desktop.config, storeContext: desktop.context }))
    .toEqual({ managed: false, cleared: [] });
  expect(await exists(desktopLock)).toBe(true);

  // 2. Managed mirror-backed checkout: respects active mutation lock, refuses
  //    symlinks / hard-linked locks / non-lock files, and clears owned stale locks.
  const managed = await makeFixture({ withMirror: true });
  const gitDir = path.join(managed.checkout, '.git');
  await mkdir(path.join(gitDir, 'refs', 'heads', 'topic'), { recursive: true });
  const regularLocks = [
    path.join(gitDir, 'index.lock'),
    path.join(gitDir, 'HEAD.lock'),
    path.join(gitDir, 'config.lock'),
    path.join(gitDir, 'packed-refs.lock'),
    path.join(gitDir, 'refs', 'heads', 'main.lock'),
    path.join(gitDir, 'refs', 'heads', 'topic', 'sub.lock'),
  ];
  for (const file of regularLocks) await writeFile(file, '', { mode: 0o600 });
  const nonLock = path.join(gitDir, 'keep-me');
  await writeFile(nonLock, 'keep', { mode: 0o600 });
  const outsideFile = path.join(managed.projectRoot, 'outside-secret');
  await writeFile(outsideFile, 'do-not-delete', { mode: 0o600 });
  const symlinkLock = path.join(gitDir, 'refs', 'heads', 'symlinked.lock');
  await symlink(outsideFile, symlinkLock);
  const hardTarget = path.join(managed.projectRoot, 'hard-target');
  await writeFile(hardTarget, 'linked', { mode: 0o600 });
  const hardLock = path.join(gitDir, 'refs', 'heads', 'hardlinked.lock');
  await link(hardTarget, hardLock);

  // While another node process holds PIPELINE_MUTATION_LOCK, fail closed and leave all locks intact.
  const activeLock = await acquireFileLock(managed.context, PIPELINE_MUTATION_LOCK);
  try {
    await expectRejected(
      clearStaleCheckoutLocks({ config: managed.config, storeContext: managed.context }),
      { code: 'lock-busy' },
    );
    expect(await exists(regularLocks[0])).toBe(true);
  } finally {
    await activeLock.release();
  }

  // World-writable checkout is not exclusively node-owned -> untouched.
  await chmod(managed.checkout, 0o777);
  expect(await isNodeManagedCheckout({ config: managed.config })).toBe(false);
  expect(await clearStaleCheckoutLocks({ config: managed.config, storeContext: managed.context }))
    .toEqual({ managed: false, cleared: [] });
  expect(await exists(regularLocks[0])).toBe(true);
  await chmod(managed.checkout, 0o750);

  // Now exclusively node-owned and unlocked: only the regular single-link .lock files are cleared.
  expect(await isNodeManagedCheckout({ config: managed.config })).toBe(true);
  const result = await clearStaleCheckoutLocks({ config: managed.config, storeContext: managed.context });
  expect(result.managed).toBe(true);
  expect(result.cleared).toEqual([
    'HEAD.lock',
    'config.lock',
    'index.lock',
    'packed-refs.lock',
    'refs/heads/main.lock',
    'refs/heads/topic/sub.lock',
  ]);
  for (const file of regularLocks) expect(await exists(file)).toBe(false);
  expect(await exists(nonLock)).toBe(true);
  expect(await exists(symlinkLock)).toBe(true);
  expect(await exists(outsideFile)).toBe(true);
  expect(await exists(hardLock)).toBe(true);

  // Worktree `.git` file (not a real directory) is refused and untouched.
  const wtCheckout = path.join(managed.projectRoot, 'wt-checkout');
  await mkdir(wtCheckout, { mode: 0o750 });
  await writeFile(path.join(wtCheckout, '.git'), `gitdir: ${gitDir}\n`, { mode: 0o600 });
  const wtConfig = { ...managed.config, repository: { ...managed.config.repository, checkout: wtCheckout } };
  expect(await isNodeManagedCheckout({ config: wtConfig })).toBe(false);
});

async function runCommitCutScenario(cutPoint) {
  const f = await makeFixture({ withMirror: true, jobId: `OA-cut-${cutPoint}` });
  const edited = `# Note\n\nUpdated value (${cutPoint}).\n`;
  let pushRequests = 0;
  let allowPush = false;
  const pushedCommits = [];

  // Fake publisher socket: initially refuses with owner-approval-missing so
  // recovery parks in awaiting-approval; once allowPush=true, pushes exact
  // commit to mirror once and writes pushed.json (matching production).
  const publisher = net.createServer((socket) => socket.once('data', async (chunk) => {
    const req = JSON.parse(chunk.toString('utf8').trim());
    pushRequests += 1;
    if (!allowPush) {
      socket.end('{"ok":false,"code":"owner-approval-missing"}\n');
      return;
    }
    const paths = pipelineArtifactPaths(req.jobId);
    const committedFile = path.join(f.context.storeRoot, paths.committed);
    const committed = JSON.parse(await readFile(committedFile, 'utf8')).result;
    const mirrorHeadBefore = f.git('-C', f.mirror, 'rev-parse', 'main');
    if (mirrorHeadBefore !== committed.commit) {
      f.notes('push', '-q', f.mirror, `${committed.commit}:refs/heads/main`);
      pushedCommits.push(committed.commit);
    }
    const pushedPath = path.join(f.context.storeRoot, paths.pushed);
    await writeFile(pushedPath, `${JSON.stringify({
      schemaVersion: 1,
      artifactType: 'owner-alpha-pushed-effect',
      jobId: req.jobId,
      result: {
        status: mirrorHeadBefore === committed.commit ? 'already-pushed' : 'pushed',
        commit: committed.commit,
        remote: 'origin',
        branch: 'main',
        remoteRef: committed.commit,
      },
    })}\n`, { mode: 0o600 });
    socket.end('{"ok":true,"status":"pushed"}\n');
  }));
  await new Promise((resolve, reject) => publisher.once('error', reject).listen(f.socketPath, resolve));
  cleanup.push(() => new Promise((resolve) => publisher.close(resolve)));

  // Drive a real job right up to the exact cut point inside `committing`.
  const gitDir = path.join(f.checkout, '.git');
  const handler = createSaveHandler({
    config: f.config,
    context: f.context,
    projectRoot: f.projectRoot,
    dependencies: {
      runPreApplyChecks: async () => ({ ok: true, rendered: { witnesses: { old: 'Old value.', new: `Updated value (${cutPoint}).` } } }),
      commitAppliedCandidate: async ({ checkout, application, branch, commitMessagePrefix }) => {
        if (cutPoint === 'after-index-lock') {
          // Power cut right after git created index.lock during `git add`.
          await writeFile(path.join(gitDir, 'index.lock'), '', { mode: 0o600 });
        } else if (cutPoint === 'before-commit-written') {
          // `git add` completed (staged M ), power cut right before commit object/ref written.
          f.notes('add', '--', application.sourcePath);
          await writeFile(path.join(gitDir, 'HEAD.lock'), '', { mode: 0o600 });
          await writeFile(path.join(gitDir, 'refs', 'heads', `${branch}.lock`), '', { mode: 0o600 });
        } else if (cutPoint === 'after-commit-written') {
          // `git add` + `git commit` wrote HEAD, power cut right before committed.json persisted.
          f.notes('add', '--', application.sourcePath);
          f.notes('commit', '--no-gpg-sign', '-qm', `${commitMessagePrefix} ${application.sourcePath}`);
          await writeFile(path.join(gitDir, 'HEAD.lock'), '', { mode: 0o600 });
        }
        // Abort cleanly without transitioning out of `committing`, simulating SIGKILL.
        throw new Error('SIMULATED_POWER_CUT');
      },
    },
  });

  // Start the edit; suppress pipeline failure transition by restoring `committing`
  // state exactly as SIGKILL leaves it on disk (no failure transition written).
  const statePath = path.join(f.context.storeRoot, `jobs/${f.jobId}/state.json`);
  const save = handler.startEdit({
    jobId: f.jobId,
    renderer: { relativePath: 'Notes/Page.md', slug: 'Notes/Page' },
    editedText: edited,
  });
  await save.accepted;
  await save.completion;
  // Rewind the synthetic failure record back to exact `committing` as SIGKILL leaves it.
  const failedState = JSON.parse(await readFile(statePath, 'utf8'));
  const committingHistory = failedState.history.slice(0, -1);
  expect(committingHistory.at(-1).to).toBe('committing');
  await writeFile(statePath, `${JSON.stringify({
    ...failedState,
    state: 'committing',
    revision: committingHistory.at(-1).revision,
    updatedAt: committingHistory.at(-1).at,
    failure: null,
    recovery: {
      classification: 'reconcile-commit',
      automatic: true,
      instruction: 'Recognize the exact expected commit if present; otherwise create it from the reconciled source.',
    },
    history: committingHistory,
  })}\n`, { mode: 0o600 });

  // Reboot real runOwnerAlphaServer: must clear stale locks, accept pending checkout,
  // recover `committing` -> `committed` -> `pushing` -> `awaiting-approval`.
  const runtime = await runOwnerAlphaServer({
    configFile: f.configFile,
    projectRoot: f.projectRoot,
    rebuildSite: async ({ config: siteConfig }) => {
      await assertCheckoutReady(siteConfig);
      throw new Error('must not render the unapproved checkout');
    },
    createUpstreamStatus: () => ({ refresh: async () => {} }),
    startServers: () => ({ readerOrigin: 'http://127.0.0.1:4318', stop() {} }),
  });
  cleanup.push(() => runtime.stop(true));

  const recovered = await runtime.recovery;
  expect(recovered).toMatchObject([{ jobId: f.jobId, state: 'awaiting-approval' }]);
  expect(await exists(path.join(gitDir, 'index.lock'))).toBe(false);
  expect(await exists(path.join(gitDir, 'HEAD.lock'))).toBe(false);
  expect(await exists(path.join(gitDir, 'refs', 'heads', 'main.lock'))).toBe(false);

  const expectedCommit = f.notes('rev-parse', 'HEAD');
  expect(expectedCommit).not.toBe(f.base);
  expect(f.notes('rev-parse', 'HEAD^')).toBe(f.base);
  expect(f.notes('status', '--porcelain=v1')).toBe('');
  expect(pushRequests).toBe(1);
  expect(pushedCommits).toEqual([]);

  // Now simulate owner approval arriving: resume the job and confirm EXACTLY 1 push.
  allowPush = true;
  const resumeHandler = createSaveHandler({
    config: f.config,
    context: f.context,
    projectRoot: f.projectRoot,
    dependencies: {
      discoverDeploymentRun: async () => ({ runId: 1 }),
      monitorDeploymentRun: async () => ({ conclusion: 'success', commit: expectedCommit }),
      confirmLivePage: async () => ({ verified: true, applicationSha: expectedCommit, url: 'https://example.github.io/fixture/Notes/Page' }),
      rebuildLocal: async () => ({ rebuilt: true }),
    },
  });
  // Write a synthetic owner-approval artifact so `awaiting-approval` advances to `pushing`.
  const approvalFile = path.join(f.context.storeRoot, pipelineArtifactPaths(f.jobId).ownerApproval);
  await mkdir(path.dirname(approvalFile), { recursive: true });
  await writeFile(approvalFile, JSON.stringify({
    schemaVersion: 1,
    artifactType: 'owner-alpha-owner-approval',
    jobId: f.jobId,
    result: { ok: true },
  }), { mode: 0o600 });

  const done = await resumeHandler.resumeJob({ jobId: f.jobId });
  expect(done.state).toBe('completed');
  expect(pushedCommits).toEqual([expectedCommit]);
  expect(f.git('-C', f.mirror, 'rev-parse', 'main')).toBe(expectedCommit);
  expect((await loadDurableJob(f.context, f.jobId)).state).toBe('completed');
}

test('half-finished commit recovers cleanly when power cuts right after index.lock is created', () => runCommitCutScenario('after-index-lock'), 20_000);
test('half-finished commit recovers cleanly when power cuts right before commit is written', () => runCommitCutScenario('before-commit-written'), 20_000);
test('half-finished commit recovers cleanly when power cuts right after commit is written', () => runCommitCutScenario('after-commit-written'), 20_000);

test('node startup still refuses an unrecorded dirty checkout even with mirror configured', async () => {
  const f = await makeFixture({ withMirror: true });
  await writeFile(path.join(f.checkout, 'Notes/Page.md'), '# Note\n\nUnrecorded dirty edit.\n');
  await expectRejected(
    runOwnerAlphaServer({
      configFile: f.configFile,
      projectRoot: f.projectRoot,
      rebuildSite: async ({ config: siteConfig }) => { await assertCheckoutReady(siteConfig); },
      createUpstreamStatus: () => ({ refresh: async () => {} }),
      startServers: () => ({ readerOrigin: 'http://127.0.0.1:4318', stop() {} }),
    }),
    { code: 'checkout-not-clean' },
  );
});
