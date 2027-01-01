// The opt-in public "Edit this page" link (design/public-site-editing.mdx):
// what the pinned renderer emits, what the leak check accepts in a finished
// build, and the live check of the edited page. Fakes only, no network.
import { afterAll, describe, expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPublicPagePath, parsePublicEditQuery } from '../../../packages/signed-intent/src/public-site-editing.js';
import { editLinkForPage, resolvePublicEditOptions, resolvePublicEditorOrigin } from '../../../renderers/quartz-cyberbase/components/editLink.ts';
import { PUBLIC_DEPLOY_CODES, createPublicDeploy } from '../src/publisher/public-deploy/index.js';
import {
  LEAK_CODES, checkPublicSnapshot, isValidPublicEditBasePath, isValidPublicEditorOrigin,
} from '../src/publisher/public-deploy/leak-check.js';
import { renderModeEnvironment } from '../src/renderer-slot.js';
import cloudflare from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { expectCode, snapshotOf } from './public-deploy-conformance.js';

const COMPONENTS = fileURLToPath(new URL('../../../renderers/quartz-cyberbase/components/', import.meta.url));
const ORIGIN = 'https://edit.cyberchief.example';
const CODE = 'leak-invalid-public-edit-link';
const publicEdit = { editorOrigin: ORIGIN, site: 'cyberchief' };
const forge = { mode: 'public', repoUrl: 'https://github.com/example/vault', branch: 'main' };
const enabled = { ...forge, publicEdit };
const SOURCE = 'Private Drafts/Some post.md';

const cleanup = [];
afterAll(async () => { for (const directory of cleanup) await rm(directory, { recursive: true, force: true }); });
async function temporary(name) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `edit-link-${name}-`));
  cleanup.push(directory);
  return directory;
}

// The real component files, laid out as setup.sh lays them out in Quartz, with
// a small HTML-writing JSX function in place of Preact.
let component;
async function render(opts, fileData) {
  component ??= (async () => {
    const root = await temporary('component');
    await mkdir(path.join(root, 'components'));
    await mkdir(path.join(root, 'util'));
    for (const name of ['editLink.ts', 'editEntry.tsx', 'editEntryConfig.ts']) await cp(path.join(COMPONENTS, name), path.join(root, 'components', name));
    await writeFile(path.join(root, 'components', 'types.ts'), 'export {}\n');
    await writeFile(path.join(root, 'util', 'lang.ts'), 'export const classNames = (display, ...names) => [display, ...names].filter(Boolean).join(" ")\n');
    await writeFile(path.join(root, 'util', 'h.ts'), `
const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")
export const F = "fragment"
export const h = (tag, props, ...children) => {
  if (typeof tag === "function") return tag(props ?? {})
  const body = children.flat(9).filter((child) => child !== undefined && child !== null && child !== false).join("")
  if (tag === F) return body
  const attributes = Object.entries(props ?? {}).filter(([, value]) => value !== undefined)
  return "<" + tag + attributes.map(([name, value]) => " " + name + '="' + escape(value) + '"').join("") + ">" + body + "</" + tag + ">"
}
`);
    for (const name of ['EditThisPage.tsx', 'editEntry.tsx']) {
      const source = await readFile(path.join(COMPONENTS, name), 'utf8');
      await writeFile(path.join(root, 'components', name), `/** @jsxRuntime classic */\n/** @jsx h */\n/** @jsxFrag F */\nimport { h, F } from "../util/h"\n${source}`);
    }
    return (await import(path.join(root, 'components', 'EditThisPage.tsx'))).default;
  })();
  return (await component)(opts)({ fileData });
}

