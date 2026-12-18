import { afterEach, expect, test } from 'bun:test';
import { consoleHandoff, enrollmentFrame, HANDOFF_MS, signConsoleCertificate, signConsoleRevocation,
  signRegistrationGrant } from '../../../packages/signed-intent/src/index.js';
import { authBrowser, connectPublisher, openStore, service } from './auth-fixture.js';
import { b64, cleanup, device, entry, fixture, host, other, passkey, token } from './enrollment-fixture.js';
import { authenticator } from './passkey-authenticator.js';

afterEach(cleanup);

async function pinned() {
  const f = await fixture({ provider: passkey });
  const publisher = await connectPublisher(f);
  const { store } = await openStore(f, publisher);
  const app = await service(f, { publisher, store });
  await app.begin(await f.prepare());
  await app.request('register');
  const { G } = (await f.read('pending')).data.candidates[0].attempt;
  await f.gate.approve({ G, signature: await signRegistrationGrant(host.cryptoKey, G) });
  const auth = await authenticator(G.userHandle);
  const registration = auth.register((await app.post('register')).json());
  const authentication = auth.get((await app.post('assertion', { registration })).json());
  expect((await app.post('finish', { authentication })).status).toBe(200);
  await app.request('confirm');
  expect((await app.post('confirm')).json().browser).toBe(true);
  return { f, app, auth, plugin: authBrowser(app.socket) };
}

async function handoff(app, mode, auth) {
  await app.request('browser');
  let options = (await app.post(mode)).json();
  if (mode === 'create') {
    auth = await authenticator(options.user.id, token(91));
    options = (await app.post('attest', { registration: auth.register(options) })).json();
  }
  const result = mode === 'targets' ? await app.post('lost', { credentialIdHash: options[0].credentialIdHash })
    : await app.post('prove', { authentication: auth.get(options) });
  expect(result.status).toBe(200);
  const data = result.json();
  expect(data.rendezvousId).toMatch(/^[\w-]{22}$/u);
  return { ...data, auth };
}
async function inboxProof(plugin, signer = device) {
  const proof = (await plugin.request('rendezvous/challenge')).json();
  const bytes = enrollmentFrame('cyberbaser.console-pending.v1', proof);
  return { challenge: proof.challenge, keyId: signer.keyId, signature: b64(await crypto.subtle.sign('Ed25519', signer.cryptoKey, bytes)) };
}
async function signed(f, { request }, signer = device) {
  const certificate = consoleHandoff(request, signer.keyId, f.clock.at);
  const sign = request.action === 'allow' ? signConsoleCertificate : signConsoleRevocation;
  return { kind: 'cyberbaser.console-cert.v1', action: request.action, certificate, signature: await sign(signer.cryptoKey, certificate) };
}
const poll = (app, { rendezvousId, csrf }, headers) => app.post('rendezvous/status', { rendezvousId }, { 'x-csrf-token': csrf, ...headers });
const deliver = (plugin, { rendezvousId }, reply) => plugin.post('rendezvous/deliver/' + rendezvousId, { reply });
const certify = (app, { csrf }, reply) => app.post('certify', { reply: JSON.stringify(reply) }, { 'x-csrf-token': csrf });

