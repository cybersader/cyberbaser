import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { fail } from '../errors.js';

async function socketStat(socketPath) {
  try { return await lstat(socketPath, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function unchanged(left, right) {
  return right !== null && left.dev === right.dev && left.ino === right.ino && left.ctimeNs === right.ctimeNs;
}

function refuseOccupied() {
  fail('publisher-socket-in-use', 'existing publisher socket path was not proven stale');
}

async function lockSocketOwner(handle) {
  // flock locks the inherited file description, so the lock stays with our
  // open handle after the helper exits. The kernel releases it on process death.
  const code = await new Promise((resolve, reject) => {
    const child = spawn('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', handle.fd],
    });
    child.once('error', reject);
    child.once('exit', resolve);
  });
  if (code === 75) refuseOccupied();
  if (code !== 0) fail('publisher-start-failed', 'publisher could not acquire its socket ownership lock');
}

function fingerprint(metadata) {
  return `${metadata.dev}:${metadata.ino}:${metadata.ctimeNs}\n`;
}

// The device number belongs to the mount, not the file: it can change on every
// reboot (ZFS numbers mounts afresh). The socket must instead be on the same
// file system as the locked record beside it now, with the inode and the
// creation time we recorded.
function recordedSocket(marker, present, ownerDevice) {
  const recorded = /^[0-9]+:([0-9]+):([0-9]+)\n$/u.exec(marker);
  return recorded !== null && present.dev === ownerDevice
    && recorded[1] === String(present.ino) && recorded[2] === String(present.ctimeNs);
}

async function clearStaleSocket(address, uid, ownerFile) {
  const present = await socketStat(address);
  if (present === null) return;
  const marker = Buffer.alloc(128);
  const { bytesRead } = await ownerFile.read(marker, 0, marker.length, 0);
  // Bun reports the same ENOENT for dead, busy and access-denied sockets.
  // Recover only our recorded inode, and only while holding its lifetime lock.
  if (!present.isSocket() || present.uid !== uid || present.nlink !== 1n
    || !recordedSocket(marker.subarray(0, bytesRead).toString('utf8'), present, (await ownerFile.stat({ bigint: true })).dev)
    || !unchanged(present, await socketStat(address))) refuseOccupied();
  await unlink(address);
}

// Keep the lock until after the server stops. Only recover the socket inode
// the last process recorded, never an unrelated entry or a live listener.
export async function acquireSocket(socketPath, uid, inspectDirectory) {
  const parent = await inspectDirectory();
  const ownerPath = `${socketPath}.lock`;
  const ownerFile = await open(ownerPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = await ownerFile.stat({ bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.uid !== uid || (file.mode & 0o7777n) !== 0o600n) {
      fail('publisher-unsafe-socket', 'publisher socket ownership record must be a private regular file');
    }
    await lockSocketOwner(ownerFile);
    const lockedParent = await inspectDirectory();
    const lockedFile = await socketStat(ownerPath);
    if (parent.dev !== lockedParent.dev || parent.ino !== lockedParent.ino
      || lockedFile === null || file.dev !== lockedFile.dev || file.ino !== lockedFile.ino) {
      fail('publisher-unsafe-socket', 'publisher socket directory or ownership record changed during startup');
    }
    await clearStaleSocket(socketPath, uid, ownerFile);
    return ownerFile;
  } catch (error) { await ownerFile.close(); throw error; }
}

export async function recordSocket(ownerFile, metadata) {
  await ownerFile.truncate(0);
  await ownerFile.writeFile(fingerprint(metadata));
  await ownerFile.sync();
}

export async function removeSocket(address, metadata) {
  if (unchanged(metadata, await socketStat(address))) await unlink(address);
}
