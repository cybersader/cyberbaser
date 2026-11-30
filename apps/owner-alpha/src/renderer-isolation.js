import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTree } from './safe-remove.js';
import { withRenderLease } from './render-lease.js';

const installed = fileURLToPath(new URL('../../../libexec/render-offline', import.meta.url));
const restrictedBin = fileURLToPath(new URL('../../../renderers/quartz-cyberbase/restricted-bin', import.meta.url));
const development = fileURLToPath(new URL('../../../packaging/dist/render-offline', import.meta.url));
const application = fileURLToPath(new URL('../../../', import.meta.url));

// Trusted deployment switch, never derived from a note or persisted owner config.
async function requireExecutable(file) {
  if (!(await lstat(file)).isFile()) throw new Error('renderer launcher is not a regular file');
  await access(file, constants.X_OK);
  return file;
}

export async function rendererLauncher() {
  try {
    return await requireExecutable(installed);
  } catch (error) {
    if (error?.code !== 'ENOENT' || containerRendererIsolation() || installed.startsWith('/opt/cyberbaser/')) throw error;
  }
  try {
    return await requireExecutable(development);
  } catch (cause) {
    throw new Error('Build the source renderer launcher first: bun packaging/build.js --renderer-launcher-only', { cause });
  }
}
export function containerRendererIsolation() {
  return process.env.CYBERBASER_RENDERER_ISOLATION === 'socket-filter';
}

// A private scratch directory per invocation. Programs that ignore TMPDIR can
// still read /tmp, but the kernel will not let them write to the node's exec tmpfs.
// privateReads: true makes Landlock read confinement mandatory for this build
// (the public build in the publisher, which holds credentials under the same
// uid): the renderer may read only its workspace, its output, the system and
// the application code. The launcher fails closed when it cannot enforce it.
export async function withIsolatedRenderer({ workspace, output, outputWriteRoot = output, env, privateReads = false }, run) {
  if (outputWriteRoot !== output && outputWriteRoot !== path.dirname(output)) {
    throw new Error('renderer output write root must be the output or its dedicated staging parent');
  }
  // A multi-site server renders one site at a time (render-lease.js).
  return withRenderLease(() => isolatedRender({ workspace, output, outputWriteRoot, env, requirePrivateReads: privateReads === true }, run));
}

export const RENDER_APPLICATION_ROOT = application;

async function isolatedRender({ workspace, output, outputWriteRoot, env, requirePrivateReads }, run) {
  await mkdir(output, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(path.join(workspace, '.render-tmp-'));
  try {
    const privateReads = requirePrivateReads || process.env.CYBERBASER_SETUP_PRIVATE_READS === '1';
    return await run([workspace, outputWriteRoot, ...(privateReads ? ['--private-reads', application] : []), '--'], {
      ...env, PATH: `${restrictedBin}:${env.PATH ?? '/usr/bin:/bin'}`,
      ...(containerRendererIsolation() || privateReads ? { HOME: scratch } : {}),
      TMPDIR: scratch, TMP: scratch, TEMP: scratch, XDG_CACHE_HOME: scratch,
      CYBERBASER_RENDER_BUN: process.execPath,
      CYBERBASER_RESTRICTED_RENDER: '1',
    });
  } finally {
    await removeTree(scratch);
  }
}
