import { afterEach, expect, test } from 'bun:test';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { registrationCode } from '../../../packages/signed-intent/src/index.js';
import { approveRegistration, startHostApproval } from '../src/publisher/enrollment-host.js';
import { expectRejected } from './async-assert.js';
import { clean, cleanup, host, jwt, oidc, passkey } from './enrollment-fixture.js';
import { installation } from './iroh-enrollment-fixture.js';
import { service } from './auth-fixture.js';
import { authenticator } from './passkey-authenticator.js';

afterEach(cleanup);

async function approve(f, review) {
  let authorization;
  const fetcher = async (url) => {
    if (url === oidc.iss + '/.well-known/openid-configuration') return Response.json({ issuer: oidc.iss,
      authorization_endpoint: oidc.authorization_endpoint, jwks_uri: oidc.iss + '/keys', token_endpoint: oidc.token_endpoint,
      authorization_response_iss_parameter_supported: true });
    expect(url).toBe(oidc.token_endpoint);
    return Response.json({ token_type: 'Bearer', access_token: 'unused', id_token: await jwt(authorization.get('nonce')) });
  };
  const app = await service(f, { fetcher });
  const { ref, B } = review;
  expect((await app.begin({ ref, B: '0'.repeat(64) })).status).toBe(403);
  const start = await app.begin({ ref, B });
  expect(start.status).toBe(200);
  if (f.policy.provider.kind === 'oidc') {
    authorization = new URL(start.json().location).searchParams;
    const callback = 'callback?' + new URLSearchParams({ code: 'single-use', state: authorization.get('state'), iss: oidc.iss });
    expect((await app.request(callback)).status).toBe(303);
  } else {
    const management = await startHostApproval({ checkpointDirectory: f.options.checkpointDirectory, gate: f.gate });
    clean.push(() => management.close());
    const page = await app.request('register');
    const { G } = (await f.read('pending')).data.candidates.find((item) => item.B === B).attempt;
    const code = await registrationCode(G);
    expect(page.text).toContain(code.match(/.{4}/gu).join(' '));
    let loads = 0;
    const options = { address: management.address, policy: f.policy, code, now: f.now, loadHostKey: () => { loads++; return host.cryptoKey; } };
    await expectRejected(approveRegistration({ ...options, confirm: () => false }));
    await expectRejected(approveRegistration({ ...options, policy: { ...f.policy, publisher: host.hex }, confirm: () => true }));
    expect(loads).toBe(0);
    await approveRegistration({ ...options, confirm: (display) => display.binding === review.display && display.fingerprint === review.fingerprint });
    expect(loads).toBe(1);
    const auth = await authenticator(G.userHandle);
    const registration = auth.register((await app.post('register')).json());
    const authentication = auth.get((await app.post('assertion', { registration })).json());
    expect((await app.post('finish', { authentication })).status).toBe(200);
  }
  expect((await f.ring.status()).ringState).toBe('uninitialized');
  expect((await app.request('confirm')).text).toContain(review.display);
  expect((await app.post('confirm')).status).toBe(200);
  expect((await f.ring.status()).head.hash).toBe(review.fingerprint);
}

for (const provider of [oidc, passkey]) test(`${provider.kind}: launch, review, confirm, pair and verify Site 1 over Iroh`, async () => {
  const f = await installation(provider);
  const attacker = await f.device();
  const owner = await f.device();
  expect(owner.review.B).not.toBe(attacker.review.B);
  expect(await owner.flow.status()).toBe(false);
  await expectRejected(owner.flow.pair({ tap: true }));
  await approve(f, owner.review);
  expect(await owner.flow.status()).toBe(true);
  await expectRejected(attacker.flow.pair({ tap: true }));
  await expectRejected(owner.flow.resubmit({ tap: true }));
  await expectRejected(owner.flow.pair({}));
  expect(f.store.list()).toEqual([]);
  await owner.flow.pair({ tap: true });
  expect((await owner.controller.server.sites())[0].slug).toBe('site-1');
  expect((await owner.ringStore.get('vault')).anchor.hash).toBe(owner.review.fingerprint);
  expect(f.store.list()[0].kind).toBe('owner-device');
  await expectRejected(owner.flow.install(JSON.stringify(f.profile), f.fingerprint));
  owner.fault.fake = true;
  await expectRejected(owner.controller.server.sites());
}, 30000);

