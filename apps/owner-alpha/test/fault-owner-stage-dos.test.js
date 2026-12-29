import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computePolicyRevision, validateOwnerAlphaConfig } from '../src/config.js';
import { createOwnerAlphaHandler } from '../src/server.js';

const cleanups = [];
afterEach(async () => {
  for (const root of cleanups.splice(0)) await rm(root, { recursive: true, force: true });
});

test('unauthenticated cross-origin POSTs to /owner/stage must not lock the signed-in owner out of staging edits', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-stage-dos-'));
  cleanups.push(root);
  execFileSync('git', ['init', '-q', root]);
  await writeFile(path.join(root, '.gitignore'), '.workspace/\n');

  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  const config = validateOwnerAlphaConfig(raw);
  const origin = `http://${config.listen.host}:${config.listen.port}`;
  const readerOrigin = `http://${config.listen.host}:${config.listen.readerPort}`;
  const text = '# Page\n\nCorrect teh typo.\n';
  const base = Buffer.from(text);
  const session = {
    schemaVersion: 1,
    artifactType: 'owner-alpha-edit-session',
    relativePath: 'docs/page.md',
    slug: 'docs/page',
    liveUrl: 'https://example.org/docs/page',
    baseCommit: '1'.repeat(40),
    policyRevision: computePolicyRevision(config),
    source: {
      text,
      bytesBase64: base.toString('base64'),
      byteLength: base.length,
      digest: `sha-256=:${createHash('sha256').update(base).digest('base64')}:`,
      frontmatter: null,
    },
  };
  const handoff = {
    source: { path: session.relativePath, byteLength: base.length, sha256: createHash('sha256').update(base).digest('hex') },
    revision: session.baseCommit,
    slug: session.slug,
    operations: [{ operationId: 'edit-1', start: base.indexOf('teh'), end: base.indexOf('teh') + 3, expected: 'teh', replacement: 'the' }],
  };

  const handler = createOwnerAlphaHandler({
    config,
    projectRoot: root,
    createEditSession: async () => session,
    saveEdit: async ({ jobId }) => ({ jobId, state: 'accepted' }),
    lookupJob: async () => null,
  });
  const request = (url, { method = 'GET', cookie, requestOrigin, body, type } = {}) => handler(new Request(`${origin}${url}`, {
    method,
    headers: {
      Host: new URL(origin).host,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(requestOrigin ? { Origin: requestOrigin } : {}),
      ...(type ? { 'Content-Type': type } : {}),
    },
    body,
  }));

  const login = await request(`/owner/bootstrap?token=${handler.bootstrapToken}`);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  // Any hostile third-party page open in the owner's browser sends 64 simple cross-origin form POSTs.
  const junk = new URLSearchParams({
    changeSet: JSON.stringify({
      source: { path: 'nonexistent.md', byteLength: 5, sha256: '0'.repeat(64) },
      revision: '0'.repeat(40),
      slug: 'nonexistent',
      operations: [{ operationId: 'op-1', start: 0, end: 1, expected: 'a', replacement: 'b' }],
    }),
  }).toString();

  for (let i = 0; i < 64; i += 1) {
    await request('/owner/stage', {
      method: 'POST',
      requestOrigin: 'https://hostile.example',
      type: 'application/x-www-form-urlencoded',
      body: junk,
    });
  }

  // Now the real signed-in owner tries to stage a legitimate edit from the reader origin.
  const ownerStage = await request('/owner/stage', {
    method: 'POST',
    cookie,
    requestOrigin: readerOrigin,
    type: 'application/x-www-form-urlencoded',
    body: new URLSearchParams({ changeSet: JSON.stringify(handoff) }).toString(),
  });
  expect(ownerStage.status).toBe(303);
});

