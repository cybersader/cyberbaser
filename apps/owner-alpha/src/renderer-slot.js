// The owner's renderer slot: one renderer per vault. With no `renderer` in the
// config the bundled `renderers/quartz-cyberbase` is used exactly as before.
// With one, the owner names a renderer directory that follows the renderer
// contract (`<directory>/build <contentDir> <outDir>`, see RENDERER.md in the
// renderer) on the same pinned Quartz commit. The directory is checked before
// every fingerprint and every build: one real directory, no symlink aliases,
// owned by this user and not writable by anyone else. Builds run offline
// and one at a time per directory.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { OwnerAlphaError, fail } from './errors.js';
import { isValidPublicEditBasePath, isValidPublicEditorOrigin } from './publisher/public-deploy/leak-check.js';
import { containerRendererIsolation, rendererLauncher, withIsolatedRenderer } from './renderer-isolation.js';
import { validatePrivateNetworkHttpOrigin } from './network.js';
import {
  PINNED_QUARTZ_COMMIT,
  PINNED_QUARTZ_REF,
  PINNED_QUARTZ_REPOSITORY,
  PROVENANCE_REPORT_FILE,
  readProvenanceReport,
} from './quartz-renderer.js';
import { removeTree } from './safe-remove.js';

const execFileAsync = promisify(execFile);

export const BUNDLED_RENDERER_NAME = 'quartz-cyberbase';
export const RENDERER_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
export const RENDERER_BUILD_FILE = 'build';
export const MAX_RENDERER_FINGERPRINT_ENTRIES = 64;
const OFFLINE_NAMESPACE = '/usr/bin/unshare';
// Render modes. 'owner': the private reader's build, with source provenance
// and owner edit links. 'public': the build that may leave the server, with
// no provenance, public edit links and no owner origin at all.
export const RENDER_MODES = Object.freeze(['owner', 'public']);
export const RENDERER_DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
// The tree digest covers the whole installed renderer package (its Quartz,
// node_modules and overrides), not only the fingerprinted files.
const MAX_RENDERER_TREE_ENTRIES = 200_000;
const MAX_RENDERER_TREE_BYTES = 4 * 1024 * 1024 * 1024;
// Never copied into a build (see the rsync below), so never part of the pin.
const RENDERER_TREE_EXCLUDES = new Set(['.quartz-cache', 'quartz/.quartz-cache']);
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * The renderer identity the owner site manifest must record, from validated
 * config. `directory` is present only for a configured renderer, so manifests
 * of the bundled renderer are unchanged.
 */
export function rendererIdentity(config) {
  const configured = config?.renderer;
  if (configured === undefined || configured === null) {
    return Object.freeze({ name: BUNDLED_RENDERER_NAME, revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF,
      repository: PINNED_QUARTZ_REPOSITORY, directory: undefined });
  }
  return Object.freeze({ name: configured.name, revision: configured.quartzCommit, tag: PINNED_QUARTZ_REF,
    repository: PINNED_QUARTZ_REPOSITORY, directory: configured.directory,
    ...(configured.digest === undefined ? {} : { digest: configured.digest }) });
}

function ownedByThisUser(metadata) {
  return typeof process.getuid !== 'function' || metadata.uid === process.getuid();
}

/**
 * One real renderer directory and its build entry, or a refusal. Returns the
 * directory. Never follows a symlink.
 */
