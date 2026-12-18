// Run with Bun and the docs' Playwright install. Real sheet code and CSS,
// synthetic Obsidian host, no server, vault, device keys or network access.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';

const main = fileURLToPath(new URL('../../src/main.js', import.meta.url));
const bundle = await Bun.build({ entrypoints: [main], target: 'browser', format: 'esm', plugins: [{
  name: 'setup-fixture', setup(build) {
    build.onLoad({ filter: /\/src\/main\.js$/ }, async ({ path }) => path === main ? { loader: 'js', contents:
      `${await Bun.file(main).text()}\nexport { CyberbaserSettingTab, EnrollmentSheet, ServerProfileSheet, SetupSheet };
       export { recoveryKitDocument } from './core/recovery-kit.js';` } : undefined);
    build.onResolve({ filter: /^(obsidian|\.\/carrier\.js)$/ }, ({ path }) => ({ path, namespace: 'shim' }));
    build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ loader: 'js', contents: `
      export const Platform = {}, lazyCarrier = {}, debounce = null, setIcon = null;
      export class Modal { modalEl = document.body; contentEl = document.querySelector('main'); close() { this.onClose(); } }
      export class PluginSettingTab { containerEl = document.querySelector('main'); }
      export class Setting {
        constructor(parent) { this.row = parent.createDiv({ cls: 'setting-item' }); }
        setClass(cls) { this.row.classList.add(cls); return this; }
        setName(text) { this.row.createSpan({ text }); return this; }
        setDesc(text) { this.row.createSpan({ text }); return this; }
        setHeading() {} addText() {} addToggle() {}
        addButton(fn) {
          const el = this.row.createEl('button');
          fn({ setButtonText(text) { el.setText(text); return this; }, setWarning() { return this; },
            setCta() { el.classList.add('mod-cta'); return this; }, onClick(run) { el.onclick = run; } });
          return this;
        }
      }
      export { Modal as Plugin, Modal as MarkdownView, Modal as Notice, Modal as TFile,
        Modal as AbstractInputSuggest, Modal as FuzzySuggestModal };` }));
  },
}] });
if (!bundle.success) throw new Error(bundle.logs.join('\n'));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 720 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const origin = 'https://setup.invalid';
  await page.route('**/*', async route => {
    if (route.request().url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <style>:root{--size-4-1:4px;--size-4-2:8px;--size-4-3:12px;--size-4-4:16px;--font-monospace:monospace;--font-semibold:600}
      body{margin:24px;font:16px system-ui}main{max-width:480px}button{padding:6px 10px}code{white-space:pre}</style><main class="modal-content"></main>` });
    if (route.request().url() === origin + '/sheet.js') return route.fulfill({ contentType: 'text/javascript', body: await bundle.outputs[0].text() });
    return route.abort();
  });
  await page.goto(origin);
  await page.addStyleTag({ content: await Bun.file(new URL('../../styles.css', import.meta.url)).text() });
  await page.clock.install();
  await page.evaluate(async () => {
    const dom = HTMLElement.prototype;
    dom.createEl = function (tag, { text, cls, attr } = {}) {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      if (cls) el.className = cls;
      for (const [key, value] of Object.entries(attr ?? {})) el.setAttribute(key, value);
      this.append(el);
      return el;
    };
    dom.createDiv = function (options) { return this.createEl('div', options); };
    dom.createSpan = function (options) { return this.createEl('span', options); };
    dom.setText = function (text) { this.textContent = text; };
    dom.empty = dom.replaceChildren;
    dom.addClass = function (name) { this.classList.add(name); };
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { if (window.deny) throw Error(); window.copied = text; } } });
    window.open = (...args) => { window.opened = args; };
    window.ui = await import('/sheet.js');
    window.enrollment = { async install(...args) { window.installed = args; }, async status() { return window.approved; },
      async pollDevice() { return { state: 'pinned' }; }, async pair(event) { window.paired = event.isTrusted; } };
    window.plugin = { controller: { enrollment }, async openEnrollment() {}, settings: {}, authorNote() {} };
    new ui.ServerProfileSheet(plugin).onOpen();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('main, .cyberbaser-tile, .cyberbaser-words-grid, .cyberbaser-field')].every(el => el.scrollWidth <= el.clientWidth)));
  assert.equal(await button('Continue').count(), 0);
  await page.getByLabel('Setup code').fill('cyberbaser-setup:v1.' + 'x'.repeat(900));
  await page.getByLabel('Profile fingerprint').pressSequentially('abcdef1234567890');
  await fits();
  await button('Verify server').click();
  assert.deepEqual(await page.evaluate(() => window.installed), ['cyberbaser-setup:v1.' + 'x'.repeat(900), 'abcd ef12 3456 7890']);
  await page.evaluate(() => new ui.ServerProfileSheet(plugin).onOpen());
  await page.getByLabel('Setup code').fill('discarded');
  await page.getByLabel('Or choose profile file').setInputFiles({ name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  assert.equal(await page.getByLabel('Setup code').inputValue(), '');
  await page.getByLabel('Profile fingerprint').fill('aaaaaaaaaaaaaaaa');
  await button('Verify server').click();
  await page.waitForFunction(() => window.installed[0] === '{}');
  await page.evaluate(async () => {
    window.sheet = new ui.SetupSheet(plugin, null, { storage: null, print(html) { window.printed = html; } });
    sheet.kit = await ui.recoveryKitDocument({ siteName: 'Synthetic', recoveryKit: 'k'.repeat(64) });
    sheet.finishKit = async verify => { window.confirmed = await verify(); };
    sheet.kitStep();
  });
  const download = page.waitForEvent('download');
  await button('Download file').click();
  const file = await download;
  assert.equal(await Bun.file(await file.path()).text(), await page.evaluate(() => sheet.kit.html));
  await button('Back').click();
  await button('Print').click();
  assert(await page.evaluate(() => window.printed === sheet.kit.html));
  await button('Back').click();
  assert(await button('Copy for password manager').evaluate(el => el.classList.contains('mod-cta')));
  await page.evaluate(() => { window.deny = true; });
  await button('Copy for password manager').click();
  await page.getByText(/Clipboard unavailable/).waitFor();
  assert.equal(await page.getByLabel('Check word 1').count(), 0);
  await page.evaluate(() => { window.deny = false; });
  await button('Copy for password manager').click();
  assert(await page.evaluate(() => copied.includes(sheet.kit.words.join(' '))));
  await fits();
  const first = page.getByLabel('Check word 1');
  await first.pressSequentially('wrong ');
  await page.keyboard.type('wrong,');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Check word 3');
  await button('Confirm').click();
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  for (const separator of [', ', ' ']) {
    await first.evaluate((el, sep) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', sheet.kit.words.join(sep));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
    }, separator);
    assert.deepEqual(await page.evaluate(() => sheet.fields.map(el => el.value)), await page.evaluate(() => sheet.kit.words));
  }
  await button('Confirm').click();
  assert(await page.evaluate(() => window.confirmed && window.copied === ''));
  for (const device of [false, true]) {
    await page.evaluate(flow => {
      window.approved = window.paired = false;
      const origin = 'https://admin.example.test';
      const review = { display: 'abcd ef12 3456 7890', fingerprint: 'a'.repeat(64), expiresAt: Date.now() + 60000,
        deviceLabel: 'computer', ...(flow ? { flow: 'fixture', intervalSeconds: 2, verificationUri: origin, userCode: 'ABC-123' } : { url: origin + '/#ref=fixture' }) };
      window.sheet = new ui.EnrollmentSheet(plugin, { origin, serverName: 'Server', pending: true, canSubmit: true, review });
      sheet.onOpen();
    }, device);
    assert.equal(await page.locator('.cyberbaser-tile:visible').count(), 1);
    await button('Copy Match code').click();
    assert.equal(await page.evaluate(() => copied), 'abcd ef12 3456 7890');
    await page.getByText('Show technical details').click();
    await button('Copy Genesis fingerprint').click();
    assert.equal(await page.evaluate(() => copied), Array(16).fill('aaaa').join(' '));
    for (const width of [720, 360]) { await page.setViewportSize({ width, height: 720 }); await fits(); }
    await button('Continue in browser').click();
    assert.deepEqual(await page.evaluate(() => opened.slice(1)), ['_blank', 'noopener,noreferrer']);
    await page.clock.fastForward(2100);
    assert.equal(await page.getByRole('status').textContent(), 'Waiting for approval…');
    await page.evaluate(() => { window.approved = true; });
    await page.clock.fastForward(10000);
    await page.getByText('Approved!').waitFor();
    assert(await page.evaluate(() => !window.paired && document.activeElement.matches('button.mod-cta') && document.activeElement.textContent === 'Pair and verify'));
    await button('Pair and verify').click();
    assert(await page.evaluate(() => window.paired));
  }
  await page.evaluate(() => {
    window.polls = 0;
    enrollment.pollDevice = async () => { window.polls++; return { state: 'failed' }; };
    sheet.compare({ flow: 'fixture', intervalSeconds: 2, expiresAt: Date.now() + 180000, retryAt: Date.now() + 300000 });
  });
  await page.clock.fastForward(2100);
  assert(await button('Retry request').isDisabled());
  await page.clock.fastForward(300000);
  assert(await button('Retry request').isEnabled());
  assert.equal(await page.evaluate(() => window.polls), 1);
  await page.evaluate(() => {
    enrollment.status = async () => new Promise(resolve => { window.release = resolve; });
    sheet.compare({ display: '1234', expiresAt: Date.now() + 60000 });
  });
  await page.clock.fastForward(2100);
  await page.evaluate(() => { sheet.close(); window.release(true); });
  assert.equal(await page.locator('main').textContent(), '');
  await page.evaluate(() => { window.tab = new ui.CyberbaserSettingTab(plugin); tab.draw({}); });
  assert.equal(await button('Add server').count(), 1);
  assert.equal(await button('Set up approvals').count(), 0);
  await page.getByText('Advanced').click();
  assert.equal(await button('Set up approvals').count(), 1);
  await page.evaluate(() => tab.draw({ ringIdentity: { pendingEnrollment: true } }));
  assert.equal(await button('Continue').count(), 1);
  await page.evaluate(() => tab.draw({ paired: { grants: ['publish'] }, admin: true, connection: { serverName: 'Site' }, ringIdentity: { joined: true } }));
  assert.equal(await button('Manage server').count(), 1);
  assert.equal(await button('Your devices').count(), 1);
  assert.equal(await button('Unpair').count(), 0);
  console.log('Setup sheets passed: import, all browser kit paths, word confirmation, 360px and desktop codes, signed status before pairing, settings states.');
} finally { await browser.close(); }
