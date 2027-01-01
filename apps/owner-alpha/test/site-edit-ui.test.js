import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { createSiteEditIngress } from '../src/auth/site-edit-ingress.js';
import { computeBlockOperations, editCss, editScript, renderEditShell } from '../src/auth/site-edit-pages.js';

const token = () => randomBytes(32).toString('base64url');
const pageChanged = 'Page changed or not verified. Reopen after publishing finishes.';
const bytes = text => Buffer.from(text, 'utf8');
const diff = (text, edited) => computeBlockOperations([{ blockId: 'a', text }], [edited]);

// Rebuild the text from bytes, so every declared range must be exact and every
// other byte must come from the original.
function applied(text, operations) {
  let at = 0;
  const parts = [];
  for (const { startByte, endByte, expectedText, replacementText } of operations) {
    expect(startByte).toBeGreaterThanOrEqual(at);
    const slice = bytes(text).subarray(startByte, endByte);
    expect(slice.equals(bytes(expectedText))).toBe(true);
    parts.push(bytes(text).subarray(at, startByte), bytes(replacementText));
    at = endByte;
  }
  return Buffer.concat([...parts, bytes(text).subarray(at)]).toString('utf8');
}

test('Friday to Saturday is the exact UTF-8 range [3, 9)', () => {
  expect(diff('On Friday.', 'On Saturday.')).toEqual([
    { blockId: 'a', startByte: 3, endByte: 9, expectedText: 'Friday', replacementText: 'Saturday' }]);
});

test('multi-byte text uses byte offsets and never splits a character', () => {
  expect(diff('Un café noir', 'Un café blanc')).toEqual([
    { blockId: 'a', startByte: 9, endByte: 13, expectedText: 'noir', replacementText: 'blanc' }]);
  // é and è share their first UTF-8 byte.
  expect(diff('é.', 'è.')).toEqual([{ blockId: 'a', startByte: 0, endByte: 2, expectedText: 'é', replacementText: 'è' }]);
  expect(diff('今天是星期五。', '今天是星期六。')).toEqual([
    { blockId: 'a', startByte: 15, endByte: 18, expectedText: '五', replacementText: '六' }]);
  // Both emoji share a UTF-16 high surrogate and three UTF-8 bytes.
  expect(diff('Go 😀 now', 'Go 😁 now')).toEqual([
    { blockId: 'a', startByte: 3, endByte: 7, expectedText: '😀', replacementText: '😁' }]);
});

test('insertions, deletions, several blocks and no-ops are exact', () => {
  expect(diff('one three', 'one two three')).toEqual([
    { blockId: 'a', startByte: 4, endByte: 4, expectedText: '', replacementText: 'two ' }]);
  expect(diff('one two three', 'one three')).toEqual([
    { blockId: 'a', startByte: 4, endByte: 8, expectedText: 'two ', replacementText: '' }]);
  const blocks = [{ blockId: 'a', text: 'Same.' }, { blockId: 'b', text: 'Old é' }, { blockId: 'c', text: 'End' }];
  expect(computeBlockOperations(blocks, ['Same.', 'New é', 'Fin'])).toEqual([
    { blockId: 'b', startByte: 0, endByte: 3, expectedText: 'Old', replacementText: 'New' },
    { blockId: 'c', startByte: 0, endByte: 3, expectedText: 'End', replacementText: 'Fin' }]);
  expect(computeBlockOperations(blocks, blocks.map(block => block.text))).toEqual([]);
  expect(() => computeBlockOperations(blocks, ['Same.'])).toThrow();
});

test('textarea line endings never become edits, and lines change separately', () => {
  const text = 'First é line\r\nsecond line\r\nthird line';
  expect(diff(text, text.replaceAll('\r\n', '\n'))).toEqual([]);
  const operations = diff(text, 'First é row\nsecond line\nlast line');
  expect(operations.map(item => item.replacementText)).toEqual(['row', 'last']);
  expect(applied(text, operations)).toBe('First é row\r\nsecond line\r\nlast line');
  expect(applied(text, diff(text, 'First é line second line\nthird line'))).toBe('First é line second line\r\nthird line');
});

test('every pair of awkward strings reconstructs exactly', () => {
  const samples = ['', 'a', 'aa', 'aaa', 'é', 'e\u0301', 'éè', '😀😁', '😁😀', '👩‍💻 ok', '五六五', 'a五b', 'On Friday.', 'On  Friday', ' x '];
  for (const before of samples) for (const after of samples) expect(applied(before, diff(before, after))).toBe(after);
});

