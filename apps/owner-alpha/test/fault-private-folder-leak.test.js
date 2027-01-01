import { afterEach, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { project } from '../../../packages/projection/src/index.js';

const exec = promisify(execFile);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RENDERER_DIR = path.join(PROJECT_ROOT, 'renderers/quartz-cyberbase');
const SEED_DIR = process.env.QUARTZ_SEED_DIR
  || path.join(PROJECT_ROOT, '.workspace/suggestions-rehearsal-renderer');
// These build a real site. Without a renderer copy they skip; the site starter
// workflow provides one, and a QUARTZ_SEED_DIR that is wrong fails instead.
const rendererTest = test.skipIf(!process.env.QUARTZ_SEED_DIR && !existsSync(SEED_DIR));

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function exists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

rendererTest('opt-in note from a private folder with an explicit slug does not leak the private folder path in aliases or contentIndex.json', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-private-folder-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const projectedDir = path.join(root, 'projected');
  const quartzDir = path.join(root, 'quartz');
  const publicDir = path.join(root, 'public');

  await mkdir(path.join(vaultDir, 'Public'), { recursive: true });
  await mkdir(path.join(vaultDir, 'Private-Clients/Client-Alpha'), { recursive: true });
  await writeFile(path.join(vaultDir, 'publish.yml'), [
    'allow:',
    '  - Public',
    '',
  ].join('\n'));
  await writeFile(path.join(vaultDir, 'Public/index.md'), [
    '---',
    'title: Home',
    'slug: index',
    '---',
    'Public home page.',
    '',
  ].join('\n'));
  await writeFile(path.join(vaultDir, 'Private-Clients/Client-Alpha/Shareable.md'), [
    '---',
    'title: Shareable Guide',
    'cb-publish: true',
    'slug: public-article',
    '---',
    'Published from outside the allowlisted folder with an explicit slug.',
    '',
  ].join('\n'));

  const projected = project(vaultDir, projectedDir);
  expect(projected.ok).toBe(true);

  const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
  await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
  await exec(path.join(RENDERER_DIR, 'build.sh'), [projectedDir, quartzDir], {
    env: { ...env, OUTPUT_DIR: publicDir, CYBERBASER_EDIT_LINK_MODE: 'public' },
    timeout: 120_000,
  });

  expect(await exists(path.join(publicDir, 'public-article.html'))).toBe(true);

  const aliasHtmlExists = await exists(path.join(publicDir, 'Private-Clients/Client-Alpha/Shareable.html'));
  const indexJson = await readFile(path.join(publicDir, 'static/contentIndex.json'), 'utf8');
  const leaksFolderInIndex = indexJson.includes('Private-Clients') || indexJson.includes('Client-Alpha');
  expect({ aliasHtmlExists, leaksFolderInIndex }).toEqual({
    aliasHtmlExists: false,
    leaksFolderInIndex: false,
  });
}, 120_000);

async function walkRelFiles(root, prefix = '') {
  const out = [];
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walkRelFiles(root, rel)));
    else out.push(rel);
  }
  return out.sort();
}