describe('renderer: public edit link', () => {
  test('switched off, the link and its markup are exactly what they were', async () => {
    const href = 'https://github.com/example/vault/edit/main/Private%20Drafts/Some%20post.md';
    for (const opts of [forge, { ...forge, publicEdit: undefined }]) {
      expect(editLinkForPage(SOURCE, 'some-post', opts)).toStrictEqual({ href, external: true });
      expect(await render(opts, { relativePath: SOURCE, slug: 'some-post' })).toBe('<p class="edit-this-page">'
        + `<a href="${href}" target="_blank" rel="noopener noreferrer" title="Private Drafts/Some post.md" aria-label="Edit this page">`
        + '<span aria-hidden="true">✎</span> Edit</a></p>');
    }
  });

  test('a full multi-page disabled public site build is byte-identical to baseline', async () => {
    const pages = [
      { path: 'index.html', relativePath: 'content/index.md', slug: 'index', body: '<main><h1>Home</h1><p>Welcome.</p></main>' },
      { path: 'some-post.html', relativePath: SOURCE, slug: 'some-post', body: '<main><p>On Friday.</p></main>' },
      { path: 'posts/index.html', relativePath: 'content/posts/index.md', slug: 'posts/index', body: '<main><p>Posts</p></main>' },
      { path: 'notes/café.html', relativePath: 'content/notes/café.md', slug: 'notes/café', body: '<main><p>Café</p></main>' },
      { path: 'tags/news.html', relativePath: 'content/tags/news.md', slug: 'tags/news', body: '<main><p>News</p></main>' },
      { path: '404.html', relativePath: undefined, slug: '404', body: '<main><p>Missing</p></main>' },
    ];
    const renderSite = async (opts) => {
      const files = [];
      for (const { path: filePath, relativePath, slug, body } of pages) {
        const footer = await render(opts, { relativePath, slug }) ?? '';
        files.push({ path: filePath, bytes: Buffer.from(`<!doctype html><html><body>${body}${footer}</body></html>`) });
      }
      files.push({ path: 'style.css', bytes: Buffer.from('body{margin:0}\n') });
      return checkPublicSnapshot(files, { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://127.0.0.1:4317'] });
    };
    const baseline = await renderSite(forge);
    const disabled = await renderSite({ ...forge, publicEdit: undefined });
    expect(disabled.artifactDigest).toBe(baseline.artifactDigest);
    expect(disabled.files).toEqual(baseline.files);
    for (const file of baseline.files) {
      expect(disabled.read(file.path).equals(baseline.read(file.path))).toBe(true);
    }
  });

  test('switched on, it is one plain link that names only the site and the public path', async () => {
    const html = await render(enabled, { relativePath: SOURCE, slug: 'some-post' });
    expect(html).toBe('<p class="edit-this-page">'
      + `<a href="${ORIGIN}/edit?site=cyberchief&amp;pagePath=%2Fsome-post" rel="noopener noreferrer" referrerpolicy="no-referrer" aria-label="Edit this page">`
      + '<span aria-hidden="true">✎</span> Edit this page</a></p>');
    for (const leaked of ['Private', 'Some post', '.md', 'github', 'title=', 'target=']) expect(html).not.toContain(leaked);
    checkPublicSnapshot(snapshotOf({ 'some-post.html': html }), { publicBaseUrl: 'https://cyberchief.example/', publicEdit });
  });

  test('paths are canonical and round-trip through the editor\'s own parser', () => {
    for (const [slug, basePath, pagePath] of [
      ['index', undefined, '/'],
      ['index', '/docs', '/docs'],
      ['index', '/', '/'],
      ['posts/index', undefined, '/posts'],
      ['posts/2026/first', undefined, '/posts/2026/first'],
      ['posts/first', '/docs/', '/docs/posts/first'],
      ['reindex', undefined, '/reindex'],
      ['notes/café/日本語', undefined, '/notes/caf%C3%A9/%E6%97%A5%E6%9C%AC%E8%AA%9E'],
      ["a-(b)'s-&-c+d", undefined, "/a-(b)'s-%26-c%2Bd"],
    ]) {
      const { href } = editLinkForPage(SOURCE, slug, { ...forge, publicEdit: { ...publicEdit, basePath } });
      expect(href.startsWith(`${ORIGIN}/edit?`)).toBe(true);
      expect(parsePublicEditQuery(new URL(href).search)).toEqual({ site: 'cyberchief', pagePath });
      expect(canonicalPublicPagePath(pagePath)).toBe(pagePath);
    }
  });

  test('pages without a source or a usable public path get no link, and no forge link instead', async () => {
    for (const [source, slug] of [[undefined, 'folder/index'], [SOURCE, undefined], [SOURCE, 'tags'], [SOURCE, 'tags/topic'],
      [SOURCE, 'a//b'], [SOURCE, '../up'], [SOURCE, 'a%2Fb'], [SOURCE, 'a?b'], [SOURCE, 'a\\b'], [SOURCE, 'bad\ud800'], [SOURCE, 'x'.repeat(600)]]) {
      expect(editLinkForPage(source, slug, enabled)).toBeNull();
    }
    expect(await render(enabled, { relativePath: undefined, slug: 'folder/index' })).toBeNull();
  });

  test('a private or inexact editor address, a refused site or a bad base path stops the build', () => {
    const refused = (change) => expect(() => editLinkForPage(SOURCE, 'some-post', { ...forge, publicEdit: { ...publicEdit, ...change } })).toThrow(/publicEdit/u);
    for (const editorOrigin of BAD_ORIGINS) refused({ editorOrigin });
    for (const site of BAD_SITES) refused({ site });
    for (const basePath of ['docs', '/a//b', '/../x', '/a b', '/%', '/a%2Fb']) refused({ basePath });
  });

  test('layout env resolver and renderer mode environment stay off by default and fail closed on invalid publicEdit', () => {
    expect(resolvePublicEditOptions({}, 'public')).toBeUndefined();
    expect(resolvePublicEditOptions({}, 'owner')).toBeUndefined();
    expect(resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN, CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief' }, 'public'))
      .toEqual({ editorOrigin: ORIGIN, site: 'cyberchief' });
    expect(resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN, CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief' }, 'public', '/docs'))
      .toEqual({ editorOrigin: ORIGIN, site: 'cyberchief', basePath: '/docs' });
    expect(() => resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN, CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief' }, 'owner')).toThrow();
    expect(() => resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN }, 'public')).toThrow();
    expect(() => resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief' }, 'public')).toThrow();
    expect(() => resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN, CYBERBASER_PUBLIC_EDIT_SITE: 'site-1' }, 'public')).toThrow();
    expect(() => resolvePublicEditOptions({ CYBERBASER_PUBLIC_EDIT_ORIGIN: 'http://127.0.0.1:4317', CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief' }, 'public')).toThrow();

    expect(renderModeEnvironment('public', null)).toEqual({ CYBERBASER_SOURCE_PROVENANCE: 'disabled', CYBERBASER_EDIT_LINK_MODE: 'public' });
    expect(renderModeEnvironment('public', null, { editorOrigin: ORIGIN, site: 'cyberchief', basePath: '/docs' })).toEqual({
      CYBERBASER_SOURCE_PROVENANCE: 'disabled',
      CYBERBASER_EDIT_LINK_MODE: 'public',
      CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN,
      CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief',
      CYBERBASER_PUBLIC_EDIT_BASE_PATH: '/docs',
    });
    expect(() => renderModeEnvironment('owner', 'http://127.0.0.1:4317', { editorOrigin: ORIGIN, site: 'cyberchief' })).toThrow();
    expect(() => renderModeEnvironment('public', null, { editorOrigin: ORIGIN, site: 'site-1' })).toThrow();
    expect(() => renderModeEnvironment('public', null, { editorOrigin: 'http://edit.cyberchief.example', site: 'cyberchief' })).toThrow();
  });

  test('fault reproduction: renderModeEnvironment should fail closed on private HTTPS origins, ports, paths and bad basePath', () => {
    for (const editorOrigin of ['https://127.0.0.1', 'https://localhost', 'https://edit.local', 'https://box.tail1234.ts.net',
      `${ORIGIN}:8443`, `${ORIGIN}/edit`]) {
      expect(() => renderModeEnvironment('public', null, { editorOrigin, site: 'cyberchief' })).toThrow();
    }
    for (const basePath of ['/../evil', '/a//b', '/a%2Fb']) {
      expect(() => renderModeEnvironment('public', null, { editorOrigin: ORIGIN, site: 'cyberchief', basePath })).toThrow();
    }
  });

  test('editLink.ts, leak-check.js and renderModeEnvironment agree on good and bad editor origins and base paths', () => {
    const goodOrigins = [
      'https://edit.cyberchief.example',
      'https://edit.cybersader.com',
      'https://a-1.b2.example.org',
      'https://xn--bcher-kva.example',
    ];
    const goodBasePaths = ['/', '/docs', '/docs/', '/notes/caf%C3%A9', '/a%20b', `/${'a'.repeat(511)}/`];
    const badBasePaths = ['docs', '//', '/docs//', '/../evil', '/./docs', '/a//b', '/a%2Fb', '/a%25b', '/a b',
      '/notes/café', '/caf%c3%a9', '/%', '/a?b', '/a#b', '/a\\b', `/${'a'.repeat(512)}`, 123];

    for (const editorOrigin of goodOrigins) {
      expect(resolvePublicEditorOrigin(editorOrigin)).toBe(editorOrigin);
      expect(isValidPublicEditorOrigin(editorOrigin)).toBe(true);
      expect(checkPublicSnapshot(snapshotOf({ 'index.html': '<html>Home</html>' }), {
        publicBaseUrl: 'https://cyberchief.example/',
        publicEdit: { editorOrigin, site: 'cyberchief' },
      }).files).toHaveLength(1);
      expect(renderModeEnvironment('public', null, { editorOrigin, site: 'cyberchief' }).CYBERBASER_PUBLIC_EDIT_ORIGIN).toBe(editorOrigin);
    }
    for (const editorOrigin of BAD_ORIGINS) {
      expect(() => resolvePublicEditorOrigin(editorOrigin)).toThrow();
      expect(isValidPublicEditorOrigin(editorOrigin)).toBe(false);
      expect(() => checkPublicSnapshot(snapshotOf({ 'index.html': '<html>Home</html>' }), {
        publicBaseUrl: 'https://cyberchief.example/',
        publicEdit: { editorOrigin, site: 'cyberchief' },
      })).toThrow();
      expect(() => renderModeEnvironment('public', null, { editorOrigin, site: 'cyberchief' })).toThrow();
    }
    for (const basePath of goodBasePaths) {
      expect(isValidPublicEditBasePath(basePath)).toBe(true);
      expect(resolvePublicEditOptions({
        CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN,
        CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief',
        CYBERBASER_PUBLIC_EDIT_BASE_PATH: basePath,
      }, 'public').basePath).toBe(basePath);
      expect(renderModeEnvironment('public', null, { editorOrigin: ORIGIN, site: 'cyberchief', basePath }).CYBERBASER_PUBLIC_EDIT_BASE_PATH)
        .toBe(basePath);
    }
    for (const basePath of badBasePaths) {
      expect(isValidPublicEditBasePath(basePath)).toBe(false);
      if (typeof basePath === 'string') {
        expect(() => resolvePublicEditOptions({
          CYBERBASER_PUBLIC_EDIT_ORIGIN: ORIGIN,
          CYBERBASER_PUBLIC_EDIT_SITE: 'cyberchief',
          CYBERBASER_PUBLIC_EDIT_BASE_PATH: basePath,
        }, 'public')).toThrow();
      }
      expect(() => renderModeEnvironment('public', null, { editorOrigin: ORIGIN, site: 'cyberchief', basePath })).toThrow();
    }
  });
});

const BAD_ORIGINS = [undefined, '', 'http://edit.cyberchief.example', `${ORIGIN}/`, `${ORIGIN}/edit`, `${ORIGIN}:8443`, `${ORIGIN}:443`, `${ORIGIN}?a=1`,
  `${ORIGIN}#a`, 'https://user@edit.cyberchief.example', 'https://EDIT.cyberchief.example', 'https://localhost', 'https://edit.localhost',
  'https://edit.local', 'https://edit.internal', 'https://edit.home.arpa', 'https://box.tail1234.ts.net', 'https://ts.net', 'https://editor',
  'https://edit.cyberchief.example.', 'https://127.0.0.1', 'https://192.168.1.5', 'https://100.100.1.1', 'https://8.8.8.8', 'https://[::1]'];
const BAD_SITES = [undefined, '', 'site-1', 'Cyberchief', '-a', 'a_b', 'a/b', 'a'.repeat(64)];

describe('leak check: public edit link', () => {
  const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://127.0.0.1:4317'], tailnetSuffixes: ['.corp.example'], publicEdit };
  const anchor = ({ href = `${ORIGIN}/edit?site=cyberchief&amp;pagePath=%2Fsome-post`, rel = 'rel="noopener noreferrer"',
    referrer = 'referrerpolicy="no-referrer"' } = {}) => `<a href="${href}" ${rel} ${referrer}>Edit this page</a>`;
  const build = (body, extra = {}) => snapshotOf({ 'index.html': '<html>Home</html>', 'some-post.html': `<html><body>${body}</body></html>`,
    'posts/index.html': '<html>Posts</html>', 'notes/café.html': '<html>x</html>', ...extra });
  const passes = (body, extra, using = policy) => expect(checkPublicSnapshot(build(body, extra), using).files.length).toBeGreaterThan(0);
  const refused = (body, code = CODE, extra = {}, using = policy) => expectCode(() => checkPublicSnapshot(build(body, extra), using), code);
  const query = (text) => anchor({ href: `${ORIGIN}/edit?${text}` });

  test('accepts exact links to each page itself, next to ordinary links and prose', () => {
    expect(LEAK_CODES).toContain(CODE);
    expect(PUBLIC_DEPLOY_CODES).toContain(CODE);
    passes(anchor());
    for (const [file, pagePath] of [['index.html', '%2F'], ['posts/index.html', '%2Fposts'], ['notes/café.html', '%2Fnotes%2Fcaf%25C3%25A9']]) {
      passes('No link here', { [file]: `<html><body>${query(`site=cyberchief&amp;pagePath=${pagePath}`)}</body></html>` });
    }
    passes(`<a href="/posts">Posts</a><a href="https://other.example/">x</a><p>The editor is at ${ORIGIN}</p>${anchor()}<a name="end">end</a>`);
    passes(`<noscript>${anchor()}</noscript>`);
    passes('No link at all');
    // A site under a base path names pages by their full public path.
    passes(query('site=cyberchief&amp;pagePath=%2Fdocs%2Fsome-post'), {}, { ...policy, publicBaseUrl: 'https://cyberchief.example/docs/' });
  });

  test('refuses a changed query, another site, another page and a page that is not in the build', async () => {
    for (const text of ['', 'site=cyberchief', 'site=cyberbase&amp;pagePath=%2Fsome-post', 'site=site-1&amp;pagePath=%2Fsome-post',
      'pagePath=%2Fsome-post&amp;site=cyberchief', 'site=cyberchief&amp;pagePath=/some-post', 'site=cyberchief&amp;pagePath=%2Fsome-post&amp;rev=1',
      'site=cyberchief&amp;site=cyberchief&amp;pagePath=%2Fsome-post', 'site=cyberchief&amp;pagePath=%2Fsome-post#x',
      'site=cyberchief&amp;pagePath=%2F', 'site=cyberchief&amp;pagePath=%2Fposts', 'site=cyberchief&amp;pagePath=%2Fnotes%2Fcaf%25C3%25A9',
      'site=cyberchief&amp;pagePath=%2Fmissing', 'site=cyberchief&amp;pagePath=%2Fsome-post.html', 'site=cyberchief&amp;pagePath=%2Fposts%2F',
      'site=cyberchief&amp;pagePath=%2Fposts%2F..%2Fsome-post']) await refused(query(text));
    const rest = '?site=cyberchief&amp;pagePath=%2Fsome-post';
    for (const href of [ORIGIN, `${ORIGIN}/${rest}`, `${ORIGIN}/edit/${rest}`, `${ORIGIN}:8443/edit${rest}`, `//edit.cyberchief.example/edit${rest}`,
      `http://edit.cyberchief.example/edit${rest}`, `https://EDIT.cyberchief.example/edit${rest}`, `https:\\\\edit.cyberchief.example/edit${rest}`,
      `https://a@edit.cyberchief.example/edit${rest}`, `https://edit.cyberchief.example./edit${rest}`]) await refused(anchor({ href }));
  });

  test('refuses a link without its rel tokens or referrer policy, and never borrows them from a neighbour', async () => {
    for (const change of [{ referrer: '' }, { referrer: 'referrerpolicy="origin"' }, { rel: '' }, { rel: 'rel="noopener"' }, { rel: 'rel="noreferrer"' }]) {
      await refused(anchor(change));
      await refused(`<noscript>${anchor(change)}</noscript>`);
    }
    const bare = anchor({ rel: '', referrer: '' });
    await refused(`${bare}<a rel="noopener noreferrer" referrerpolicy="no-referrer">x</a>`);
    await refused(`<!-- ${anchor()} -->${bare}${anchor()}`);
    await refused(anchor({ rel: 'rel="opener" rel="noopener noreferrer"' }));
  });

  test('refuses any use of the editor other than that link', async () => {
    const good = `${ORIGIN}/edit?site=cyberchief&amp;pagePath=%2Fsome-post`;
    for (const markup of [`<script src="${good}"></script>`, `<script>fetch("${ORIGIN}/edit")</script>`, '<script>open("https:\\/\\/edit.cyberchief.example")</script>',
      `<form action="${good}"></form>`, `<iframe src="${good}"></iframe>`, `<link rel="preconnect" href="${ORIGIN}">`, `<img srcset="/a.png 1x, ${ORIGIN}/b.png 2x">`,
      `<area href="${good}">`, `<base href="${ORIGIN}/">`, `<a href="/x" ping="/y ${ORIGIN}/p">x</a>`, `<p style="background:url(${ORIGIN}/a.png)">x</p>`,
      `<style>p{background:url(${ORIGIN}/a.png)}</style>`, `<button onclick="open('${ORIGIN}')">x</button>`,
      `<meta http-equiv="refresh" content="0;url=${ORIGIN}/edit">`, `<p data-editor="${ORIGIN}">x</p>`]) await refused(`${anchor()}${markup}`);
    await refused(anchor(), CODE, { 'app.js': 'const editor = "edit.cyberchief.example"' });
    await refused(anchor(), CODE, { 'site.css': `@import "${ORIGIN}/a.css";` });
    await refused(anchor(), CODE, { 'logo.svg': `<svg>${anchor()}</svg>` });
  });

  test('exempts nothing: private hosts and owner addresses are still refused by their own codes', async () => {
    const link = (origin) => anchor({ href: `${origin}/edit?site=cyberchief&amp;pagePath=%2Fsome-post` });
    await refused(link('https://192.168.1.5'), 'leak-private-address');
    await refused(link('https://localhost'), 'leak-localhost');
    await refused(link('https://box.tail1234.ts.net'), 'leak-tailnet-name');
    await refused(link('http://127.0.0.1:4317'), 'leak-owner-origin');
    // Naming a private address as the editor does not make it publishable.
    for (const editorOrigin of [...BAD_ORIGINS, 'https://edit.corp.example', 'https://cyberchief.example']) {
      await refused(anchor(), CODE, {}, { ...policy, publicEdit: { ...publicEdit, editorOrigin } });
    }
    for (const site of BAD_SITES) await refused(anchor(), CODE, {}, { ...policy, publicEdit: { ...publicEdit, site } });
    await refused(anchor(), CODE, {}, { ...policy, ownerOrigins: [ORIGIN] });
    await refused(anchor(), CODE, {}, { ...policy, publicEdit: null });
  });

  test('without a public editor in the policy the check is unchanged', () => {
    const { publicEdit: omitted, ...before } = policy;
    passes(anchor({ rel: '', referrer: '' }), { 'app.js': `const editor = "${ORIGIN}"` }, before);
  });
});

describe('live check of the edited page', () => {
  const names = Array.from({ length: 12 }, (_, index) => `page-${String(index + 1).padStart(2, '0')}.html`);
  const site = (version) => snapshotOf({ ...Object.fromEntries(names.map((name) => [name, `<html>${name} ${version}</html>`])), 'same.html': '<html>same</html>' });
  const edited = names[11];

  async function deployed({ policy = {} } = {}) {
    const fake = createFakeCloudflare();
    const stale = new Set();
    const http = async (request) => {
      const answer = await fake.http(request);
      return stale.has(new URL(request.url).pathname) ? { ...answer, body: new TextEncoder().encode('<html>old</html>') } : answer;
    };
    const service = await createPublicDeploy({ directory: path.join(await temporary('live'), 'deploy'), providerName: cloudflare.name, http, policy,
      sleep: async () => {}, liveDelayMs: 0, liveAttempts: 2 });
    await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
    const deploy = (commit, snapshot, extra = {}) => service.deploy({ snapshot, commit: commit.repeat(40), expectedBaseUrl: fake.publicBaseUrl, ...extra });
    await deploy('a', site('one'));
    return { deploy, service, stale };
  }

  test('by default only the first eight changed pages are checked', async () => {
    const { deploy, stale } = await deployed();
    stale.add('/page-12');
    expect((await deploy('b', site('two'))).confirmedPages).toEqual(names.slice(0, 8));
  });

  test('a required page past the eighth is checked too, once, and unknown paths are not claimed', async () => {
    const { deploy } = await deployed();
    const result = await deploy('b', site('two'), { requiredPaths: [edited, edited, names[0], 'not-in-build.html'] });
    expect(result.confirmedPages).toEqual([...names.slice(0, 8), edited]);
    // An unchanged page can be required as well.
    expect((await deploy('c', site('three'), { requiredPaths: ['same.html'] })).confirmedPages).toEqual([...names.slice(0, 8), 'same.html']);
  });

  test('the deploy is not confirmed while the required page shows other bytes', async () => {
    const { deploy, service, stale } = await deployed();
    stale.add('/page-12');
    await expectCode(() => deploy('b', site('two'), { requiredPaths: [edited] }), 'public-deploy-live-mismatch');
    expect((await service.status()).live.confirmedAt).toBeNull();
  });

  test('the deploy service passes its public editor to the leak check', async () => {
    const { deploy, service } = await deployed({ policy: { publicEdit } });
    const snapshot = snapshotOf({ 'index.html': `<a href="${ORIGIN}/edit?site=cyberchief&amp;pagePath=%2F">Edit</a>` });
    await expectCode(() => service.inspect({ snapshot }), CODE);
    await expectCode(() => deploy('b', snapshot), CODE);
  });
});