export async function assertRendererDirectory(renderer) {
  const directory = renderer?.directory;
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory
    || directory === path.parse(directory).root || directory.endsWith('/')) {
    fail('renderer-directory-invalid', 'the renderer directory must be one normalized absolute path');
  }
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    fail('renderer-directory-unavailable', 'the renderer directory could not be inspected', { cause: error?.code ?? 'unknown' });
  }
  if (metadata.isSymbolicLink()) fail('renderer-symlink-rejected', 'the renderer directory must not be a symlink');
  if (!metadata.isDirectory()) fail('renderer-directory-invalid', 'the renderer directory must be a directory');
  if (await realpath(directory) !== directory) {
    fail('renderer-symlink-rejected', 'the renderer directory must be its own real path, with no symlink on the way');
  }
  if (!ownedByThisUser(metadata)) fail('renderer-owner-mismatch', 'the renderer directory must be owned by this user');
  if ((metadata.mode & 0o022) !== 0) fail('renderer-permissions-too-open', 'the renderer directory must not be writable by group or others');
  const build = path.join(directory, RENDERER_BUILD_FILE);
  let entry;
  try {
    entry = await lstat(build);
  } catch (error) {
    fail('renderer-build-missing', 'the renderer has no build entry', { cause: error?.code ?? 'unknown' });
  }
  if (entry.isSymbolicLink()) fail('renderer-symlink-rejected', 'the renderer build entry must not be a symlink');
  if (!entry.isFile() || entry.nlink !== 1) fail('renderer-build-missing', 'the renderer build entry must be one regular file');
  if (!ownedByThisUser(entry)) fail('renderer-owner-mismatch', 'the renderer build entry must be owned by this user');
  if ((entry.mode & 0o022) !== 0) fail('renderer-permissions-too-open', 'the renderer build entry must not be writable by group or others');
  if ((entry.mode & 0o100) === 0) fail('renderer-build-missing', 'the renderer build entry must be executable');
  return directory;
}

/**
 * The SHA-256 of an installed renderer tree: every entry under the directory
 * in byte order of its relative path, regular files by content and symlinks
 * by their link text (dependency trees carry relative links). Any other entry
 * type, or a tree over the limits, is refused. Format: sha256:<64 hex>.
 */
export async function rendererTreeDigest(directory) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let entries = 0;
  let bytes = 0;
  const update = (kind, relativePath, contents) => {
    hash.update(Buffer.from(`${kind}\0${relativePath}\0${contents.length}\0`, 'utf8'));
    hash.update(contents);
  };
  async function walk(relative) {
    const absolute = relative === '' ? directory : path.join(directory, ...relative.split('/'));
    const names = (await readdir(absolute)).sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
    for (const name of names) {
      const child = relative === '' ? name : `${relative}/${name}`;
      if (RENDERER_TREE_EXCLUDES.has(child)) continue;
      entries += 1;
      if (entries > MAX_RENDERER_TREE_ENTRIES) fail('renderer-tree-too-large', 'the renderer has too many files to pin');
      const target = path.join(absolute, name);
      const metadata = await lstat(target);
      if (metadata.isSymbolicLink()) {
        update('l', child, Buffer.from(await readlink(target), 'utf8'));
      } else if (metadata.isDirectory()) {
        update('d', child, Buffer.alloc(0));
        await walk(child);
      } else if (metadata.isFile()) {
        bytes += metadata.size;
        if (bytes > MAX_RENDERER_TREE_BYTES) fail('renderer-tree-too-large', 'the renderer is too large to pin');
        // Streamed through one reused buffer: a large package (Quartz plus
        // node_modules, about 470 MB) is hashed without holding its files.
        const handle = await open(target, 'r');
        try {
          hash.update(Buffer.from(`f\0${child}\0${metadata.size}\0`, 'utf8'));
          let read = 0;
          while (read < metadata.size) {
            const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, metadata.size - read), read);
            if (bytesRead === 0) fail('renderer-tree-invalid', 'a renderer file changed while it was pinned', { path: child });
            hash.update(chunk.subarray(0, bytesRead));
            read += bytesRead;
          }
        } finally { await handle.close(); }
      } else {
        fail('renderer-tree-invalid', 'the renderer contains an entry that is not a file, folder or link', { path: child });
      }
    }
  }
  await walk('');
  return `sha256:${hash.digest('hex')}`;
}

/** Refuse a renderer whose installed tree no longer matches its pinned digest. */
export async function assertRendererDigest(renderer) {
  if (renderer?.digest === undefined) return null;
  const directory = await assertRendererDirectory(renderer);
  if (typeof renderer.digest !== 'string' || !RENDERER_DIGEST_RE.test(renderer.digest)) {
    fail('renderer-digest-invalid', 'the renderer pin must be sha256: and 64 hex digits');
  }
  const actual = await rendererTreeDigest(directory);
  if (actual !== renderer.digest) {
    fail('renderer-digest-mismatch', 'the installed renderer does not match its pinned digest; the admin must reinstall it');
  }
  return actual;
}

