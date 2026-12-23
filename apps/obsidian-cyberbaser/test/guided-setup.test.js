import { expect, test } from 'bun:test';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOwnerRing } from '../../owner-alpha/src/publisher/owner-ring.js';
import { createOwnerRingClient } from '../src/core/owner-ring.js';
import { memoryBackend } from '../src/core/device-store.js';
import { MIN_PIN_ITERATIONS } from '../src/core/pin-key.js';
import { createPinUnlockProvider } from '../src/core/pin-unlock.js';
import { checkKitWords, recoveryKitClipboardText, recoveryKitDocument, saveRecoveryKit } from '../src/core/recovery-kit.js';
import { outsideVaultDestination } from '../src/recovery-kit-save.js';
import { joinMac, phoneLink, setupFromLink, verifyJoinMac } from '../src/core/setup-link.js';
import { createTapGate } from '../src/core/tap.js';

const SITE = 'Test site';
const CODE = `cb1.ticket123.${'1'.repeat(32)}.${Buffer.alloc(32, 3).toString('base64url')}`;
const PIN = '12345678';
const STAMP = 1_800_000_000_000;
const date = new Date(STAMP);

async function fixture(run, { tamperView = () => false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-plugin-setup-'));
  let at = STAMP;
  try {
    const publisher = await createOwnerRing({ directory: path.join(root, 'owners'), checkpointDirectory: path.join(root, 'checkpoint'), now: () => at });
    const backend = memoryBackend();
    const scope = 'test';
    const relayed = [];
    let paired = false, proofCalls = 0;
    const ring = createOwnerRingClient({ backend, scope, tapGate: createTapGate((event) => event?.isFixtureTap), pinIterations: () => MIN_PIN_ITERATIONS,
      request: async (name, body) => {
        if (!paired) throw new Error('not-paired');
        relayed.push([name, structuredClone(body)]);
        if (name === 'claimOwnerRing') {
          proofCalls += 1;
          return publisher.ringClaim(body);
        }
        if (name === 'readOwnerRingPage') return publisher.ringPage(body);
        if (name === 'readOwnerRing') {
          const reply = await publisher.ringView(body);
          if (tamperView()) reply.body.head = { ...reply.body.head, hash: 'f'.repeat(64) };
          return reply;
        }
        throw new Error('unexpected command');
      } });
    const link = await publisher.openClaim();
    const prepare = (input = {}) => ring.prepareClaim({ ...link, pin: PIN, ...input }, { isFixtureTap: true }, async () => { paired = true; });
    await run({ ring, publisher, link, backend, relayed, prepare, scope, expire: () => { at = link.expiresAt; },
      proofCalls: () => proofCalls, paired: () => paired });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

function kitSaver(saved, { mutate = false } = {}) {
  return { choose: () => 'outside', checkPath: (value) => value, writeNew: (_, bytes) => { saved.push(bytes); },
    read: () => mutate ? new Uint8Array([0]) : saved.at(-1) };
}

test('guided PIN, cancel and bad readback produce no ring; verified save creates genesis and a signed view confirms it', async () => {
  await fixture(async (f) => {
    await expect(f.prepare({ pin: '1234' })).rejects.toMatchObject({ reason: 'ring-pin-invalid' });
    expect(f.paired()).toBe(false);
    const preparation = await f.prepare();
    expect(f.paired()).toBe(true);
    expect(await f.ring.identity()).toBeNull();
    expect(await f.publisher.status()).toMatchObject({ devices: 0 });
    expect(f.relayed).toEqual([]);
    expect(await f.ring.bootstrapWithClaim(preparation, () => false)).toBeNull();
    expect(await f.ring.identity()).toBeNull();
    const kit = await recoveryKitDocument({ recoveryKit: preparation.recoveryKit, siteName: SITE, date });
    await expect(f.ring.bootstrapWithClaim(preparation, () => saveRecoveryKit(kit, kitSaver([], { mutate: true })))).rejects.toThrow('kit-readback');
    expect(await f.ring.identity()).toBeNull();
    expect(await f.publisher.status()).toMatchObject({ devices: 0 });
    const saved = [];
    const result = await f.ring.bootstrapWithClaim(preparation, () => saveRecoveryKit(kit, kitSaver(saved)));
    expect(result.head.seq).toBe(0);
    expect(await f.ring.identity()).toMatchObject({ fingerprint: result.head.hash, joined: true, pendingClaim: false });
    expect(f.proofCalls()).toBe(1);
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(f.relayed)).not.toContain(f.link.claim);
    expect(JSON.stringify(f.relayed)).not.toContain(preparation.recoveryKit);
    expect(JSON.stringify(await f.backend.get(f.scope))).not.toContain(preparation.recoveryKit);
    expect(JSON.stringify(await f.backend.get(f.scope))).not.toContain(PIN);
    await expect(f.ring.bootstrapWithClaim(preparation, () => true)).rejects.toMatchObject({ reason: 'ring-already-configured' });
  });
});

test('authenticated expired-claim refusal discards genesis but keeps node pairing', async () => {
  await fixture(async (f) => {
    const preparation = await f.prepare();
    f.expire();
    await expect(f.ring.bootstrapWithClaim(preparation, () => true)).rejects.toMatchObject({ reason: 'ring-claim-refused' });
    expect(await f.ring.identity()).toBeNull();
    expect(f.paired()).toBe(true);
    expect((await f.publisher.status()).devices).toBe(0);
  });
});

test('altered signed view fails closed and a fresh valid view resumes without repeating the claim', async () => {
  let damaged = true;
  await fixture(async (f) => {
    const preparation = await f.prepare();
    await expect(f.ring.bootstrapWithClaim(preparation, () => true)).rejects.toMatchObject({ reason: 'ring-claim-unconfirmed' });
    expect(await f.ring.identity()).toMatchObject({ joined: false, pendingClaim: true });
    await expect(f.ring.refresh()).rejects.toMatchObject({ reason: 'ring-claim-unconfirmed' });
    damaged = false;
    await f.ring.resumeClaim();
    expect(await f.ring.identity()).toMatchObject({ joined: true, pendingClaim: false });
    expect(f.proofCalls()).toBe(1);
    const wrong = `cb-ring1.${f.publisher.publisher}.${'c'.repeat(64)}.${Buffer.alloc(32, 6).toString('base64url')}`;
    await expect(f.ring.addScanned(wrong, {})).rejects.toMatchObject({ reason: 'ring-code-wrong-ring' });
  }, { tamperView: () => damaged });
});

test('the offline kit and password manager copy preserve every key character and the same four ordered words', async () => {
  const recoveryKit = '0123456789abcdefABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrst_-';
  const kit = await recoveryKitDocument({ recoveryKit, siteName: SITE, date });
  expect(kit.html).toContain(`<code>${recoveryKit.match(/.{16}/gu).join('\n')}</code>`);
  expect(kit.html).toContain('<h2>Check words (you will enter these once)</h2>');
  expect(kit.html).toContain(`<ol>${kit.words.map(word => `<li>${word}</li>`).join('')}</ol>`);
  const text = recoveryKitClipboardText(kit);
  expect(text).toContain(SITE);
  expect(text.split('\n')).toContain(recoveryKit);
  expect(checkKitWords(kit.words, text.split('\n').at(-1))).toBe(true);
  expect(checkKitWords(kit.words, kit.words.join(', '))).toBe(true);
});

test('save path checks the current and other vaults, including aliases, and print checks the ordered words', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cb-kit-save-')));
  try {
    const vault = path.join(root, 'vault'), sync = path.join(root, 'sync'), alias = path.join(root, 'alias'), other = path.join(root, 'other');
    await fs.mkdir(vault);
    await fs.mkdir(sync);
    await fs.mkdir(path.join(other, '.obsidian'), { recursive: true });
    await fs.symlink(vault, alias, 'dir');
    for (const bad of [vault, sync, alias, other]) await expect(outsideVaultDestination(path.join(bad, 'kit.html'), { fs, path, roots: [vault, sync] }))
      .rejects.toThrow('kit-in-vault');
    expect(await outsideVaultDestination(path.join(root, 'kit.html'), { fs, path, roots: [vault, sync] })).toBe(path.join(root, 'kit.html'));
    const kit = await recoveryKitDocument({ recoveryKit: 'c'.repeat(64), siteName: '<Study>', date });
    expect(kit.html).toContain('&lt;Study&gt;');
    expect(checkKitWords(kit.words, kit.words.join(' '))).toBe(true);
    expect(checkKitWords(kit.words, kit.words.slice(1).join(' '))).toBe(false);
    expect(checkKitWords(kit.words, ['wrong', ...kit.words.slice(1)].join(' '))).toBe(false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('guided link parsing and phone MAC bind the ring, gatekeeper and recipient key', async () => {
  const publisher = 'a'.repeat(64), fingerprint = 'b'.repeat(64), secret = 'c'.repeat(64);
  const publicKey = Buffer.alloc(32, 9).toString('base64url');
  const link = phoneLink({ code: CODE, publisher, fingerprint, secret });
  const params = Object.fromEntries(new URL(link).searchParams);
  expect(setupFromLink(params, true)).toMatchObject({ publisher, fingerprint, secret, phone: true });
  expect(setupFromLink({ ...params, p: 'invalid' }, true)).toBeNull();
  expect(setupFromLink({ p: CODE, g: publisher, k: secret, n: SITE })).toMatchObject({ publisher, claim: secret, siteName: SITE, phone: false });
  const input = { publisher, fingerprint, secret, publicKey };
  const mac = await joinMac(input);
  expect(await verifyJoinMac({ ...input, mac })).toBe(true);
  for (const name of ['publisher', 'fingerprint', 'secret']) expect(await verifyJoinMac({ ...input, [name]: 'f'.repeat(64), mac })).toBe(false);
  expect(await verifyJoinMac({ ...input, publicKey: Buffer.alloc(32, 8).toString('base64url'), mac })).toBe(false);
});


test('scan a phone link, reject substitution, then use the existing device PIN to sign the join', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-plugin-phone-'));
  try {
    const gatekeeper = await createOwnerRing({ directory: path.join(root, 'owners'), checkpointDirectory: path.join(root, 'checkpoint'), now: () => STAMP });
    let pending = null, substitute = false, pinRequests = 0;
    const request = async (name, body) => {
      if (name === 'readOwnerRing') return gatekeeper.ringView(body);
      if (name === 'readOwnerRingPage') return gatekeeper.ringPage(body);
      if (name === 'claimOwnerRing') return gatekeeper.ringClaim(body);
      if (name === 'updateOwnerRing') return gatekeeper.ringUpdate(body.entry);
      if (name === 'openRingJoin') return { code: CODE, expiresAt: STAMP + 300_000 };
      if (name === 'submitRingJoin') { pending = body; return { ok: true }; }
      if (name === 'readRingJoin') return { request: substitute ? { ...pending, publicKey: Buffer.alloc(32, 14).toString('base64url') } : pending };
      throw new Error('unexpected command');
    };
    const asDevice = () => createOwnerRingClient({ backend: memoryBackend(), scope: 'device', request, now: () => STAMP,
      pinIterations: () => MIN_PIN_ITERATIONS, tapGate: createTapGate((event) => event.fixture === true),
      unlockProvider: createPinUnlockProvider({ prompt: async () => { pinRequests += 1; return PIN; } }) });
    const tap = () => ({ fixture: true });
    const desktop = asDevice(), phone = asDevice();
    const ticket = await desktop.prepareClaim({ ...await gatekeeper.openClaim(), pin: PIN }, tap(), async () => {});
    await desktop.bootstrapWithClaim(ticket, () => true);
    const invite = await desktop.openPhoneInvite(SITE);
    const link = setupFromLink(Object.fromEntries(new URL(invite.link).searchParams), true);
    expect(link.siteName).toBe(SITE);
    await phone.beginGuidedJoin({ ...link, pin: PIN }, tap(), async () => {});
    await phone.submitPhoneJoin(link);
    expect(JSON.stringify(pending)).not.toContain(link.secret);
    substitute = true;
    await expect(desktop.waitPhone(invite)).rejects.toMatchObject({ reason: 'ring-join-unverified' });
    await expect(desktop.addPhone(invite, tap())).rejects.toMatchObject({ reason: 'ring-join-unverified' });
    expect(pinRequests).toBe(0);
    expect((await gatekeeper.status()).devices).toBe(1);
    substitute = false;
    expect(await desktop.waitPhone(invite)).toBe(true);
    expect((await phone.refresh()).active).toBe(false);
    await desktop.addPhone(invite, tap());
    expect(pinRequests).toBe(1);
    expect((await phone.refresh()).active).toBe(true);
    expect((await gatekeeper.status()).devices).toBe(2);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
