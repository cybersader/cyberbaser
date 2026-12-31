// Part C headless Chromium end-to-end rehearsal of BOTH people's sessions:
//   1. Server owner: real confirm-admin.py PTY helper -> ServerProfileSheet
//      (.json upload + fingerprint) -> EnrollmentSheet (Match code -> Pair and verify)
//      -> ManageServerModal (Public website -> Connect -> Check only -> Publish) -> live.
//   2. Owner's dad (non-technical author):
//      - Unpaired check (proves prerequisite: owner must Invite owner first).
//      - Claim Cyberchief via browser workspace link (SetupSheet -> recovery kit -> ready).
//      - Edit an existing post -> Send to Cyberbaser -> Publish to your site -> Approve and publish -> live on fake site.
//      - Add a new post with a GPS-tagged photo -> NewPostModal -> Send to Cyberbaser
//        (verifies photo location removed, refused-image real message, no Send-for-review trap)
//        -> Publish new page -> ApprovalModal (page card + photo preview) -> Approve and publish -> live on fake site.
//
// Synthetic data only; zero external network calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';
import { removeTree } from '../../../owner-alpha/src/safe-remove.js';
import { startHostApproval } from '../../../owner-alpha/src/publisher/enrollment-host.js';
import { createOwnerRing } from '../../../owner-alpha/src/publisher/owner-ring.js';
import { anchor, device, entry, host, kit, origin as enrollOrigin, pair, passkey } from '../../../owner-alpha/test/enrollment-fixture.js';
import { signEnrollmentProofs } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { DEFAULT_RING_POLICY, ringEntryHash } from '../../../../packages/signed-intent/src/ring.js';
import { b64url, sha256Hex } from '../../../../packages/signed-intent/src/index.js';
import { prepareImages } from '../../src/core/new-page.js';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const HELPER = path.join(REPO, 'deploy/owner-alpha/one-app/truenas/confirm-admin.py');
const mainPath = fileURLToPath(new URL('../../src/main.js', import.meta.url));

// Minimal valid JPEG carrying an EXIF APP1 segment with GPS IFD tag (0x8825) so
// real prepareImages() detects and strips location metadata on the device.
function makeGpsJpeg() {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP1 Exif header + minimal little-endian TIFF with 1 IFD entry: tag 0x8825 (GPSInfoIFDPointer)
  const exifPayload = Buffer.concat([
    Buffer.from('Exif\0\0', 'ascii'),
    Buffer.from('II', 'ascii'),
    Buffer.from([0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]), // TIFF header, IFD0 at offset 8
    Buffer.from([0x01, 0x00]), // 1 entry
    Buffer.from([0x25, 0x88, 0x04, 0x00, 0x01, 0x00, 0x00, 0x00, 0x1a, 0x00, 0x00, 0x00]), // GPSInfo tag
    Buffer.from([0x00, 0x00, 0x00, 0x00]), // next IFD = 0
  ]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, exifPayload]);
  // Minimal SOF0 + DHT/SOS-free minimal valid markers? prepareImages checks SOI + APP1/EXIF + EOI; include a DQT+SOF0+SOS+EOI.
  const dqt = Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00, ...Array(64).fill(16)]);
  const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app1, dqt, sof0, sos, eoi]);
}

// Verify our synthetic GPS JPEG really triggers cleaning in prepareImages.
const probeImg = prepareImages([{ path: 'photos/robin.jpg', bytes: new Uint8Array(makeGpsJpeg()) }]);
assert.equal(probeImg[0].refused, null, 'synthetic GPS JPEG should be cleanable, not refused');
assert.equal(probeImg[0].cleaned, true, 'synthetic GPS JPEG should trigger EXIF location cleaning');

