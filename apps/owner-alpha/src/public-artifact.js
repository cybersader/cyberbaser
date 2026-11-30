// The public build as one immutable in-memory snapshot (design/public-deployment.mdx).
// The publisher renders it itself, reads it once with descriptor-relative,
// no-follow traversal (site-files.js snapshotSiteOutput), and then scans,
// hashes, uploads and live-checks exactly these bytes. Nothing is reopened
// from disk after the snapshot is taken.
//
// artifactDigest = sha256 over, for every file in byte order of its path,
// `<path>\0<size>\0<sha256 hex>\n`. Paths are relative, '/'-separated.
import { createHash } from 'node:crypto';
import { fail } from './errors.js';

// Cloudflare's own limits for Workers static assets (free plan) as the file
// limits; the total matches the capture budget (site-files.js PUBLIC_BYTE_BUDGET).
export const PUBLIC_ARTIFACT_LIMITS = Object.freeze({ maxFiles: 20_000, maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 48 * 1024 * 1024,
  maxPathBytes: 512 });

export function artifactDigestOf(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.path}\0${file.size}\0${file.sha256}\n`, 'utf8');
  return `sha256:${hash.digest('hex')}`;
}

/**
 * Freeze one snapshot ([{ path, bytes }]) under the limits. Returns
 * { files: [{ path, size, sha256 }], artifactDigest, totalBytes, read(path) }.
 * The bytes are private copies; read() hands out a fresh copy every time, so
 * no caller can change what another caller sees.
 */
export function freezeSnapshot(snapshot, limits = PUBLIC_ARTIFACT_LIMITS) {
  if (!Array.isArray(snapshot)) fail('public-artifact-missing', 'the public build is missing');
  if (snapshot.length > limits.maxFiles) fail('public-artifact-too-many-files', 'the public build has too many files');
  const held = new Map();
  const files = [];
  let total = 0;
  const ordered = [...snapshot].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  for (const entry of ordered) {
    if (typeof entry?.path !== 'string' || !(entry.bytes instanceof Uint8Array) || held.has(entry.path)) {
      fail('public-artifact-path-refused', 'the public build has an invalid or repeated path');
    }
    if (Buffer.byteLength(entry.path, 'utf8') > limits.maxPathBytes) fail('public-artifact-path-refused', 'a public file path is too long');
    if (entry.bytes.length > limits.maxFileBytes) fail('public-artifact-file-too-large', 'a public file is too large', { path: entry.path });
    total += entry.bytes.length;
    if (total > limits.maxTotalBytes) fail('public-artifact-too-large', 'the public build is too large');
    const copy = Buffer.from(entry.bytes);
    held.set(entry.path, copy);
    files.push(Object.freeze({ path: entry.path, size: copy.length, sha256: createHash('sha256').update(copy).digest('hex') }));
  }
  return Object.freeze({
    files: Object.freeze(files),
    artifactDigest: artifactDigestOf(files),
    totalBytes: total,
    read(relativePath) {
      const bytes = held.get(relativePath);
      if (bytes === undefined) fail('public-artifact-missing', 'that file is not in the public build');
      return Buffer.from(bytes);
    },
  });
}