test('shell escapes every value, exposes exact CSRF tags and has nothing inline', () => {
  const attack = `"><script>alert(1)</script><img src=x onerror='x'>&`;
  const csrf = { '/auth/login/start': token(), '/auth/login/finish': token() };
  const html = renderEditShell({ site: attack, host: attack, pagePath: attack, signedIn: false, csrf });
  expect(html).not.toMatch(/<img|<script>|<style| style=|'x'/iu);
  expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&#39;x&#39;&gt;&amp;');
  expect(html.match(/<script[^>]*>[^<]*/gu)).toEqual(['<script defer src="/edit.js">']);
  expect([...html.matchAll(/<meta name="csrf:([^"]+)" content="([^"]+)">/gu)].map(([, name, value]) => [name, value])).toEqual(Object.entries(csrf));
  expect(html).toContain('data-signed-in="false"');
  expect(renderEditShell({ site: 's', host: 'h', pagePath: '/p', signedIn: true, csrf })).toContain('data-signed-in="true"');
  expect(editScript).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.style\b|\beval\b|localStorage|sessionStorage|serviceWorker/u);
  expect(editCss).not.toMatch(/@import|url\(/u);
  for (const asset of [html, editScript, editCss]) expect(asset).not.toMatch(/[\u00b7\u2022\u2219]/u);
});

// Just enough DOM for the client. Markup and style injection throw.
class Element {
  constructor(tag) { Object.assign(this, { tag, nodes: [], dataset: {}, attributes: {}, className: '', hidden: false, disabled: false, text: '' }); }
  get children() { return this.nodes.filter(node => node instanceof Element); }
  get textContent() { return this.text + this.nodes.map(node => node instanceof Element ? node.textContent : node).join(''); }
  set textContent(value) { this.nodes = []; this.text = String(value); }
  get value() { return this.current ?? ''; }
  set value(value) { this.current = value.replace(/\r\n?/gu, '\n'); }
  append(...nodes) { for (const node of nodes) { if (node instanceof Element) node.parent = this; this.nodes.push(node); } }
  replaceChildren() { this.nodes = []; this.text = ''; }
  remove() { this.parent.nodes = this.parent.nodes.filter(node => node !== this); }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() {}
  all(tag) { return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.all(tag)]); }
}
for (const name of ['innerHTML', 'outerHTML', 'style', 'insertAdjacentHTML']) {
  Object.defineProperty(Element.prototype, name, { get() { throw Error('unsafe DOM use: ' + name); }, set() { throw Error('unsafe DOM use: ' + name); } });
}

const pin = { site: 'cyberchief', installationId: token(), authEpoch: token(), ringId: 'a'.repeat(64),
  // Ed25519 base point, a valid public key that nobody signs with here.
  publisher: '58' + '66'.repeat(31), publicBaseUrl: 'https://cyberchief.me', origin: 'https://edit.cyberchief.me', rpId: 'edit.cyberchief.me' };