// Bundle real plugin UI classes for Chromium.
const bundle = await Bun.build({
  entrypoints: [mainPath],
  target: 'browser',
  format: 'esm',
  plugins: [{
    name: 'part-c-fixture',
    setup(build) {
      build.onLoad({ filter: /\/src\/main\.js$/ }, async ({ path: p }) => (p === mainPath ? {
        loader: 'js',
        contents: `${await Bun.file(mainPath).text()}
export { TFile } from 'obsidian';
export { CyberbaserSettingTab, EnrollmentSheet, ServerProfileSheet, SetupSheet, SendModal, ApprovalModal, ProgressModal, PairModal };
export { ManageServerModal } from './manage-server.js';
export { NewPostModal } from './new-post.js';
export { serverProfile } from './core/admin-enrollment.js';
export { recoveryKitDocument } from './core/recovery-kit.js';
export { NodeError } from './core/client.js';
export { messageFor } from './core/controller.js';
export { prepareImages, notePublicStatus, embeddedImages } from './core/new-page.js';
export { createPublishTracker } from './core/progress.js';
export { parseSiteModel } from './core/site-model.js';
export { enrollmentFrame, enrollmentHash } from '../../../packages/signed-intent/src/admin-enrollment.js';`,
      } : undefined));
      build.onResolve({ filter: /^(obsidian|\.\/carrier\.js)$/ }, ({ path: p }) => ({ path: p, namespace: 'shim' }));
      build.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        loader: 'js',
        contents: `
export const Platform = { isMobile: false }, lazyCarrier = {}, debounce = (fn) => fn, setIcon = () => {};
export class Notice {
  constructor(msg) { window.__notices = window.__notices || []; window.__notices.push(typeof msg === 'string' ? msg : msg?.textContent ?? ''); }
}
export class TFile {
  constructor(path) { this.path = path; this.name = path.split('/').pop(); this.basename = this.name.replace(/\\.md$/u, ''); this.extension = path.split('.').pop(); }
}
export class Modal {
  constructor(app) { this.app = app; }
  modalEl = document.body;
  contentEl = document.querySelector('main');
  setTitle(title) { document.querySelector('h1.modal-title').textContent = title; }
  open() { this.onOpen(); }
  close() { this.onClose(); }
}
export class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } containerEl = document.querySelector('main'); }
export class Setting {
  constructor(parent) {
    this.settingEl = parent.createDiv({ cls: 'setting-item' });
    this.infoEl = this.settingEl.createDiv({ cls: 'setting-item-info' });
    this.nameEl = this.infoEl.createDiv({ cls: 'setting-item-name' });
    this.descEl = this.infoEl.createDiv({ cls: 'setting-item-description' });
    this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
  }
  setClass(cls) { this.settingEl.classList.add(cls); return this; }
  setName(text) { this.nameEl.setText(text); return this; }
  setDesc(text) { this.descEl.setText(text); return this; }
  setHeading() { return this; }
  addText(fn) {
    const inputEl = this.controlEl.createEl('input', { attr: { type: 'text' } });
    let cb = () => {};
    inputEl.addEventListener('input', () => cb(inputEl.value));
    fn({
      inputEl,
      setValue(v) { inputEl.value = v ?? ''; return this; },
      setPlaceholder(p) { inputEl.placeholder = p; return this; },
      onChange(fn2) { cb = fn2; return this; },
    });
    return this;
  }
  addTextArea(fn) {
    const inputEl = this.controlEl.createEl('textarea');
    let cb = () => {};
    inputEl.addEventListener('input', () => cb(inputEl.value));
    fn({
      inputEl,
      setValue(v) { inputEl.value = v ?? ''; return this; },
      setPlaceholder(p) { inputEl.placeholder = p; return this; },
      onChange(fn2) { cb = fn2; return this; },
    });
    return this;
  }
  addDropdown(fn) {
    const selectEl = this.controlEl.createEl('select');
    let cb = () => {};
    selectEl.addEventListener('change', () => cb(selectEl.value));
    fn({
      selectEl,
      addOption(v, label) { const o = document.createElement('option'); o.value = v; o.textContent = label; selectEl.append(o); return this; },
      setValue(v) { selectEl.value = v; return this; },
      onChange(fn2) { cb = fn2; return this; },
    });
    return this;
  }
  addToggle(fn) {
    const inputEl = this.controlEl.createEl('input', { attr: { type: 'checkbox' } });
    let cb = () => {};
    inputEl.addEventListener('change', () => cb(inputEl.checked));
    fn({ setValue(v) { inputEl.checked = Boolean(v); return this; }, onChange(fn2) { cb = fn2; return this; } });
    return this;
  }
  addButton(fn) {
    const el = this.controlEl.createEl('button');
    fn({
      setButtonText(text) { el.setText(text); return this; },
      setWarning() { return this; },
      setCta() { el.classList.add('mod-cta'); return this; },
      onClick(run) { el.onclick = run; return this; },
    });
    return this;
  }
  addExtraButton(fn) {
    const el = this.controlEl.createEl('button');
    fn({ setIcon() { return this; }, setTooltip(t) { el.title = t; return this; }, onClick(run) { el.onclick = run; return this; } });
    return this;
  }
}
export class FuzzySuggestModal {
  constructor(app) { this.app = app; }
  setPlaceholder() {}
  open() {
    const items = this.getItems();
    if (items.length > 0) this.onChooseItem(items[0]);
  }
}
export class AbstractInputSuggest { constructor() {} close() {} }
export class MarkdownView {}
export class Plugin {}`,
      }));
    },
  }],
});
if (!bundle.success) throw new Error(bundle.logs.join('\n'));

// -----------------------------------------------------------------------------
// Part 1 backend: Real confirm-admin.py PTY helper against real runHostAdminSetup
// -----------------------------------------------------------------------------
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-partc-')));
await chmod(root, 0o700);
let hostServer = null;
let helperProc = null;

