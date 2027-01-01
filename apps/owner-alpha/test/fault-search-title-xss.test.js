// Opt-in real Chromium test proving a plain frontmatter title containing angle
// brackets executes script inside Quartz Search while rendering inert on the page.
//
// Run with: CYBERBASER_SITE_EDIT_BROWSER=1 bun test apps/owner-alpha/test/fault-search-title-xss.test.js
import { afterEach, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RENDERER_DIR = path.join(PROJECT_ROOT, 'renderers/quartz-cyberbase');
const SEED_DIR = process.env.QUARTZ_SEED_DIR
  || path.join(PROJECT_ROOT, '.workspace/suggestions-rehearsal-renderer');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
};

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')(
  'searching for a note whose frontmatter title contains angle brackets does not execute HTML/script in Quartz Search',
  async () => {
    const { chromium } = await import(
      fileURLToPath(new URL('../../../docs/node_modules/playwright/index.mjs', import.meta.url))
    );

    const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-search-xss-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));

    const contentDir = path.join(root, 'content');
    const quartzDir = path.join(root, 'quartz');
    const publicDir = path.join(root, 'public');

    await mkdir(path.join(contentDir, 'pub'), { recursive: true });
    await writeFile(path.join(contentDir, 'index.md'), '---\ntitle: Home\n---\n[[pub/xss-example|XSS guide]]\n');
    await writeFile(path.join(contentDir, 'pub/xss-example.md'), [
      '---',
      'title: "Guide <img src=x onerror=window.__quartzSearchXss=1>"',
      '---',
      'Plain documentation note about HTML escaping.',
      '',
    ].join('\n'));

    const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
    await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
    await exec(path.join(RENDERER_DIR, 'build.sh'), [contentDir, quartzDir], {
      env: { ...env, OUTPUT_DIR: publicDir, CYBERBASER_EDIT_LINK_MODE: 'public' },
      timeout: 120_000,
    });

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        let rel = decodeURIComponent(new URL(req.url).pathname);
        if (rel === '/') rel = '/index.html';
        const full = path.resolve(publicDir, '.' + rel);
        if (!full.startsWith(publicDir + path.sep) && full !== publicDir) {
          return new Response('forbidden', { status: 403 });
        }
        try {
          const data = await readFile(full);
          const type = MIME[path.extname(full)] ?? 'application/octet-stream';
          return new Response(data, { headers: { 'content-type': type } });
        } catch {
          return new Response('not found', { status: 404 });
        }
      },
    });
    cleanup.push(() => server.stop(true));

    const browser = await chromium.launch({ headless: true });
    cleanup.push(() => browser.close());
    const page = await browser.newPage();

    // Visiting the note itself renders the title safely via Preact escaping.
    await page.goto(`http://127.0.0.1:${server.port}/pub/xss-example.html`, { waitUntil: 'networkidle' });
    expect(await page.evaluate(() => window.__quartzSearchXss)).toBeUndefined();

    // Searching from the home page must also keep the title inert.
    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'networkidle' });
    await page.locator('button.search-button').first().click();
    await page.locator('input.search-bar').first().fill('Guide');
    await page.locator('.result-card').first().waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(200);

    expect(await page.evaluate(() => window.__quartzSearchXss)).toBeUndefined();
  },
  120_000,
);

