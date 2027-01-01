// Startup cleanup of stale Git .lock files left behind by a power cut or
// SIGKILL during git add, git commit, or git fetch/update-ref.
//
// Shared between the publisher's bare mirror (notes.git) and the node's own
// mirror-managed working checkout (notes/.git). Every path check uses lstat
// and realpath so symlinks, hard-linked files, foreign-owned files, worktree
// .git pointers, and paths outside the target Git directory are never touched.
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from './flock.js';
import { PIPELINE_MUTATION_LOCK } from './pipeline.js';

export const MIRROR_TOP_LOCKS = Object.freeze(['HEAD.lock', 'config.lock', 'packed-refs.lock']);
export const CHECKOUT_TOP_LOCKS = Object.freeze(['index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock']);
const MAX_REF_DEPTH = 8;

function normalizedAbsolute(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value && path.dirname(value) !== '/';
}

function pathsOverlap(a, b) {
  const relAB = path.relative(a, b);
  const relBA = path.relative(b, a);
  return relAB === '' || (!relAB.startsWith(`..${path.sep}`) && relAB !== '..' && !path.isAbsolute(relAB))
    || (!relBA.startsWith(`..${path.sep}`) && relBA !== '..' && !path.isAbsolute(relBA));
}

async function unlinkOwnedLockFile(target, uid) {
  const info = await lstat(target).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isFile() || info.uid !== uid || info.nlink !== 1) return false;
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function clearRefLocks(rootDir, baseDir, uid, cleared, depth = 0) {
  if (depth > MAX_REF_DEPTH) return;
  const info = await lstat(rootDir).catch(() => null);
  if (info === null || info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid) return;
  for (const name of await readdir(rootDir)) {
    const target = path.join(rootDir, name);
    if (name.endsWith('.lock')) {
      if (await unlinkOwnedLockFile(target, uid)) {
        cleared.push(path.relative(baseDir, target).split(path.sep).join('/'));
      }
    } else {
      await clearRefLocks(target, baseDir, uid, cleared, depth + 1);
    }
  }
}

/**
 * Remove only regular, single-link, uid-owned stale Git lock files inside one
 * real Git directory (top-level names in `topLevelLocks`, plus `refs/heads/**\/*.lock`).
 * Leaves symlinks, foreign-owned files, hard-linked files, and all non-lock
 * files untouched.
 */
export async function clearStaleGitLocks({
  gitDir,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  topLevelLocks = CHECKOUT_TOP_LOCKS,
  includeRefsHeads = true,
} = {}) {
  if (process.platform !== 'linux' || typeof uid !== 'number' || !normalizedAbsolute(gitDir)) {
    return Object.freeze({ cleared: Object.freeze([]) });
  }
  const dirInfo = await lstat(gitDir).catch(() => null);
  if (dirInfo === null || dirInfo.isSymbolicLink() || !dirInfo.isDirectory() || dirInfo.uid !== uid) {
    return Object.freeze({ cleared: Object.freeze([]) });
  }
  const realDir = await realpath(gitDir).catch(() => null);
  if (realDir !== gitDir) {
    return Object.freeze({ cleared: Object.freeze([]) });
  }

  const allowedTop = new Set(topLevelLocks);
  const cleared = [];
  for (const name of await readdir(gitDir)) {
    if (!allowedTop.has(name)) continue;
    if (await unlinkOwnedLockFile(path.join(gitDir, name), uid)) cleared.push(name);
  }
  if (includeRefsHeads) {
    await clearRefLocks(path.join(gitDir, 'refs', 'heads'), gitDir, uid, cleared);
  }
  cleared.sort();
  return Object.freeze({ cleared: Object.freeze(cleared) });
}

/**
 * True only when `config.repository.checkout` is a node-owned managed clone
 * paired with a publisher mirror (not a standalone or user-shared desktop
 * checkout, not a symlink, not a Git worktree pointer, not world-writable,
 * and owned by this node's UID).
 */
export async function isNodeManagedCheckout({
  config,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  if (process.platform !== 'linux' || typeof uid !== 'number') return false;
  const mirror = config?.publisher?.mirror ?? null;
  const checkout = config?.repository?.checkout ?? null;
  if (!normalizedAbsolute(mirror) || !normalizedAbsolute(checkout) || pathsOverlap(checkout, mirror)) return false;

  const checkoutInfo = await lstat(checkout).catch(() => null);
  if (checkoutInfo === null || checkoutInfo.isSymbolicLink() || !checkoutInfo.isDirectory()
    || checkoutInfo.uid !== uid || (checkoutInfo.mode & 0o002) !== 0) return false;
  const realCheckout = await realpath(checkout).catch(() => null);
  if (realCheckout !== checkout) return false;

  const gitDir = path.join(checkout, '.git');
  const gitInfo = await lstat(gitDir).catch(() => null);
  if (gitInfo === null || gitInfo.isSymbolicLink() || !gitInfo.isDirectory()
    || gitInfo.uid !== uid || (gitInfo.mode & 0o002) !== 0) return false;
  const realGitDir = await realpath(gitDir).catch(() => null);
  if (realGitDir !== gitDir) return false;

  return true;
}

/**
 * Clear stale Git lock files in a node-owned checkout at node startup only,
 * serialized by the job store's exclusive kernel flock (`PIPELINE_MUTATION_LOCK`)
 * so no other node process or active pipeline job can be using that checkout.
 * Never touches checkouts the node does not own exclusively.
 */
export async function clearStaleCheckoutLocks({
  config,
  storeContext,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  if (!await isNodeManagedCheckout({ config, uid })) {
    return Object.freeze({ managed: false, cleared: Object.freeze([]) });
  }
  const gitDir = path.join(config.repository.checkout, '.git');
  return withFileLock(storeContext, PIPELINE_MUTATION_LOCK, async () => {
    if (!await isNodeManagedCheckout({ config, uid })) {
      return Object.freeze({ managed: false, cleared: Object.freeze([]) });
    }
    const { cleared } = await clearStaleGitLocks({ gitDir, uid, topLevelLocks: CHECKOUT_TOP_LOCKS });
    return Object.freeze({ managed: true, cleared });
  });
}
