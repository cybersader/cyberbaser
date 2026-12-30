import { expect, test } from 'bun:test';
import { createRenderGate, isBrowserRuntime, persistStorageOnce, readHashPayload, takeHashPayload } from '../src/core/browser-runtime.js';
import { phoneLink, setupFromLink } from '../src/core/setup-link.js';

const CODE = `cb1.ticket123.${'1'.repeat(32)}.${Buffer.alloc(32, 3).toString('base64url')}`;
const HEX = (byte) => byte.repeat(32);
const setupQuery = new URLSearchParams({ p: CODE, g: HEX('ab'), k: HEX('cd'), n: 'Test site' }).toString();

function page(hash, { pathname = '/workspace', search = '?x=1', protocol = 'https:' } = {}) {
  const calls = [];
  const location = { protocol, pathname, search, hash };
  const history = { state: { keep: true }, replaceState(state, title, url) {
    calls.push([state, title, url]);
    location.hash = '';
  } };
  return { location, history, calls };
}

test('a setup payload in the address parses with the same validator as the obsidian:// link', () => {
  const { params, action } = readHashPayload(`#cyberbaser-setup=${setupQuery}`);
  expect(action).toBe('cyberbaser-setup');
  const fromHash = setupFromLink(params, false);
  const fromProtocol = setupFromLink({ action: 'cyberbaser-setup', ...Object.fromEntries(new URLSearchParams(setupQuery)) }, false);
  expect(fromHash).toEqual(fromProtocol);
  expect(fromHash).toMatchObject({ code: CODE, publisher: HEX('ab'), claim: HEX('cd'), siteName: 'Test site', phone: false });
});

test('a join payload carries the phone link query unchanged', () => {
  const link = phoneLink({ code: CODE, publisher: HEX('ab'), fingerprint: HEX('ef'), secret: HEX('12'), siteName: 'Test site' });
  const query = link.slice('obsidian://cyberbaser-join?'.length);
  const payload = readHashPayload(`#cyberbaser-join=${query}`);
  expect(payload.action).toBe('cyberbaser-join');
  expect(setupFromLink(payload.params, true)).toMatchObject({ phone: true, fingerprint: HEX('ef'), secret: HEX('12') });
});

test('malformed payloads are recognised (so they are stripped) but carry no params', () => {
  for (const hash of ['#cyberbaser-setup=', `#cyberbaser-setup=${setupQuery}&p=again`, `#cyberbaser-setup=${setupQuery}&action=x`,
    `#cyberbaser-setup=${setupQuery}&=v`, `#cyberbaser-setup=${'a'.repeat(5000)}`]) {
    expect(readHashPayload(hash)).toEqual({ action: 'cyberbaser-setup', params: null });
  }
  // Well-formed but not a valid setup link: the shared validator refuses it.
  const { params } = readHashPayload('#cyberbaser-setup=p=cb1.bad&g=zz');
  expect(setupFromLink(params, false)).toBeNull();
});

test('other fragments are ignored and left in place', () => {
  for (const hash of ['', '#', '#token=abc&rooms=x', '#cyberbaser-setup', '#cyberbaser-setupx=1', '#cyberbaser-add-phone=p=1', '#x#cyberbaser-setup=p=1']) {
    const fake = page(hash);
    expect(takeHashPayload(fake)).toBeNull();
    expect(fake.calls).toEqual([]);
    expect(fake.location.hash).toBe(hash);
  }
});

test('the payload is stripped from the address at once, keeping path, query and history state', () => {
  for (const hash of [`#cyberbaser-setup=${setupQuery}`, '#cyberbaser-join=junk']) {
    const fake = page(hash);
    const payload = takeHashPayload(fake);
    expect(payload).not.toBeNull();
    expect(fake.calls).toEqual([[{ keep: true }, '', '/workspace?x=1']]);
    expect(fake.location.hash).toBe('');
  }
});

test('only a browser tab reads the address: desktop app:// and the mobile app are ignored', () => {
  expect(isBrowserRuntime({ location: { protocol: 'https:' }, platform: { isDesktopApp: true } })).toBe(true);
  expect(isBrowserRuntime({ location: { protocol: 'http:' }, platform: {} })).toBe(true);
  expect(isBrowserRuntime({ location: { protocol: 'app:' }, platform: { isDesktopApp: true } })).toBe(false);
  expect(isBrowserRuntime({ location: { protocol: 'capacitor:' }, platform: { isMobileApp: true } })).toBe(false);
  expect(isBrowserRuntime({ location: { protocol: 'http:' }, platform: { isMobileApp: true } })).toBe(false);
  expect(isBrowserRuntime({ location: undefined, platform: {} })).toBe(false);
});

test('persistent storage is asked for once and failures are ignored', async () => {
  let calls = 0;
  const ask = persistStorageOnce({ storage: { persist: () => { calls += 1; return Promise.reject(new Error('denied')); } } });
  ask(); ask(); ask();
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(() => persistStorageOnce({ storage: { persist: () => { throw new Error('no'); } } })()).not.toThrow();
  expect(() => persistStorageOnce({ storage: undefined })()).not.toThrow();
});

test('overlapping settings renders draw rows once, from the newest call', async () => {
  const gate = createRenderGate();
  const rows = [];
  const waits = [];
  const display = (label) => gate.run(() => new Promise((resolve) => waits.push(() => resolve(label))),
    (state) => { rows.length = 0; rows.push(`paired:${state}`, `ring:${state}`); });
  const first = display('old');
  const second = display('new');
  waits[1]();
  waits[0]();
  expect(await second).toBe(true);
  expect(await first).toBe(false);
  expect(rows).toEqual(['paired:new', 'ring:new']);
  // A hide while loading draws nothing.
  const third = display('late');
  gate.cancel();
  waits[2]();
  expect(await third).toBe(false);
  expect(rows).toEqual(['paired:new', 'ring:new']);
});
