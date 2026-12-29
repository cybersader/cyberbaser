// Public deployment (design/public-deployment.mdx): the Cloudflare Workers
// static-assets provider through the shared conformance suite, the leak
// check, the config switch, the snapshot, the publisher's sealed credential
// entry, its own build of the approved commit, the deploy queue and the job's
// public phase. Fakes only: no network, no Cloudflare.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJsonArtifactOnce } from '../src/artifacts.js';
import { computePolicyRevision, hasPublicSite, validateOwnerAlphaConfig } from '../src/config.js';
import { OwnerAlphaError } from '../src/errors.js';
import { initializeDurableJob, loadDurableJob, transitionDurableJob } from '../src/job-state.js';
import { pipelineArtifactPaths } from '../src/pipeline.js';
import { readPublicRecord, resumePublicPhase, runPublicPhase } from '../src/public-phase.js';
import { artifactDigestOf, digestPublicDirectory } from '../src/public-artifact.js';
import { createPublicDeploy, readPrivate } from '../src/publisher/public-deploy/index.js';
import { deployRequest, startDeployControl } from '../src/publisher/public-deploy/deploy-control.js';
import { createPublicJobDeployer, loadRendererPin } from '../src/publisher/public-deploy/job.js';
import { checkPublicFile, checkPublicSnapshot } from '../src/publisher/public-deploy/leak-check.js';
import cloudflare, { assetHash, versionMessage } from '../src/publisher/public-deploy/providers/cloudflare-workers-assets.js';
import { PINNED_QUARTZ_COMMIT, PINNED_QUARTZ_REF } from '../src/quartz-renderer.js';
import { snapshotSiteOutput } from '../src/site-files.js';
import { defineStoreContext, resolveStorePath } from '../src/store.js';
import { publicDeploySealContext, sealFor, validateAdminIntent } from '../../../packages/signed-intent/src/admin-intent.js';
import { ed25519FromSeed, receiptBody, signStatement } from '../../../packages/signed-intent/src/index.js';
import { verifyPublisherStatement } from '../../../packages/signed-intent/src/webcrypto.js';
import { createFakeCloudflare } from './fake-cloudflare.js';
import { CLEAN_SITE, expectCode, publicDeployConformance, snapshotOf } from './public-deploy-conformance.js';
import { expectRejected } from './async-assert.js';

const EXAMPLE = new URL('../owner-alpha.example.json', import.meta.url);
const cleanup = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temporary(name) {
  const root = await mkdtemp(path.join(os.tmpdir(), `pd-${name}-`));
  cleanup.push(root);
  return root;
}

publicDeployConformance('cloudflare-workers-assets', () => {
  const fake = createFakeCloudflare();
  return { provider: cloudflare, fake: { ...fake, activationPattern: /\/deployments$/u, uploadPattern: /\/assets-upload-session$/u,
    badTarget: { accountId: 'not-hex', script: 'cyberchief' }, missingTarget: { accountId: fake.accountId, script: 'someone-else' } } };
});

async function connected(root, fake) {
  const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: cloudflare.name, http: fake.http,
    sleep: async () => {}, liveDelayMs: 0 });
  await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
  return service;
}