rendererTest('private-origin note and exclusive asset leak nothing across full public output while allowlisted notes keep redirects and source links', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-private-full-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));

  const vaultDir = path.join(root, 'vault');
  const projectedDir = path.join(root, 'projected');
  const quartzDir = path.join(root, 'quartz');
  const publicDir = path.join(root, 'public');
  const siteConfigPath = path.join(root, 'site.yml');

  await mkdir(path.join(vaultDir, 'Public'), { recursive: true });
  await mkdir(path.join(vaultDir, 'Private-Clients/Client-Alpha'), { recursive: true });
  await writeFile(siteConfigPath, [
    'site:',
    '  title: Test Site',
    '  baseUrl: example.test',
    'source:',
    '  provider: github',
    '  repository: example/vault',
    '  branch: main',
    '',
  ].join('\n'));
  await writeFile(path.join(vaultDir, 'publish.yml'), 'allow:\n  - Public\n');
  await writeFile(path.join(vaultDir, 'Public/index.md'), [
    '---',
    'title: Home',
    'slug: index',
    '---',
    'Home links to [[guides/public-article]] and [[guides/moved-public]].',
    '',
  ].join('\n'));
  await writeFile(path.join(vaultDir, 'Public/Allowlisted-Old.md'), [
    '---',
    'title: Moved Public Page',
    'slug: guides/moved-public',
    'tags:',
    '  - shared-tag',
    '---',
    'Allowed note with slug keeps redirect and source links.',
    '',
  ].join('\n'));
  // Private-origin note WITHOUT explicit title, with nested slug, tag, backlink target, and exclusive private image.
  await writeFile(path.join(vaultDir, 'Private-Clients/Client-Alpha/Secret-Filename.md'), [
    '---',
    'cb-publish: true',
    'slug: guides/public-article',
    'tags:',
    '  - shared-tag',
    '---',
    'Links back to [[index|Home]] and embeds ![[client-secret-diagram.png]].',
    '',
  ].join('\n'));
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789cc3f8cfc00000000301010018dd8db00000000049454e44ae426082',
    'hex',
  );
  await writeFile(path.join(vaultDir, 'Private-Clients/Client-Alpha/client-secret-diagram.png'), tinyPng);

  const projected = project(vaultDir, projectedDir);
  expect(projected.ok).toBe(true);
  expect(projected.leakTest.ok).toBe(true);

  const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
  await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
  await exec(path.join(RENDERER_DIR, 'build.sh'), [projectedDir, quartzDir], {
    env: {
      ...env,
      OUTPUT_DIR: publicDir,
      CYBERBASER_EDIT_LINK_MODE: 'public',
      CYBERBASER_SITE_CONFIG: siteConfigPath,
    },
    timeout: 120_000,
  });

  const allOut = await walkRelFiles(publicDir);
  const pathSecrets = ['Private-Clients', 'Client-Alpha', 'Secret-Filename', 'client-secret-diagram', '.cyberbaser'];
  const textSecrets = ['Private-Clients', 'Client-Alpha', 'Secret-Filename', 'client-secret-diagram', '.cyberbaser/projection.json'];

  // No emitted file path may reveal any private folder, file, asset, or projection metadata.
  for (const rel of allOut) {
    for (const secret of pathSecrets) {
      expect(rel.includes(secret), `path ${rel} leaked ${secret}`).toBe(false);
    }
  }

  // No text output (HTML, JSON, XML, RSS, sitemap, folder/tag pages) may reveal any private name.
  for (const rel of allOut) {
    if (!/\.(html|json|xml|txt|css|js)$/i.test(rel)) continue;
    const text = await readFile(path.join(publicDir, rel), 'utf8');
    for (const secret of textSecrets) {
      expect(text.includes(secret), `file ${rel} leaked ${secret}`).toBe(false);
    }
  }

  // Search index must not carry filePath on any entry.
  const indexObj = JSON.parse(await readFile(path.join(publicDir, 'static/contentIndex.json'), 'utf8'));
  for (const [slug, entry] of Object.entries(indexObj)) {
    expect('filePath' in entry, `contentIndex entry ${slug} still has filePath`).toBe(false);
  }

  // Private-origin note renders at its public slug with its opaque image asset intact and no GitHub source links.
  const articleHtml = await readFile(path.join(publicDir, 'guides/public-article.html'), 'utf8');
  const assetMatch = articleHtml.match(/src="\.\.\/(_assets\/[0-9a-f]{24}\.png)"/);
  expect(assetMatch).not.toBeNull();
  expect(await exists(path.join(publicDir, assetMatch[1]))).toBe(true);
  expect(articleHtml.includes('cb-note-actions')).toBe(false);
  expect(articleHtml.includes('cb-note-interact')).toBe(false);
  expect(articleHtml.includes('edit-this-page')).toBe(false);
  expect(articleHtml.includes('github.com/example/vault/blob/')).toBe(false);
  expect(articleHtml.includes('github.com/example/vault/edit/')).toBe(false);

  // Allowlisted note with slug keeps its old-path redirect AND its GitHub source links.
  expect(await exists(path.join(publicDir, 'Public/Allowlisted-Old.html'))).toBe(true);
  const movedPublicHtml = await readFile(path.join(publicDir, 'guides/moved-public.html'), 'utf8');
  expect(movedPublicHtml.includes('github.com/example/vault/blob/main/Public/Allowlisted-Old.md')).toBe(true);
}, 120_000);