// The client talks to the real ingress. Only the provider and dispatcher, which
// have their own tests, are synthetic.
async function browser({ signedIn = false, blocks = [['heading', 'Drill night'], ['paragraph', 'On Friday.\r\nBring a café mug.']] } = {}) {
  const sessions = new Set();
  const calls = [];
  const server = { status: 'waiting-for-owner', changed: false, blocks, hold: null, fail: null, passkey: null };
  const ok = value => ({ ok: true, ...value });
  const provider = { pin, providerId: 'better-auth-passkey', revoke() {},
    async begin() { return ok({ publicKey: { challenge: token(), rpId: pin.rpId, userVerification: 'required' } }); },
    async finish({ authentication }) {
      if (authentication.id !== 'allowed') return { ok: false };
      const sessionId = token();
      sessions.add(sessionId);
      return ok({ sessionId });
    },
    async logout({ sessionId }) { return { ok: sessions.delete(sessionId) }; },
    async admit({ sessionId, action }) {
      return { ok: sessions.has(sessionId), request: { principal: 'p', action }, identity: { site: pin.site, publisher: pin.publisher,
        installationId: pin.installationId, providerId: 'better-auth-passkey', principal: 'p' } };
    } };
  const receipts = new Map();
  const dispatcher = { pin, async dispatch({ action, body }) {
    calls.push({ action, body: structuredClone(body) });
    if (server.hold) await server.hold;
    if (action === 'open') {
      if (server.changed) return { ok: false, code: 'page-unverified', message: pageChanged };
      return ok({ handle: token(), blocks: server.blocks.map(([kind, text]) => ({ blockId: token(), kind, text, byteLength: bytes(text).length })) });
    }
    if (action === 'status') return ok({ receiptId: body.receiptId, status: server.status });
    if (!receipts.has(body.requestId)) receipts.set(body.requestId, token());
    return ok({ receiptId: receipts.get(body.requestId), status: 'waiting-for-owner' });
  } };
  const handle = createSiteEditIngress({ registry: [pin], providersBySite: { cyberchief: provider }, dispatchersBySite: { cyberchief: dispatcher } });
  const jar = new Map();
  if (signedIn) { const id = token(); sessions.add(id); jar.set('__Host-cb-site-edit', id); }
  const requests = [];
  async function fetch(url, { method = 'GET', headers = {}, body } = {}) {
    requests.push(method + ' ' + url);
    const rawHeaders = ['Host', pin.rpId, ...Object.entries(headers).flat()];
    if (method === 'POST') rawHeaders.push('Origin', pin.origin, 'Sec-Fetch-Site', 'same-origin');
    if (jar.size) rawHeaders.push('Cookie', [...jar].map(pair => pair.join('=')).join('; '));
    const res = { writeHead(status, fields) { Object.assign(res, { status, fields }); }, end(text) { res.body = text; } };
    await handle({ method, url, rawHeaders, socket: { servername: pin.rpId }, async *[Symbol.asyncIterator]() { yield Buffer.from(body ?? ''); } }, res);
    for (const cookie of res.fields['Set-Cookie'] ?? []) {
      const [, name, value] = /^([^=]+)=([^;]*)/u.exec(cookie);
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    // The server has finished, but the reply is lost on the way back.
    if (server.fail === url) { server.fail = null; throw new TypeError('network lost'); }
    if (server.intercept?.[url]) {
      const override = server.intercept[url];
      delete server.intercept[url];
      return override;
    }
    return { ok: res.status === 200, status: res.status, json: async () => JSON.parse(res.body), text: async () => res.body };
  }
  const location = { pathname: '/edit', search: '?site=cyberchief&pagePath=%2Fdrill-night' };
  const html = await (await fetch(location.pathname + location.search)).text();
  const [main, content, notice] = ['main', 'section', 'p'].map(tag => new Element(tag));
  const [, site, path, signed] = /<main data-site="([^"]*)" data-page-path="([^"]*)" data-signed-in="([^"]*)">/u.exec(html);
  Object.assign(main.dataset, { site, pagePath: path, signedIn: signed });
  const metas = [...html.matchAll(/<meta name="(csrf:[^"]+)" content="([^"]+)">/gu)].map(([, name, value]) => ({ name, content: value }));
  const document = { hidden: false, createElement: tag => new Element(tag),
    querySelector: selector => ({ main, '#content': content, '#notice': notice })[selector],
    querySelectorAll: selector => { expect(selector).toBe('meta[name^="csrf:"]'); return metas; } };
  const navigator = { credentials: { async get() {
    if (server.passkey) throw Object.assign(Error(), { name: server.passkey });
    return { toJSON: () => ({ id: server.credential ?? 'allowed' }) };
  } } };
  const timers = [];
  let time = Date.now();
  const listeners = {};
  new Function('document', 'location', 'navigator', 'PublicKeyCredential', 'fetch', 'setTimeout', 'clearTimeout', 'addEventListener', 'Date', editScript)(
    document, location, navigator, { parseRequestOptionsFromJSON: value => value }, fetch,
    (work, delay) => timers.push({ work, delay }), id => { if (id) timers[id - 1].work = null; },
    (name, work) => { listeners[name] = work; }, { now: () => time });
  const buttons = label => content.all('button').filter(item => item.textContent === label && !item.hidden);
  const click = label => { expect(buttons(label).length).toBeGreaterThan(0); return buttons(label)[0].onclick(); };
  return { server, calls, requests, jar, sessions, content, notice, timers, listeners, buttons, click,
    title: () => content.all('h1')[0].textContent, advance: ms => { time += ms; },
    type(index, text) { const input = content.all('textarea')[index]; input.value = text; input.oninput(); },
    async tick() { const { work } = timers.at(-1); timers.at(-1).work = null; await work(); },
    submits: () => calls.filter(call => call.action === 'submit').map(call => call.body) };
}

