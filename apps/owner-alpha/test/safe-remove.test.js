import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mountsAtOrBelow, removeTree } from '../src/safe-remove.js';
import { expectRejected } from './async-assert.js';

const made = [];
afterEach(async () => {
  for (const directory of made.splice(0)) await removeTree(directory);
});
async function scratch() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cb-safe-remove-'));
  made.push(directory);
  return directory;
}
const exists = (target) => access(target).then(() => true, () => false);

test('removes an ordinary tree, tolerates a missing one, and honours force: false', async () => {
  const root = await scratch();
  const tree = path.join(root, 'tree');
  await mkdir(path.join(tree, 'a', 'b'), { recursive: true });
  await writeFile(path.join(tree, 'a', 'b', 'file'), 'x');
  await writeFile(path.join(tree, 'top'), 'y');
  await removeTree(tree);
  expect(await exists(tree)).toBe(false);
  await removeTree(tree);
  await expectRejected(removeTree(tree, { force: false }), { code: 'ENOENT' });
});

test('refuses before deleting anything when mountinfo lists a mount inside the tree', async () => {
  const root = await scratch();
  const tree = path.join(root, 'with space');
  await mkdir(path.join(tree, 'doc'), { recursive: true });
  await writeFile(path.join(tree, 'keep'), 'z');
  const mountinfo = path.join(root, 'mountinfo');
  const escaped = path.join(tree, 'doc').replaceAll(' ', '\\040');
  await writeFile(mountinfo, `36 35 0:42 / ${escaped} rw,nosuid - fuse.portal portal rw\n`);
  expect(await mountsAtOrBelow(tree, mountinfo)).toEqual([path.join(tree, 'doc')]);
  await expectRejected(removeTree(tree, { mountinfo }), { code: 'EMOUNTED' });
  expect(await exists(path.join(tree, 'keep'))).toBe(true);
  await unlink(path.join(tree, 'keep'));
  await rmdir(path.join(tree, 'doc'));
});

test('a sibling path that only shares a prefix is not treated as inside', async () => {
  const root = await scratch();
  const mountinfo = path.join(root, 'mountinfo');
  await writeFile(mountinfo, `36 35 0:42 / ${root}/tree-other rw - tmpfs none rw\n`);
  expect(await mountsAtOrBelow(path.join(root, 'tree'), mountinfo)).toEqual([]);
});

const canMount = spawnSync('unshare', ['--user', '--map-root-user', '--mount', 'true']).status === 0;
test.skipIf(!canMount)('a real mount inside the tree keeps its files', async () => {
  const root = await scratch();
  const script = `
    set -eu
    tree="$1"; mkdir -p "$tree/inner"; echo keep > "$tree/sibling"
    mount -t tmpfs none "$tree/inner"; echo precious > "$tree/inner/real-file"
    if "$2" -e 'const { removeTree } = await import(process.argv[1]); await removeTree(process.argv[2]);' "$3" "$tree"; then echo deleted; exit 1; fi
    test -f "$tree/inner/real-file"; test -f "$tree/sibling"; echo kept
  `;
  const result = spawnSync('unshare', ['--user', '--map-root-user', '--mount', 'sh', '-c', script, 'sh',
    path.join(root, 'tree'), process.execPath, path.resolve(import.meta.dir, '../src/safe-remove.js')], { encoding: 'utf8' });
  expect(result.stdout.trim().split('\n').at(-1)).toBe('kept');
  expect(result.stderr).toContain('another filesystem is mounted inside it');
});