/** The validated render mode: 'owner' (default) or 'public'. */
export function renderMode(value) {
  const mode = value ?? 'owner';
  if (!RENDER_MODES.includes(mode)) fail('invalid-render-mode', 'render mode must be owner or public');
  return mode;
}

/**
 * The renderer contract environment for one mode. A public build gets no
 * owner origin and no provenance report: nothing that names this server.
 * Opt-in `publicEdit` ({ editorOrigin, site, basePath? }) is allowed only in
 * public mode and stays absent unless explicitly provided.
 */
export function renderModeEnvironment(mode, ownerOrigin, publicEdit = null) {
  if (renderMode(mode) === 'public') {
    if (ownerOrigin !== undefined && ownerOrigin !== null) {
      fail('invalid-render-input', 'a public build takes no owner origin');
    }
    const env = { CYBERBASER_SOURCE_PROVENANCE: 'disabled', CYBERBASER_EDIT_LINK_MODE: 'public' };
    if (publicEdit !== null && publicEdit !== undefined) {
      if (typeof publicEdit !== 'object' || Array.isArray(publicEdit)
        || !isValidPublicEditorOrigin(publicEdit.editorOrigin)
        || typeof publicEdit.site !== 'string' || publicEdit.site === 'site-1'
        || !/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/u.test(publicEdit.site)) {
        fail('invalid-render-input', 'publicEdit requires an exact public HTTPS editorOrigin without a port and a public site slug');
      }
      env.CYBERBASER_PUBLIC_EDIT_ORIGIN = publicEdit.editorOrigin;
      env.CYBERBASER_PUBLIC_EDIT_SITE = publicEdit.site;
      if (publicEdit.basePath !== undefined && publicEdit.basePath !== '') {
        if (!isValidPublicEditBasePath(publicEdit.basePath)) {
          fail('invalid-render-input', 'publicEdit.basePath must be a canonical rooted path');
        }
        env.CYBERBASER_PUBLIC_EDIT_BASE_PATH = publicEdit.basePath;
      }
    }
    return env;
  }
  if (publicEdit !== null && publicEdit !== undefined) {
    fail('invalid-render-input', 'publicEdit is allowed only in public render mode');
  }
  validatePrivateNetworkHttpOrigin(ownerOrigin, 'ownerOrigin');
  return { CYBERBASER_SOURCE_PROVENANCE: 'enabled', CYBERBASER_EDIT_LINK_MODE: 'owner', CYBERBASER_OWNER_ORIGIN: ownerOrigin };
}

// One build at a time per renderer directory.
const queues = new Map();
async function exclusive(key, task) {
  const previous = queues.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  queues.set(key, chained);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (queues.get(key) === chained) queues.delete(key);
  }
}

function absolute(value, name) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value) {
    fail('invalid-render-path', `${name} must be one normalized absolute path`);
  }
  return value;
}