test('/owner/stage enforces exact Origin and Sec-Fetch-Site and never blocks the signed-in owner when full', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-stage-origin-'));
  cleanups.push(root);
  execFileSync('git', ['init', '-q', root]);
  await writeFile(path.join(root, '.gitignore'), '.workspace/\n');

  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  const config = validateOwnerAlphaConfig(raw);
  const origin = `http://${config.listen.host}:${config.listen.port}`;
  const readerOrigin = `http://${config.listen.host}:${config.listen.readerPort}`;
  let saveCalls = 0;
  const handoff = {
    source: { path: 'docs/page.md', byteLength: 10, sha256: '1'.repeat(64) },
    revision: '2'.repeat(40),
    slug: 'docs/page',
    operations: [{ operationId: 'edit-1', start: 0, end: 1, expected: 'a', replacement: 'b' }],
  };
  const body = new URLSearchParams({ changeSet: JSON.stringify(handoff) }).toString();

  const handler = createOwnerAlphaHandler({
    config,
    projectRoot: root,
    createEditSession: async () => { throw new Error('staging must not read source'); },
    saveEdit: async () => { saveCalls += 1; return { jobId: 'OA-1', state: 'accepted' }; },
    lookupJob: async () => null,
  });
  const stage = ({ cookie, requestOrigin, secFetchSite } = {}) => handler(new Request(`${origin}/owner/stage`, {
    method: 'POST',
    headers: {
      Host: new URL(origin).host,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(requestOrigin !== undefined ? { Origin: requestOrigin } : {}),
      ...(secFetchSite !== undefined ? { 'Sec-Fetch-Site': secFetchSite } : {}),
    },
    body,
  }));

  const login = await handler(new Request(`${origin}/owner/bootstrap?token=${handler.bootstrapToken}`, {
    headers: { Host: new URL(origin).host },
  }));
  const cookie = login.headers.get('set-cookie').split(';')[0];

  // Missing, unexplained null, foreign and mismatched origins are all refused.
  for (const denied of [
    {},
    { requestOrigin: 'null' },
    { requestOrigin: 'null', cookie },
    { requestOrigin: 'null', secFetchSite: 'cross-site' },
    { requestOrigin: 'null', secFetchSite: 'none' },
    { requestOrigin: 'https://hostile.example' },
    { requestOrigin: 'https://hostile.example', cookie },
    { requestOrigin: readerOrigin, secFetchSite: 'cross-site' },
    { requestOrigin: readerOrigin, secFetchSite: 'same-origin' },
    { requestOrigin: origin, secFetchSite: 'cross-site' },
    { requestOrigin: origin, secFetchSite: 'same-site' },
    { requestOrigin: origin, secFetchSite: 'none' },
  ]) {
    const res = await stage(denied);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('invalid-origin');
  }

  // Exact reader origin (with same-site) and exact owner origin (with same-origin) succeed without saving.
  expect((await stage({ requestOrigin: readerOrigin, secFetchSite: 'same-site' })).status).toBe(303);
  expect((await stage({ requestOrigin: origin, secFetchSite: 'same-origin' })).status).toBe(303);
  // A page built before the reader named itself: the browser vouches that it is the same site.
  expect((await stage({ requestOrigin: 'null', secFetchSite: 'same-site' })).status).toBe(303);

  // Fill all 64 slots anonymously from the reader origin.
  for (let i = 0; i < 61; i += 1) {
    expect((await stage({ requestOrigin: readerOrigin, secFetchSite: 'same-site' })).status).toBe(303);
  }
  expect((await stage({ requestOrigin: readerOrigin, secFetchSite: 'same-site' })).status).toBe(503);

  // The signed-in owner is never blocked, even when all 64 slots are full (anonymous or authenticated).
  for (let i = 0; i < 66; i += 1) {
    expect((await stage({ cookie, requestOrigin: readerOrigin, secFetchSite: 'same-site' })).status).toBe(303);
  }
  // Anonymous staging still cannot evict the owner's staged drafts.
  expect((await stage({ requestOrigin: readerOrigin, secFetchSite: 'same-site' })).status).toBe(503);
  expect(saveCalls).toBe(0);
});

// The reader is served with no-referrer, so a plain form would arrive with `Origin: null`.
// This drives the page's own Save code through a real browser. Needs Chromium.
test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')('the reader page can really hand an edit to the owner server', async () => {
  const { chromium } = await import('../../../docs/node_modules/@playwright/test/index.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-stage-browser-'));
  cleanups.push(root);
  const raw = JSON.parse(await readFile(new URL('../owner-alpha.example.json', import.meta.url), 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  const seen = [];
  let handler;
  const owner = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (new URL(request.url).pathname === '/owner/stage') seen.push(request.headers.get('origin'));
    return handler(request);
  } });
  const bundle = await Bun.build({ entrypoints: [path.join(import.meta.dir, '../../../renderers/quartz-cyberbase/components/suggestModeFinish.ts')], target: 'browser' });
  const code = await bundle.outputs[0].text();
  const slug = 'docs/page';
  const source = { path: 'docs/page.md', byteLength: 10, sha256: '1'.repeat(64) };
  const reader = Bun.serve({ hostname: '127.0.0.1', port: owner.port + 1, fetch(request) {
    if (new URL(request.url).pathname === '/finish.js') return new Response(code, { headers: { 'Content-Type': 'text/javascript' } });
    const link = `http://127.0.0.1:${owner.port}/owner/in-place?relativePath=${encodeURIComponent(source.path)}&slug=${encodeURIComponent(slug)}`;
    return new Response(`<!doctype html><html><head></head><body><p class="edit-this-page"><a href="${link.replaceAll('&', '&amp;')}">Edit</a></p>
<form id="f" data-page-slug="${slug}" data-source-revision="${'2'.repeat(40)}"></form></body></html>`, { headers: { 'Content-Type': 'text/html', 'Referrer-Policy': 'no-referrer' } });
  } });
  raw.listen.port = owner.port;
  raw.listen.readerPort = reader.port;
  handler = createOwnerAlphaHandler({
    config: validateOwnerAlphaConfig(raw), projectRoot: root,
    createEditSession: async () => { throw new Error('staging must not read source'); },
    saveEdit: async () => { throw new Error('staging must not save'); },
    lookupJob: async () => null,
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${reader.port}/notes/a-private-title#owner-edit`);
    await Promise.all([
      page.waitForURL('**/owner/staged/**'),
      page.evaluate(async (sourceIdentity) => {
        const { createFinishAction } = await import('/finish.js');
        await createFinishAction(document.querySelector('#f'), sourceIdentity)
          .submit({ operations: [{ operationId: 'edit-1', start: 0, end: 1, expected: 'a', replacement: 'b' }] });
      }, source),
    ]);
    expect(seen).toEqual([`http://127.0.0.1:${reader.port}`]);
  } finally {
    await browser.close();
    owner.stop(true);
    reader.stop(true);
  }
}, 30_000);
