import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';
import { siteLayout } from '../../apps/owner-alpha/src/sites/registry.js';
import { ownerConfigFromSetup } from '../../apps/owner-alpha/src/first-run.js';
import { siteSetupLayout } from '../../apps/owner-alpha/src/sites/host.js';
import { desktopAction, isDesktopActionLine, sitePorts } from '../src/setup-browser.js';
import { invitationPage, inviteOwnerAction, ownerInvitationLinks } from '../src/setup-invite.js';
import { reconcileSiteConfigs, validateSiteConfig } from '../src/platform/container-sites.js';

const roots = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTree(root); });
const code = `cb1.${'a'.repeat(40)}.${'b'.repeat(32)}.${'C'.repeat(43)}`;
const publisher = 'd'.repeat(64);
const claim = 'e'.repeat(64);
const site = { slug: 'cyberchief', label: 'Cyberchief', layout: 'cell', state: 'setting-up', ports: { owner: 4519, reader: 4520 },
  publisher: null, owners: [], runner: 'node-render', repository: 'cybersader/cyberchief', createdAt: 0 };

test('the console page may ask only to add this computer or invite one named site', () => {
  expect(desktopAction('add-this-computer')).toBe('add-this-computer');
  expect(desktopAction(JSON.stringify({ action: 'invite-owner', site: 'cyberchief' }))).toBe('invite-owner cyberchief');
  for (const bad of [{ action: 'invite-owner', site: 'Cyber Chief' }, { action: 'invite-owner', site: 'a;rm' },
    { action: 'invite-owner', site: 'cyberchief', extra: 1 }, { action: 'invite-owner' }, { action: 'other', site: 'x' }]) {
    expect(desktopAction(JSON.stringify(bad))).toBeNull();
  }
  expect(isDesktopActionLine('invite-owner cyberchief')).toBe(true);
  expect(isDesktopActionLine('invite-owner ../x')).toBe(false);
  expect(sitePorts(4517)).toEqual(Array.from({ length: 16 }, (_, i) => 4519 + i));
});

test('an owner invitation is one setup link, in app and browser-workspace forms, with a QR code', () => {
  const links = ownerInvitationLinks({ code, publisher, claim, name: 'Cyberchief' });
  expect(links.app).toBe(`obsidian://cyberbaser-setup?p=${encodeURIComponent(code)}&g=${publisher}&k=${claim}&n=Cyberchief`);
  expect(links.browser).toBe(`#cyberbaser-setup=${links.app.split('?')[1]}`);
  const html = invitationPage({ links, siteName: 'Cyberchief', expiresAt: Date.UTC(2026, 10, 29, 12, 30) });
  expect(html).toContain('<svg class="qr"');
  expect(html).toContain('Copy link');
  expect(html).toContain("default-src 'none'");
  expect(html).not.toMatch(/[·•∙]/u);
  expect(() => ownerInvitationLinks({ code, publisher, claim: undefined, name: 'x' })).toThrow();
});

test('Invite owner combines that site’s pairing code with its own gatekeeper claim', async () => {
  const calls = [];
  const shown = [];
  const notices = [];
  const now = 1_000_000;
  const session = {
    async admin(envelope) { calls.push(['admin', envelope.action, envelope.site]); return { ok: true, requestId: envelope.requestId, code, expiresAt: now + 30 * 60_000, label: 'Cyberchief' }; },
    async publisher(action, slug) { calls.push(['publisher', action, slug]); return { publisher, claim, expiresAt: now + 30 * 60_000 }; },
  };
  const request = (action) => ({ v: 1, action, id: 'x', port: 4517, generation: 'g', requestId: 'r'.repeat(43) });
  const act = inviteOwnerAction({ session, request, checkCurrent: async () => {}, signal: new AbortController().signal, clock: () => now,
    desktop: { showInvitation: async ({ html }) => shown.push(html), notice: async (text) => notices.push(text) }, cooldownMs: 0 });
  await act('invite-owner cyberchief');
  expect(calls).toEqual([['admin', 'issue-invitation', 'cyberchief'], ['publisher', 'ring-claim-open', 'cyberchief']]);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain('Invite the owner of Cyberchief');
  expect(notices).toEqual([]);
  // A site whose owner is already set refuses a second first-device claim.
  session.publisher = async () => { throw new Error('genesis-already-pinned'); };
  await act('invite-owner cyberchief');
  expect(notices).toEqual(['cyberchief already has an owner. Ask them to add devices from their own app.']);
  expect(shown).toHaveLength(1);
  await act('invite-owner Bad');
  expect(calls).toHaveLength(3); // the bad name never reached the server
});