test('one-use signed discovery, authenticated delivery and isolated consumption never replace certification', async () => {
  const { f, app, auth, plugin } = await pinned();
  const item = await handoff(app, 'initial', auth);
  const second = authBrowser(app.socket);
  const another = await handoff(second, 'create');
  const stranger = authBrowser(app.socket);
  expect((await plugin.request('rendezvous/pending/' + item.rendezvousId)).status).toBe(403);
  expect((await plugin.post('rendezvous/pending', {})).status).toBe(403);
  expect((await plugin.post('rendezvous/pending', await inboxProof(plugin, other))).status).toBe(403);
  const proof = await inboxProof(plugin);
  const inbox = (await plugin.post('rendezvous/pending', proof)).json();
  expect(inbox.pending).toEqual([item, another].map(({ request, rendezvousId, comparison }) => ({ request, rendezvousId, comparison })));
  expect((await plugin.post('rendezvous/pending', proof)).status).toBe(403);
  for (const headers of [{ origin: null }, { 'x-csrf-token': null }, { 'x-csrf-token': another.csrf }, { 'sec-fetch-site': 'cross-site' }]) {
    expect((await poll(app, item, headers)).status).toBe(403);
  }
  expect((await poll(app, { ...item, rendezvousId: another.rendezvousId })).status).toBe(403);
  expect((await poll(app, item)).json()).toEqual({ ready: false });
  const reply = await signed(f, item);
  expect((await deliver(plugin, another, reply)).status).toBe(403);
  expect((await deliver(plugin, item, await signed(f, item, other))).status).toBe(403);
  expect((await deliver(plugin, item, { ...reply, signature: 'x'.repeat(8192) })).status).toBe(403);
  expect((await deliver(plugin, { rendezvousId: 'x'.repeat(22) }, reply)).status).toBe(403);
  expect((await poll(app, item)).json()).toEqual({ ready: false });
  const deliveries = await Promise.all([deliver(plugin, item, reply), deliver(plugin, item, reply)]);
  expect(deliveries.map(r => r.status).sort()).toEqual([200, 403]);
  expect((await poll(second, item)).status).toBe(403);
  expect((await poll(stranger, item)).status).toBe(403);
  await stranger.request('login');
  expect((await stranger.post('login')).status).toBe(403);
  const ready = (await poll(app, item)).json();
  expect(ready).toEqual({ ready: true, reply });
  expect((await poll(app, item)).status).toBe(403);
  expect((await deliver(plugin, item, reply)).status).toBe(403);
  expect((await certify(second, item, reply)).status).toBe(403);
  expect((await certify(app, item, ready.reply)).status).toBe(200);
  expect((await certify(app, item, reply)).status).toBe(403);
  expect(app.jar.has('__Host-session')).toBe(false);
  await stranger.request('login');
  expect((await stranger.post('login')).status).toBe(200);
  // A manual finish wins over any subsequent attempt to deliver or consume.
  const manual = await signed(f, another);
  expect((await certify(second, another, manual)).status).toBe(200);
  expect((await deliver(plugin, another, manual)).status).toBe(403);
  expect((await poll(second, another)).status).toBe(403);
}, 15000);

test('renewal, revocation and lost-device requests all use the same signed mailbox', async () => {
  const { f, app, auth, plugin } = await pinned();
  for (const mode of ['initial', 'existing', 'revoke', 'create', 'targets']) {
    const item = await handoff(app, mode, auth);
    const reply = await signed(f, item);
    expect((await deliver(plugin, item, reply)).status).toBe(200);
    const ready = (await poll(app, item)).json();
    expect(ready).toEqual({ ready: true, reply });
    expect((await certify(app, item, ready.reply)).status).toBe(200);
  }
  await app.request('login');
  expect((await app.post('login')).status).toBe(403);
}, 15000);

test('a fresh ring check at certify rejects a head change after a valid delivery', async () => {
  const { f, app, auth, plugin } = await pinned();
  const item = await handoff(app, 'initial', auth);
  const reply = await signed(f, item);
  expect((await deliver(plugin, item, reply)).status).toBe(200);
  const ready = (await poll(app, item)).json();
  await f.ring.ringUpdate(await entry(device, 'add-device', { device: other.record }, f.tuple.genesis));
  expect((await certify(app, item, ready.reply)).status).toBe(403);
  await app.request('login');
  expect((await app.post('login')).status).toBe(403);
}, 15000);

test('expired signed challenges and expired handoffs cannot be replayed or discovered', async () => {
  const { f, app, auth, plugin } = await pinned();
  const item = await handoff(app, 'initial', auth);
  const reply = await signed(f, item);
  const proof = await inboxProof(plugin);
  f.clock.at += HANDOFF_MS;
  expect((await plugin.post('rendezvous/pending', proof)).status).toBe(403);
  expect((await plugin.post('rendezvous/pending', await inboxProof(plugin))).json()).toEqual({ pending: [] });
  expect((await deliver(plugin, item, reply)).status).toBe(403);
  expect((await poll(app, item)).status).toBe(403);
  expect((await certify(app, item, reply)).status).toBe(403);
}, 15000);

test('capacity refuses the 33rd handoff without evicting the first, and recovers at expiry', async () => {
  const f = await fixture({ provider: passkey });
  // Isolate HTTP capacity from the separate WebAuthn and provisional-credential limits.
  const store = { access: { id: 'test', accepts: () => false, admit: () => null },
    browserTargets: () => [{ credentialIdHash: 'a'.repeat(64) }],
    browserLost: () => ({ grant: {}, request: { expiresAt: f.clock.at + HANDOFF_MS } }) };
  const app = await service(f, { store });
  async function open(browser) {
    await browser.request('browser');
    const [target] = (await browser.post('targets')).json();
    return browser.post('lost', target);
  }
  const first = (await open(app)).json();
  const next = authBrowser(app.socket);
  for (let i = 1; i < 32; i++) expect((await open(next)).status).toBe(200);
  expect((await open(next)).status).toBe(403);
  expect((await poll(app, first)).json()).toEqual({ ready: false });
  f.clock.at += HANDOFF_MS;
  expect((await open(next)).status).toBe(200);
  expect((await poll(app, first)).status).toBe(403);
});
