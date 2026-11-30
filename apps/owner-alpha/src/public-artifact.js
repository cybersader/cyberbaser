// The public build's file list (design/public-deployment.mdx). The node
// writes it next to the public build; the publisher recomputes it from the
// bytes before every upload and never trusts the node's copy.
//
// artifactDigest = sha256 over, for every file in byte order of its path,
// `<path>\0<size>\0<sha256 hex>\n`. Paths are relative, '/'-separated.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './errors.js';
import { validateJobId } from './job-state.js';

/** Where one job's public build lives, relative to the job store both processes share. */
export function publicArtifactStorePath(jobId) {
  return `public/${validateJobId(jobId)}`;
}

// Cloudflare's own limits for Workers static assets (free plan), used as the
// default ceiling for every provider. A provider may only lower them.
export const PUBLIC_ARTIFACT_LIMITS = Object.freeze({ maxFiles: 20_000, maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 1024 * 1024 * 1024,
  maxPathBytes: 512 });

const SAFE_SEGMENT = /^[^\u0000-\u001f\u007f\\/]+$/u;

export function artifactDigestOf(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.path}\0${file.size}\0${file.sha256}\n`, 'utf8');
  return `sha256:${hash.digest('hex')}`;
}

/** Read one regular file without following links; refuse anything else. */
export async function readArtifactFile(root, relativePath, maxBytes = PUBLIC_ARTIFACT_LIMITS.maxFileBytes) {
  const handle = await open(path.join(root, ...relativePath.split('/')), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error) => fail('public-artifact-unreadable', 'a public file could not be read', { path: relativePath, cause: error?.code ?? 'unknown' }));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) fail('public-artifact-not-regular', 'a public file is not one regular file', { path: relativePath });
    if (metadata.size > maxBytes) fail('public-artifact-file-too-large', 'a public file is too large', { path: relativePath });
    const bytes = await handle.readFile();
    if (bytes.length !== metadata.size) fail('public-artifact-changed', 'a public file changed while it was read', { path: relativePath });
    return bytes;
  } finally {
    await handle.close();
  }
}

/**
 * Every file under `siteDir` with its size and SHA-256, in byte order of
 * path. Symlinks and other non-regular entries are refused, as are trees over
 * the limits. `onFile(path, bytes)` sees each file's bytes once (the leak check).
 */
export async function listPublicArtifact(siteDir, { limits = PUBLIC_ARTIFACT_LIMITS, onFile = null } = {}) {
  const root = await lstat(siteDir).catch(() => null);
  if (root === null || !root.isDirectory()) fail('public-artifact-missing', 'the public build is missing');
  const paths = [];
  async function walk(relative) {
    const absolute = relative === '' ? siteDir : path.join(siteDir, ...relative.split('/'));
    for (const name of await readdir(absolute)) {
      if (!SAFE_SEGMENT.test(name) || name === '.' || name === '..') fail('public-artifact-path-refused', 'a public file name is unsafe');
      const child = relative === '' ? name : `${relative}/${name}`;
      const metadata = await lstat(path.join(absolute, name));
      if (metadata.isDirectory()) await walk(child);
      else if (metadata.isFile()) {
        paths.push(child);
        if (paths.length > limits.maxFiles) fail('public-artifact-too-many-files', 'the public build has too many files');
      } else fail('public-artifact-not-regular', 'the public build contains a link or special file', { path: child });
    }
  }
  await walk('');
  paths.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const files = [];
  let total = 0;
  for (const relativePath of paths) {
    if (Buffer.byteLength(relativePath, 'utf8') > limits.maxPathBytes) fail('public-artifact-path-refused', 'a public file path is too long');
    const bytes = await readArtifactFile(siteDir, relativePath, limits.maxFileBytes);
    total += bytes.length;
    if (total > limits.maxTotalBytes) fail('public-artifact-too-large', 'the public build is too large');
    if (onFile !== null) await onFile(relativePath, bytes);
    files.push({ path: relativePath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return { files, artifactDigest: artifactDigestOf(files), totalBytes: total };
}
