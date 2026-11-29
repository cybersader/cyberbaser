// Delete a directory tree this program created, without ever following into
// another filesystem. A recursive delete walks into FUSE and bind mounts, and
// some (the desktop document portal, for one) expose the owner's real files,
// so a stray mount inside scratch space would turn cleanup into data loss.
// This refuses before deleting anything when a mount sits at or below the
// tree, and refuses again during the walk if any entry is on another device.
import { lstat, readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

const decode = (field) => field.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

export async function mountsAtOrBelow(directory, mountinfo = '/proc/self/mountinfo') {
  let text;
  try { text = await readFile(mountinfo, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const root = path.resolve(directory);
  return text.split('\n').filter(Boolean).map((line) => decode(line.split(' ')[4] ?? ''))
    .filter((point) => point === root || point.startsWith(`${root}/`));
}

function refused(directory) {
  return Object.assign(new Error(`Refusing to delete ${directory}: another filesystem is mounted inside it`), { code: 'EMOUNTED' });
}

async function walk(directory, device) {
  for (const entry of await readdir(directory)) {
    const target = path.join(directory, entry);
    const stat = await lstat(target);
    if (stat.dev !== device) throw refused(target);
    if (stat.isDirectory()) { await walk(target, device); await rmdir(target); }
    else await unlink(target);
  }
}

export async function removeTree(directory, { force = true, mountinfo } = {}) {
  let stat;
  try { stat = await lstat(directory); }
  catch (error) { if (force && error.code === 'ENOENT') return; throw error; }
  if (!stat.isDirectory()) { await unlink(directory); return; }
  if ((await mountsAtOrBelow(await realpath(directory), mountinfo)).length) throw refused(directory);
  await walk(directory, stat.dev);
  await rmdir(directory);
}