test('author signs in, edits, previews, sends once and sees the owner approve', async () => {
  const b = await browser();
  // Loading the shell starts nothing.
  expect(b.requests).toHaveLength(1);
  await b.click('Sign in with a passkey');
  expect(b.calls).toEqual([{ action: 'open', body: { pagePath: '/drill-night' } }]);
  expect(b.content.all('textarea').map(item => item.value)).toEqual(['Drill night', 'On Friday.\nBring a café mug.']);
  expect(b.content.all('pre')[1].textContent).toBe('On Friday.\r\nBring a café mug.');
  expect(b.content.textContent).toContain('No changes yet.');
  expect(b.buttons('Preview changes')).toHaveLength(0);

  b.type(0, 'Drill day');
  b.type(1, 'On Saturday.\nBring a café cup.');
  expect(b.content.textContent).toContain('3 changes in 2 blocks.');
  await b.click('Undo');
  expect(b.content.all('textarea')[0].value).toBe('Drill night');
  expect(b.content.textContent).toContain('2 changes in 1 block.');
  await b.click('Undo all changes');
  expect(b.content.textContent).toContain('No changes yet.');
  b.type(1, 'On Saturday.\nBring a café cup.');

  await b.click('Preview changes');
  expect(b.content.all('del').map(item => item.textContent)).toEqual(['Friday', 'mug']);
  expect(b.content.all('ins').map(item => item.textContent)).toEqual(['Saturday', 'cup']);
  expect(b.content.all('pre').map(item => item.textContent)).toEqual(['On Friday.\r\nBring a café mug.', 'On Saturday.\r\nBring a café cup.']);
  expect(b.submits()).toHaveLength(0);

  let release;
  b.server.hold = new Promise(resolve => { release = resolve; });
  const [button] = b.buttons('Send for review');
  const sending = button.onclick();
  expect(button.disabled).toBe(true);
  await button.onclick();
  release();
  await sending;
  expect(b.submits()).toHaveLength(1);
  expect(Object.keys(b.submits()[0]).sort()).toEqual(['handle', 'operations', 'requestId']);
  expect(b.submits()[0].operations.map(({ blockId, ...rest }) => rest)).toEqual([
    { startByte: 3, endByte: 9, expectedText: 'Friday', replacementText: 'Saturday' },
    { startByte: 26, endByte: 29, expectedText: 'mug', replacementText: 'cup' }]);

  expect(b.title()).toBe('Waiting for the site owner');
  await b.tick();
  expect(b.title()).toBe('Waiting for the site owner');
  b.server.status = 'approved';
  await b.tick();
  expect(b.title()).toBe('Approved by the site owner');
  b.server.status = 'applying';
  await b.tick();
  expect(b.title()).toBe('Saving your changes');
  b.server.status = 'awaiting-publish-approval';
  await b.tick();
  expect(b.title()).toBe('Waiting for publish confirmation');
  b.server.status = 'publishing';
  await b.tick();
  expect(b.title()).toBe('Publishing to the public site');
  b.server.status = 'saved-not-published';
  await b.tick();
  expect(b.title()).toBe('Saved, public site not updated');
  expect(b.buttons('Edit this page again')).toHaveLength(0);
  expect(b.buttons('Check again')).toHaveLength(1);
  // A failed manual recheck never appends duplicate Check again buttons.
  b.server.fail = '/edit/status';
  await b.click('Check again');
  await b.click('Check again');
  expect(b.buttons('Check again')).toHaveLength(1);
  b.server.fail = null;
  b.server.status = 'published';
  await b.click('Check again');
  expect(b.title()).toBe('Published to the public site');
  expect(b.buttons('Edit this page again')).toHaveLength(1);
  expect(b.timers.at(-1).work).toBeNull();
  await b.click('Sign out');
  expect(b.notice.textContent).toBe('Signed out.');
  expect(b.sessions.size).toBe(0);
  expect(b.jar.has('__Host-cb-site-edit')).toBe(false);
  // The used pre-session is replaced without a page reload.
  await b.click('Sign in with a passkey');
  expect(b.content.all('textarea')).toHaveLength(2);
});

test('a lost reply repeats the identical request, and only new edits get a new request ID', async () => {
  const b = await browser();
  await b.click('Sign in with a passkey');
  b.type(0, 'Drill day');
  await b.click('Preview changes');
  b.server.fail = '/edit/submit';
  await b.click('Send for review');
  expect(b.notice.textContent).toContain('No reply arrived.');
  expect(b.content.all('textarea')[0].value).toBe('Drill day');
  b.advance(600_000);
  await b.click('Preview changes');
  b.server.fail = '/edit/submit';
  await b.click('Send for review');
  expect(b.submits()[1]).toEqual(b.submits()[0]);
  b.type(0, 'Drill evening');
  await b.click('Preview changes');
  await b.click('Send for review');
  expect(b.submits()[2].requestId).not.toBe(b.submits()[0].requestId);
  // Ten minutes later the old handle has expired, so it was renewed first.
  expect(b.submits()[2].handle).not.toBe(b.submits()[0].handle);
  b.server.status = 'rejected';
  await b.tick();
  expect(b.title()).toBe('Not accepted by the site owner');
});