test('lost receipt, expired bootstrap and forged view keep the sealed candidate; a fresh retry reuses one live binding', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  owner.fault.drop = true;
  await expectRejected(owner.flow.pair({ tap: true }));
  const [entry] = f.store.list();
  expect(entry).toBeDefined();
  f.clock.at += 3600000;
  owner.fault.drop = false;
  const resumed = await owner.restart();
  owner.fault.forge = true;
  await expectRejected(resumed.enrollment.pair({ tap: true }));
  expect(await resumed.paired()).toBeNull();
  owner.fault.forge = false;
  owner.fault.fake = true;
  await expectRejected(resumed.enrollment.pair({ tap: true }));
  expect(await resumed.paired()).toBeNull();
  expect((await resumed.ring.identity()).joined).toBe(false);
  await expectRejected(resumed.server.sites());
  owner.fault.fake = false;
  const head = await resumed.enrollment.pair({ tap: true });
  expect(head.ringId).toBe(owner.review.fingerprint);
  expect(f.store.list()).toEqual([entry]);
  expect((await resumed.server.sites())[0].first).toBe(true);
  await f.store.revoke(entry.keyId);
  await expectRejected(resumed.server.sites());
}, 30000);

test('a second active signer can pair after bootstrap expiry; removal locks Manage server again', async () => {
  const f = await installation(oidc);
  const first = await f.device();
  await approve(f, first.review);
  await first.flow.pair({ tap: true });
  const second = await f.device({ blank: true });
  const invitation = await second.controller.ring.beginJoin({ publisher: f.policy.publisher, fingerprint: first.review.fingerprint }, { tap: true });
  await first.controller.ring.add(invitation.code, invitation.words.join(' '), { tap: true });
  f.clock.at += 3600000;
  const ref = await second.flow.install(JSON.stringify(f.profile), f.fingerprint);
  await expectRejected(second.flow.inspect(ref)); // launch expired, manual pairing is independent
  expect((await second.flow.inspect()).member).toBe(true);
  await second.flow.pair({ tap: true }, { ref, deviceLabel: 'Phone' });
  expect((await second.controller.server.sites())[0].first).toBe(true);
  expect(f.store.list()).toHaveLength(2);
  await first.controller.ring.remove((await second.controller.ring.identity()).keyId, { tap: true });
  await expectRejected(second.controller.server.sites());
  expect((await second.controller.ring.identity()).joined).toBe(false);
}, 30000);

test('the node rejects replacement grants, endpoint substitution, replay, conflicts and revoked bindings', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  const retry = () => owner.flow.pair({ tap: true });
  for (const patch of [(m) => ({ ...m, grants: ['read'] }), (m) => ({ ...m, possession: m.signature }),
    (m) => ({ ...m, P: { ...m.P, clientEndpointId: 'a'.repeat(64) } })]) {
    owner.fault.patch = patch;
    await expectRejected(retry());
    expect(f.store.list()).toEqual([]);
  }
  owner.fault.patch = null;
  owner.fault.drop = true;
  await expectRejected(retry());
  const [entry] = f.store.list();
  expect((await f.reopen()).list()).toEqual([entry]);
  owner.fault.drop = false;
  owner.fault.replay = true;
  await expectRejected(retry());
  owner.fault.replay = false;
  const record = await owner.ringStore.get('vault');
  await owner.ringStore.put('vault', { ...record, enrollment: { ...record.enrollment, deviceLabel: 'Changed' } });
  await expectRejected(retry());
  await owner.ringStore.put('vault', record);
  await f.store.revoke(entry.keyId);
  await expectRejected(retry());
  expect((await f.reopen()).list()[0].revoked).toBe(true);
  expect(await owner.pairing.load()).toBeNull();
}, 30000);

test('an expired or lost node entry is not recreated by a fresh ceremony', async () => {
  const f = await installation(oidc);
  const owner = await f.device();
  await approve(f, owner.review);
  owner.fault.drop = true;
  await expectRejected(owner.flow.pair({ tap: true }));
  owner.fault.drop = false;
  const [entry] = f.store.list();
  f.clock.at = entry.notAfter;
  await expectRejected(owner.flow.pair({ tap: true }));
  await unlink(path.join(f.store.directory, `${entry.keyId}.key.json`));
  const empty = await f.reopen();
  expect(empty.list()).toEqual([]);
  const { P } = JSON.parse(new TextDecoder().decode(owner.fault.saved));
  await expectRejected(empty.installSite1(P));
  expect(empty.list()).toEqual([]);
}, 30000);