describe('Cloudflare Workers static assets specifics', () => {
  test('asset hashes follow the documented SDK example; the version note fits Cloudflare\'s limit', () => {
    const bytes = Buffer.from('<html></html>');
    expect(assetHash(bytes, 'index.html')).toBe(createHash('sha256').update(bytes.toString('base64')).update('html').digest('hex').slice(0, 32));
    expect(assetHash(bytes, 'index.htm')).not.toBe(assetHash(bytes, 'index.html'));
    const message = versionMessage('c'.repeat(40), `sha256:${'d'.repeat(64)}`);
    expect(message.length).toBeLessThanOrEqual(100);
  });

  test('preview addresses are turned off on connect and before each upload; what stays reachable is a status warning', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-exposure'), fake);
    // Connected: previews off, workers.dev left on and reported.
    expect(fake.subdomain()).toEqual({ enabled: true, previews_enabled: false });
    expect((await service.status()).warnings).toEqual(['workers-dev-enabled']);
    // Someone turns previews back on: the next deploy turns them off before uploading.
    fake.setSubdomain({ previews_enabled: true });
    const uploadAt = () => fake.calls.findIndex((call) => call.url.includes('assets-upload-session'));
    await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    const posted = fake.calls.findIndex((call) => call.method === 'POST' && call.url.endsWith('/subdomain'));
    expect(posted).toBeGreaterThanOrEqual(0);
    expect(posted).toBeLessThan(uploadAt());
    expect(fake.subdomain().previews_enabled).toBe(false);
    // When they cannot be turned off, or read, it says so.
    fake.setSubdomain({ previews_enabled: true, enabled: false });
    fake.failMatching('POST', /\/subdomain$/u, 500);
    await service.deploy({ snapshot: snapshotOf({ ...CLEAN_SITE, 'b.html': '<html>b</html>' }), commit: 'd'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect((await service.status()).warnings).toEqual(['preview-urls-enabled']);
    fake.failMatching('GET', /\/subdomain$/u, 500);
    await service.deploy({ snapshot: snapshotOf({ ...CLEAN_SITE, 'c.html': '<html>c</html>' }), commit: 'e'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect((await service.status()).warnings).toEqual(['preview-urls-unknown', 'workers-dev-unknown']);
  });

  test('subdomain settings count only as explicit booleans; the POST answer is checked too', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-flags'), fake);
    const deployAs = (n) => service.deploy({ snapshot: snapshotOf({ ...CLEAN_SITE, [`v${n}.html`]: `<html>${n}</html>` }),
      commit: String(n).repeat(40).slice(0, 40), expectedBaseUrl: fake.publicBaseUrl });
    const posts = () => fake.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/subdomain')).length;
    // previews_enabled missing: not "off"; it is turned off explicitly.
    fake.setSubdomain({ previews_enabled: undefined });
    let before = posts();
    await deployAs(1);
    expect(posts()).toBe(before + 1);
    expect(fake.subdomain().previews_enabled).toBe(false);
    expect((await service.status()).warnings).toEqual(['workers-dev-enabled']);
    // A malformed value is unknown too; with workers.dev unknown nothing is changed blindly.
    fake.setSubdomain({ enabled: 'yes', previews_enabled: 'no' });
    before = posts();
    await deployAs(2);
    expect(posts()).toBe(before);
    expect((await service.status()).warnings).toEqual(['preview-urls-unknown', 'workers-dev-unknown']);
    // The POST answer must say previews are off and workers.dev is as it was.
    fake.setSubdomain({ enabled: false, previews_enabled: true });
    fake.answerSubdomainPost({ enabled: true, previews_enabled: false });
    await deployAs(3);
    expect((await service.status()).warnings).toEqual(['workers-dev-enabled', 'workers-dev-changed']);
    fake.setSubdomain({ enabled: false, previews_enabled: true });
    fake.answerSubdomainPost({ enabled: false });
    await deployAs(4);
    expect((await service.status()).warnings).toEqual(['preview-urls-unknown']);
  });

  test('every request goes to the one bound account and Worker; nothing creates a Worker or a route', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-bound'), fake);
    await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    for (const call of fake.calls.filter((entry) => entry.url.startsWith('https://api.cloudflare.com/'))) {
      expect(call.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${fake.accountId}/`)).toBe(true);
      // The Worker's own preview setting may change; routes, domains and the account's subdomain never do.
      expect(call.url).not.toMatch(/\/routes|\/domains|\/workers\/subdomain/u);
      if (call.url.includes('/workers/scripts/')) expect(call.url).toMatch(/\/workers\/scripts\/cyberchief\//u);
      expect(call.method === 'PUT' && /\/workers\/scripts\/[^/]+$/u.test(call.url)).toBe(false);
    }
    for (const call of fake.calls.filter((entry) => !entry.url.startsWith('https://api.cloudflare.com/'))) {
      expect(call.url.startsWith(fake.publicBaseUrl)).toBe(true);
    }
  });

  test('an upload that finishes without the completion token makes no version', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-completion'), fake);
    fake.omitCompletion();
    await expectCode(() => service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl }),
      'public-deploy-response-invalid');
    expect(fake.versionCount()).toBe(0);
    expect(fake.activeVersion()).toBeNull();
  });

  test('when nothing needs uploading, the session token is the completion token', async () => {
    const fake = createFakeCloudflare();
    const service = await connected(await temporary('cf-nothing'), fake);
    await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    const uploads = fake.calls.filter((call) => call.url.includes('/workers/assets/upload')).length;
    const second = await service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'd'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect(second.uploaded).toBe(0);
    expect(fake.calls.filter((call) => call.url.includes('/workers/assets/upload')).length).toBe(uploads);
    expect(fake.activeVersion()).toBe(second.versionId);
  });

  test('token and target shapes are checked before any request', () => {
    expect(() => cloudflare.validateToken('short')).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: 'x', extra: 1 })).toThrow(OwnerAlphaError);
    expect(() => cloudflare.validateTarget({ accountId: 'a'.repeat(32), script: '../x' })).toThrow(OwnerAlphaError);
  });
});

function png(chunks) {
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    parts.push(length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

describe('leak check', () => {
  const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://100.70.1.2:4317'], tailnetSuffixes: ['.corp.example'] };
  const refused = (file, text, code) => expect(() => checkPublicFile(file, Buffer.from(text), policy)).toThrow(expect.objectContaining({ code }));
  const passes = (file, text) => expect(() => checkPublicFile(file, Buffer.from(text), policy)).not.toThrow();

  test.each([
    ['index.html', '<a href="http://127.0.0.1:4318/x">x</a>', 'leak-private-address'],
    ['index.html', '<img src="//10.1.2.3/a.png">', 'leak-private-address'],
    ['index.html', '<img srcset="/a.png 1x, http://192.168.0.9/b.png 2x">', 'leak-private-address'],
    ['index.html', '<form action="http://100.101.102.103/send">', 'leak-private-address'],
    ['index.html', '<meta http-equiv="refresh" content="0;url=http://169.254.1.1/">', 'leak-private-address'],
    ['index.html', '<a href="http://[::1]:4317/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[fd12:3456::1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[fe80::1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://[::ffff:192.168.1.1]/">x</a>', 'leak-private-address'],
    ['index.html', '<a href="http://2130706433/">x</a>', 'leak-private-address'],
    ['index.html', '<script>fetch("http://localhost:4317/owner")</script>', 'leak-localhost'],
    ['a.js', 'fetch("http://172.20.0.5/")', 'leak-private-address'],
    ['a.css', 'body{background:url(http://192.168.0.9/a.png)}', 'leak-private-address'],
    ['index.html', '<a href="https://desktop.tail910574.ts.net/">x</a>', 'leak-tailnet-name'],
    ['index.html', '<a href="https://nas.corp.example/">x</a>', 'leak-tailnet-name'],
    ['index.html', '<a href="http://printer.local/">x</a>', 'leak-tailnet-name'],
    ['index.html', 'see http://100.70.1.2:4317/owner', 'leak-owner-origin'],
    ['index.html', '<script>document.cookie="cb_owner_x=1"</script>', 'leak-owner-marker'],
    ['index.html', '<p data-cb-node="3">x</p>', 'leak-owner-marker'],
    ['static/contentIndex.json', '{"x":"CYBERBASER_OWNER_ORIGIN"}', 'leak-owner-marker'],
    ['index.html', '<link rel="canonical" href="https://other.example/x">', 'leak-canonical-address'],
    ['index.html', '<meta property="og:url" content="https://evil.example/">', 'leak-canonical-address'],
  ])('%s with %s is refused', (file, text, code) => refused(file, text, code));

  test('ordinary prose about localhost or a private address example is not blocked', () => {
    passes('posts/router.html', '<p>Open http://192.168.1.1 in your browser, or try localhost:8080 if you run it yourself.</p>');
    passes('posts/router.html', '<pre><code>curl http://10.0.0.1/status</code></pre><p>Never expose localhost.</p>');
    passes('static/contentIndex.json', '{"text":"Open http://192.168.1.1 or localhost"}');
    passes('index.rss', '<description>about 10.0.0.1 and fe80::1</description>');
    passes('index.html', '<link rel="canonical" href="https://cyberchief.example/"><a href="https://example.com/a">a</a> 8.8.8.8 v1.10.0.5');
  });

  test('paths are validated as given and decoded: encoded separators, private names, dotfiles and sources are refused', () => {
    refused('posts/a%2Fb.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/a%5cb.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/%2e%2e/x.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/a\\b.html', '<html></html>', 'leak-unsafe-path');
    refused('posts/cafe\u0301.html', '<html></html>', 'leak-unsafe-path');
    refused('backup/site.sqlite', 'x', 'leak-private-name');
    refused('keys/server.pem', 'x', 'leak-private-name');
    refused('logs/error.log', 'x', 'leak-private-name');
    refused('%2eenv', 'x', 'leak-unsafe-path');
    refused('.env', 'x', 'leak-dotfile');
    refused('static/.git/config', 'x', 'leak-dotfile');
    refused('posts/a.provenance.json', '{}', 'leak-provenance-file');
    refused('posts/a.md', '# a', 'leak-markdown-source');
    refused('run.sh', 'x', 'leak-file-type');
    passes('.well-known/security.txt', 'Contact: mailto:x@example.com');
    passes('posts/caf%C3%A9.html', '<html></html>');
  });

  test('markup is read as a browser reads it: character references, inline styles, style sheets', () => {
    refused('index.html', '<a href="&#104;ttp://10.0.0.1/">x</a>', 'leak-private-address');
    refused('index.html', '<a href="http&colon;//192.168.0.1/">x</a>', 'leak-private-address');
    refused('index.html', '<a href="http://&#x31;&#x30;.0.0.1/">x</a>', 'leak-private-address');
    refused('index.html', '<a href="http://loc&#97;lhost/">x</a>', 'leak-localhost');
    refused('index.html', '<a href="&weirdo;//10.0.0.1/">x</a>', 'leak-unsafe-markup');
    refused('index.html', '<div style="background:url(http://10.0.0.2/a.png)">x</div>', 'leak-private-address');
    refused('index.html', '<div style="background:url(&quot;http://10.0.0.2/a.png&quot;)">x</div>', 'leak-private-address');
    refused('index.html', '<style>@import "http://192.168.1.9/x.css";</style>', 'leak-private-address');
    refused('a.css', '.x{background:url("http\\3a //10.0.0.3/a.png")}', 'leak-private-address');
    refused('a.css', '.x{background:image-set("http://10.0.0.4/a.png" 1x)}', 'leak-private-address');
    refused('index.html', '<img data-x="1" src = http://10.0.0.5/a.png>', 'leak-private-address');
    refused('index.html', '<p title="x" data-note="CYBERBASER&#95;OWNER">x</p>', 'leak-owner-marker');
  });

  test('attribute-like prose and code samples are not mistaken for markup', () => {
    passes('posts/a.html', '<p>Set src=http://10.0.0.1/a.png and href="http://localhost:8080/" in your config.</p>');
    passes('posts/a.html', '<pre><code>&lt;img src="http://192.168.1.1/x.png"&gt;</code></pre>');
    passes('posts/a.html', '<!-- <a href="http://10.0.0.1/">old</a> --><p>ok</p>');
    passes('posts/a.html', '<p>url(http://10.0.0.1/a.png) is how CSS loads it</p>');
  });

  test('PDF filters must resolve to known names; IPv6 hosts in code keep their brackets', () => {
    const pdf = (dict) => Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj ${dict}\nstream\n`, 'latin1'), Buffer.from('BT (x) Tj ET'),
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
    const refusedPdf = (dict) => expect(() => checkPublicFile('d/a.pdf', pdf(dict), policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    refusedPdf('<< /Filter 7 0 R >>');
    refusedPdf('<< /Filter /MadeUpDecode >>');
    refusedPdf('<< /Filter [/FlateDecode 7 0 R] >>');
    refusedPdf('<< /Filter [/Fl#61teDecode /Nope] >>');
    refusedPdf('<< /F#69lter 7 0 R >>');
    expect(() => checkPublicFile('d/b.pdf', Buffer.concat([Buffer.from(`%PDF-1.7\n${' '.repeat(70_000)}\nstream\n`, 'latin1'),
      Buffer.from('x\nendstream\n%%EOF', 'latin1')]), policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    refused('a.css', '.x{background:url(http://[fd00::1]/a.png)}', 'leak-private-address');
    refused('a.css', '.x{background:url("//[::1]:4317/a.png")}', 'leak-private-address');
    refused('a.js', 'fetch("http://[fe80::1%25eth0]/x")', 'leak-private-address');
    refused('a.js', 'fetch("http://[::ffff:10.0.0.1]/x")', 'leak-private-address');
    passes('a.js', 'fetch("https://[2606:4700::1]/x")');
  });

  test('PDF stream dictionaries are read to the real object boundary; URL authorities are parsed whole', async () => {
    const { deflateSync } = await import('node:zlib');
    const author = deflateSync(Buffer.from('<< /Author (Dad) >>', 'latin1'));
    const pdf = (head, body = author) => Buffer.concat([Buffer.from(`%PDF-1.7\n${head}\nstream\n`, 'latin1'), body,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
    const meta = (bytes) => { try { checkPublicFile('d/x.pdf', bytes, policy); return null; } catch (error) { return error.code; } };
    // "obj" inside a string, and the Filter after it: the real dictionary is found and decompressed.
    expect(meta(pdf('1 0 obj << /Note (an obj here) /Filter /FlateDecode >>'))).toBe('leak-file-metadata');
    expect(meta(pdf('1 0 obj << /Note <6f626a> /Length 9 /Filter /FlateDecode >>'))).toBe('leak-file-metadata');
    // A Filter only inside a nested dictionary does not count; the stream is plain text and clean.
    expect(meta(pdf('1 0 obj << /DecodeParms << /Filter /Nope >> >>', Buffer.from('BT (x) Tj ET')))).toBeNull();
    // Nothing that cannot be resolved passes.
    expect(meta(pdf('1 0 obj 5', Buffer.from('x')))).toBe('leak-file-metadata');
    expect(meta(pdf('1 0 obj << /Note (unterminated >>', Buffer.from('x')))).toBe('leak-file-metadata');
    expect(meta(pdf('1 0 obj << /Filter 9 0 R >>', Buffer.from('x')))).toBe('leak-file-metadata');
    expect(meta(pdf('1 0 obj << /Filter << /Bad 1 >> >>', Buffer.from('x')))).toBe('leak-file-metadata');
    // Userinfo before a bracketed IPv6 host, in CSS and JS.
    refused('a.css', '.x{background:url(http://user:pass@[fd00::1]/a.png)}', 'leak-private-address');
    refused('a.css', '.x{background:url("//x@[::1]:4317/a.png")}', 'leak-private-address');
    refused('a.js', 'fetch("https://a:b@[fe80::1%25eth0]:8443/x")', 'leak-private-address');
    refused('a.js', 'fetch("http://user@10.0.0.1/x")', 'leak-private-address');
    passes('a.js', 'fetch("https://user@[2606:4700::1]/x")');
  });

  test('one PDF reader: nested dictionaries, object streams, and anything unresolved is refused', async () => {
    const { deflateSync } = await import('node:zlib');
    const doc = (objects) => Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), ...objects, Buffer.from('\ntrailer << /Root 1 0 R >>\n%%EOF', 'latin1')]);
    const object = (n, dict, body = null) => (body === null ? Buffer.from(`${n} 0 obj ${dict} endobj\n`, 'latin1')
      : Buffer.concat([Buffer.from(`${n} 0 obj ${dict}\nstream\n`, 'latin1'), body, Buffer.from('\nendstream\nendobj\n', 'latin1')]));
    const meta = (bytes) => { try { checkPublicFile('d/x.pdf', bytes, policy); return null; } catch (error) { return error.code; } };
    const hidden = deflateSync(Buffer.from('BT (x) Tj ET << /Author (Dad) >>', 'latin1'));
    // The filter after a nested dictionary is still this stream's filter.
    expect(meta(doc([object(1, '<< /DecodeParms << /Predictor 12 /Columns 4 >> /Length 9 /Filter /FlateDecode >>', hidden)]))).toBe('leak-file-metadata');
    // An Author inside an object stream (decoded, then read as objects).
    const objstm = deflateSync(Buffer.from('3 0 << /Auth#6Fr <4461> >>', 'latin1'));
    expect(meta(doc([object(2, '<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>', objstm)]))).toBe('leak-file-metadata');
    // An Author nested deep in a dictionary.
    expect(meta(doc([object(1, '<< /Info << /Meta << /Author (Dad) >> >> >>')]))).toBe('leak-file-metadata');
    // Unresolved: a filter given as a dictionary or reference, unbalanced structure, a stream with no dictionary.
    expect(meta(doc([object(1, '<< /Filter << /Name /FlateDecode >> >>', Buffer.from('x'))]))).toBe('leak-file-metadata');
    expect(meta(doc([object(1, '<< /Filter [7 0 R] >>', Buffer.from('x'))]))).toBe('leak-file-metadata');
    expect(meta(doc([object(1, '<< /A [1 2 >>')]))).toBe('leak-file-metadata');
    expect(meta(doc([object(1, '<< /A 1 >> >>')]))).toBe('leak-file-metadata');
    expect(meta(doc([object(1, '5', Buffer.from('x'))]))).toBe('leak-file-metadata');
    // Clean: plain and Flate streams with no metadata.
    expect(meta(doc([object(1, '<< /Type /Catalog >>'), object(2, '<< /Length 12 >>', Buffer.from('BT (x) Tj ET')),
      object(3, '<< /Filter [/FlateDecode] >>', deflateSync(Buffer.from('BT (y) Tj ET')))]))).toBeNull();
  });

  test('PDF caps: total objects and inflated bytes per file; NUL is whitespace', async () => {
    const { deflateSync } = await import('node:zlib');
    const meta = (bytes) => { try { checkPublicFile('d/x.pdf', bytes, policy); return null; } catch (error) { return error.code; } };
    const started = performance.now();
    expect(meta(Buffer.from(`%PDF-1.7\n1 0 obj [${'<<>>'.repeat(210_000)}] endobj\n%%EOF`, 'latin1'))).toBe('leak-file-metadata');
    expect(performance.now() - started).toBeLessThan(5000);
    const zeros = deflateSync(Buffer.alloc(4 * 1024 * 1024));
    const many = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), ...Array.from({ length: 10 }, (_, k) => Buffer.concat([
      Buffer.from(`${k + 1} 0 obj << /Filter /FlateDecode >>\nstream\n`, 'latin1'), zeros, Buffer.from('\nendstream\nendobj\n', 'latin1')])),
      Buffer.from('%%EOF', 'latin1')]);
    expect(meta(many)).toBe('leak-file-metadata');
    // NUL separates tokens like any whitespace: a clean file with NULs reads, and an author is still found.
    expect(meta(Buffer.from('%PDF-1.7\n1\u00000\u0000obj\u0000<<\u0000/Type\u0000/Catalog\u0000>>\u0000endobj\n%%EOF', 'latin1'))).toBeNull();
    const hidden = deflateSync(Buffer.from('<< /Author (Dad) >>', 'latin1'));
    expect(meta(Buffer.concat([Buffer.from('%PDF-1.7\n1\u00000\u0000obj\u0000<<\u0000/Filter\u0000/FlateDecode\u0000>>\u0000stream\n', 'latin1'),
      hidden, Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]))).toBe('leak-file-metadata');
  });

  test('URL authorities are read by RFC 3986 and as code delimits them', () => {
    refused('a.js', 'fetch("http://a,b@10.0.0.2/x")', 'leak-private-address');
    refused('a.js', "fetch('http://us;er:p!@[::1]:4317/x')", 'leak-private-address');
    refused('a.css', '.x{background:url(http://10.0.0.1)}', 'leak-private-address');
    refused('a.css', ".x{background:url('//x=y@[fd00::2]/a.png')}", 'leak-private-address');
    // A pathless private host after userinfo with a comma, then a closing quote.
    refused('a.js', "fetch('http://a,b@10.0.0.1')", 'leak-private-address');
    refused('a.js', "const u = '//u,v@[::1]';", 'leak-private-address');
    passes('a.js', 'fetch("https://a,b@example.com/x"); fetch("//cdn.example.com/y")');
  });

  test('PDF metadata is found in any form, also compressed', async () => {
    const { deflateSync } = await import('node:zlib');
    const pdf = (body) => Buffer.from(`%PDF-1.7\n${body}\n%%EOF`, 'latin1');
    const refusedPdf = (bytes) => expect(() => checkPublicFile('docs/a.pdf', bytes, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    refusedPdf(pdf('1 0 obj << /Author <FEFF00440061006400> >> endobj'));
    refusedPdf(pdf('1 0 obj << /A#75thor (Dad) >> endobj'));
    const compressed = deflateSync(Buffer.from('<< /Author (Dad) >>', 'latin1'));
    refusedPdf(Buffer.concat([Buffer.from('%PDF-1.7\n2 0 obj << /Type /ObjStm /Filter /FlateDecode >>\nstream\n', 'latin1'), compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]));
    expect(() => checkPublicFile('docs/b.pdf', pdf('1 0 obj << /Title (Hello) /Producer (x) >> endobj'), policy)).not.toThrow();
  });

  test('binary metadata is refused, plain images pass', () => {
    const jpegExif = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]), Buffer.from('Exif\u0000\u0000', 'latin1'), Buffer.alloc(8)]);
    const xmp = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/">', 'latin1')]);
    const pngExif = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('\u0000\u0000\u0000\u0004eXIf', 'latin1')]);
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Author (Dad) >> endobj', 'latin1');
    expect(() => checkPublicFile('img/a.jpg', jpegExif, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/b.jpg', xmp, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/c.png', pngExif, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('docs/d.pdf', pdf, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/plain.png', png([['IHDR', Buffer.alloc(13)], ['tEXt', Buffer.from('Software\u0000Quartz', 'latin1')], ['IEND', Buffer.alloc(0)]]), policy)).not.toThrow();
    expect(() => checkPublicFile('img/author.png', png([['IHDR', Buffer.alloc(13)], ['tEXt', Buffer.from('Author\u0000Dad', 'latin1')], ['IEND', Buffer.alloc(0)]]), policy))
      .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
  });

  test('malformed and pathological inputs finish quickly and fail closed when they cannot be inspected', async () => {
    const { deflateSync } = await import('node:zlib');
    const timed = (file, bytes) => {
      const started = performance.now();
      let code = null;
      try { checkPublicFile(file, bytes, policy); } catch (error) { code = error.code; }
      return { code, ms: performance.now() - started };
    };
    const MB = 1024 * 1024;
    const cases = [
      ['a.css', Buffer.from('url('.repeat(MB / 4))],
      ['a.css', Buffer.from('/*'.repeat(MB / 2))],
      ['a.js', Buffer.from(`${'a'.repeat(MB)}://x`)],
      ['a.js', Buffer.from('/'.repeat(MB))],
      ['index.html', Buffer.from('<script>'.repeat(MB / 8))],
      ['index.html', Buffer.from('<link '.repeat(MB / 6))],
      ['index.html', Buffer.from('<a href="'.repeat(MB / 9))],
      ['index.html', Buffer.from('&#'.repeat(MB / 2))],
      ['index.html', Buffer.from(`<div style="${'url('.repeat(MB / 4)}">`)],
    ];
    for (const [file, bytes] of cases) expect(timed(file, bytes).ms).toBeLessThan(2000);
    // WebP: a chunk size that would run backwards or past the end, and a flood of empty chunks.
    const riff = (body) => {
      const head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
      head.writeUInt32LE(4 + body.length, 4);
      return Buffer.concat([head, body]);
    };
    const chunk = (type, size) => { const b = Buffer.alloc(8); b.write(type, 0, 'latin1'); b.writeUInt32LE(size, 4); return b; };
    expect(timed('img/a.webp', riff(chunk('VP8 ', 0xffffffff)))).toMatchObject({ code: 'leak-file-metadata' });
    const flood = timed('img/b.webp', riff(Buffer.concat(Array.from({ length: 20_000 }, () => chunk('JUNK', 0)))));
    expect(flood.code).toBe('leak-file-metadata');
    expect(flood.ms).toBeLessThan(2000);
    expect(timed('img/c.webp', riff(Buffer.concat([chunk('VP8 ', 4), Buffer.alloc(4)]))).code).toBeNull();
    // PNG and JPEG floods and truncation.
    const pngFlood = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ...Array.from({ length: 20_000 }, () => Buffer.from([0, 0, 0, 0, 0x6a, 0x75, 0x6e, 0x6b, 0, 0, 0, 0]))]);
    expect(timed('img/d.png', pngFlood)).toMatchObject({ code: 'leak-file-metadata' });
    expect(timed('img/e.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff])).code).toBe('leak-file-metadata');
    // PDF: a Flate stream that does not inflate, an unknown filter, a chain, encryption, an unterminated stream.
    const pdfStream = (dict, body) => Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj ${dict}\nstream\n`, 'latin1'), body,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')]);
    expect(timed('d/a.pdf', pdfStream('<< /Filter /FlateDecode >>', Buffer.from('not deflate data'))).code).toBe('leak-file-metadata');
    expect(timed('d/b.pdf', pdfStream('<< /Filter /LZWDecode >>', Buffer.from('x'))).code).toBe('leak-file-metadata');
    expect(timed('d/c.pdf', pdfStream('<< /Filter [/ASCII85Decode /FlateDecode] >>', Buffer.from('x'))).code).toBe('leak-file-metadata');
    expect(timed('d/d.pdf', Buffer.from('%PDF-1.7\ntrailer << /Encrypt 5 0 R >>', 'latin1')).code).toBe('leak-file-metadata');
    expect(timed('d/e.pdf', Buffer.from(`%PDF-1.7\n${'1 0 obj << >>\nstream\n'.repeat(5000)}`, 'latin1')).ms).toBeLessThan(2000);
    expect(timed('d/f.pdf', pdfStream('<< /Filter /FlateDecode >>', deflateSync(Buffer.from('BT (Hello) Tj ET')))).code).toBeNull();
    expect(timed('d/g.pdf', pdfStream('<< /Length 3 >>', Buffer.from('abc'))).code).toBeNull();
  });

  test('size and count limits are enforced on the snapshot', () => {
    const snapshot = snapshotOf(CLEAN_SITE);
    expect(checkPublicSnapshot(snapshot, policy).files).toHaveLength(4);
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 3, maxFileBytes: 1e6, maxTotalBytes: 1e6, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-too-many-files' }));
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 10, maxFileBytes: 10, maxTotalBytes: 1e6, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-file-too-large' }));
    expect(() => checkPublicSnapshot(snapshot, policy, { limits: { maxFiles: 10, maxFileBytes: 1e6, maxTotalBytes: 50, maxPathBytes: 512 } }))
      .toThrow(expect.objectContaining({ code: 'public-artifact-too-large' }));
  });
});

describe('the public artifact digest', () => {
  test('is SHA-256 over sorted "path NUL sha256 LF" lines, the same from a folder, links refused', async () => {
    const root = await temporary('digest');
    const files = { 'b.html': 'B', 'a/z.css': 'Z', '.well-known/security.txt': 'S', 'a/ä.html': 'U' };
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, 'site', name)), { recursive: true });
      await writeFile(path.join(root, 'site', name), text);
    }
    const sha = (text) => createHash('sha256').update(text).digest('hex');
    const ordered = Object.keys(files).sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
    const expected = `sha256:${createHash('sha256').update(ordered.map((name) => `${name}\0${sha(files[name])}\n`).join('')).digest('hex')}`;
    const fromFolder = await digestPublicDirectory(path.join(root, 'site'));
    expect(fromFolder.artifactDigest).toBe(expected);
    expect(fromFolder.files.map((file) => file.path)).toEqual(ordered);
    expect(artifactDigestOf(fromFolder.files.slice().reverse())).toBe(expected);
    await symlink('/etc/hostname', path.join(root, 'site', 'link.txt'));
    await expectCode(() => digestPublicDirectory(path.join(root, 'site')), 'public-artifact-not-regular');
  });
});

describe('the snapshot is the bytes that go out', () => {
  async function site(root) {
    const dir = path.join(root, 'site');
    for (const [name, text] of Object.entries(CLEAN_SITE)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    return dir;
  }

  test('a file changed on disk after the snapshot changes nothing that is scanned, hashed or uploaded', async () => {
    const root = await temporary('snap-change');
    const dir = await site(root);
    const snapshot = await snapshotSiteOutput(dir);
    await writeFile(path.join(dir, 'posts', 'first.html'), '<a href="http://192.168.1.1/">swapped</a>');
    const fake = createFakeCloudflare();
    const service = await connected(root, fake);
    const live = await service.deploy({ snapshot, commit: 'c'.repeat(40), expectedBaseUrl: fake.publicBaseUrl });
    expect(live.state).toBe('public-live');
    expect(Buffer.from(fake.serve('/posts/first').body).toString()).toBe(CLEAN_SITE['posts/first.html']);
  });

  test('a directory substituted with a link, or a linked file, is refused while reading', async () => {
    const root = await temporary('snap-substitute');
    const dir = await site(root);
    const elsewhere = path.join(root, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'secret.html'), 'secret');
    await rename(path.join(dir, 'posts'), path.join(root, 'posts-moved'));
    await symlink(elsewhere, path.join(dir, 'posts'));
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
    await rm(path.join(dir, 'posts'));
    await rename(path.join(root, 'posts-moved'), path.join(dir, 'posts'));
    await symlink('/etc/hostname', path.join(dir, 'host.txt'));
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
    // The site root itself replaced by a link.
    await rm(path.join(dir, 'host.txt'));
    const real = path.join(root, 'site-real');
    await rename(dir, real);
    await symlink(real, dir);
    await expectCode(() => snapshotSiteOutput(dir), 'site-output-copy-failed');
  });
});

async function publicConfig(root, overrides = {}) {
  const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  raw.repository.checkout = path.join(root, 'vault');
  raw.live = { baseUrl: 'https://cyberchief.example/' };
  raw.workflow = { provider: 'private-site', branch: raw.repository.branch };
  raw.publisher = { socketPath: path.join(root, 'run', 'publisher.sock'), mirror: path.join(root, 'mirror.git') };
  raw.publicSite = { provider: 'cloudflare-workers-assets' };
  return { ...raw, ...overrides };
}

describe('config', () => {
  test('a public website needs the private-site publication and a publisher, and enters the policy revision', async () => {
    const root = await temporary('config');
    const raw = await publicConfig(root);
    const config = validateOwnerAlphaConfig(raw);
    expect(hasPublicSite(config)).toBe(true);
    const { publicSite, ...withoutPublic } = raw;
    expect(publicSite.provider).toBe('cloudflare-workers-assets');
    expect(computePolicyRevision(raw)).not.toBe(computePolicyRevision(withoutPublic));
    const { publisher, ...noPublisher } = raw;
    expect(publisher).toBeDefined();
    await expectCode(() => validateOwnerAlphaConfig(noPublisher), 'public-site-needs-publisher');
    const original = JSON.parse(await readFile(EXAMPLE, 'utf8'));
    await expectCode(() => validateOwnerAlphaConfig({ ...original, publicSite: { provider: 'cloudflare-workers-assets' } }), 'public-site-unsupported');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'Cloud Flare' } }), 'invalid-config');
    await expectCode(() => validateOwnerAlphaConfig({ ...raw, publicSite: { provider: 'cloudflare-workers-assets', token: 'x' } }), 'credentials-forbidden');
  });
});

// ---- The publisher's own build of the approved commit, and its job check ----

const LEGAL_PATH = ['preflighting', 'checking', 'rendering', 'ready-to-apply', 'applying', 'source-applied', 'committing', 'committed',
  'pushing', 'pushed', 'discovering-run', 'run-bound', 'monitoring-deployment', 'deployment-succeeded', 'verifying-live', 'live-confirmed',
  'rebuilding-local', 'completed'];

function gatekeeper(site = 'cyberchief') {
  const seed = randomBytes(32);
  const publisher = Buffer.from(ed25519FromSeed(seed).publicKey).toString('hex');
  const used = new Set();
  return {
    publisher,
    seed,
    signStatement: (body) => signStatement(body, seed),
    async admitAdminRequest(record, kind) {
      const intent = validateAdminIntent(record.intent);
      if (intent.kind !== kind || intent.subject.site !== site || used.has(intent.nonce) || record.signature !== 'signed') {
        throw new OwnerAlphaError('owner-ring-refused', 'refused');
      }
      used.add(intent.nonce);
      return { intent, digest: 'x', keyId: intent.keyId };
    },
  };
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** A vault with one commit, mirrored into a bare repository the publisher owns. */
async function vaultAndMirror(root, config, files = { 'publish.yml': 'allow:\n  - "pub/**"\n', 'pub/Page.md': '# Page\n\nApproved words.\n' }) {
  const vault = path.join(root, 'source-vault');
  await mkdir(vault, { recursive: true });
  git(vault, 'init', '-q', '-b', config.repository.branch);
  const commit = async (changes, message) => {
    for (const [name, text] of Object.entries(changes)) {
      await mkdir(path.dirname(path.join(vault, name)), { recursive: true });
      await writeFile(path.join(vault, name), text);
    }
    git(vault, 'add', '-A');
    git(vault, 'commit', '-q', '-m', message);
    const sha = git(vault, 'rev-parse', 'HEAD');
    git(root, '--git-dir', config.publisher.mirror, 'fetch', '-q', vault, `+refs/heads/${config.repository.branch}:refs/heads/${config.repository.branch}`);
    return sha;
  };
  git(root, 'init', '-q', '--bare', config.publisher.mirror);
  const first = await commit(files, 'first');
  const mirror = { head: async () => ({ branch: config.repository.branch, head: git(root, '--git-dir', config.publisher.mirror, 'rev-parse', `refs/heads/${config.repository.branch}`) }) };
  return { first, commit, mirror };
}

async function completedJob(root, config, keys, commit, { jobId = 'OA-public-1', signed = true, upTo = 'completed', signer = keys,
  service = null, policyRevision = computePolicyRevision(config), at = '2026-11-30T10:00:00.000Z' } = {}) {
  // The publisher's own authorization, written when it pushed (only with a connected public website).
  if (service !== null) await service.authorizePush({ jobId, commit, policyRevision });
  try { execFileSync('git', ['init', '-q', root]); } catch { /* already */ }
  await writeFile(path.join(root, '.gitignore'), '.workspace/\n');
  const context = defineStoreContext({ projectRoot: root, workspaceRoot: path.join(root, config.workspace.root),
    storeRoot: path.join(root, config.workspace.store) });
  const options = { maxBytes: config.limits.maxArtifactBytes };
  await initializeDurableJob(context, { jobId, policyRevision: computePolicyRevision(config), at, ...options });
  for (const next of LEGAL_PATH.slice(0, LEGAL_PATH.indexOf(upTo) + 1)) await transitionDurableJob(context, jobId, next, { at, reason: 'fixture', ...options });
  const paths = pipelineArtifactPaths(jobId);
  const wrap = (artifactType, result) => ({ schemaVersion: 1, artifactType, jobId, result });
  const body = receiptBody({ intentDigest: 'a'.repeat(64), keyId: 'b'.repeat(64), provider: 'device', commit, remote: config.repository.remote.url,
    branch: config.repository.branch, remoteHeadBefore: commit, remoteHeadAfter: commit, at: 1 });
  const receipt = signed ? { publisherReceiptBase64: Buffer.from(JSON.stringify({ body, signature: signStatement(body, signer.seed) })).toString('base64') } : {};
  await createJsonArtifactOnce(context, paths.committed, wrap('owner-alpha-committed-effect', { status: 'committed', commit }), options);
  await createJsonArtifactOnce(context, paths.pushed, wrap('owner-alpha-pushed-effect', { status: 'pushed', commit, remoteRef: commit,
    branch: config.repository.branch, remote: config.repository.remote.name, ...receipt }), options);
  return { context, jobId };
}

// A stand-in for the pinned renderer: it can only see the projection it is given.
const renders = [];
async function fakeRender({ contentDir, outputDir, mode, ownerOrigin }) {
  renders.push({ mode, ownerOrigin });
  const page = await readFile(path.join(contentDir, 'pub', 'Page.md'), 'utf8');
  await mkdir(path.join(outputDir, 'pub'), { recursive: true });
  await writeFile(path.join(outputDir, 'index.html'), '<!doctype html><html><body><a href="/pub/Page">Page</a></body></html>');
  await writeFile(path.join(outputDir, 'pub', 'Page.html'), `<!doctype html><html><body>${page}</body></html>`);
  return { renderer: 'quartz-cyberbase', revision: PINNED_QUARTZ_COMMIT, tag: PINNED_QUARTZ_REF, outputDir, mode };
}

async function publisher(root) {
  const config = validateOwnerAlphaConfig(await publicConfig(root));
  const fake = createFakeCloudflare({ publicBaseUrl: config.live.baseUrl, scripts: ['cyberchief', 'cyberchief-two'] });
  const keys = gatekeeper();
  const repo = await vaultAndMirror(root, config);
  const service = await connected(root, fake);
  return { config, fake, keys, repo, service };
}

describe('the publisher builds the public site itself from the approved, pushed commit', () => {
  test('it renders the commit from its own mirror in public mode and uploads that, never the node\'s files', async () => {
    const root = await temporary('pub-build');
    const p = await publisher(root);
    const job = await completedJob(root, p.config, p.keys, p.repo.first, { service: p.service });
    // A node-written "artifact" with a perfectly consistent manifest, in the place the old design read from.
    const planted = resolveStorePath(job.context, `public/${job.jobId}`);
    await mkdir(path.join(planted, 'site', 'pub'), { recursive: true });
    await writeFile(path.join(planted, 'site', 'index.html'), '<html><body>planted by the node</body></html>');
    await writeFile(path.join(planted, 'manifest.json'), JSON.stringify({ artifactType: 'cyberbaser-public-site', commit: p.repo.first,
      publicBaseUrl: p.config.live.baseUrl, renderer: { mode: 'public' }, artifactDigest: 'sha256:x', files: [] }));
    const deployJob = createPublicJobDeployer({ config: p.config, context: job.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    const live = await deployJob(job.jobId);
    expect(live).toMatchObject({ state: 'public-live', commit: p.repo.first });
    expect(Buffer.from(p.fake.serve('/').body).toString()).not.toContain('planted');
    expect(Buffer.from(p.fake.serve('/pub/Page').body).toString()).toContain('Approved words.');
    expect(renders.at(-1)).toEqual({ mode: 'public', ownerOrigin: null });
  }, 60_000);

  test('missing or foreign push evidence, no mirror, or a newer commit refuses the deploy before any upload', async () => {
    const root = await temporary('pub-refuse');
    const p = await publisher(root);
    const make = (options) => completedJob(root, p.config, p.keys, p.repo.first, { service: p.service, ...options });
    const deployer = (context, extra = {}) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender, ...extra });
    const unsigned = await make({ jobId: 'OA-unsigned', signed: false });
    await expectCode(() => deployer(unsigned.context)('OA-unsigned'), 'publication-evidence-missing');
    const foreign = await make({ jobId: 'OA-foreign', signer: gatekeeper() });
    await expectCode(() => deployer(foreign.context)('OA-foreign'), 'publication-evidence-missing');
    const ok = await make({ jobId: 'OA-ok' });
    await expectCode(() => deployer(ok.context, { mirror: null })('OA-ok'), 'publication-evidence-missing');
    const incomplete = await make({ jobId: 'OA-incomplete', upTo: 'rebuilding-local' });
    await expectCode(() => deployer(incomplete.context)('OA-incomplete'), 'publisher-job-not-admitted');
    await p.repo.commit({ 'pub/Page.md': '# Page\n\nNewer words.\n' }, 'second');
    await expectCode(() => deployer(ok.context)('OA-ok'), 'public-deploy-superseded');
    expect(p.fake.versionCount()).toBe(0);
  }, 60_000);

  test('overlapping approvals: the newer job waits, the older one is superseded before activation, then the newer goes live', async () => {
    const root = await temporary('pub-queue');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    let drained;
    const allDone = new Promise((resolve) => { drained = resolve; });
    const control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile: path.join(root, 'deploy', 'queue.json'), onDrained: () => drained() });
    try {
      const pause = p.fake.pauseUpload();
      const first = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-a' });
      await pause.reached;
      // Job B is approved and pushed while A is still uploading.
      const second = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond approval.\n' }, 'second');
      await completedJob(root, p.config, p.keys, second, { jobId: 'OA-b', service: p.service });
      const queued = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-b' });
      for (let i = 0; i < 1000 && await readFile(path.join(root, 'deploy', 'queue.json'), 'utf8').catch(() => null) === null; i += 1) await Bun.sleep(10);
      expect(JSON.parse(await readFile(path.join(root, 'deploy', 'queue.json'), 'utf8')).jobId).toBe('OA-b');
      pause.release();
      await expectRejected(first, { code: 'public-deploy-superseded' });
      expect(await queued).toMatchObject({ state: 'public-live', commit: second });
      await allDone;
      expect((await p.service.status()).live).toMatchObject({ commit: second });
      expect(Buffer.from(p.fake.serve('/pub/Page').body).toString()).toContain('Second approval.');
    } finally { await control.close(); }
  }, 60_000);

  test('a private-only push, a different policy or a different target never authorizes a public upload', async () => {
    const root = await temporary('pub-authz');
    const p = await publisher(root);
    const deployer = (context) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    // Pushed while the site was private: signed receipt, but no publisher authorization.
    const privateOnly = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-private' });
    await expectCode(() => deployer(privateOnly.context)('OA-private'), 'public-deploy-not-authorized');
    // Authorized under another policy revision.
    const otherPolicy = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-policy', service: p.service, policyRevision: `sha256:${'0'.repeat(64)}` });
    await expectCode(() => deployer(otherPolicy.context)('OA-policy'), 'public-deploy-not-authorized');
    // Authorized for another job.
    await p.service.authorizePush({ jobId: 'OA-other', commit: p.repo.first, policyRevision: computePolicyRevision(p.config) });
    const unrelated = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-unrelated' });
    await expectCode(() => deployer(unrelated.context)('OA-unrelated'), 'public-deploy-not-authorized');
    // Authorized, then the public website was reconnected to another Worker: refused until a new push.
    const authorized = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-ok', service: p.service });
    await p.service.saveCredential({ token: p.fake.token, target: { accountId: p.fake.accountId, script: 'cyberchief-two' }, publicBaseUrl: p.config.live.baseUrl });
    await expectCode(() => deployer(authorized.context)('OA-ok'), 'public-deploy-not-authorized');
    expect(p.fake.versionCount()).toBe(0);
    await p.service.saveCredential({ token: p.fake.token, target: p.fake.target, publicBaseUrl: p.config.live.baseUrl });
    expect((await deployer(authorized.context)('OA-ok')).state).toBe('public-live');
    expect(p.fake.versionCount()).toBe(1);
  }, 60_000);

  test('after an emergency restore the withdrawn version cannot be republished by replay; a newer commit or a redeploy can', async () => {
    const root = await temporary('pub-watermark');
    const p = await publisher(root);
    const deployer = (context) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const first = await deployer(a.context)('OA-a');
    const secondCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nA mistake.\n' }, 'second');
    await completedJob(root, p.config, p.keys, secondCommit, { jobId: 'OA-b', service: p.service });
    const second = await deployer(a.context)('OA-b');
    // Emergency restore of the first version.
    await p.service.rollback({ target: p.fake.target, expectedActive: second.versionId, restore: first.versionId });
    expect((await p.service.status()).withdrawnCommit).toBe(secondCommit);
    // Replaying the completed job of the withdrawn commit is refused; so is the older job.
    await expectCode(() => deployer(a.context)('OA-b'), 'public-deploy-withdrawn');
    expect(p.fake.activeVersion()).toBe(first.versionId);
    // The administrator's explicit redeploy of the head is allowed.
    const target = { provider: 'cloudflare-workers-assets', target: p.fake.target, publicBaseUrl: p.config.live.baseUrl };
    // A redeploy signed before the restore (its generation is stale) is refused.
    const stale = (await p.service.generation()) - 1;
    await expectCode(() => deployer(a.context).redeploy(secondCommit, target, stale), 'public-deploy-withdrawn');
    const redeployed = await deployer(a.context).redeploy(secondCommit, target, await p.service.generation());
    expect(redeployed.state).toBe('public-live');
    expect((await p.service.status()).withdrawnCommit).toBeNull();
    // Restore again, then a newer approved commit goes live and ends the restore.
    const live = (await p.service.status()).live.versionId;
    await p.service.rollback({ target: p.fake.target, expectedActive: live, restore: (await p.service.status()).previous.versionId });
    const thirdCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nFixed.\n' }, 'third');
    await completedJob(root, p.config, p.keys, thirdCommit, { jobId: 'OA-c', service: p.service });
    expect((await deployer(a.context)('OA-c')).commit).toBe(thirdCommit);
    expect((await p.service.status()).withdrawnCommit).toBeNull();
  }, 60_000);

  test('the public build needs the administrator\'s renderer pin held by the publisher', async () => {
    const root = await temporary('pub-pin');
    const p = await publisher(root);
    const job = await completedJob(root, p.config, p.keys, p.repo.first, { service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: job.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), rendererPinFile: path.join(root, 'no-pin.json') });
    await expectCode(() => deployJob(job.jobId), 'renderer-pin-missing');
    const pin = path.join(root, 'renderer-pin.json');
    await writeFile(pin, JSON.stringify({ v: 1, name: 'cyberchief', directory: '/x', quartzCommit: PINNED_QUARTZ_COMMIT }), { mode: 0o600 });
    await expectCode(() => loadRendererPin(pin), 'renderer-pin-missing');
    await writeFile(pin, JSON.stringify({ v: 1, name: 'cyberchief', directory: '/x', quartzCommit: PINNED_QUARTZ_COMMIT, digest: `sha256:${'a'.repeat(64)}` }));
    await chmod(pin, 0o666);
    await expectCode(() => loadRendererPin(pin), 'renderer-pin-missing');
    await chmod(pin, 0o600);
    expect((await loadRendererPin(pin)).digest).toBe(`sha256:${'a'.repeat(64)}`);
    expect(p.fake.versionCount()).toBe(0);
  }, 60_000);

  test('a public site over the byte budget is refused while it is read', async () => {
    const root = await temporary('pub-budget');
    const p = await publisher(root);
    const job = await completedJob(root, p.config, p.keys, p.repo.first, { service: p.service });
    const big = async (input) => {
      const result = await fakeRender(input);
      await writeFile(path.join(input.outputDir, 'big.png'), Buffer.alloc(2 * 1024 * 1024));
      return result;
    };
    const deployJob = createPublicJobDeployer({ config: p.config, context: job.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: big, byteBudget: 1024 * 1024 });
    const error = await expectCode(() => deployJob(job.jobId), 'public-artifact-too-large');
    expect(error.message).toContain('publishing budget of 1 MiB');
    expect(p.fake.versionCount()).toBe(0);
  }, 60_000);

  test('queue: an invalid later request never displaces waiting work; claimed work survives a restart', async () => {
    const root = await temporary('pub-queue-2');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const queueFile = path.join(root, 'deploy', 'queue.json');
    let drained;
    let allDone = new Promise((resolve) => { drained = resolve; });
    let control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, onDrained: () => drained() });
    const ask = (jobId) => deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId });
    try {
      const pause = p.fake.pauseUpload();
      const first = ask('OA-a');
      await pause.reached;
      const second = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond.\n' }, 'second');
      await completedJob(root, p.config, p.keys, second, { jobId: 'OA-b', service: p.service });
      const waiting = ask('OA-b');
      for (let i = 0; i < 1000 && await readFile(queueFile, 'utf8').catch(() => null) === null; i += 1) await Bun.sleep(10);
      // A later request for a job that is not eligible is refused and leaves the queue alone.
      await completedJob(root, p.config, p.keys, second, { jobId: 'OA-forged' });
      await expectRejected(ask('OA-forged'), { code: 'public-deploy-not-authorized' });
      await expectRejected(ask('OA-nope'), { code: 'publisher-job-not-admitted' });
      expect(JSON.parse(await readFile(queueFile, 'utf8'))).toMatchObject({ jobId: 'OA-b', commit: second });
      pause.release();
      await expectRejected(first, { code: 'public-deploy-superseded' });
      expect(await waiting).toMatchObject({ state: 'public-live', commit: second });
      await allDone;
      expect((await p.service.status()).live.commit).toBe(second);
    } finally { await control.close(); }
    // A claimed job that never finished (the publisher stopped) runs again on start.
    const third = await p.repo.commit({ 'pub/Page.md': '# Page\n\nThird.\n' }, 'third');
    await completedJob(root, p.config, p.keys, third, { jobId: 'OA-c', service: p.service });
    await writeFile(path.join(root, 'deploy', 'queue.claim.json'), JSON.stringify({ v: 1, jobId: 'OA-c', commit: third }), { mode: 0o600 });
    allDone = new Promise((resolve) => { drained = resolve; });
    control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, onDrained: () => drained() });
    try {
      await allDone;
      expect((await p.service.status()).live.commit).toBe(third);
      await expectRejected(readFile(path.join(root, 'deploy', 'queue.claim.json')), { code: 'ENOENT' });
    } finally { await control.close(); }
  }, 60_000);

  test('authority is checked again at the deployment lock: a restore or a reconnect during the build aborts', async () => {
    const root = await temporary('pub-midrender');
    const p = await publisher(root);
    const deployerWith = (context, render) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render });
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const first = await deployerWith(a.context, fakeRender)('OA-a');
    const secondCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond.\n' }, 'second');
    await completedJob(root, p.config, p.keys, secondCommit, { jobId: 'OA-b', service: p.service });
    const second = await deployerWith(a.context, fakeRender)('OA-b');
    const thirdCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nThird.\n' }, 'third');
    await completedJob(root, p.config, p.keys, thirdCommit, { jobId: 'OA-c', service: p.service });
    const versions = p.fake.versionCount();
    // The administrator restores the first version while job C is being built.
    const restoring = async (input) => {
      await p.service.rollback({ target: p.fake.target, expectedActive: second.versionId, restore: first.versionId });
      return fakeRender(input);
    };
    await expectCode(() => deployerWith(a.context, restoring)('OA-c'), 'public-deploy-withdrawn');
    expect(p.fake.activeVersion()).toBe(first.versionId);
    expect(p.fake.versionCount()).toBe(versions);
    // A newer approval after the restore, built while the site is reconnected to another Worker.
    const fourthCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nFourth.\n' }, 'fourth');
    await completedJob(root, p.config, p.keys, fourthCommit, { jobId: 'OA-d', service: p.service });
    const swapping = async (input) => {
      await p.service.saveCredential({ token: p.fake.token, target: { accountId: p.fake.accountId, script: 'cyberchief-two' },
        publicBaseUrl: p.config.live.baseUrl });
      return fakeRender(input);
    };
    await expectCode(() => deployerWith(a.context, swapping)('OA-d'), 'public-deploy-not-authorized');
    expect(p.fake.versionCount()).toBe(versions);
    expect(p.fake.activeVersion()).toBe(first.versionId);
  }, 60_000);

  test('a newer commit during an activation backoff stops the retry; nothing older is activated', async () => {
    const root = await temporary('pub-backoff');
    const p = await publisher(root);
    let onSleep = null;
    const service = await createPublicDeploy({ directory: path.join(root, 'deploy-b'), providerName: cloudflare.name, http: p.fake.http,
      liveDelayMs: 0, sleep: async () => { if (onSleep) { const run = onSleep; onSleep = null; await run(); } } });
    await service.saveCredential({ token: p.fake.token, target: p.fake.target, publicBaseUrl: p.config.live.baseUrl });
    const job = await completedJob(root, p.config, p.keys, p.repo.first, { service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: job.context, service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    p.fake.failMatching('POST', /\/deployments$/u, 503);
    onSleep = async () => { await p.repo.commit({ 'pub/Page.md': '# Page\n\nNewer.\n' }, 'newer'); };
    await expectCode(() => deployJob(job.jobId), 'public-deploy-superseded');
    expect(p.fake.activeVersion()).toBeNull();
  }, 60_000);

  test('queue interleavings: an acknowledged job always has a drainer, and a restart runs claimed and waiting work', async () => {
    const root = await temporary('pub-interleave');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const queueFile = path.join(root, 'deploy', 'queue.json');
    const claimFile = path.join(root, 'deploy', 'queue.claim.json');
    const gate = () => { let open; const opened = new Promise((resolve) => { open = resolve; }); let reached; const arrived = new Promise((resolve) => { reached = resolve; }); return { opened, open, arrived, reached }; };
    const holds = { beforeClaim: null, afterClaim: null, afterQueueWrite: null };
    const pauses = Object.fromEntries(Object.keys(holds).map((name) => [name, async (value) => {
      const hold = holds[name];
      if (hold && hold.when(value)) { holds[name] = null; hold.gate.reached(); await hold.gate.opened; }
    }]));
    const hold = (name, when = () => true) => { const g = gate(); holds[name] = { gate: g, when }; return g; };
    let control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, pauses });
    const ask = (jobId) => deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId });
    const nextCommit = async (jobId, words) => {
      const commit = await p.repo.commit({ 'pub/Page.md': `# Page\n\n${words}\n` }, words);
      await completedJob(root, p.config, p.keys, commit, { jobId, service: p.service });
      return commit;
    };
    try {
      // 1. The first job is durable before it runs: it is claimed on disk.
      const claimed = hold('afterClaim');
      const first = ask('OA-a');
      await claimed.arrived;
      expect(JSON.parse(await readFile(claimFile, 'utf8')).jobId).toBe('OA-a');
      claimed.open();
      expect((await first).commit).toBe(p.repo.first);
      // 2. The drainer is about to look for more work (and could go idle) while B is admitted.
      const b = await nextCommit('OA-b', 'B');
      const aboutToIdle = hold('beforeClaim');
      const c = await nextCommit('OA-c0', 'C0');
      void c;
      const third = ask('OA-c0').catch((error) => error);
      await aboutToIdle.arrived;
      void b;
      const d = await nextCommit('OA-d', 'D');
      const fourth = ask('OA-d');
      for (let i = 0; i < 1000 && JSON.parse(await readFile(queueFile, 'utf8').catch(() => '{}')).jobId !== 'OA-d'; i += 1) await Bun.sleep(10);
      aboutToIdle.open();
      expect((await fourth).commit).toBe(d);
      expect((await third).code).toBe('public-deploy-superseded');
      // 3. Admission holds the lock after writing while the drainer finishes: the drainer still takes the job.
      const e = await nextCommit('OA-e', 'E');
      const writing = hold('afterQueueWrite', (entry) => entry.jobId === 'OA-e');
      const fifth = ask('OA-e');
      await writing.arrived;
      writing.open();
      expect((await fifth).commit).toBe(e);
      // With nothing left, the drainer goes idle (under the lock).
      for (let i = 0; i < 200 && control.draining(); i += 1) await Bun.sleep(5);
      expect(control.draining()).toBe(false);
    } finally { await control.close(); }
    // 4. A restart with both a claimed and a waiting job runs both (the older is superseded).
    const f = await nextCommit('OA-f', 'F');
    const g = await nextCommit('OA-g', 'G');
    await writeFile(claimFile, JSON.stringify({ v: 1, jobId: 'OA-f', commit: f }), { mode: 0o600 });
    await writeFile(queueFile, JSON.stringify({ v: 1, jobId: 'OA-g', commit: g }), { mode: 0o600 });
    let drained;
    const allDone = new Promise((resolve) => { drained = resolve; });
    control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, onDrained: () => drained() });
    try {
      await allDone;
      expect((await p.service.status()).live.commit).toBe(g);
      await expectRejected(readFile(claimFile), { code: 'ENOENT' });
      await expectRejected(readFile(queueFile), { code: 'ENOENT' });
    } finally { await control.close(); }
  }, 90_000);

  test('a restore during a signed redeploy\'s build aborts it; a reconnect never revives withdrawn approvals', async () => {
    const root = await temporary('pub-generation');
    const p = await publisher(root);
    const target = { provider: 'cloudflare-workers-assets', target: p.fake.target, publicBaseUrl: p.config.live.baseUrl };
    const deployerWith = (context, render) => createPublicJobDeployer({ config: p.config, context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render });
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const first = await deployerWith(a.context, fakeRender)('OA-a');
    const secondCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond.\n' }, 'second');
    await completedJob(root, p.config, p.keys, secondCommit, { jobId: 'OA-b', service: p.service });
    const second = await deployerWith(a.context, fakeRender)('OA-b');
    // The administrator signed "Publish current version" at generation 0; a restore lands while it builds.
    const signedAt = await p.service.generation();
    const restoring = async (input) => {
      await p.service.rollback({ target: p.fake.target, expectedActive: second.versionId, restore: first.versionId });
      return fakeRender(input);
    };
    await expectCode(() => deployerWith(a.context, restoring).redeploy(secondCommit, target, signedAt), 'public-deploy-withdrawn');
    expect(p.fake.activeVersion()).toBe(first.versionId);
    expect(await p.service.generation()).toBe(signedAt + 1);
    // Disconnect and reconnect the same Worker: the generation is not reset, old approvals stay withdrawn.
    await p.service.disconnect();
    await p.service.saveCredential({ token: p.fake.token, target: p.fake.target, publicBaseUrl: p.config.live.baseUrl });
    expect(await p.service.generation()).toBe(signedAt + 1);
    await expectCode(() => deployerWith(a.context, fakeRender)('OA-b'), 'public-deploy-withdrawn');
    // Reconnecting to another Worker and back changes nothing either.
    await p.service.saveCredential({ token: p.fake.token, target: { accountId: p.fake.accountId, script: 'cyberchief-two' }, publicBaseUrl: p.config.live.baseUrl });
    await p.service.saveCredential({ token: p.fake.token, target: p.fake.target, publicBaseUrl: p.config.live.baseUrl });
    await expectCode(() => deployerWith(a.context, fakeRender)('OA-b'), 'public-deploy-withdrawn');
    expect(p.fake.activeVersion()).toBe(first.versionId);
    // A signed redeploy at the current generation is the way back.
    expect((await deployerWith(a.context, fakeRender).redeploy(secondCommit, target, await p.service.generation())).state).toBe('public-live');
  }, 60_000);

  test('queue faults: an unreadable claim is kept and retried, a corrupt one is set aside, and waiters still get their answer', async () => {
    const root = await temporary('pub-queue-fault');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const queueFile = path.join(root, 'deploy', 'queue.json');
    const claimFile = path.join(root, 'deploy', 'queue.claim.json');
    // A claim that cannot be read (an I/O fault: here a directory in its place).
    await mkdir(claimFile);
    let faults = 0;
    const control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, retryMs: 20, onFault: () => { faults += 1; } });
    try {
      const answer = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-a' });
      for (let i = 0; i < 200 && faults < 2; i += 1) await Bun.sleep(10);
      expect(faults).toBeGreaterThanOrEqual(2);
      // Nothing was deleted: the unreadable claim and the admitted job are both still there.
      expect(await (await import('node:fs/promises')).stat(claimFile)).toBeDefined();
      expect(JSON.parse(await readFile(queueFile, 'utf8')).jobId).toBe('OA-a');
      // The fault clears; the next scheduled drainer runs the job and answers the waiter.
      await rm(claimFile, { recursive: true });
      expect(await answer).toMatchObject({ state: 'public-live', commit: p.repo.first });
      // A corrupt claim is moved aside, kept, and does not block the queue.
      await writeFile(claimFile, '{not json', { mode: 0o600 });
      const secondCommit = await p.repo.commit({ 'pub/Page.md': '# Page\n\nSecond.\n' }, 'second');
      await completedJob(root, p.config, p.keys, secondCommit, { jobId: 'OA-b', service: p.service });
      expect((await deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-b' })).commit).toBe(secondCommit);
      const kept = (await readdir(path.join(root, 'deploy'))).filter((name) => name.startsWith('queue.claim.json.unreadable-'));
      expect(kept.length).toBe(1);
    } finally { await control.close(); }
  }, 60_000);

  test('the restore generation starts at 0 when the site is first set up, and its loss later fails closed', async () => {
    const root = await temporary('pub-gen-file');
    const fake = createFakeCloudflare();
    const directory = path.join(root, 'deploy');
    const service = await createPublicDeploy({ directory, providerName: cloudflare.name, http: fake.http, sleep: async () => {}, liveDelayMs: 0 });
    expect(JSON.parse(await readFile(path.join(directory, 'generation.json'), 'utf8'))).toMatchObject({ v: 1, generation: 0 });
    await service.saveCredential({ token: fake.token, target: fake.target, publicBaseUrl: fake.publicBaseUrl });
    await rm(path.join(directory, 'generation.json'));
    await expectCode(() => service.generation(), 'publisher-unsafe-deploy-state');
    await expectCode(() => service.status(), 'publisher-unsafe-deploy-state');
    await expectCode(() => service.authorizePush({ jobId: 'OA-x', commit: 'a'.repeat(40), policyRevision: 'p' }), 'publisher-unsafe-deploy-state');
    // Restarting does not quietly start over at 0 either.
    await expectCode(() => createPublicDeploy({ directory, providerName: cloudflare.name, http: fake.http }), 'publisher-unsafe-deploy-state');
  });

  test('a corrupt waiting entry is a fault for its waiter and in status, and the job is recovered from the node\'s records', async () => {
    const root = await temporary('pub-quarantine');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const queueFile = path.join(root, 'deploy', 'queue.json');
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let reached;
    const arrived = new Promise((resolve) => { reached = resolve; });
    let firstClaim = true;
    const faults = [];
    let drainedCount = 0;
    const control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, onFault: (fault) => faults.push(fault?.code ?? 'fault'), onDrained: () => { drainedCount += 1; },
      // The node's durable records say OA-a still waits for its public website.
      listPendingJobs: async () => ['OA-a'],
      pauses: { beforeClaim: async () => { if (firstClaim) { firstClaim = false; reached(); await held; } } } });
    try {
      // The drainer started at startup is held before it claims; OA-a is admitted meanwhile.
      await arrived;
      const answer = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-a' }).catch((error) => error);
      for (let i = 0; i < 1000 && await readFile(queueFile, 'utf8').catch(() => null) === null; i += 1) await Bun.sleep(10);
      await writeFile(queueFile, '{damaged', { mode: 0o600 });
      release();
      expect((await answer).code).toBe('deploy-queue-corrupt');
      expect(faults).toContain('deploy-queue-corrupt');
      const status = await deployRequest({ socketPath: p.config.publisher.socketPath, op: 'status' });
      expect(status.queueFaults).toHaveLength(1);
      expect(status.queueFaults[0]).toMatch(/^queue\.claim\.json\.unreadable-|^queue\.json\.unreadable-/u);
      // Reconciled from the node's records: OA-a is admitted again and goes live.
      for (let i = 0; i < 1500 && (await p.service.status()).live === null; i += 1) await Bun.sleep(10);
      expect((await p.service.status()).live?.commit).toBe(p.repo.first);
      // Wait for recovery to finish: the reconciling drainer acknowledged its
      // claim and went idle (the first idle is the drainer that found the damage).
      for (let i = 0; i < 1500 && (drainedCount < 2 || control.draining()); i += 1) await Bun.sleep(10);
      expect(drainedCount).toBeGreaterThanOrEqual(2);
      expect(control.draining()).toBe(false);
      await expectRejected(readFile(path.join(root, 'deploy', 'queue.claim.json')), { code: 'ENOENT' });
    } finally { await control.close(); }
  }, 60_000);

  test('Publish current version with an expected digest activates only that exact site; check only uploads nothing', async () => {
    const root = await temporary('pub-expect');
    const p = await publisher(root);
    const target = { provider: 'cloudflare-workers-assets', target: p.fake.target, publicBaseUrl: p.config.live.baseUrl };
    const deployJob = createPublicJobDeployer({ config: p.config, context: null, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    // Check only: the digest and file list of what would be uploaded, and no request to the host's upload API.
    const calls = p.fake.calls.length;
    const checked = await deployJob.redeploy(p.repo.first, target, 0, { dryRun: true });
    expect(checked).toMatchObject({ state: 'checked', commit: p.repo.first, fileCount: 2, filesTruncated: false });
    expect(checked.files.map((file) => file.path)).toEqual(['index.html', 'pub/Page.html']);
    expect(p.fake.calls.slice(calls).filter((call) => call.method !== 'GET')).toEqual([]);
    expect(p.fake.versionCount()).toBe(0);
    // The same digest from a folder on disk holding the same files.
    const folder = path.join(root, 'same-site');
    await mkdir(path.join(folder, 'pub'), { recursive: true });
    await writeFile(path.join(folder, 'index.html'), '<!doctype html><html><body><a href="/pub/Page">Page</a></body></html>');
    await writeFile(path.join(folder, 'pub', 'Page.html'), '<!doctype html><html><body># Page\n\nApproved words.\n</body></html>');
    expect((await digestPublicDirectory(folder)).artifactDigest).toBe(checked.artifactDigest);
    // A different expected digest: refused before any request to the host (no upload session, no
    // version that could be reachable on a preview address); the digest and files are reported.
    const before = p.fake.calls.length;
    const mismatch = await deployJob.redeploy(p.repo.first, target, 0, { expectArtifactDigest: `sha256:${'0'.repeat(64)}` });
    expect(mismatch).toMatchObject({ state: 'artifact-mismatch', expected: `sha256:${'0'.repeat(64)}`, artifactDigest: checked.artifactDigest,
      fileCount: 2, liveVersionId: null });
    expect(mismatch.files.map((file) => file.path)).toEqual(['index.html', 'pub/Page.html']);
    expect(p.fake.calls.length).toBe(before);
    expect(p.fake.versionCount()).toBe(0);
    expect(p.fake.activeVersion()).toBeNull();
    expect((await p.service.status()).live).toBeNull();
    // The matching digest goes live.
    const live = await deployJob.redeploy(p.repo.first, target, 0, { expectArtifactDigest: checked.artifactDigest });
    expect(live).toMatchObject({ state: 'public-live', artifactDigest: checked.artifactDigest });
  }, 60_000);

  test('a quarantine notice never reaches the job that is running', async () => {
    const root = await temporary('pub-active');
    const p = await publisher(root);
    const a = await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-a', service: p.service });
    await completedJob(root, p.config, p.keys, p.repo.first, { jobId: 'OA-b', service: p.service });
    const deployJob = createPublicJobDeployer({ config: p.config, context: a.context, service: p.service, mirror: p.repo.mirror,
      ownerKeys: p.keys, workDirectory: path.join(root, 'public-build'), render: fakeRender });
    await mkdir(path.dirname(p.config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const queueFile = path.join(root, 'deploy', 'queue.json');
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let reached;
    const arrived = new Promise((resolve) => { reached = resolve; });
    const control = await startDeployControl({ socketPath: p.config.publisher.socketPath, service: p.service, ownerKeys: p.keys, deployJob,
      site: 'cyberchief', queueFile, pauses: { afterClaim: async (entry) => { if (entry.jobId === 'OA-a') { reached(); await held; } } } });
    try {
      const first = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-a' }).catch((error) => error);
      await arrived;
      // A damaged waiting entry is found while OA-a runs (when OA-b is admitted).
      await writeFile(queueFile, '{damaged', { mode: 0o600 });
      const second = deployRequest({ socketPath: p.config.publisher.socketPath, op: 'deploy', jobId: 'OA-b' }).catch((error) => error);
      await Bun.sleep(50);
      release();
      expect(await first).toMatchObject({ state: 'public-live', commit: p.repo.first });
      expect((await second).state).toBe('public-live');
    } finally { await control.close(); }
  }, 60_000);

});

describe('publisher: sealed credential entry', () => {
  function intent(kind, subject) {
    const now = Date.now();
    return { v: 1, kind, admin: 'e'.repeat(64), keyId: 'f'.repeat(64), nonce: randomBytes(32).toString('base64url'), issuedAt: now,
      expiresAt: now + 60_000, subject };
  }
  async function fixture({ now = Date.now, deployJob = async () => { throw new Error('not here'); } } = {}) {
    const root = await temporary('seal');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const fake = createFakeCloudflare({ publicBaseUrl: config.live.baseUrl });
    const service = await createPublicDeploy({ directory: path.join(root, 'deploy'), providerName: cloudflare.name, http: fake.http,
      sleep: async () => {}, liveDelayMs: 0, now });
    const keys = gatekeeper();
    await mkdir(path.dirname(config.publisher.socketPath), { recursive: true, mode: 0o700 });
    const control = await startDeployControl({ socketPath: config.publisher.socketPath, service, ownerKeys: keys, site: 'cyberchief',
      deployJob, now });
    const ask = (op, fields = {}) => deployRequest({ socketPath: config.publisher.socketPath, op, ...fields });
    const record = async (tamper = {}) => {
      const statement = await ask('seal-key');
      expect(await verifyPublisherStatement(statement.body, statement.signature, keys.publisher)).toBe(true);
      const chosen = { site: 'cyberchief', provider: cloudflare.name, target: fake.target, publicBaseUrl: config.live.baseUrl, sealTo: statement.body.sealTo };
      const sealed = await sealFor(chosen.sealTo, new TextEncoder().encode(fake.token), publicDeploySealContext(chosen));
      return { intent: intent('public-deploy-connect', { ...chosen, sealed, ...tamper }), signature: 'signed' };
    };
    return { root, config, fake, service, keys, control, ask, record, intent };
  }

  test('the token opens only in the gatekeeper, is verified and saved; replays, target swaps and other sites are refused', async () => {
    const f = await fixture();
    try {
      await expectCode(async () => f.ask('connect', { record: await f.record({ target: { accountId: f.fake.accountId, script: 'other' } }) }), 'deploy-refused');
      await expectCode(async () => f.ask('connect', { record: await f.record({ site: 'cyberbase' }) }), 'deploy-refused');
      const good = await f.record();
      expect(JSON.stringify(good)).not.toContain(f.fake.token);
      expect((await f.ask('connect', { record: good })).connection).toBe('connected');
      await expectCode(() => f.ask('connect', { record: good }), 'deploy-refused');
      expect(JSON.stringify(await f.ask('status'))).not.toContain(f.fake.token);
    } finally { await f.control.close(); }
  });

  test('a restore request names the target and both versions', async () => {
    const f = await fixture();
    try {
      await f.ask('connect', { record: await f.record() });
      const first = await f.service.deploy({ snapshot: snapshotOf(CLEAN_SITE), commit: 'a'.repeat(40), expectedBaseUrl: f.config.live.baseUrl });
      const second = await f.service.deploy({ snapshot: snapshotOf({ ...CLEAN_SITE, 'posts/first.html': '<html>2</html>' }), commit: 'b'.repeat(40),
        expectedBaseUrl: f.config.live.baseUrl });
      const subject = { site: 'cyberchief', target: f.fake.target, expectedActive: second.versionId, restore: first.versionId };
      expect(() => validateAdminIntent(f.intent('public-deploy-rollback', { site: 'cyberchief' }))).toThrow();
      const restored = await f.ask('rollback', { record: { intent: f.intent('public-deploy-rollback', subject), signature: 'signed' } });
      expect(restored.live.versionId).toBe(first.versionId);
      // Delivered again later, after the state moved on: refused.
      await expectCode(() => f.ask('rollback', { record: { intent: f.intent('public-deploy-rollback', subject), signature: 'signed' } }),
        'public-deploy-version-mismatch');
    } finally { await f.control.close(); }
  });

  test('seal-key and redeploy-challenge refuse with deploy-busy at four live entries and recover after expiry', async () => {
    let at = 1_800_000_000_000;
    const deployJob = Object.assign(async () => { throw new Error('not here'); }, { head: async () => 'a'.repeat(40) });
    const f = await fixture({ now: () => at, deployJob });
    try {
      const firstSeal = await f.ask('seal-key');
      for (let i = 0; i < 3; i += 1) await f.ask('seal-key');
      await expectCode(() => f.ask('seal-key'), 'deploy-busy');
      at = firstSeal.body.expiresAt;
      await f.ask('connect', { record: await f.record() });

      const firstChallenge = await f.ask('redeploy-challenge');
      for (let i = 0; i < 3; i += 1) await f.ask('redeploy-challenge');
      await expectCode(() => f.ask('redeploy-challenge'), 'deploy-busy');
      at = firstChallenge.body.expiresAt;
      const renewed = await f.ask('redeploy-challenge');
      expect(renewed.body.nonce).not.toBe(firstChallenge.body.nonce);
    } finally { await f.control.close(); }
  });
});

describe('the node\'s public phase only asks the publisher', () => {
  async function phase(upTo = 'completed') {
    const root = await temporary('phase');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const job = await completedJob(root, config, gatekeeper(), 'c'.repeat(40), { upTo });
    return { root, config, ...job };
  }

  test('live, queued, failed and superseded outcomes are recorded and never change the completed job', async () => {
    const f = await phase();
    const run = (deployPublic) => runPublicPhase({ config: f.config, context: f.context, jobId: f.jobId }, { deployPublic });
    expect(await run(async () => ({ state: 'queued', jobId: f.jobId }))).toMatchObject({ state: 'public-queued' });
    expect(await run(async () => { throw new OwnerAlphaError('public-deploy-unauthorized', 'reconnect'); }))
      .toMatchObject({ state: 'public-deploy-failed', code: 'public-deploy-unauthorized', attempts: 2 });
    expect((await loadDurableJob(f.context, f.jobId)).state).toBe('completed');
    const seen = [];
    const live = await resumePublicPhase({ config: f.config, context: f.context }, { deployPublic: async (input) => {
      seen.push(input);
      return { state: 'public-live', commit: 'c'.repeat(40), versionId: 'v2', previousVersionId: 'v1', confirmedPages: ['index.html'] };
    } });
    expect(live).toMatchObject({ state: 'public-live', versionId: 'v2', attempts: 3 });
    expect(seen).toEqual([{ socketPath: f.config.publisher.socketPath, jobId: f.jobId }]);
    expect((await readPublicRecord(f.context, f.jobId)).state).toBe('public-live');
    expect(await run(async () => { throw new Error('must not run'); })).toMatchObject({ state: 'public-live' });
  });

  test('after a restart every pending public job is asked for again, oldest first', async () => {
    const root = await temporary('phase-resume');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    const first = await completedJob(root, config, gatekeeper(), 'a'.repeat(40), { jobId: 'OA-1' });
    await completedJob(root, config, gatekeeper(), 'b'.repeat(40), { jobId: 'OA-2' });
    // Both were acknowledged as waiting before the node stopped.
    await runPublicPhase({ config, context: first.context, jobId: 'OA-1' }, { deployPublic: async () => ({ state: 'queued' }) });
    await runPublicPhase({ config, context: first.context, jobId: 'OA-2' }, { deployPublic: async () => ({ state: 'queued' }) });
    const asked = [];
    await resumePublicPhase({ config, context: first.context }, { deployPublic: async ({ jobId }) => {
      asked.push(jobId);
      if (jobId === 'OA-1') throw new OwnerAlphaError('public-deploy-superseded', 'newer');
      return { state: 'public-live', commit: 'b'.repeat(40) };
    } });
    expect(asked.sort()).toEqual(['OA-1', 'OA-2']);
    expect((await readPublicRecord(first.context, 'OA-1')).state).toBe('superseded');
    expect((await readPublicRecord(first.context, 'OA-2')).state).toBe('public-live');
  });

  test('after a restart the node pages through every unfinished job, not only the newest ones', async () => {
    const root = await temporary('phase-paging');
    const config = validateOwnerAlphaConfig(await publicConfig(root));
    let context;
    for (let n = 0; n < 25; n += 1) {
      const jobId = `OA-${String(n).padStart(3, '0')}`;
      ({ context } = await completedJob(root, config, gatekeeper(), n.toString(16).padStart(40, '0'), { jobId, at: `2026-11-30T10:${String(n).padStart(2, '0')}:00.000Z` }));
      if (n < 24) await runPublicPhase({ config, context, jobId }, { deployPublic: async () => ({ state: 'queued' }) });
    }
    const asked = [];
    await resumePublicPhase({ config, context }, { deployPublic: async ({ jobId }) => { asked.push(jobId); return { state: 'public-live' }; } });
    expect(asked.length).toBe(25);
    expect(asked[0]).toBe('OA-000');
    expect(asked.at(-1)).toBe('OA-024');
  }, 180_000);

  test('a superseded job is recorded as such; a job that is not completed has no public phase', async () => {
    const f = await phase();
    expect(await runPublicPhase({ config: f.config, context: f.context, jobId: f.jobId }, {
      deployPublic: async () => { throw new OwnerAlphaError('public-deploy-superseded', 'newer'); } })).toMatchObject({ state: 'superseded' });
    const g = await phase('rebuilding-local');
    expect(await runPublicPhase({ config: g.config, context: g.context, jobId: g.jobId }, {
      deployPublic: async () => { throw new Error('must not run'); } })).toBeNull();
  });
});

test('deployment state read while a writer replaces it is the new state, not a fault', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cb-state-swap-'));
  try {
    const file = path.join(directory, 'state.json');
    const swap = async (n) => { await writeFile(`${file}.next`, JSON.stringify({ n }), { mode: 0o600 }); await rename(`${file}.next`, file); };
    await swap(0);
    let writing = true;
    const writer = (async () => { for (let n = 1; n <= 3000; n += 1) await swap(n); writing = false; })();
    let last = 0;
    while (writing) {
      const { n } = await readPrivate(file, process.getuid());
      expect(n).toBeGreaterThanOrEqual(last);
      last = n;
    }
    await writer;
    // A second name for the same file is still refused.
    await link(file, path.join(directory, 'other-name.json'));
    await expectRejected(readPrivate(file, process.getuid()), { code: 'publisher-unsafe-deploy-state' });
  } finally { await rm(directory, { recursive: true }); }
}, 30_000);