test('an unverified page shows the exact message, and edits survive it', async () => {
  const b = await browser();
  b.server.changed = true;
  await b.click('Sign in with a passkey');
  expect(b.notice.textContent).toBe(pageChanged);
  b.server.changed = false;
  await b.click('Try again');
  b.type(0, 'Drill day');
  for (const change of [() => { b.server.changed = true; }, () => { b.server.changed = false; b.server.blocks = [['heading', 'New title']]; }]) {
    change();
    b.advance(600_000);
    await b.click('Preview changes');
    await b.click('Send for review');
    expect(b.notice.textContent).toBe(pageChanged);
    expect(b.content.all('textarea')[0].value).toBe('Drill day');
  }
  expect(b.submits()).toHaveLength(0);
  await b.click('Discard my edits and reopen');
  expect(b.content.all('textarea').map(item => item.value)).toEqual(['New title']);
});

test('an ended session keeps the draft through a new sign-in', async () => {
  const b = await browser({ signedIn: true });
  // A signed-in visit still waits for a click before opening anything.
  expect(b.calls).toHaveLength(0);
  await b.click('Open the editor');
  b.type(0, 'Drill day');
  await b.click('Preview changes');
  b.sessions.clear();
  await b.click('Send for review');
  expect(b.notice.textContent).toContain('Your edits are still in this tab.');
  await b.click('Sign in again');
  expect(b.content.all('textarea')[0].value).toBe('Drill day');
  await b.click('Preview changes');
  await b.click('Send for review');
  expect(b.title()).toBe('Waiting for the site owner');
  b.sessions.clear();
  await b.tick();
  expect(b.notice.textContent).toContain('Your changes were already sent.');
  expect(b.buttons('Check again')).toHaveLength(1);
});

test('refused and cancelled passkeys, added line breaks and accidental sign-out stay harmless', async () => {
  const b = await browser();
  b.server.passkey = 'NotAllowedError';
  await b.click('Sign in with a passkey');
  expect(b.notice.textContent).toBe('Sign-in was cancelled or timed out.');
  b.server.passkey = null;
  b.server.credential = 'stranger';
  await b.click('Sign in with a passkey');
  expect(b.notice.textContent).toContain('Sign-in did not work.');
  expect(b.calls).toHaveLength(0);
  b.server.credential = 'allowed';
  await b.click('Sign in with a passkey');
  b.type(0, 'Drill\nnight');
  expect(b.content.textContent).toContain('Line breaks cannot be added here.');
  expect(b.buttons('Preview changes')).toHaveLength(0);
  b.type(0, 'Drill day');
  let warned = false;
  b.listeners.beforeunload({ preventDefault() { warned = true; } });
  expect(warned).toBe(true);
  await b.click('Sign out');
  expect(b.sessions.size).toBe(1);
  expect(b.content.all('textarea')[0].value).toBe('Drill day');
  await b.click('Sign out');
  expect(b.sessions.size).toBe(0);
});

test('an HTTP 200 non-receipt JSON reply does not mark edits as sent or drop the retry request ID', async () => {
  const b = await browser();
  await b.click('Sign in with a passkey');
  b.type(0, 'Drill day');
  await b.click('Preview changes');
  b.server.intercept = {
    '/edit/submit': { ok: true, status: 200, json: async () => ({ error: { code: 'blocked' } }), text: async () => '{"error":{"code":"blocked"}}' },
  };
  await b.click('Send for review');
  expect(b.title()).toBe('Edit this page');
  expect(b.notice.textContent).toContain('Your edits are still in this tab.');
  expect(b.content.all('textarea')[0].value).toBe('Drill day');
  let warned = false;
  b.listeners.beforeunload({ preventDefault() { warned = true; } });
  expect(warned).toBe(true);
  await b.click('Preview changes');
  await b.click('Send for review');
  expect(b.submits()[1].requestId).toBe(b.submits()[0].requestId);
  expect(b.title()).toBe('Waiting for the site owner');
});