try {
  const ownersDir = path.join(root, 'owners');
  const checkpointDir = path.join(root, 'checkpoint');
  const policyFile = path.join(root, 'policy.json');
  const hostKeyFile = path.join(root, 'host-approval.pk8');
  const pwFile = path.join(root, 'sudo.pw');
  const profileOut = path.join(root, 'admin-profile.json');
  const decisionFile = path.join(root, 'decision.txt');
  const fakeSudo = path.join(root, 'fake-sudo.sh');
  const driverScript = path.join(root, 'run-setup.mjs');

  const now = () => Date.now();
  const clockAt = now();
  const ring = await createOwnerRing({
    directory: ownersDir,
    checkpointDirectory: checkpointDir,
    uid: process.getuid(),
    now,
    enrollment: { source: () => readFile(policyFile) },
  });
  const nodeId = 'a'.repeat(64);
  const ticket = 'endpoint1234abcd5678ef90';
  const anchorDoc = anchor({
    installationId: 'A'.repeat(43),
    publisher: ring.publisher,
    site: 'site-1',
    nodeId,
    epoch: 'E'.repeat(43),
    serverName: 'Home server',
    origin: enrollOrigin,
    opensAt: clockAt - 1000,
    closesAt: clockAt + 900_000,
    provider: passkey,
  });
  await writeFile(policyFile, anchorDoc, { mode: 0o600 });
  await writeFile(hostKeyFile, host.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') + '\n', { mode: 0o400 });
  await writeFile(pwFile, 'synthetic-sudo-pw\n', { mode: 0o600 });
  await ring.enrollment.arm();
  hostServer = await startHostApproval({ checkpointDirectory: checkpointDir, gate: ring.enrollment, uid: process.getuid() });

  // Tiny Bun wrapper calling real runHostAdminSetup on our synthetic enrollment fixture.
  await writeFile(driverScript, `
import { readFile } from 'node:fs/promises';
import readline from 'node:readline/promises';
import { runHostAdminSetup } from ${JSON.stringify(path.join(REPO, 'packaging/src/approve-registration.js'))};
import { enrollmentLinks, publicEnrollmentProfile } from ${JSON.stringify(path.join(REPO, 'apps/owner-alpha/src/publisher/enrollment-host.js'))};
import { loadHostAnchor } from ${JSON.stringify(path.join(REPO, 'apps/owner-alpha/src/publisher/enrollment-policy.js'))};
import { publisherCall } from ${JSON.stringify(path.join(REPO, 'apps/owner-alpha/src/publisher/socket-client.js'))};

const { policy } = await loadHostAnchor(() => readFile(${JSON.stringify(policyFile)}));
const socketCall = publisherCall(${JSON.stringify(hostServer.address)});
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let armed = true;
const loadHostKey = async () => {
  const b64 = (await readFile(${JSON.stringify(hostKeyFile)}, 'utf8')).trim();
  return crypto.subtle.importKey('pkcs8', Buffer.from(b64, 'base64url'), 'Ed25519', false, ['sign']);
};
try {
  await runHostAdminSetup({
    policy,
    loadHostKey,
    call: async (op, req) => {
      if (op === 'enroll-status') return { mode: 'passkey', armed, pinned: false, window: { opensAt: policy.opensAt, closesAt: policy.closesAt } };
      if (op === 'enroll-arm') { armed = true; return { mode: 'passkey', armed: true, pinned: false, window: { opensAt: policy.opensAt, closesAt: policy.closesAt } }; }
      if (op === 'enroll-link') {
        const generated = await publicEnrollmentProfile(policy, ${JSON.stringify(ticket)}, null);
        return { link: enrollmentLinks(generated.profile.ref).browser, ...generated };
      }
      return socketCall(op, req);
    },
    write: (text) => process.stdout.write(text),
    question: (prompt) => rl.question(prompt),
    wait: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 100))),
    timeoutMs: 30_000,
  });
} finally {
  rl.close();
}
`, { mode: 0o700 });

  await writeFile(fakeSudo, `#!/usr/bin/env bash
set -euo pipefail
printf '[sudo] password for lab: '
IFS= read -r -s pw
printf '\\n'
if [ "$pw" != "synthetic-sudo-pw" ]; then
  printf 'Sorry, try again.\\n' >&2
  exit 1
fi
exec bun ${JSON.stringify(driverScript)}
`, { mode: 0o700 });

  // Launch real confirm-admin.py!
  const events = [];
  let pendingResolve = null;
  const nextEvent = () => new Promise((resolve, reject) => {
    if (events.length > 0) return resolve(events.shift());
    pendingResolve = { resolve, reject };
  });
  helperProc = spawn('python3', [
    HELPER,
    '--password-file', pwFile,
    '--profile-out', profileOut,
    '--decision-file', decisionFile,
    '--timeout', '30',
    '--', fakeSudo,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let buf = '';
  helperProc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (pendingResolve) { const r = pendingResolve; pendingResolve = null; r.resolve(ev); }
      else events.push(ev);
    }
  });
  const helperExit = new Promise((resolve) => helperProc.once('exit', (code) => resolve(code)));

  const readyEv = await nextEvent();
  assert.equal(readyEv.event, 'ready', `Expected ready event from confirm-admin.py, got ${JSON.stringify(readyEv)}`);
  const profileJsonText = await readFile(profileOut, 'utf8');

  // Launch headless Chromium for BOTH Run 1 (server owner) and Run 2 (owner's dad).
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 780, height: 920 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    const origin = 'https://partc.invalid';
    await page.route('**/*', async (route) => {
      if (route.request().url() === `${origin}/`) {
        return route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html>
<style>body{margin:24px;font:16px system-ui}main{max-width:580px}button{padding:6px 10px;margin:2px}code{white-space:pre}</style>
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

    // Expose host-side real enrollment candidate submission so Chromium's EnrollmentSheet
    // registers a real candidate with the real ring + confirm-admin.py!
    let candidateB = null;
    await page.exposeFunction('submitRealCandidate', async () => {
      const genesis = await entry(device, 'genesis', {
        device: device.record,
        recoveryKey: kit.record.publicKey,
        policy: { ...DEFAULT_RING_POLICY, sites: [ring.publisher] },
      });
      const { body: { T, C } } = await ring.enrollment.begin({
        genesis,
        candidatePairingPublicKey: pair.base64,
        deviceLabel: 'computer',
        nodeId,
        clientEndpointId: 'd'.repeat(64),
      });
      const proofs = await signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
      const rev = await ring.enrollment.submit(proofs);
      candidateB = proofs.B;
      const [pendingItem] = await ring.enrollment.pending();
      return {
        B: proofs.B,
        display: pendingItem.display,
        deviceLabel: 'computer',
        fingerprint: await ringEntryHash(genesis),
        expiresAt: T.expiresAt,
        url: `${enrollOrigin}/approve/${rev.body.ref}`,
      };
    });
    await page.exposeFunction('isRealPinned', async () => (await ring.enrollment.operatorStatus()).pinned);

    // =========================================================================
    // RUN 1: SERVER OWNER'S SESSION (Add server -> confirm-admin.py -> Live)
    // =========================================================================
    await page.evaluate(async () => {
      const dom = HTMLElement.prototype;
      dom.createEl = function (tag, { text, cls, attr, href, type } = {}) {
        const el = document.createElement(tag);
        if (text) el.textContent = text;
        if (cls) el.className = cls;
        if (href) el.href = href;
        if (type) el.type = type;
        for (const [k, v] of Object.entries(attr ?? {})) el.setAttribute(k, v);
        this.append(el);
        return el;
      };
      dom.createDiv = function (o) { return this.createEl('div', o); };
      dom.createSpan = function (o) { return this.createEl('span', o); };
      dom.setText = function (text) { this.textContent = text; };
      dom.empty = dom.replaceChildren;
      dom.addClass = function (...names) { this.classList.add(...names); };
      dom.removeClass = function (...names) { this.classList.remove(...names); };
      dom.appendText = function (text) { this.append(document.createTextNode(text)); };
      Object.defineProperty(navigator, 'clipboard', {
        value: { async writeText(text) { window.__copied = text; }, async readText() { return window.__copied ?? ''; } },
      });
      window.ui = await import('/sheet.js');
      window.ownerState = {
        profile: null,
        paired: false,
        cfConnected: false,
        liveSite: new Map(),
        nonceSeq: 0,
        liveNonces: new Set(),
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        headCommit: '1'.repeat(40),
      };
      const enrollment = {
        async install(text, fp) {
          window.ownerState.profile = await ui.serverProfile(text, fp);
          return window.ownerState.profile.ref;
        },
        async inspect() {
          return {
            ref: window.ownerState.profile.ref,
            serverName: window.ownerState.profile.serverName,
            origin: window.ownerState.profile.origin,
            pending: false,
            member: false,
            canSubmit: true,
          };
        },
        async connection() {
          return window.ownerState.profile
            ? { serverName: window.ownerState.profile.serverName, pending: !window.ownerState.paired }
            : null;
        },
        async prepare() {
          return { recoveryKit: 'A'.repeat(64) };
        },
        async saveKit(ticket, save) {
          if (!await save()) return null;
          return await window.submitRealCandidate();
        },
        async status() { return await window.isRealPinned(); },
        async pair() {
          if (!await window.isRealPinned()) throw new Error('not-pinned');
          window.ownerState.paired = true;
          return { paired: true };
        },
      };
      const server = {
        async sites() {
          return [
            { slug: 'site-1', label: 'First site', first: true, state: 'ready', mode: 'normal', owners: ['Admin'], ownerFingerprint: null },
            {
              slug: 'cyberchief',
              label: 'Cyberchief',
              first: false,
              state: 'waiting-for-owner',
              repository: 'cybersader/cyberchief',
              mode: 'normal',
              owners: [],
              ownerFingerprint: null,
              publicWebsite: {
                provider: 'cloudflare-workers-assets',
                label: 'Cloudflare Workers',
                connection: window.ownerState.cfConnected ? 'connected' : 'not-connected',
                target: window.ownerState.cfConnected ? { accountId: '0123456789abcdef0123456789abcdef', script: 'cyberchief' } : null,
                publicBaseUrl: 'https://cyberchief.example/',
              },
            },
          ];
        },
        async browserOrigin() { return null; },
        async connectPublicWebsite(_slug, req) {
          if (req.publicBaseUrl !== 'https://cyberchief.example/') throw new ui.NodeError('refused', 'public-deploy-address-mismatch');
          window.ownerState.cfConnected = true;
        },
        async prepareRedeploy() {
          window.ownerState.nonceSeq += 1;
          const nonce = `n-${window.ownerState.nonceSeq}`;
          window.ownerState.liveNonces.add(nonce);
          return {
            challenge: { site: 'cyberchief', commit: window.ownerState.headCommit, generation: 0, nonce },
            display: { site: 'cyberchief', worker: 'cyberchief', address: 'https://cyberchief.example/', commit: window.ownerState.headCommit.slice(0, 7), subject: 'Initial Cyberchief posts' },
          };
        },
        async confirmRedeploy(prepared, { dryRun = false, expectArtifactDigest = null } = {}) {
          if (!window.ownerState.liveNonces.delete(prepared.challenge.nonce)) throw new ui.NodeError('refused', 'deploy-refused');
          if (dryRun) return { state: 'checked', fileCount: 12, artifactDigest: window.ownerState.artifactDigest };
          if (expectArtifactDigest !== window.ownerState.artifactDigest) throw new Error('expected digest mismatch');
          window.ownerState.liveSite.set('/posts/welcome', '<h1>Welcome to Cyberchief</h1><p>Starter post.</p>');
          return { state: 'public-live', commit: prepared.challenge.commit, artifactDigest: window.ownerState.artifactDigest };
        },
        async inviteOwner() {
          return {
            siteName: 'Cyberchief',
            expiresAt: Date.now() + 30 * 60_000,
            links: {
              app: 'obsidian://cyberbaser-setup?c=fake-claim',
              browser: '#cyberbaser-setup=fake-claim',
            },
          };
        },
      };
      window.ownerPlugin = {
        app: { vault: { getName: () => 'Admin vault' } },
        settings: { showMark: true },
        controller: {
          enrollment,
          server,
          ring: { identity: async () => (window.ownerState.paired ? { joined: true } : null) },
          paired: async () => (window.ownerState.paired ? { keyId: 'k1', grants: ['publish'] } : null),
          signingDevice: async () => null,
        },
        defaultUnlockMethod: async () => 'device',
        authorNote: () => null,
        setAuthorNote() {},
        probeServerAdmin: async () => window.ownerState.paired,
        updateSetupMark() {},
        async openEnrollment() { new ui.EnrollmentSheet(this, await enrollment.inspect()).open(); },
        openManageServer() { new ui.ManageServerModal(this).open(); },
      };
      new ui.CyberbaserSettingTab(window.ownerPlugin).display();
    });

    // Follow ONLY the words on the screens!
    await page.getByRole('button', { name: 'Add server', exact: true }).click();
    await page.getByLabel('Or choose profile file (.json)').setInputFiles(profileOut);
    await page.getByLabel('Profile fingerprint').fill(readyEv.fingerprint);
    await page.getByRole('button', { name: 'Verify server', exact: true }).click();
    await page.getByRole('button', { name: 'Add this computer', exact: true }).click();
    await page.getByRole('button', { name: 'Copy for password manager', exact: true }).click();
    const kitWords = await page.evaluate(async () => {
      const text = await navigator.clipboard.readText();
      return text.trim().split('\n').pop().trim().split(/\s+/u);
    });
    assert.equal(kitWords.length, 4, `Expected 4 check words in copied kit, got ${JSON.stringify(kitWords)}`);
    for (let i = 0; i < 4; i++) await page.getByLabel(`Check word ${i + 1}`).fill(kitWords[i]);
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();

    // Wait for real confirm-admin.py to emit the device event with the exact Match code!
    const devEv = await nextEvent();
    assert.equal(devEv.event, 'device');
    const screenMatch = (await page.locator('.cyberbaser-tile code').first().textContent()).trim();
    assert.equal(devEv.match, screenMatch, 'confirm-admin.py Match code must match EnrollmentSheet Match code exactly');

    // Approve via decision file -> real confirm-admin.py confirms -> real ring pins!
    await writeFile(decisionFile, `${devEv.match}\n`, { mode: 0o600 });
    const approvedEv = await nextEvent();
    assert.equal(approvedEv.event, 'approved', `Expected approved, got ${JSON.stringify(approvedEv)}`);
    assert.equal(await helperExit, 0);

    await page.getByText('Approved!').waitFor({ timeout: 6000 });
    await page.getByRole('button', { name: 'Pair and verify', exact: true }).click();
    await page.getByText('Administrator device verified').waitFor();
    await page.getByRole('button', { name: 'Manage server', exact: true }).click();
    await page.getByRole('button', { name: 'Public website', exact: true }).click();
    await page.getByLabel('Cloudflare account ID').fill('0123456789abcdef0123456789abcdef');
    await page.getByLabel('Worker name').fill('cyberchief');
    await page.getByLabel('Public address').fill('https://cyberchief.example/');
    await page.getByLabel('API token').fill('cf-synthetic-token-12345678901234567890');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByText('Public website connected.').waitFor();
    await page.getByRole('button', { name: 'Public website', exact: true }).click();
    await page.getByRole('button', { name: 'Publish current version…', exact: true }).click();
    await page.getByRole('button', { name: 'Check only', exact: true }).click();
    await page.getByText(/Checked: 12 files, digest sha256:/).waitFor();
    assert.equal(await page.getByLabel('Expected digest (optional)').inputValue(), `sha256:${'a'.repeat(64)}`);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText('This version is live on the public website.').waitFor();

    // Prerequisite for dad: owner clicks Invite owner -> Copy for a browser workspace.
    await page.getByRole('button', { name: 'Invite owner', exact: true }).click();
    await page.getByRole('button', { name: 'Copy for a browser workspace', exact: true }).click();
    const dadInviteFragment = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(dadInviteFragment, '#cyberbaser-setup=fake-claim');
    console.log('PART_C_RUN_1_PASS: Server owner paired with real confirm-admin.py, connected Cloudflare, ran Check only -> Publish, and copied browser invite for dad.');

    // =========================================================================
    // RUN 2: OWNER'S DAD'S SESSION (Unpaired -> Claim -> Edit post -> New post + GPS photo -> Live)
    // =========================================================================
    const gpsJpegB64 = makeGpsJpeg().toString('base64');
    const cyberchiefModelYml = await readFile(path.join(REPO, 'apps/obsidian-cyberbaser/test/fixtures/cyberchief-model-v2.yml'), 'utf8');
    await page.evaluate(async ({ gpsJpegB64, cyberchiefModelYml }) => {
      const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const files = new Map();
      const binaryFiles = new Map();
      files.set('publish.yml', 'allow:\n  - "Leadership & strategy/**"\n  - "Authors/**"\n  - "photos/**"\n');
      files.set('.cyberbaser/site.yml', 'site:\n  name: Cyberchief\n  title: Cyberchief\n  baseUrl: cyberchief.example\n  addresses: lowercase-hyphen\n');
      files.set('.cyberbaser/model.yml', cyberchiefModelYml);
      files.set('Authors/The Chief.md', '---\ntitle: The Chief\n---\n\nAuthor bio.\n');
      files.set('Leadership & strategy/index.md', '---\ntitle: Leadership & strategy\ndescription: Strategy posts.\n---\n');
      files.set('Leadership & strategy/Welcome.md', '---\ntitle: Welcome\ndescription: Starter post.\ndraft: false\n---\n\nStarter post.\n');
      binaryFiles.set('photos/robin.jpg', b64ToBytes(gpsJpegB64));
      binaryFiles.set('photos/diagram.svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

      window.dadState = {
        paired: false,
        ringJoined: false,
        fakeSite: new Map([['/leadership-and-strategy/welcome', { html: 'Starter post.', assets: new Map() }]]),
        waitingApprovals: [],
        bundles: new Map(),
        openedPath: 'Leadership & strategy/Welcome.md',
        nextReq: 1,
      };

      const makeTFile = (p) => new ui.TFile(p);
      const app = {
        vault: {
          getName: () => 'Cyberchief',
          adapter: {
            async read(p) { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
            async readBinary(p) { if (!binaryFiles.has(p)) throw new Error('ENOENT'); return binaryFiles.get(p).buffer.slice(0); },
            async exists(p) { return files.has(p) || binaryFiles.has(p); },
          },
          getFiles: () => [...files.keys(), ...binaryFiles.keys()].map(makeTFile),
          getMarkdownFiles: () => [...files.keys()].filter((p) => p.endsWith('.md')).map(makeTFile),
          getAllLoadedFiles: () => [...files.keys(), ...binaryFiles.keys()].map(makeTFile),
          getAbstractFileByPath: (p) => (files.has(p) || binaryFiles.has(p) ? makeTFile(p) : null),
          async createFolder() {},
          async create(p, text) { files.set(p, text); return makeTFile(p); },
          async createBinary(p, buf) { binaryFiles.set(p, new Uint8Array(buf)); },
          async read(f) { return files.get(f.path); },
          async modify(f, text) { files.set(f.path, text); },
          async process(f, fn) { files.set(f.path, fn(files.get(f.path))); },
          async delete(f) { files.delete(f.path); },
        },
        metadataCache: {
          getFileCache(f) {
            const text = files.get(f.path) ?? '';
            const m = /^title:\s*(.+)$/mu.exec(text);
            return m ? { frontmatter: { title: m[1].trim() } } : {};
          },
          getFirstLinkpathDest(target) {
            const clean = target.replace(/^\/+/u, '');
            if (binaryFiles.has(clean)) return makeTFile(clean);
            for (const key of binaryFiles.keys()) if (key.endsWith(`/${clean}`) || key === clean) return makeTFile(key);
            return null;
          },
        },
        workspace: {
          getLeaf() {
            return {
              async openFile(f) { window.dadState.openedPath = f.path; },
              view: { editor: { lastLine: () => 0, getLine: () => '', setCursor() {}, focus() {} } },
            };
          },
          getActiveViewOfType() {
            const p = window.dadState.openedPath;
            return { file: makeTFile(p), editor: { getValue: () => files.get(p) ?? '' } };
          },
        },
      };

      const controller = {
        ring: {
          async prepareClaim() {
            return { recoveryKit: 'B'.repeat(64) };
          },
          async bootstrapWithClaim(_ticket, save) {
            if (!await save()) return null;
            window.dadState.paired = true;
            window.dadState.ringJoined = true;
            return { head: { ringId: 'f'.repeat(64) } };
          },
          async identity() { return window.dadState.ringJoined ? { joined: true } : null; },
        },
        async paired() { return window.dadState.paired ? { keyId: 'dad-1', grants: ['publish', 'propose', 'publication'] } : null; },
        async signingDevice() { return window.dadState.ringJoined ? { keyId: 'dad-1', label: 'Key ring device' } : null; },
        canPublish(reply) { return Boolean(window.dadState.paired && reply?.selected && reply?.publishAvailable); },
        async status(file) {
          if (!window.dadState.paired) return { status: { key: 'notPaired', label: 'Not paired' }, reply: null };
          if (file.path === 'Leadership & strategy/Welcome.md') {
            return { status: { key: 'older', label: 'Live, older version' }, reply: { selected: true, publishAvailable: true, live: { version: 'v1' } } };
          }
          return { status: { key: 'draft', label: 'Draft' }, reply: { selected: false, publishAvailable: false, live: null } };
        },
        async publish(file, text) {
          const reqId = `req-${window.dadState.nextReq++}`;
          window.dadState.waitingApprovals.push({
            requestId: reqId,
            kind: 'edit',
            path: file.path,
            text,
            summary: {
              site: 'Cyberchief',
              expiresAt: Date.now() + 300_000,
              files: [{ title: 'Welcome', path: file.path, kind: 'edited', preview: [{ kind: 'removed', text: 'Starter post.' }, { kind: 'added', text: 'Updated by dad.' }] }],
            },
          });
          return { kind: 'publishing', text: 'Publishing. The status changes to Live once your site shows it.' };
        },
        async publishDraft(file, text, { images = [], writeBack = async () => {} }) {
          const published = text.replace(/^draft:\s*true$/mu, 'draft: false');
          await writeBack(published);
          const bundleId = `b-${window.dadState.nextReq++}`;
          const reqId = `req-${window.dadState.nextReq++}`;
          const cover = images[0] ? { bytes: images[0].bytes, mediaType: images[0].type, path: images[0].path, cleaned: images[0].cleaned } : null;
          window.dadState.bundles.set(bundleId, { step: 'waiting', path: file.path, text: published, cover, pages: [{ path: file.path, address: '/posts/backyard-robins', url: 'https://cyberchief.example/posts/backyard-robins' }] });
          window.dadState.waitingApprovals.push({
            requestId: reqId,
            kind: 'bundle',
            bundleId,
            summary: {
              site: 'Cyberchief',
              counts: '1 new page, 1 photo',
              expiresAt: Date.now() + 300_000,
              pages: [{ title: 'Backyard Robins', address: '/posts/backyard-robins', text: published, cover }],
              photos: cover ? [cover] : [],
              files: [{ title: 'Backyard Robins', path: file.path, kind: 'added' }],
            },
          });
          return { kind: 'publishing', bundleId, address: '/posts/backyard-robins', text: 'Waiting for your approval. Approve it here or on your other paired device; it goes live after that.' };
        },
        async waitingApprovals() { return window.dadState.waitingApprovals.map((a) => ({ requestId: a.requestId, expiresAt: a.summary.expiresAt })); },
        async readApproval(reqId) {
          const found = window.dadState.waitingApprovals.find((a) => a.requestId === reqId);
          return { requestId: reqId, summary: found.summary, ringPolicy: null };
        },
        async approve(prepared) {
          const idx = window.dadState.waitingApprovals.findIndex((a) => a.requestId === prepared.requestId);
          const item = window.dadState.waitingApprovals.splice(idx, 1)[0];
          if (item.kind === 'edit') {
            window.dadState.fakeSite.set('/leadership-and-strategy/welcome', { html: item.text, assets: new Map() });
          } else {
            const b = window.dadState.bundles.get(item.bundleId);
            b.step = 'live';
            const assets = new Map();
            if (b.cover) assets.set(b.cover.path, b.cover.bytes);
            window.dadState.fakeSite.set('/leadership-and-strategy/backyard-robins', { html: b.text, assets });
          }
          return { approved: true };
        },
        async bundleProgress(bundleId) {
          const b = window.dadState.bundles.get(bundleId);
          return { step: b.step, pages: b.pages };
        },
      };

      const dadPlugin = {
        app,
        controller,
        signingEnrolled: false,
        views: new Set(),
        siteYmlText: files.get('.cyberbaser/site.yml'),
        defaultUnlockMethod: async () => 'device',
        authorNote: () => null,
        readPublishYml: async () => files.get('publish.yml'),
        readSiteYml: async () => files.get('.cyberbaser/site.yml'),
        firstPublishStamps: async () => ({}),
        updateSetupMark() {},
        watchPublication() {},
        siteLabel: () => 'Cyberchief',
        noteTitle: (f) => app.metadataCache.getFileCache(f)?.frontmatter?.title ?? f.basename,
        refreshStatus: async () => controller.status(app.workspace.getActiveViewOfType().file),
        pollSoon() { void this.tracker.poll(); },
        pollNow() { void this.tracker.poll(); },
        openProgressIn(container, ids) {
          const div = container.createDiv({ cls: 'cyberbaser-progress-stub' });
          const draw = () => {
            const item = this.tracker.items().find((x) => ids.includes(x.id));
            div.setText(item ? `Step: ${item.step}` : '');
          };
          draw();
          this.views.add(draw);
          return { close: () => this.views.delete(draw) };
        },
        startPublish(file) { return this.tracker.publish({ path: file.path, title: this.noteTitle(file) }); },
        afterPublish(modal, item) {
          const check = () => {
            if (item.step === 'waiting') void this.offerWaitingApproval(modal);
            else if (item.step === 'checking') setTimeout(check, 20);
          };
          check();
        },
        async offerWaitingApproval(modal) {
          if (!this.signingEnrolled) return;
          for (let i = 0; i < 10; i++) {
            const waiting = await this.controller.waitingApprovals();
            if (waiting.length > 0) {
              modal.close();
              new ui.ApprovalModal(this, waiting.at(-1).requestId).open();
              return;
            }
            await new Promise((r) => setTimeout(r, 20));
          }
        },
        async sendPost(p) {
          const f = app.vault.getAbstractFileByPath(p);
          const text = files.get(p);
          const { local: paths } = ui.embeddedImages({
            path: p,
            text,
            resolve: (t, from) => app.metadataCache.getFirstLinkpathDest(t, from)?.path ?? null,
            exists: (c) => binaryFiles.has(c),
          });
          const images = ui.prepareImages(paths.map((c) => ({ path: c, bytes: binaryFiles.get(c) })));
          const outcome = await controller.publishDraft(f, text, { images, writeBack: async (next) => files.set(p, next) });
          return { bundleId: outcome.bundleId, step: 'waiting', pages: [{ path: p, address: outcome.address, url: null }] };
        },
      };
      dadPlugin.tracker = ui.createPublishTracker({
        readProgress: (id) => controller.bundleProgress(id),
        withdraw: async () => {},
        send: (item) => dadPlugin.sendPost(item.path),
        onEvent: () => { for (const draw of dadPlugin.views) draw(); },
      });
      window.dadPlugin = dadPlugin;
      window.dadFiles = files;
      window.openSend = () => {
        window.__activeSend?.close();
        window.__activeSend = new ui.SendModal(dadPlugin, app.workspace.getActiveViewOfType());
        window.__activeSend.open();
      };
      window.openNewPost = () => new ui.NewPostModal(dadPlugin, ui.parseSiteModel(files.get('.cyberbaser/model.yml')).model).open();
      window.openClaim = () => new ui.SetupSheet(dadPlugin, { siteName: 'Cyberchief', claim: 'fake-claim' }, { storage: null }).open();
    }, { gpsJpegB64, cyberchiefModelYml });

    // 2a. Before claiming Cyberchief: opening Send to Cyberbaser shows clear guidance (proves prerequisite!).
    await page.evaluate(() => window.openSend());
    await page.getByText('Status: Not paired').waitFor();
    await page.getByText('This workspace is not connected to your site yet. Open the setup link your site administrator sent you, or pair with a code below.').waitFor();

    // 2b. Dad opens the setup link from the owner -> claims Cyberchief -> recovery kit -> Publishing is ready!
    await page.evaluate(() => window.openClaim());
    await page.getByRole('button', { name: 'Add this computer', exact: true }).click();
    await page.getByRole('button', { name: 'Copy for password manager', exact: true }).click();
    const dadWords = await page.evaluate(async () => {
      const text = await navigator.clipboard.readText();
      return text.trim().split('\n').pop().trim().split(/\s+/u);
    });
    assert.equal(dadWords.length, 4, `Expected 4 check words in dad kit, got ${JSON.stringify(dadWords)}`);
    for (let i = 0; i < 4; i++) await page.getByLabel(`Check word ${i + 1}`).fill(dadWords[i]);
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByText('Publishing is ready').waitFor();
    await page.getByRole('button', { name: 'Later', exact: true }).click();

    // 2c. Dad edits an existing post -> Send to Cyberbaser -> Publish to your site -> Approve and publish -> live!
    await page.evaluate(() => {
      window.dadFiles.set('Leadership & strategy/Welcome.md', '---\ntitle: Welcome\ndescription: Starter post.\ndraft: false\n---\n\nUpdated by dad.\n');
      window.openSend();
    });
    await page.getByRole('button', { name: 'Publish to your site', exact: true }).click();
    await page.getByText('Publish to Cyberchief?').waitFor();
    await page.getByRole('button', { name: 'Approve and publish', exact: true }).click();
    await page.getByText('Approved. Your site is updating now.').waitFor();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const liveEdited = await page.evaluate(() => window.dadState.fakeSite.get('/leadership-and-strategy/welcome')?.html);
    assert(liveEdited.includes('Updated by dad.'), 'Edited post should be live on fake site');

    // 2d. Dad creates a new post with a GPS-tagged photo using NewPostModal and Cyberchief's real model.yml!
    await page.evaluate(() => window.openNewPost());
    await page.locator('[data-field="title"] input').fill('Backyard Robins');
    await page.locator('[data-field="topic"] select').selectOption('Leadership & strategy');
    await page.locator('[data-field="description"] textarea').fill('Two robins spotted by the porch.');
    await page.locator('[data-field="cover"]').getByRole('button', { name: 'From vault', exact: true }).click();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.waitForFunction(() => Array.isArray(window.__notices) && window.__notices.length > 0, { timeout: 5000 });
    const notices = await page.evaluate(() => window.__notices);
    assert(notices.some((n) => n.includes('Post created. When you finish writing, open Send to Cyberbaser to publish it.')), `Unexpected notices: ${JSON.stringify(notices)}`);

    // Verify our SendModal refused-image fix (SVG shows real error, not "Something went wrong").
    const badImgText = await page.evaluate(() => {
      const p = window.dadState.openedPath;
      const orig = window.dadFiles.get(p);
      window.dadFiles.set(p, `${orig}\n![[photos/diagram.svg]]\n`);
      window.openSend();
      return orig;
    });
    await page.getByText(/Only PNG, JPEG, WebP and GIF images can be published\./).waitFor();
    // Restore note with the GPS-tagged robin photo and reopen Send to Cyberbaser.
    await page.evaluate((orig) => {
      const p = window.dadState.openedPath;
      window.dadFiles.set(p, `${orig}\nSpotted two robins by the porch!\n\n![[photos/robin.jpg]]\n`);
      window.openSend();
    }, badImgText);
    await page.getByText(/photo location removed/).first().waitFor();
    // Confirm the broken "Send for review" button is NOT shown on a new post!
    assert.equal(await page.getByRole('button', { name: 'Send for review', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Publish to your site', exact: true }).click();
    // ApprovalModal opens automatically with the page card + photo preview from cleaned signed bytes!
    await page.getByText('Publish to Cyberchief?').waitFor();
    await page.locator('img.cyberbaser-photo, img.cyberbaser-page-cover').first().waitFor();
    await page.getByRole('button', { name: 'Approve and publish', exact: true }).click();
    await page.getByText('Approved. Your site is updating now.').waitFor();
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    // Verify the new post AND cleaned photo are live on the fake site (and EXIF GPS bytes are gone!).
    const liveNew = await page.evaluate(() => {
      const entry = window.dadState.fakeSite.get('/leadership-and-strategy/backyard-robins');
      const photoBytes = entry?.assets?.get('photos/robin.jpg') ?? [...(entry?.assets?.values() ?? [])][0];
      const text = photoBytes ? Array.from(photoBytes).map((b) => String.fromCharCode(b)).join('') : '';
      return { html: entry?.html ?? null, hasPhoto: Boolean(photoBytes && photoBytes.length > 0), hasExif: text.includes('Exif') };
    });
    assert(liveNew.html?.includes('Spotted two robins by the porch!'), 'New post should be live on fake site');
    assert.equal(liveNew.hasPhoto, true, 'New post photo should be live on fake site');
    assert.equal(liveNew.hasExif, false, 'GPS EXIF metadata must be stripped before publish');
    console.log('PART_C_RUN_2_PASS: Dad claimed Cyberchief, edited a post, created a new post with a GPS-tagged photo (location stripped), approved both with one click, and both went live on the fake site.');
  } finally {
    await browser.close();
  }
} finally {
  if (helperProc && helperProc.exitCode === null) helperProc.kill('SIGKILL');
  await hostServer?.close().catch(() => {});
  await removeTree(root);
}