const REAL_READER_HEADERS = {
  'content-security-policy': [
    "default-src 'none'",
    "base-uri 'none'",
    "connect-src 'self'",
    "font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data: blob:",
    "manifest-src 'self'",
    "media-src 'self'",
    "object-src 'none'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
    "worker-src 'self' blob:",
  ].join('; '),
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')(
  'real Chromium with real page headers keeps titles, tags, excerpts, link previews, and Explorer safe and working',
  async () => {
    const { chromium } = await import(
      fileURLToPath(new URL('../../../docs/node_modules/playwright/index.mjs', import.meta.url))
    );

    const root = await mkdtemp(path.join(os.tmpdir(), 'cb-fault-browser-full-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));

    const contentDir = path.join(root, 'content');
    const quartzDir = path.join(root, 'quartz');
    const publicDir = path.join(root, 'public');

    const trickyTitle = `Guide <img src=x onerror=window.__xssTitle=1> & "quotes" 'single'`;
    const trickyTag = `tag<img-src=x-onerror=window.__xssTag=1>`;

    await mkdir(path.join(contentDir, 'pub'), { recursive: true });
    await writeFile(
      path.join(contentDir, 'index.md'),
      [
        '---',
        'title: Home',
        '---',
        'Hover preview link: [[pub/tricky|Tricky Guide]]',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(contentDir, 'pub/tricky.md'),
      [
        '---',
        `title: ${JSON.stringify(trickyTitle)}`,
        'tags:',
        `  - ${JSON.stringify(trickyTag)}`,
        '---',
        'Compare A < B & `"C" \'D\'` with `for %%i in (*.txt)` in code.',
        '',
        '%% SECRET_POPOVER_COMMENT %%',
        '',
        'Visible closing line.',
        '',
        '%% UNCLOSED_POPOVER_SECRET',
        '',
      ].join('\n'),
    );

    const env = { ...process.env, QUARTZ_OFFLINE: '1', QUARTZ_SEED_DIR: SEED_DIR };
    await exec(path.join(RENDERER_DIR, 'setup.sh'), [quartzDir], { env, timeout: 120_000 });
    await exec(path.join(RENDERER_DIR, 'build.sh'), [contentDir, quartzDir], {
      env: { ...env, OUTPUT_DIR: publicDir, CYBERBASER_EDIT_LINK_MODE: 'public' },
      timeout: 120_000,
    });

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        let rel = decodeURIComponent(new URL(req.url).pathname);
        if (rel === '/') rel = '/index.html';
        let full = path.resolve(publicDir, '.' + rel);
        if (!full.startsWith(publicDir + path.sep) && full !== publicDir) {
          return new Response('forbidden', { status: 403 });
        }
        try {
          const data = await readFile(full);
          const type = MIME[path.extname(full)] ?? 'application/octet-stream';
          return new Response(data, { headers: { ...REAL_READER_HEADERS, 'content-type': type } });
        } catch {
          try {
            const data = await readFile(full + '.html');
            return new Response(data, {
              headers: { ...REAL_READER_HEADERS, 'content-type': MIME['.html'] },
            });
          } catch {
            return new Response('not found', { status: 404, headers: REAL_READER_HEADERS });
          }
        }
      },
    });
    cleanup.push(() => server.stop(true));

    const browser = await chromium.launch({ headless: true });
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'networkidle' });

    // 1. Explorer renders cleanly without filePath in contentIndex.json and shows literal title text.
    const explorerText = await page.locator('.explorer-ul').first().innerText();
    expect(explorerText).toContain('pub');

    // 2. Link preview (hover popover) displays literal title and code %%, hides comments, and runs no script.
    const link = page.locator('article a.internal').first();
    await link.hover();
    const popover = page.locator('.popover.active-popover').first();
    await popover.waitFor({ state: 'visible', timeout: 10_000 });
    const popoverState = await popover.evaluate((el) => ({
      text: el.textContent ?? '',
      imgCount: el.querySelectorAll('img').length,
    }));
    expect(popoverState.text).toContain(trickyTitle);
    expect(popoverState.text).toContain('for %%i in (*.txt)');
    expect(popoverState.text).not.toContain('SECRET_POPOVER_COMMENT');
    expect(popoverState.text).not.toContain('UNCLOSED_POPOVER_SECRET');
    expect(popoverState.imgCount).toBe(0);
    await page.mouse.move(0, 0);

    // 3. Basic search displays literal title & excerpt with highlight spans working and zero injected <img>.
    await page.locator('button.search-button').first().click();
    const searchBar = page.locator('input.search-bar').first();
    await searchBar.fill('Guide');
    const card = page.locator('.result-card').first();
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(150);

    const searchState = await card.evaluate((el) => ({
      titleText: el.querySelector('.card-title')?.textContent ?? '',
      titleHighlight: el.querySelector('.card-title span.highlight')?.textContent ?? '',
      descText: el.querySelector('.card-description')?.textContent ?? '',
      imgCount: el.querySelectorAll('img').length,
    }));
    expect(searchState.titleText).toBe(trickyTitle);
    expect(searchState.titleHighlight).toBe('Guide');
    expect(searchState.descText).toContain(`Compare A < B & "C" 'D'`);
    expect(searchState.descText).not.toContain('&lt;');
    expect(searchState.descText).not.toContain('&amp;');
    expect(searchState.imgCount).toBe(0);

    // 4. Regex metacharacters in search input do not throw or break search.
    await searchBar.fill('<img');
    await page.waitForTimeout(150);
    const metaHighlight = await page.locator('.result-card .card-title span.highlight').first().textContent();
    expect(metaHighlight).toBe('<img');

    // 5. Tag search displays tricky tag as inert text with match-tag class and zero injected <img>.
    await searchBar.fill('#tag');
    await page.locator('.result-card .tags').first().waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(150);
    const tagState = await page.locator('.result-card').first().evaluate((el) => ({
      tagText: el.querySelector('.tags p.match-tag')?.textContent ?? '',
      titleText: el.querySelector('.card-title')?.textContent ?? '',
      imgCount: el.querySelectorAll('img').length,
    }));
    expect(tagState.tagText).toBe(`#${trickyTag}`);
    expect(tagState.titleText).toBe(trickyTitle);
    expect(tagState.imgCount).toBe(0);

    const xssFlags = await page.evaluate(() => ({
      title: window.__xssTitle,
      tag: window.__xssTag,
    }));
    expect(xssFlags).toEqual({ title: undefined, tag: undefined });
    expect(pageErrors).toEqual([]);
  },
  120_000,
);
