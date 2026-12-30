// User-facing guided pairing through the real helper/session, site app,
// Obsidian plugin and gatekeeper. Native UI/OS dispatch are fixture adapters.
import http from 'node:http';
import path from 'node:path';
import { lstat, readFile, writeFile } from 'node:fs/promises';

const SETUP = "Publishing isn't set up yet";
const PHONE_ADDED = 'Phone added';
const timeout = { timeout: 25_000 };

function throughBridge(socketPath, address, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const proxy = http.request({ socketPath, path: url.pathname + url.search, method,
      headers: { ...headers, host: url.host, ...(body ? { 'content-length': body.length } : {}) } }, (reply) => {
      const chunks = [];
      reply.on('data', (chunk) => chunks.push(chunk));
      reply.on('error', reject);
      reply.on('end', () => {
        const headers = { ...reply.headers };
        // Fixture pages set at most one owner cookie per response.
        if (headers['set-cookie']?.length > 1) return reject(new Error('unexpected bridge cookie count'));
        if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'][0];
        delete headers['transfer-encoding'];
        delete headers.connection;
        resolve({ status: reply.statusCode, headers, body: Buffer.concat(chunks) });
      });
    });
    proxy.on('error', reject);
    proxy.setTimeout(10_000, () => proxy.destroy(new Error('console bridge timed out')));
    proxy.end(body ?? undefined);
  });
}

// CYBERBASER_LINK_VIA_HASH=1: setup and join links reach the tab the way a
// browser workspace (OpenClast) gets them, in the page address, not through
// obsidian://. The plugin must strip the payload from the address at once.
const VIA_HASH = process.env.CYBERBASER_LINK_VIA_HASH === '1';
export const hashDeliveries = [];

async function dispatchObsidian(page, link) {
  const { hostname, searchParams, protocol } = new URL(link);
  if (protocol !== 'obsidian:') throw new Error('Not an Obsidian protocol link');
  if (VIA_HASH && ['cyberbaser-setup', 'cyberbaser-join'].includes(hostname)) {
    const before = await page.evaluate(() => location.pathname + location.search);
    const after = await page.evaluate((fragment) => new Promise((resolve) => {
      location.hash = fragment;
      // The plugin strips on hashchange; give it one tick.
      setTimeout(() => resolve({ url: location.pathname + location.search + location.hash, hash: location.hash,
        historyLength: history.length }), 50);
    }), `#${hostname}=${searchParams.toString()}`);
    if (after.hash !== '' || after.url !== before) throw new Error('The plugin left the setup payload in the address');
    hashDeliveries.push({ action: hostname, strippedFromAddress: true, addressAfter: after.url });
    return;
  }
  const params = { action: hostname, ...Object.fromEntries(searchParams) };
  await page.evaluate((data) => {
    if (typeof window.OBS_ACT === 'function') window.OBS_ACT(data);
    else {
      const handler = app.workspace.protocolHandlers?.get(data.action);
      if (!handler) throw new Error('Obsidian protocol handler not registered');
      handler(data);
    }
  }, params);
}

// Model the Electron dialog inside the disposable desktop browser. Only one
// selected output path is exposed; real file creation/read-back is bridged to
// the disposable root, and the product's checkPath/save code still runs.
async function emulateNativeSave(page, { scratch, targetVault }) {
  const file = path.join(scratch, 'recovery-kit.html');
  await page.exposeFunction('guidedKitIO', async (op, bytes) => {
    if (op === 'write' && Array.isArray(bytes) && bytes.length > 0 && bytes.length <= 65_536
      && bytes.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      await writeFile(file, Buffer.from(bytes), { flag: 'wx', mode: 0o600, flush: true });
      return null;
    }
    if (op === 'read') return [...await readFile(file)];
    throw new Error('Unexpected fixture filesystem operation');
  });
  await page.evaluate(({ scratch, targetVault, file }) => {
    app.vault.adapter.getBasePath = () => targetVault;
    const load = window.require;
    const missing = () => Object.assign(new Error('fixture path not found'), { code: 'ENOENT' });
    const electron = { remote: { dialog: { showSaveDialog: ({ title, defaultPath }) => new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      Object.assign(dialog.style, { color: 'var(--text-normal)', background: 'var(--background-primary)', border: '1px solid var(--background-modifier-border)',
        borderRadius: '12px', padding: '24px', width: 'min(480px, 90vw)' });
      const add = (tag, text) => Object.assign(dialog.appendChild(document.createElement(tag)), { textContent: text });
      add('h2', title);
      add('p', 'Simulated system save dialog');
      add('p', defaultPath.split('/').at(-1));
      const save = add('button', 'Save');
      save.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        dialog.close(); dialog.remove(); resolve({ canceled: false, filePath: file });
      });
      dialog.addEventListener('cancel', () => { dialog.remove(); resolve({ canceled: true }); });
      document.body.appendChild(dialog);
      dialog.showModal();
    }) } } };
    const fs = {
      realpath: async (name) => { if ([scratch, targetVault].includes(name)) return name; throw missing(); },
      lstat: async () => { throw missing(); },
      async open(name, flags) {
        if (name !== file) throw missing();
        if (flags === 'wx') return { writeFile: (bytes) => window.guidedKitIO('write', [...bytes]), async sync() {}, async close() {} };
        if (typeof flags !== 'number') throw new Error('fixture read flags');
        const bytes = await window.guidedKitIO('read');
        return { async close() {}, async stat() { return { isFile: () => true }; },
          async read(dest, offset, length, position) {
            const chunk = bytes.slice(position, position + length); dest.set(chunk, offset); return { bytesRead: chunk.length };
          } };
      },
    };
    window.require = (name) => {
      if (name === 'electron') return electron;
      if (name === 'fs/promises') return fs;
      if (name === 'fs') return { constants: { O_RDONLY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 2 } };
      if (name === 'path') return { ...load('path'), relative(from, to) {
        const split = (p) => p.split('/').filter(Boolean);
        const a = split(from), b = split(to);
        let common = 0;
        while (common < a.length && common < b.length && a[common] === b[common]) common += 1;
        return [...Array(a.length - common).fill('..'), ...b.slice(common)].join('/');
      } };
      if (name === 'os') return { homedir: () => scratch };
      if (name === 'process') return { env: {} };
      return load(name);
    };
  }, { scratch, targetVault, file });
  return file;
}

