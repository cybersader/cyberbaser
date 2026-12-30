import { afterEach, expect, test } from 'bun:test';
import { chmod, readdir, stat, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { signConsoleCertificate } from '../../../packages/signed-intent/src/index.js';
import { publisherEnrollmentCommand } from '../../../packaging/src/cli.js';
import { openWithDeviceKey } from '../../obsidian-cyberbaser/src/core/device-key.js';
import { startAuthDaemon } from '../src/auth/daemon.js';
import { authPublisher } from '../src/auth/publisher.js';
import { createAuthSocket } from '../src/publisher/auth-socket.js';
import { approveRegistration } from '../src/publisher/enrollment-host.js';
import { installedEnrollment } from '../src/publisher/owner-services.js';
import { peerUid } from '../src/publisher/peer-uid.js';
import { expectRejected } from './async-assert.js';
import { daemonEnv } from './auth-daemon-fixture.js';
import { authBrowser } from './auth-fixture.js';
import { clean, cleanup, fixture, host, passkey, token } from './enrollment-fixture.js';
import { installation } from './iroh-enrollment-fixture.js';
import { authenticator } from './passkey-authenticator.js';

afterEach(cleanup);

test('publisher auth socket is absent by default and refuses partial or shared identities', () => {
  const source = '/etc/cyberbaser/policy.json';
  const socket = { CYBERBASER_AUTH_SOCKET_PATH: '/run/auth/publisher.sock' };
  const peer = { CYBERBASER_AUTH_PEER_UID: '65531' };
  expect(installedEnrollment(null, {})).toBeNull();
  expect(installedEnrollment(source, {}).authSocket).toBeNull();
  for (const env of [socket, peer, ...['0', '65534', '1.5', ' 1', String(process.getuid())].map((id) =>
    ({ ...socket, CYBERBASER_AUTH_PEER_UID: id }))]) expect(() => installedEnrollment(source, env)).toThrow();
  expect(() => installedEnrollment(null, { ...socket, ...peer })).toThrow();
  expect(installedEnrollment(source, { ...socket, ...peer }).authSocket).toEqual({ address: socket.CYBERBASER_AUTH_SOCKET_PATH, authUid: 65531 });
});

test('Linux SO_PEERCRED permits the real UID, closes the wrong UID before attaching a frame reader', async () => {
  for (const fd of [undefined, -1, 2 ** 32, 1.5, 0x7fffffff]) expect(peerUid({ _handle: { fd } })).toBeNull();
  const f = await fixture({ provider: passkey });
  const review = await f.prepare();
  const uid = process.getuid();
  for (const authUid of [uid, uid + 1]) {
    const address = path.join(f.root, `peer-${authUid}.sock`);
    const accept = createAuthSocket({ ring: f.ring, authUid, peerUid });
    let observed;
    const server = net.createServer((socket) => {
      const actual = peerUid(socket);
      accept(socket);
      observed = { actual, readers: socket.listenerCount('data') };
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(address, resolve));
    clean.push(async () => {
      await new Promise((resolve) => server.close(resolve));
      await unlink(address).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    });
    if (authUid === uid) expect((await authPublisher(address).review(review)).body.ref).toBe(review.ref);
    else await expectRejected(authPublisher(address).review(review));
    expect(observed).toEqual({ actual: uid, readers: authUid === uid ? 1 : 0 });
  }
});

test('daemon fails closed on unsafe session material, mismatched console key or permissive ingress', async () => {
  const f = await fixture({ provider: passkey });
  const env = await daemonEnv(f.root);
  const start = (patch) => startAuthDaemon({ env: { ...env, ...patch }, source: f.enrollment.source });
  await expectRejected(start({ CYBERBASER_AUTH_PUBLIC_KEY: host.hex }));
  await expectRejected(start({ CYBERBASER_AUTH_EPOCH: token(16) }));
  const session = path.join(env.CYBERBASER_AUTH_SECRETS, 'session');
  await chmod(session, 0o600);
  await expectRejected(start());
  await chmod(session, 0o400);
  await chmod(path.dirname(env.CYBERBASER_AUTH_INGRESS_SOCKET), 0o770);
  await expectRejected(start());
});

test('host-approved passkey through both Unix listeners, verified Iroh pairing and separately certified read-only console', async () => {
  let env;
  const f = await installation(passkey, {
    async authSocket({ root }) {
      env = await daemonEnv(root);
      return { address: env.CYBERBASER_AUTH_SOCKET_PATH, authUid: process.getuid() };
    },
    async setup(f, ticket) {
      const options = { ...f.options, enrollment: f.enrollment };
      const profile = () => publisherEnrollmentCommand(options, 'enroll-link', undefined, { CYBERBASER_ENROLLMENT_TICKET: ticket });
      await expectRejected(profile());
      await publisherEnrollmentCommand(options, 'enroll-arm');
      return profile();
    },
  });
  const daemon = await startAuthDaemon({ env, source: f.enrollment.source, now: f.now });
  clean.push(() => daemon.close());
  for (const socket of [env.CYBERBASER_AUTH_SOCKET_PATH, env.CYBERBASER_AUTH_INGRESS_SOCKET]) {
    expect((await stat(socket)).mode & 0o7777).toBe(0o660);
    expect((await stat(path.dirname(socket))).mode & 0o7777).toBe(0o750);
  }
  for (const file of await readdir(env.CYBERBASER_AUTH_STATE)) expect((await stat(path.join(env.CYBERBASER_AUTH_STATE, file))).mode & 0o7777).toBe(0o600);
  const app = authBrowser(env.CYBERBASER_AUTH_INGRESS_SOCKET);
  for (const header of ['Forwarded', 'X-Forwarded-Host', 'X-Forwarded-For', 'Tailscale-User-Login']) {
    expect((await app.request('', { headers: { [header]: 'untrusted' } })).status).toBe(403);
  }
  const owner = await f.device();
  const { ref, B, display, fingerprint } = owner.review;
  expect((await app.begin({ ref, B })).status).toBe(200);
  const page = await app.request('register');
  const code = page.text.match(/registration code on the host: <strong>([a-f0-9 ]+)</u)[1].replaceAll(' ', '');
  await approveRegistration({ policy: f.policy, code, address: f.file('host-approval.sock'), now: f.now,
    confirm: (shown) => shown.binding === display && shown.fingerprint === fingerprint, loadHostKey: () => host.cryptoKey });
  const options = (await app.post('register')).json();
  const auth = await authenticator(options.user.id);
  const registration = auth.register(options);
  const authentication = auth.get((await app.post('assertion', { registration })).json());
  expect((await app.post('finish', { authentication })).status).toBe(200);
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  expect((await app.request('confirm')).text).toContain(display);
  expect((await app.post('confirm')).status).toBe(200);
  expect((await f.ring.status()).head.hash).toBe(fingerprint);
  await expectRejected(owner.controller.server.sites());
  await owner.flow.pair({ tap: true });
  expect((await owner.controller.server.sites())[0].slug).toBe('site-1');
  await app.request('login');
  expect((await app.post('login')).status).toBe(403);
  const { device, wrappedKey } = await owner.ringStore.get('vault');
  const pending = await daemon.certificationOptions({ ...auth, keyId: device.keyId, expiresAt: f.now() + 120000 });
  const signature = await signConsoleCertificate(await openWithDeviceKey(wrappedKey, device.keyId), pending.certificate);
  await daemon.certify({ certificate: pending.certificate, signature, authentication: auth.get(pending.publicKey) });
  await app.request('login');
  const login = (await app.post('login')).json();
  expect((await app.post('signin', { authentication: auth.get(login) })).status).toBe(200);
  expect((await app.request('console')).text).toContain('Read-only access');
  for (const route of ['console', 'publish', 'submitAdminRequest', 'site1-pair', 'certify']) {
    expect((await app.post(route, {}, { 'x-csrf-token': app.csrf.logout })).status).toBe(403);
  }
  expect((await app.post('logout')).status).toBe(200);
  expect((await app.request('console')).status).toBe(403);
}, 30000);
