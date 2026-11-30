#!/usr/bin/env bun
// The public artifact digest of a folder, in the canonical form a deploy and
// a signed "Publish current version" use (src/public-artifact.js).
//   bun apps/owner-alpha/bin/public-artifact-digest.js <directory> [--files]
import { digestPublicDirectory } from '../src/public-artifact.js';

const [directory, flag] = process.argv.slice(2);
if (!directory) {
  process.stderr.write('usage: public-artifact-digest.js <directory> [--files]\n');
  process.exit(2);
}
const { artifactDigest, files } = await digestPublicDirectory(directory);
process.stdout.write(`${JSON.stringify(flag === '--files' ? { artifactDigest, count: files.length, files } : { artifactDigest, count: files.length })}\n`);