test('an added site config may name only that site’s own paths', () => {
  const layout = siteSetupLayout(site);
  const { config } = ownerConfigFromSetup({ repository: 'cybersader/cyberchief', forgeApp: { clientId: 'Iv1.synthetic' },
    notes: { branch: 'main', detected: null }, website: { source: 'private' } }, { ...layout, publisherSocket: siteLayout(site).publisherSocket });
  const bytes = (value) => Buffer.from(JSON.stringify(value));
  expect(validateSiteConfig(bytes(config), site).workspace.root).toBe('.workspace/sites/cyberchief/owner-alpha');
  const first = siteLayout({ ...site, slug: 'site-1', layout: 'legacy', ports: { owner: 4517, reader: 4518 } });
  for (const change of [
    (c) => { c.repository.checkout = first.checkout; },
    (c) => { c.publisher.socketPath = first.publisherSocket; },
    (c) => { c.forgeAccess.stateDirectory = first.publisherForge; },
    (c) => { c.iroh.stateDirectory = first.iroh; },
    (c) => { c.workspace = { root: '.workspace/owner-alpha', store: '.workspace/owner-alpha/store', site: '.workspace/owner-alpha/site', cache: '.workspace/owner-alpha/cache' }; },
    (c) => { c.repository.remote.url = 'https://github.com/someone/else.git'; },
  ]) {
    const copy = structuredClone(config);
    change(copy);
    expect(() => validateSiteConfig(bytes(copy), site)).toThrow();
  }
});

test('the reconciler copies the registry and each added site config to the publisher', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'cb-sites-reconcile-'));
  roots.push(base);
  const source = path.join(base, 'node-config');
  const destination = path.join(base, 'publisher-config');
  await mkdir(path.join(source, 'sites', 'cyberchief'), { recursive: true, mode: 0o700 });
  await mkdir(destination, { mode: 0o700 });
  const uid = process.getuid(), gid = process.getgid();
  const options = { source, destination, nodeUid: uid, publisherUid: uid, gid };
  expect(await reconcileSiteConfigs(options)).toBe('single-site');
  const legacy = { ...site, slug: 'site-1', label: 'First site', layout: 'legacy', state: 'ready', ports: { owner: 4517, reader: 4518 }, repository: null };
  await writeFile(path.join(source, 'sites.json'), JSON.stringify({ v: 1, nextPort: 4521, sites: [legacy, site] }), { mode: 0o600 });
  const first = await reconcileSiteConfigs(options);
  expect(JSON.parse(await readFile(path.join(destination, 'sites.json'), 'utf8')).sites).toHaveLength(2);
  const { config } = ownerConfigFromSetup({ repository: 'cybersader/cyberchief', forgeApp: { clientId: 'Iv1.synthetic' },
    notes: { branch: 'main', detected: null }, website: { source: 'private' } }, { ...siteSetupLayout(site), publisherSocket: siteLayout(site).publisherSocket });
  await writeFile(path.join(source, 'sites', 'cyberchief', 'owner-alpha.json'), JSON.stringify(config), { mode: 0o600 });
  expect(await reconcileSiteConfigs(options)).not.toBe(first);
  const copy = path.join(destination, 'sites', 'cyberchief', 'owner-alpha.json');
  expect(JSON.parse(await readFile(copy, 'utf8')).listen.port).toBe(4519);
  expect((await stat(copy)).mode & 0o777).toBe(0o600);
  // A config pointing at the first site's checkout is never copied.
  await writeFile(path.join(source, 'sites', 'cyberchief', 'owner-alpha.json'),
    JSON.stringify({ ...config, repository: { ...config.repository, checkout: '/var/lib/cyberbaser-shared/notes/notes' } }), { mode: 0o600 });
  await expect(reconcileSiteConfigs(options)).rejects.toThrow();
  expect(JSON.parse(await readFile(copy, 'utf8')).repository.checkout).toBe(siteLayout(site).checkout);
});
