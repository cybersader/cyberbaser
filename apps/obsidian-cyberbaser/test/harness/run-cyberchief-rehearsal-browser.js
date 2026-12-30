// Headless Chromium rehearsal of every Obsidian plugin screen from
// "Add server" through Site 1 admin pairing, Cloudflare connection,
// "Check only" and "Publish" for Cyberchief (while still waiting-for-owner).
//
// Uses the plugin's real CyberbaserSettingTab, ServerProfileSheet,
// EnrollmentSheet, ManageServerModal, serverProfile and recovery-kit code
// with a synthetic Obsidian host and in-memory server/enrollment stubs.
// No network, no real server, no real credentials.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';

const main = fileURLToPath(new URL('../../src/main.js', import.meta.url));
const bundle = await Bun.build({
  entrypoints: [main],
  target: 'browser',
  format: 'esm',
  plugins: [{
    name: 'rehearsal-fixture',
    setup(build) {
      build.onLoad({ filter: /\/src\/main\.js$/ }, async ({ path }) => (path === main ? {
        loader: 'js',
        contents: `${await Bun.file(main).text()}
export { CyberbaserSettingTab, EnrollmentSheet, ServerProfileSheet, SetupSheet };
export { ManageServerModal } from './manage-server.js';
export { serverProfile } from './core/admin-enrollment.js';
export { recoveryKitDocument } from './core/recovery-kit.js';
export { enrollmentFrame, enrollmentHash } from '../../../packages/signed-intent/src/admin-enrollment.js';`,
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
export class Setting {
  constructor(parent) { this.row = parent.createDiv({ cls: 'setting-item' }); }
  setClass(cls) { this.row.classList.add(cls); return this; }
  setName(text) { this.row.createSpan({ text }); return this; }
  setDesc(text) { this.row.createSpan({ text }); return this; }
  setHeading() { return this; }
  addText() { return this; }
  addToggle() { return this; }
  addButton(fn) {
    const el = this.row.createEl('button');
    fn({
      setButtonText(text) { el.setText(text); return this; },
      setWarning() { return this; },
      setCta() { el.classList.add('mod-cta'); return this; },
      onClick(run) { el.onclick = run; },
    });
    return this;
  }
}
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
  const origin = 'https://rehearsal.invalid';
  await page.route('**/*', async (route) => {
    if (route.request().url() === `${origin}/`) {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html>
<style>:root{--size-4-1:4px;--size-4-2:8px;--size-4-3:12px;--size-4-4:16px;--font-monospace:monospace;--font-semibold:600}
body{margin:24px;font:16px system-ui}main{max-width:540px}button{padding:6px 10px}code{white-space:pre}</style>
<h1 class="modal-title"></h1><main class="modal-content"></main>`,
      });
    }
    if (route.request().url() === `${origin}/sheet.js`) {
      return route.fulfill({ contentType: 'text/javascript', body: await bundle.outputs[0].text() });
    }
    return route.abort();
  });
  await page.goto(origin);
  await page.addStyleTag({ content: await Bun.file(new URL('../../styles.css', import.meta.url)).text() });
  await page.clock.install();

  // Build synthetic profile JSON matching confirm-admin.py --profile-out output.
  const setupInfo = await page.evaluate(async () => {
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
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText(text) { window.copied = text; },
        async readText() { return window.copied ?? ''; },
      },
    });
    window.ui = await import('/sheet.js');

    const profile = {
      expiresAt: Date.now() + 900_000,
      installationId: 'A'.repeat(43),
      kind: 'passkey',
      nodeId: 'a'.repeat(64),
      origin: 'https://auth.example.test',
      policyDigest: 'c'.repeat(64),
      publisher: 'b'.repeat(64),
      ref: 'A'.repeat(22),
      relay: 'https://relay.example.test/',
      serverName: 'Home server',
      ticket: 'endpoint1234abcd',
    };
    const json = JSON.stringify(profile);
    const hash = await ui.enrollmentHash(ui.enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', profile));
    const fp = hash.slice(0, 16).match(/.{4}/gu).join(' ');

    // Stateful fake backend wired behind the real sheets.
    window.state = {
      profile: null,
      approved: false,
      paired: false,
      cfConnected: false,
      liveCommit: null,
      nonceSeq: 0,
      liveNonces: new Set(),
      artifactDigest: `sha256:${'d'.repeat(64)}`,
      headCommit: 'e'.repeat(40),
    };
    const enrollment = {
      async install(text, fingerprint) {
        window.state.profile = await ui.serverProfile(text, fingerprint);
        return window.state.profile.ref;
      },
      async inspect() {
        return {
          ref: window.state.profile.ref,
          serverName: window.state.profile.serverName,
          origin: window.state.profile.origin,
          pending: false,
          member: false,
          canSubmit: true,
          review: null,
        };
      },
      async prepare(_opts, tap) {
        if (!tap?.isTrusted) throw new Error('tap-required');
        return { recoveryKit: 'K'.repeat(64) };
      },
      async saveKit(_ticket, verifySaved) {
        if (!await verifySaved()) return null;
        return {
          B: '1'.repeat(64),
          display: '1111 1111 1111 1111',
          ref: 'A'.repeat(22),
          expiresAt: Date.now() + 900_000,
          fingerprint: '2'.repeat(64),
          deviceLabel: 'computer',
          serverName: 'Home server',
          url: 'https://auth.example.test/#ref=' + 'A'.repeat(22) + '&b=' + '1'.repeat(64),
        };
      },
      async status() { return window.state.approved; },
      async pair(tap) {
        if (!tap?.isTrusted) throw new Error('tap-required');
        window.state.paired = true;
      },
    };
    const server = {
      async sites() {
        return [
          { slug: 'site-1', label: 'First site', first: true, state: 'ready', mode: 'normal', repository: null, ownerFingerprint: null },
          {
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
              connection: window.state.cfConnected ? 'connected' : 'not-connected',
              target: window.state.cfConnected ? { accountId: 'a'.repeat(32), script: 'cyberchief' } : null,
              publicBaseUrl: window.state.cfConnected ? 'https://cyberchief.example/' : null,
              liveCommit: window.state.liveCommit,
              restored: false,
              hasPrevious: false,
              queueFault: false,
              warnings: [],
              lastProblem: null,
            },
          },
        ];
      },
      async browserOrigin() { return 'https://auth.example.test'; },
      async connectPublicWebsite(slug, opts, tap) {
        if (!tap?.isTrusted) throw new Error('tap-required');
        if (slug !== 'cyberchief' || !opts.token) throw Object.assign(new Error('invalid'), { reason: 'public-deploy-token-invalid' });
        window.state.cfConnected = true;
        return { site: slug };
      },
      async prepareRedeploy(slug) {
        const nonce = `nonce-${++window.state.nonceSeq}`;
        window.state.liveNonces.add(nonce);
        return {
          challenge: { site: slug, nonce, commit: window.state.headCommit, generation: 0, expiresAt: Date.now() + 300_000 },
          display: {
            site: slug,
            worker: 'cyberchief',
            address: 'https://cyberchief.example/',
            commit: window.state.headCommit.slice(0, 12),
            subject: 'Initial Cyberchief starter posts',
            expiresAt: Date.now() + 300_000,
          },
        };
      },
      async confirmRedeploy(prepared, options, tap) {
        if (!tap?.isTrusted) throw new Error('tap-required');
        if (!window.state.liveNonces.delete(prepared.challenge.nonce)) {
          throw Object.assign(new Error('refused'), { reason: 'deploy-refused' });
        }
        if (options?.dryRun) {
          return { site: 'cyberchief', state: 'checked', commit: window.state.headCommit, fileCount: 2, artifactDigest: window.state.artifactDigest };
        }
        window.state.liveCommit = window.state.headCommit;
        return { site: 'cyberchief', state: 'public-live', commit: window.state.headCommit, artifactDigest: window.state.artifactDigest };
      },
    };
    window.plugin = {
      app: {},
      settings: {},
      authorNote() { return null; },
      defaultUnlockMethod: async () => 'device',
      controller: { enrollment, server, ring: {} },
      async openEnrollment(ref) {
        const info = await enrollment.inspect(ref);
        window.enrollmentSheet = new ui.EnrollmentSheet(window.plugin, info);
        // Browser workspace has no desktop file dialog (storage: null).
        window.enrollmentSheet.storage = null;
        window.enrollmentSheet.open();
      },
      openManageServer() {
        window.manageModal = new ui.ManageServerModal(window.plugin);
        window.manageModal.open();
      },
    };
    return { json, fp };
  });

  const button = (name) => page.getByRole('button', { name, exact: true });
  const title = () => page.locator('h1.modal-title').textContent();

  // Step 1: Cyberbaser Settings (unpaired) -> "Add server"
  await page.evaluate(() => { window.tab = new ui.CyberbaserSettingTab(plugin); tab.draw({}); });
  await button('Add server').click();
  assert.equal(await title(), 'Add server');

  // Step 2: ServerProfileSheet -> choose profile .json (from confirm-admin.py) + Profile fingerprint -> "Verify server"
  await page.getByLabel('Or choose profile file (.json)').setInputFiles({
    name: 'profile.json',
    mimeType: 'application/json',
    buffer: Buffer.from(setupInfo.json, 'utf8'),
  });
  await page.getByLabel('Profile fingerprint').fill(setupInfo.fp);
  await button('Verify server').click();

  // Step 3: EnrollmentSheet plainStep -> "Add this computer"
  await page.getByText('Add this computer to Home server, Site 1').waitFor();
  await button('Add this computer').click();

  // Step 4: Recovery kit -> "Copy for password manager"
  await page.getByText('Save your recovery kit').waitFor();
  await button('Copy for password manager').click();

  // Step 5: Confirm 4 check words -> "Confirm"
  await page.getByText('Confirm you saved your recovery kit').waitFor();
  const words = await page.evaluate(() => window.enrollmentSheet.kit.words);
  for (let i = 0; i < 4; i++) {
    await page.getByLabel(`Check word ${i + 1}`).fill(words[i]);
  }
  await button('Confirm').click();

  // Step 6: Step 2 of 3 (Match code shown, waiting for host confirmation)
  await page.getByText('Step 2 of 3').waitFor();
  await page.getByText('1111 1111 1111 1111').waitFor();
  await page.getByText('Waiting for approval…').waitFor();
  await page.evaluate(() => { window.state.approved = true; });
  await page.clock.fastForward(2100);
  await page.getByText('Step 3 of 3').waitFor();
  await page.getByText('Approved!').waitFor();

  // Step 7: "Pair and verify" -> "Administrator device verified" -> "Manage server"
  await button('Pair and verify').click();
  await page.getByText('Administrator device verified').waitFor();
  await button('Manage server').click();

  // Step 8: ManageServerModal shows Cyberchief ("Waiting for the owner") -> click "Public website"
  await page.getByText('Waiting for the owner').waitFor();
  await button('Public website').click();
  assert.equal(await title(), 'Public website of Cyberchief');

  // Step 9: Enter Cloudflare credentials -> click "Connect" -> returns to Manage server list
  await page.getByLabel('Cloudflare account ID').fill('a'.repeat(32));
  await page.getByLabel('Worker name').fill('cyberchief');
  await page.getByLabel('Public address').fill('https://cyberchief.example/');
  await page.getByLabel('API token').fill('T'.repeat(40));
  await button('Connect').click();
  await page.getByText('Public website connected.').waitFor();

  // Step 10: Click "Public website" again -> click "Publish current version…"
  await button('Public website').click();
  await button('Publish current version…').click();
  assert.equal(await title(), 'Publish cyberchief');
  await page.getByText('Initial Cyberchief starter posts').waitFor();

  // Step 11: Click "Check only" -> shows digest, stays on screen
  await button('Check only').click();
  await page.getByText(/Checked: 2 files, digest sha256:/).waitFor();

  // Step 12 (Fault rehearsal): paste digest and click "Publish" immediately on the SAME screen.
  // Because Check only consumed the one-use challenge, the first Publish click hits deploy-refused
  // and ManageServerModal refreshes the challenge with "The version changed or the confirmation expired."
  const digest = await page.evaluate(() => window.state.artifactDigest);
  await page.getByLabel('Expected digest (optional)').fill(digest);
  await button('Publish').click();
  await page.getByText('The version changed or the confirmation expired. Here is the current one.').waitFor();
  // Notice expected digest is preserved across the refresh!
  assert.equal(await page.getByLabel('Expected digest (optional)').inputValue(), digest);

  // Step 13: Click "Publish" again on the refreshed challenge -> live!
  await button('Publish').click();
  await page.getByText('This version is live on the public website.').waitFor();

  console.log('Cyberchief Chromium rehearsal passed: all screens from Add server to live verified, including Check-only -> Publish double-click fault.');
} finally {
  await browser.close();
}
