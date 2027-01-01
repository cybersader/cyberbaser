import { expect, test } from 'bun:test';
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(import.meta.dir, '../one-app/truenas/prune-images.sh');
const exists = (file) => access(file).then(() => true, () => false);
const run = (dir) => Bun.spawnSync(['bash', SCRIPT, dir]).exitCode;

test('release image pruning keeps the two newest images and every other file', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'prune images-'));
  try {
    const root = path.join(temp, '.workspace', 'always-on');
    const put = async (relative, day) => {
      const file = path.join(root, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, 'x');
      await utimes(file, day * 86400, day * 86400);
      return file;
    };
    const old = [await put('release-a/image.tar', 1), await put('release-b/bundle/image.tar', 2)];
    const kept = [
      await put('release-c/bundle/image.tar', 3), await put('release-d/image.tar', 4),
      await put('release-a/build.txt', 1), await put('backup-a/image.tar', 1), await put('release-a/other.tar', 1),
    ];
    expect(run(root)).toBe(0);
    expect(run(root)).toBe(0);
    for (const file of old) expect(await exists(file)).toBe(false);
    for (const file of kept) expect(await exists(file)).toBe(true);
    expect(run(temp)).toBe(2);
  } finally { await rm(temp, { recursive: true }); }
});