function buildEnvironment(overrides) {
  const allowed = {};
  for (const name of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (typeof process.env[name] === 'string') allowed[name] = process.env[name];
  }
  // No proxies, no CI marker, no credentials: only what the contract names.
  return { ...allowed, npm_config_offline: 'true', NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false', ...overrides };
}

/**
 * The render function for a configured renderer, with the same call shape as
 * renderPinnedQuartz. The owner build (default) carries source provenance
 * (the review places changes with it) and owner edit links; the public build
 * (mode 'public') carries neither, and never sees the owner origin.
 * `launcher` is injectable for tests only; it must still run the build with
 * no network.
 */
export function createConfiguredRenderer(renderer, { launcher } = {}) {
  if (renderer === undefined || renderer === null) fail('renderer-not-configured', 'no renderer is configured');
  const identity = rendererIdentity({ renderer });
  return async function renderConfigured({ contentDir, outputDir, workspaceDir, outputWriteRoot = null, ownerOrigin, suggestions = null,
    mode = 'owner', publicEdit = null }) {
    const content = absolute(contentDir, 'contentDir');
    const output = absolute(outputDir, 'outputDir');
    const workspace = absolute(workspaceDir, 'workspaceDir');
    const writeRoot = outputWriteRoot === null ? output : absolute(outputWriteRoot, 'outputWriteRoot');
    const modeEnvironment = renderModeEnvironment(mode, ownerOrigin, publicEdit);
    const publicMode = renderMode(mode) === 'public';
    // A public build runs where deploy credentials live: it needs a pinned
    // package and mandatory read confinement.
    if (publicMode && (typeof renderer.digest !== 'string' || !RENDERER_DIGEST_RE.test(renderer.digest))) {
      fail('renderer-pin-missing', 'a public build needs a renderer pinned by digest');
    }
    if (suggestions !== null) {
      fail('renderer-form-unsupported', 'the suggestion form needs the bundled renderer');
    }
    return exclusive(identity.directory, async () => {
      const directory = await assertRendererDirectory(renderer);
      // A pinned package is re-checked before every build, owner or public.
      await assertRendererDigest(renderer);
      const inside = (parent, child) => {
        const relative = path.relative(parent, child);
        return relative === '' || (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative));
      };
      for (const target of [content, writeRoot, workspace]) {
        if (inside(directory, target) || inside(target, directory)) {
          fail('renderer-path-overlap', 'build paths must be outside the renderer directory');
        }
      }
      if (inside(writeRoot, content) || inside(writeRoot, workspace)) {
        fail('renderer-path-overlap', 'output write access must exclude the projection and build workspace');
      }
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      const report = path.join(workspace, PROVENANCE_REPORT_FILE);
      await rm(report, { force: true });
      const reportEnvironment = publicMode ? {} : { CYBERBASER_PROVENANCE_REPORT: report };
      const copy = await mkdtemp(path.join(workspace, 'renderer-copy-'));
      let command;
      let result;
      try {
        // The installed tree is read only to every renderer. Preserve safe
        // dependency links and executable bits, and never reuse a built copy.
        await execFileAsync('/usr/bin/rsync', ['-rlp', '--safe-links', '--chmod=u+rwX', '--exclude=/.quartz-cache',
          '--exclude=/quartz/.quartz-cache', '--', `${directory}/`, `${copy}/`]);
        // The disposable copy that will run must be exactly the pinned package.
        if (renderer.digest !== undefined && await rendererTreeDigest(copy) !== renderer.digest) {
          fail('renderer-digest-mismatch', 'the renderer copy prepared for this build does not match its pin');
        }
        const args = [path.join(copy, RENDERER_BUILD_FILE), content, output];
        const env = buildEnvironment({ ...modeEnvironment, ...reportEnvironment });
        const options = { cwd: workspace, encoding: 'utf8', maxBuffer: MAX_COMMAND_OUTPUT_BYTES, env };
        const executable = launcher ?? await rendererLauncher();
        const native = !containerRendererIsolation();
        result = await withIsolatedRenderer({ workspace, output, outputWriteRoot: writeRoot, env, privateReads: publicMode, readRoots: [content] }, (policy, isolatedEnv) => {
          const isolated = [executable, ...policy, ...args];
          command = native ? [OFFLINE_NAMESPACE, '--user', '--map-root-user', '--net', '--', ...isolated] : isolated;
          return execFileAsync(command[0], command.slice(1), { ...options, env: isolatedEnv });
        });
      } catch (error) {
        if (error instanceof OwnerAlphaError) throw error;
        fail('renderer-build-failed', `${identity.name} build failed`, {
          exitCode: Number.isSafeInteger(error?.code) ? error.code : null,
          stdout: String(error?.stdout ?? '').slice(-4_000),
          stderr: String(error?.stderr ?? '').slice(-4_000),
        });
      } finally {
        await removeTree(copy);
      }
      return {
        renderer: identity.name,
        revision: identity.revision,
        tag: identity.tag,
        outputDir: output,
        suggestionForm: false,
        mode: renderMode(mode),
        provenanceSkipped: await readProvenanceReport(reportEnvironment),
        commands: { build: command },
        logs: {
          buildStdoutTail: String(result.stdout ?? '').slice(-4_000),
          buildStderrTail: String(result.stderr ?? '').slice(-4_000),
        },
      };
    });
  };
}
