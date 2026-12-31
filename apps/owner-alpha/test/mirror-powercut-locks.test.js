// Power-cut hazard: if SIGKILL hits the publisher while Git updates notes.git,
// Git can leave HEAD.lock, config.lock, packed-refs.lock or refs/heads/*.lock.
// createMirror() must clear stale publisher-owned lock files on startup instead
// of refusing startup forever with publisher-unsafe-mirror or failing future fetches.
import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMirror } from '../src/publisher/mirror.js';
import { removeTree } from '../src/safe-remove.js';
import { expectRejected } from './async-assert.js';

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

test('createMirror recovers from stale Git .lock files left by a power cut and refuses unexpected files or symlinks', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-mirror-lock-')));
  await chmod(root, 0o700);
  clean.push(() => removeTree(root));

  const upstream = path.join(root, 'upstream.git');
  const seed = path.join(root, 'seed');
  await mkdir(seed, { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(path.join(seed, 'README.md'), '# Seed\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed');
  const head1 = git(seed, 'rev-parse', 'HEAD');
  git(root, 'init', '-q', '--bare', upstream);
  git(seed, 'push', '-q', upstream, 'main:refs/heads/main');

  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { mode: 0o700 });
  await writeFile(path.join(binDir, 'git'), `#!/usr/bin/env bash
set -euo pipefail
args=()
for a in "$@"; do
  if [ "$a" = "https://github.com/lab-owner/lab-notes.git" ]; then
    args+=(${JSON.stringify(upstream)})
  elif [ "$a" = "protocol.file.allow=never" ]; then
    args+=("protocol.file.allow=always")
  else
    args+=("$a")
  fi
done
exec /usr/bin/git "\${args[@]}"
`, { mode: 0o700 });

  const forgeAccess = {
    boundCredential: async () => ({
      repository: 'lab-owner/lab-notes',
      remoteUrl: 'https://github.com/lab-owner/lab-notes.git',
      username: 'x-access-token',
      password: 'synthetic-password',
    }),
  };
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };
  const parent = path.join(root, 'parent');
  await mkdir(parent, { mode: 0o750 });
  const mirrorDir = path.join(parent, 'notes.git');

  const first = await createMirror({ directory: mirrorDir, uid: process.getuid(), forgeAccess, environment: env });
  expect((await first.refresh()).head).toBe(head1);

  // Simulate a power cut leaving Git lock files behind in notes.git.
  await writeFile(path.join(mirrorDir, 'HEAD.lock'), 'ref: refs/heads/main\n', { mode: 0o600 });
  await writeFile(path.join(mirrorDir, 'config.lock'), '', { mode: 0o600 });
  await writeFile(path.join(mirrorDir, 'packed-refs.lock'), '', { mode: 0o600 });
  await writeFile(path.join(mirrorDir, 'refs', 'heads', 'main.lock'), '', { mode: 0o600 });

  // Advance upstream so the restarted mirror must actually update refs/heads/main.
  await writeFile(path.join(seed, 'README.md'), '# Seed 2\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed 2');
  const head2 = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', upstream, 'main:refs/heads/main');

  // Restarted mirror clears the stale locks and refreshes cleanly.
  const recovered = await createMirror({ directory: mirrorDir, uid: process.getuid(), forgeAccess, environment: env });
  expect((await recovered.head()).head).toBe(head1);
  expect((await recovered.refresh()).head).toBe(head2);

  // Security check: a symlink named HEAD.lock or an arbitrary unexpected file is still refused!
  await symlink(path.join(root, 'seed', 'README.md'), path.join(mirrorDir, 'HEAD.lock'));
  await expectRejected(createMirror({ directory: mirrorDir, uid: process.getuid(), forgeAccess, environment: env }), { code: 'publisher-unsafe-mirror' });
}, 30_000);
