// Headless Chromium tests for ManageServerModal redeploy UX:
//   Fault 1: waiting message ("Building ... This can take a few minutes."),
//            all buttons disabled while waiting so a second tap cannot start a
//            second publish, and helpful disconnect message on unreachable.
//   Fault 2: after Check only succeeds, a fresh challenge is fetched so one
//            click on Publish works, the check result stays visible, Expected
//            digest is auto-filled with the checked digest, and if the version
//            changed in between, the new version is shown without publishing.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';

const main = fileURLToPath(new URL('../../src/main.js', import.meta.url));
const bundle = await Bun.build({
  entrypoints: [main],
  target: 'browser',
  format: 'esm',
  plugins: [{
    name: 'redeploy-ui-fixture',
    setup(build) {
      build.onLoad({ filter: /\/src\/main\.js$/ }, async ({ path }) => (path === main ? {
        loader: 'js',
        contents: `${await Bun.file(main).text()}
export { ManageServerModal } from './manage-server.js';
export { NodeError } from './core/client.js';`,
      } : undefined));
      build.onResolve({ filter: /^(obsidian|\.\/carrier\.js)$/ }, ({ path }) => ({ path, namespace: 'shim' }));
      build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        loader: 'js',
        contents: `
export const Platform = {}, lazyCarrier = {}, debounce = null, setIcon = null;
export class Modal {
  modalEl = document.body;
  contentEl = document.querySelector('main');
  setTitle(title) { document.querySelector('h1.modal-title').textContent = title; }
  open() { this.onOpen(); }
  close() { this.onClose(); }
}
export class PluginSettingTab { containerEl = document.querySelector('main'); }
export class Setting {}
export { Modal as Plugin, Modal as MarkdownView, Modal as Notice, Modal as TFile,
  Modal as AbstractInputSuggest, Modal as FuzzySuggestModal };`,
      }));
    },
  }],
});
if (!bundle.success) throw new Error(bundle.logs.join('\n'));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 720, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const origin = 'https://redeploy-ui.invalid';
  await page.route('**/*', async (route) => {
    if (route.request().url() === `${origin}/`) {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><h1 class="modal-title"></h1><main class="modal-content"></main>',
      });
    }
    if (route.request().url() === `${origin}/sheet.js`) {
      return route.fulfill({ contentType: 'text/javascript', body: await bundle.outputs[0].text() });
    }
    return route.abort();
  });
  await page.goto(origin);

  await page.evaluate(async () => {
    const dom = HTMLElement.prototype;
    dom.createEl = function (tag, { text, cls, attr } = {}) {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      if (cls) el.className = cls;
      for (const [k, v] of Object.entries(attr ?? {})) el.setAttribute(k, v);
      this.append(el);
      return el;
    };
    dom.createDiv = function (o) { return this.createEl('div', o); };
    dom.createSpan = function (o) { return this.createEl('span', o); };
    dom.setText = function (text) { this.textContent = text; };
    dom.empty = dom.replaceChildren;
    dom.addClass = function (...names) { this.classList.add(...names); };
    dom.appendText = function (text) { this.append(document.createTextNode(text)); };
    window.ui = await import('/sheet.js');

    window.state = {
      commit: '1'.repeat(40),
      subject: 'Initial version',
      digest: `sha256:${'a'.repeat(64)}`,
      nonceSeq: 0,
      liveNonces: new Set(),
      confirmCalls: [],
      pendingResolve: null,
      pendingReject: null,
      holdNextConfirm: false,
      moveHeadAfterNextCheck: false,
    };
    const server = {
      async sites() {
        return [{
          slug: 'cyberchief',
          label: 'Cyberchief',
          first: false,
          state: 'waiting-for-owner',
          mode: 'normal',
          repository: 'cybersader/cyberchief',
          ownerFingerprint: null,
          publicWebsite: {
            provider: 'cloudflare-workers-assets',
            label: 'Cloudflare Workers',
            connection: 'connected',
            target: { accountId: 'a'.repeat(32), script: 'cyberchief' },
            publicBaseUrl: 'https://cyberchief.example/',
            liveCommit: null,
            restored: false,
            hasPrevious: false,
            queueFault: false,
            warnings: [],
            lastProblem: null,
          },
        }];
      },
      async browserOrigin() { return null; },
      async prepareRedeploy(slug) {
        const nonce = `nonce-${++window.state.nonceSeq}`;
        window.state.liveNonces.add(nonce);
        return {
          challenge: { site: slug, nonce, commit: window.state.commit, generation: 0, expiresAt: Date.now() + 300_000 },
          display: {
            site: slug,
            worker: 'cyberchief',
            address: 'https://cyberchief.example/',
            commit: window.state.commit.slice(0, 12),
            subject: window.state.subject,
            expiresAt: Date.now() + 300_000,
          },
        };
      },
      async confirmRedeploy(prepared, options) {
        window.state.confirmCalls.push({ nonce: prepared.challenge.nonce, commit: prepared.challenge.commit, options });
        if (!window.state.liveNonces.delete(prepared.challenge.nonce)) {
          throw Object.assign(new Error('refused'), { reason: 'deploy-refused' });
        }
        if (window.state.holdNextConfirm) {
          window.state.holdNextConfirm = false;
          return new Promise((resolve, reject) => {
            window.state.pendingResolve = resolve;
            window.state.pendingReject = reject;
          });
        }
        if (options?.dryRun) {
          if (window.state.moveHeadAfterNextCheck) {
            window.state.moveHeadAfterNextCheck = false;
            window.state.commit = '2'.repeat(40);
            window.state.subject = 'Newer commit arrived';
          }
          return { site: 'cyberchief', state: 'checked', commit: prepared.challenge.commit, fileCount: 2, artifactDigest: window.state.digest };
        }
        return { site: 'cyberchief', state: 'public-live', commit: prepared.challenge.commit, artifactDigest: window.state.digest };
      },
    };
    window.plugin = { app: {}, controller: { server } };
    window.openRedeploy = () => {
      window.modal = new ui.ManageServerModal(window.plugin);
      window.modal.open();
    };
  });

  const button = (name) => page.getByRole('button', { name, exact: true });

  // --- Test Fault 1: waiting state, all buttons disabled, helpful disconnect message ---
  await page.evaluate(() => {
    window.state.holdNextConfirm = true;
    window.openRedeploy();
  });
  await button('Public website').click();
  await button('Publish current version…').click();
  await page.getByText('Initial version').waitFor();

  await button('Publish').click();
  // Waiting message in plain complete sentences.
  await page.getByText(/Building.*few minutes/i).waitFor();
  assert.equal(await button('Publish').isDisabled(), true, 'Publish must be disabled while waiting');
  assert.equal(await button('Check only').isDisabled(), true, 'Check only must be disabled while waiting');
  assert.equal(await button('Back').isDisabled(), true, 'Back must be disabled while waiting');
  assert.equal(await page.evaluate(() => window.state.confirmCalls.length), 1);

  // Drop connection while waiting -> must NOT say "Can't reach your node."
  await page.evaluate(() => { window.state.pendingReject(new window.ui.NodeError('unreachable')); });
  const dropMsg = await page.getByRole('status').textContent();
  assert(!dropMsg.includes("Can't reach your node"), `unexpected generic unreachable message: ${dropMsg}`);
  assert(dropMsg.includes('may still finish') && dropMsg.includes('Public website'), `expected guidance on disconnect, got: ${dropMsg}`);

  // --- Test Fault 2a: Check only -> fresh challenge + keep check result + auto-fill digest + 1-click Publish ---
  await page.evaluate(() => {
    window.state.confirmCalls = [];
    window.openRedeploy();
  });
  await button('Public website').click();
  await button('Publish current version…').click();
  await button('Check only').click();
  await page.getByText(/Checked: 2 files, digest sha256:/).waitFor();
  const digest = await page.evaluate(() => window.state.digest);
  assert.equal(await page.getByLabel('Expected digest (optional)').inputValue(), digest, 'Expected digest must be filled with checked digest');

  // ONE single click on Publish works immediately with the checked digest and a fresh challenge.
  await button('Publish').click();
  await page.getByText('This version is live on the public website.').waitFor();
  const calls = await page.evaluate(() => window.state.confirmCalls);
  assert.equal(calls.length, 2, 'Expected 1 Check only + 1 Publish call (no retry)');
  assert.notEqual(calls[0].nonce, calls[1].nonce, 'Publish must use a fresh challenge nonce');
  assert.equal(calls[1].options.expectArtifactDigest, digest);

  // --- Test Fault 2b: Check only when version changed in between -> shows new version, does not publish ---
  await page.evaluate(() => {
    window.state.confirmCalls = [];
    window.state.moveHeadAfterNextCheck = true;
    window.openRedeploy();
  });
  await button('Public website').click();
  await button('Publish current version…').click();
  await button('Check only').click();
  await page.getByText('Newer commit arrived').waitFor();
  assert.equal(await page.evaluate(() => window.state.confirmCalls.length), 1, 'Must not publish by itself when version changed');
  assert.equal(await page.getByLabel('Expected digest (optional)').inputValue(), '', 'Stale digest from earlier version must not remain filled');

  console.log('Redeploy UI Chromium tests passed.');
} finally {
  await browser.close();
}