async function button(page, name) {
  const locator = page.getByRole('button', { name, exact: true });
  await locator.waitFor(timeout);
  return locator;
}
async function heading(page, name) {
  await page.getByText(name, { exact: true }).and(page.locator('.modal-title, h2')).waitFor(timeout);
}
// Default unlock method: no PIN. The sheet shows one sentence and the button.
async function addDevice(page, label) {
  if (await page.locator('.modal input[type=password]').count() !== 0) throw new Error('Default setup asked for a PIN');
  await (await button(page, `Add this ${label}`)).click(timeout);
}
async function noUnlockPrompt(page) {
  if (await page.getByText('Unlock this device', { exact: true }).count() !== 0) throw new Error('Default method asked for a PIN');
}
async function command(page, id) {
  if (!await page.evaluate((name) => app.commands.executeCommandById(`cyberbaser:${name}`), id)) throw new Error(`Missing command ${id}`);
}

export async function guidedWalkthrough({ chromium, node, call, openObsidian, decodePng, shot, record, assert, step }) {
  const actions = { computer: [], phone: [], publish: [], refusal: [] };
  const budgets = { computer: 5, phone: 4, publish: 5, refusal: 4 };
  record.ownerActions = actions;
  record.linkDelivery = VIA_HASH ? { mode: 'url-hash', deliveries: hashDeliveries } : { mode: 'obsidian-protocol' };
  async function act(flow, name, perform) {
    actions[flow].push(name);
    step(name, { ownerAction: flow });
    if (actions[flow].length > budgets[flow]) throw new Error(`${flow} exceeds its ${budgets[flow]}-action budget`);
    return perform();
  }
  const removed = await call('substituted-genesis');
  assert('substituting a different fixture genesis does not pin it', removed.reason === 'claim-invalid-proof' && removed.ringState === 'uninitialized');
  const browser = await chromium.launch({ chromiumSandbox: true });
  try {
    const ordinary = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await ordinary.goto(node.ordinaryLogin);
    await ordinary.goto(`${node.origin}/owner/devices`);
    await heading(ordinary, SETUP);
    assert('ordinary browser points to the app, with no Add this computer action or terminal instruction',
      await ordinary.getByText('Open the Cyberbaser app on your computer to set up publishing.', { exact: false }).isVisible()
      && await ordinary.getByRole('button', { name: 'Add this computer' }).count() === 0
      && !/terminal|ring-import/u.test(await ordinary.locator('main').innerText()));
    await shot('01-browser-guidance', ordinary);
    await ordinary.close();

    const consolePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let openedLink;
    await consolePage.exposeFunction('cyberbaserDesktop', async (payload) => { openedLink = await call('click', { payload }); });
    await act('computer', 'Open Cyberbaser', async () => {
      const { socket, token } = await call('open');
      await consolePage.route(`${node.origin}/**`, async (route) => {
        const request = route.request();
        await route.fulfill(await throughBridge(socket, request.url(), { method: request.method(),
          headers: await request.allHeaders(), body: request.postDataBuffer() }));
      });
      // Playwright routes only the initial request in a redirect chain. Redeem
      // over the real bridge and carry the cookie into the fresh browser, so
      // the console GET also stays on that same private channel.
      const signIn = await throughBridge(socket, `${node.origin}/owner/sign-in?token=${token}`);
      const cookie = /^([^=;]+)=([^;]+)/u.exec(signIn.headers['set-cookie'] ?? '');
      if (signIn.status !== 303 || signIn.headers.location !== '/owner/devices' || !cookie) throw new Error('Private console sign-in failed');
      await consolePage.context().addCookies([{ name: cookie[1], value: cookie[2], url: node.origin, httpOnly: true }]);
      const response = await consolePage.goto(`${node.origin}/owner/devices`);
      if (response?.status() !== 200 || consolePage.url() !== `${node.origin}/owner/devices`) throw new Error('Private console sign-in did not reach Devices');
    });
    await heading(consolePage, SETUP);
    assert('desktop console has one setup prompt and no ordinary-browser instruction',
      await consolePage.locator('.publishing-setup').count() === 1 && !await consolePage.locator('#publishing-setup-browser').isVisible());
    await shot('02-desktop-console', consolePage);
    await consolePage.locator('#add-this-computer').evaluate((el) => el.click());
    assert('a synthetic console click does not invoke the helper', !openedLink);
    await act('computer', 'Click Add this computer in the console', async () => {
      const add = await button(consolePage, 'Add this computer');
      await add.click(timeout);
      // The element stays disabled while the injected binding is pending.
      await consolePage.waitForFunction(() => !document.querySelector('#add-this-computer').disabled, null, timeout);
      if (!openedLink || new URL(openedLink).hostname !== 'cyberbaser-setup') throw new Error('Helper did not deliver a setup link');
    });

    const desktop = await openObsidian(false);
    const kitFile = await emulateNativeSave(desktop, node);
    await dispatchObsidian(desktop, openedLink);
    openedLink = undefined;
    await heading(desktop, 'Add this computer to Pairing rehearsal');
    await shot('03-add-computer', desktop);
    await act('computer', 'Add this computer in Obsidian', () => addDevice(desktop, 'computer'));
    await heading(desktop, 'Save your recovery kit');
    assert('the ring does not exist before saving the kit', (await call('ring')).ringState === 'uninitialized');
    await shot('04-recovery-kit', desktop);
    await act('computer', 'Click Save recovery kit', async () => { await (await button(desktop, 'Save recovery kit…')).click(timeout); });
    await desktop.locator('dialog[open]').waitFor(timeout);
    await shot('05-save-dialog-simulated', desktop);
    await act('computer', 'Confirm the save dialog', async () => { await (await button(desktop, 'Save')).click(timeout); });
    await heading(desktop, 'Publishing is ready');
    await shot('06-publishing-ready', desktop);
    const firstRing = await call('ring');
    const firstDevice = await desktop.evaluate(() => app.plugins.plugins.cyberbaser.controller.ring.refresh());
    assert('the gatekeeper pinned the exact genesis accepted by this computer', firstRing.ringState === 'pinned' && firstRing.devices === 1
      && firstRing.head.seq === 0 && firstDevice.active && firstDevice.state.head.hash === firstRing.head.hash);
    const kit = await lstat(kitFile);
    assert('a private recovery file was written outside the vault', kit.isFile() && (kit.mode & 0o777) === 0o600 && kit.size > 0);
    assert('a second first-device claim is refused after pinning', await call('second-claim') === 'genesis-already-pinned');
    assert('first computer finishes in five actions', actions.computer.length === 5);

    await consolePage.reload();
    assert('the pinned console has no setup card or ready badge', await consolePage.locator('.publishing-setup').count() === 0
      && !/Publishing is ready|Publishing isn't set up yet/u.test(await consolePage.locator('main').innerText()));
    const phoneLink = consolePage.getByRole('link', { name: 'Add a phone', exact: true });
    assert('Devices offers a plain secret-free Obsidian phone link', await phoneLink.getAttribute('href') === 'obsidian://cyberbaser-add-phone');
    await shot('07-devices-after-pin', consolePage);

    await act('publish', 'Close the ready sheet', async () => { await (await button(desktop, 'Later')).click(timeout); });
    await desktop.evaluate(async ({ note }) => {
      await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath(note), { state: { mode: 'source' } });
      const editor = app.workspace.activeLeaf.view.editor;
      editor.setValue(editor.getValue().replace('red folder', 'green binder'));
    }, { note: node.path });
    await act('publish', 'Open Send or publish', () => command(desktop, 'send'));
    await shot('08-send-or-publish', desktop);
    await act('publish', 'Publish to your site', async () => { await (await button(desktop, 'Publish to your site')).click(timeout); });
    const approve = await button(desktop, 'Approve and publish');
    assert('a job waiting for approval has not pushed', (await call('forge')).pushes === 0);
    assert('Obsidian displays the exact removed and added words before signing',
      (await desktop.locator('.cyberbaser-words-preview del').allTextContents()).join(' ').includes('red folder')
      && (await desktop.locator('.cyberbaser-words-preview ins').allTextContents()).join(' ').includes('green binder'));
    await shot('11-review-exact-change', desktop);
    await act('publish', 'Approve the exact change', async () => { await approve.click(timeout); });
    await desktop.getByText(/^Approved\./u).waitFor(timeout);
    await noUnlockPrompt(desktop);
    await shot('13-approval-complete', desktop);
    let forge;
    for (let i = 0; i < 80; i += 1) {
      forge = await call('forge');
      if (forge.count > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert('the gatekeeper pushed one commit with the exact expected bytes and only the expected note',
      forge.pushes === 1 && forge.count === 1 && forge.changed === node.path && forge.exact, forge);
    await act('publish', 'Close the approval result', async () => { await (await button(desktop, 'Done')).click(timeout); });

    // Playwright models the OS link dispatch, not the site's action. Only an
    // actual click on the visible console link can trigger it.
    await consolePage.evaluate(() => {
      document.querySelector('a.device-phone-link').addEventListener('click', (event) => {
        if (event.isTrusted) { event.preventDefault(); window.fixtureOpenedLink = event.currentTarget.href; }
      });
    });
    const phone = await openObsidian(true);
    const phoneTrigger = async () => {
      await phoneLink.click(timeout);
      const link = await consolePage.evaluate(() => { const value = window.fixtureOpenedLink; delete window.fixtureOpenedLink; return value; });
      if (link !== 'obsidian://cyberbaser-add-phone') throw new Error('Expected phone OS link from a Devices click');
      await dispatchObsidian(desktop, link);
    };
    await act('phone', 'Click Add a phone in Devices', phoneTrigger);
    const qr = desktop.getByRole('img', { name: 'QR code for adding your phone' });
    await qr.waitFor(timeout);
    await shot('14-phone-qr', desktop);
    const qrScreen = await shot('15-phone-qr-decode', qr);
    const link = decodePng(qrScreen);
    assert('an independent decoder reads the join protocol from the rendered QR pixels', link && new URL(link).hostname === 'cyberbaser-join');
    await act('phone', 'Scan and open the QR on the phone', () => dispatchObsidian(phone, link));
    await phone.locator('.modal-title').filter({ hasText: /^Add this phone to /u }).waitFor(timeout);
    await shot('16-add-phone', phone);
    await act('phone', 'Add this phone in Obsidian', () => addDevice(phone, 'phone'));
    await heading(phone, 'Waiting for your computer');
    await shot('17-phone-waiting', phone);
    await heading(desktop, 'Add “Phone” to your key ring?');
    await shot('18-confirm-phone', desktop);
    await act('phone', 'Confirm the phone on this computer', async () => { await (await button(desktop, 'Add')).click(timeout); });
    await heading(desktop, PHONE_ADDED);
    await noUnlockPrompt(desktop);
    await heading(phone, PHONE_ADDED);
    await shot('20-phone-added-desktop', desktop);
    await shot('21-phone-added-mobile', phone);
    const joined = await call('ring');
    assert('four actions add one ring signer to the same pinned genesis', actions.phone.length === 4 && joined.devices === 2
      && joined.head.ringId === firstRing.head.ringId && joined.head.seq === firstRing.head.seq + 1);

    await act('refusal', 'Close the successful phone join sheet', async () => { await (await button(desktop, 'Done')).click(timeout); });
    await act('refusal', 'Show a fresh QR for the expiry check', phoneTrigger);
    await qr.waitFor(timeout);
    const expired = decodePng(await shot('22-expiry-qr-decode', qr));
    assert('the expiry check uses a distinct QR, not replay of the completed join', expired && expired !== link);
    await call('advance-pairing-clock');
    // A fresh browser profile gives the expired QR a genuinely unpaired device.
    const expiry = await openObsidian(true);
    await act('refusal', 'Open the now-expired QR on an unpaired phone', () => dispatchObsidian(expiry, expired));
    await expiry.locator('.modal-title').filter({ hasText: /^Add this phone to /u }).waitFor(timeout);
    await act('refusal', 'Try to add the phone with the expired QR', () => addDevice(expiry, 'phone'));
    await expiry.getByText('This code expired. Your computer shows a fresh one.', { exact: true }).waitFor(timeout);
    await shot('23-expired-phone-qr', expiry);
    const end = await call('ring');
    assert('the refusal leaves the ring untouched and no additional push', end.head.hash === joined.head.hash && end.devices === joined.devices
      && (await call('forge')).pushes === 1);
    await consolePage.reload();
    await consolePage.getByText('Phone', { exact: true }).waitFor(timeout);
    await shot('24-devices-after-phone', consolePage);
  } finally { await browser.close(); }
}
