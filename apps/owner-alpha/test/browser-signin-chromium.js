// Optional hermetic UI test. Only the Obsidian DOM conveniences and the
// transport are substituted. Chromium supplies both the click brand and a
// virtual UV authenticator. No real desktop, provider, proxy or vault.
import { expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../docs/node_modules/playwright/index.mjs';
import { device, origin } from './enrollment-fixture.js';

async function pluginTab(browser, f) {
  const bundle = await Bun.build({ target: 'browser', format: 'esm', entrypoints: [
    'test/browser-signin-fixture.js', 'src/manage-server.js', 'src/setup-sheet.js',
  ].map(name => fileURLToPath(new URL('../../obsidian-cyberbaser/' + name, import.meta.url))),
  plugins: [{ name: 'obsidian-dom', setup(build) {
    build.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'shim' }));
    build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ loader: 'js', contents:
      'export class Modal { contentEl = document.body; } export const Platform = {};' }));
  } }] });
  if (!bundle.success) throw new Error(bundle.logs.join('\n'));
  const plugin = await browser.newPage({ serviceWorkers: 'block' });
  plugin.setDefaultTimeout(5000);
  await plugin.route('**/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
    const output = bundle.outputs.find(file => file.path.endsWith(path));
    return output ? route.fulfill({ contentType: 'text/javascript', body: await output.text() }) : route.abort();
  });
  await plugin.exposeFunction('read', (command, input) => {
    if (command === 'readOwnerRing') return f.ring.ringView(input);
    if (command === 'readOwnerRingPage') return f.ring.ringPage(input);
    if (command === 'readServerAdmin') return { sites: [{ slug: 'site-1', label: 'Test', first: true }] };
    throw Error('unexpected command');
  });
  await plugin.goto('https://workspace.invalid/');
  await plugin.evaluate(async data => {
    const { browserAdmin } = await import('/browser-signin-fixture.js');
    const { ManageServerModal } = await import('/manage-server.js');
    const { controller } = await browserAdmin(data, window.read);
    const dom = HTMLElement.prototype;
    dom.createEl = function (tag, { text, cls, attr, href } = {}) {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      if (cls) el.className = cls;
      if (href) el.href = href;
      for (const [key, value] of Object.entries(attr ?? {})) el.setAttribute(key, value);
      this.append(el);
      return el;
    };
    dom.createDiv = function (options) { return this.createEl('div', options); };
    dom.createSpan = function (options) { return this.createEl('span', options); };
    dom.appendText = dom.append;
    dom.empty = dom.replaceChildren;
    dom.setText = function (text) { this.textContent = text; };
    await new ManageServerModal({ controller }).showSites();
  }, { at: f.clock.at, anchor: (await f.ring.status()).head, device: { ...device.record, keyId: device.keyId },
    profile: { ...f.policy, kind: 'passkey' }, pkcs8: [...device.privateKey.export({ format: 'der', type: 'pkcs8' })] });
  return plugin;
}

export async function exerciseBrowser(f, app) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal',
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      const result = req.method() === 'GET' ? await app.request(url.pathname.slice(1))
        : await app.post(url.pathname.slice(1), req.postDataJSON(), { 'x-csrf-token': req.headers()['x-csrf-token'] });
      return route.fulfill({ status: result.status, contentType: result.headers.get('content-type'), body: result.text,
        headers: { 'content-security-policy': result.headers.get('content-security-policy') } });
    });
    const plugin = await pluginTab(browser, f);
    const click = (tab, name) => tab.getByRole('button', { name, exact: true }).click();
    const request = page.getByLabel('Browser request');
    for (const mode of ['create', 'revoke', 'create', 'lost']) {
      const revoke = mode !== 'create';
      const lost = mode === 'lost';
      await page.goto(origin + '/browser');
      if (lost) {
        await cdp.send('WebAuthn.disable');
        await click(page, 'Revoke lost passkey');
        await page.getByRole('button', { name: 'Revoke', exact: true }).first().click();
      } else await click(page, revoke ? 'Revoke browser sign-in' : 'Create a passkey');
      await page.getByText('Manual copy-paste fallback').click();
      await request.waitFor();
      await click(plugin, 'Browser sign-in');
      const review = async () => {
        await plugin.getByLabel('Browser request').fill(await request.inputValue());
        await click(plugin, 'Review request');
        await plugin.locator('dl').waitFor();
        expect(await plugin.locator('strong').textContent()).toBe(await page.locator('strong').textContent());
      };
      await review();
      if (lost) await plugin.getByText(/Revokes this lost or stolen browser passkey permanently without needing the device/).waitFor();
      const action = lost ? 'Revoke lost passkey' : revoke ? 'Revoke browser sign-in' : 'Allow browser sign-in';
      if (!revoke) {
        await plugin.getByRole('button', { name: action }).evaluate(button => button.click());
        await plugin.getByRole('status').waitFor();
        expect(await plugin.getByLabel('Signed response').count()).toBe(0);
        await click(plugin, 'Back');
        await review();
      }
      await click(plugin, action);
      await page.getByLabel('Signed response').fill(await plugin.getByLabel('Signed response').inputValue());
      await click(plugin, 'Done');
      await click(page, revoke ? 'Finish revocation' : 'Finish setup');
      await page.getByText(revoke ? /Browser sign-in revoked/ : /Passkey allowed for read-only status/).waitFor();
      if (!revoke) {
        await page.getByText('Back to sign-in').click();
        await click(page, 'Sign in with a passkey');
        await page.getByText(/Read-only access/).waitFor();
      }
    }
    expect((await app.request('console')).status).toBe(403);
    await exerciseFailedEnrollment(plugin);
  } finally { await browser.close(); }
}

// Exercise the real retry sheet with a simulated terminal publisher response.
async function exerciseFailedEnrollment(plugin) {
  await plugin.clock.install();
  await plugin.evaluate(async () => {
    const { EnrollmentSheet } = await import('/setup-sheet.js');
    const review = { flow: 'fixture', intervalSeconds: 2, expiresAt: Date.now() + 180000, retryAt: Date.now() + 300000 };
    window.polls = 0;
    const enrollment = { async pollDevice() { window.polls++; return { state: 'failed' }; } };
    const sheet = new EnrollmentSheet({ controller: { enrollment } }, { pending: true, canSubmit: true, review });
    sheet.modalEl = { addClass() {} };
    sheet.onOpen();
  });
  await plugin.clock.fastForward(2100);
  await plugin.getByText(/Sign-in failed.*sign in fresh at your identity provider/).waitFor();
  const retry = plugin.getByRole('button', { name: 'Retry request' });
  expect(await retry.isDisabled()).toBe(true);
  await plugin.clock.fastForward(300000);
  expect(await retry.isEnabled()).toBe(true);
  expect(await plugin.evaluate(() => window.polls)).toBe(1);
}
