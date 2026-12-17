// Host-side only. No test keys, dependencies or probe files enter the image.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { EndpointAddr, EndpointTicket, SecretKey } from '@number0/iroh';
import { ownerConfigFromSetup } from '../../../../apps/owner-alpha/src/first-run.js';
import { canonicalJson, ed25519FromSeed } from '../../../../packages/signed-intent/src/index.js';
import { enrollmentFrame, enrollmentHash, signEnrollmentProofs } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { DEFAULT_RING_POLICY, ringEntryHash } from '../../../../packages/signed-intent/src/ring.js';
import { LAYOUT } from '../../../../packaging/src/platform/linux-systemd.js';

const [action, dir, ...args] = process.argv.slice(2);
// IDs are allocated at runtime. Refuse exec unless the daemon confirms the
// exact lab and cgroup bounds on the immutable ID immediately before use.
if (action === 'exec') {
  assert.match(dir, /^cb-enrollment-[a-z0-9]{8}$/u);
  const first = args[0] === '-i' ? 1 : 0;
  const id = args[args[first] === '--user' ? first + 2 : first];
  assert.match(id, /^[a-f0-9]{64}$/u);
  const [{ Config, HostConfig }] = JSON.parse(execFileSync('docker', ['inspect', id]));
  assert.equal(Config.Labels['com.docker.compose.project'], dir);
  assert(HostConfig.Memory > 0 && HostConfig.NanoCpus > 0 && HostConfig.PidsLimit > 0);
  const result = spawnSync('docker', ['exec', ...args], { stdio: 'inherit', timeout: 15000 });
  process.exit(result.status ?? 1);
}
const { anchor, device, entry, kit, oidc, origin, pair, passkey } = await import('../../../../apps/owner-alpha/test/enrollment-fixture.js');
const write = (name, data) => writeFileSync(`${dir}/${name}`, typeof data === 'string' ? data : JSON.stringify(data), { flag: 'wx', mode: 0o600 });
const read = (name) => JSON.parse(readFileSync(`${dir}/${name}`, 'utf8'));
const token = () => randomBytes(32).toString('base64url');

async function provision(mode, publisher) {
  const { config } = ownerConfigFromSetup({ repository: 'lab-owner/lab-notes', forgeApp: { clientId: 'Iv1.labTest1234' },
    notes: { branch: 'main' }, website: { source: 'private' } }, {
    listen: { host: '127.0.0.1', port: 4517 }, reviewSocket: `${LAYOUT.nodeRun}/review.sock`,
    checkout: `${LAYOUT.notes}/notes`, publisherSocket: LAYOUT.publisherSocket, mirror: LAYOUT.mirror,
    irohStateDirectory: `${LAYOUT.nodeHome}/iroh`, forgeStateDirectory: LAYOUT.publisherForge, relay: 'none', reach: 'relay-only',
  });
  write('config', config);
  const { openSiteRegistry } = await import('../../../../apps/owner-alpha/src/sites/registry.js');
  await openSiteRegistry({ file: `${dir}/sites.json` }).migrateLegacy({ port: 4517, repository: config.repository.remote.url });
  const key = SecretKey.generate();
  const ticket = EndpointTicket.fromAddr(new EndpointAddr(key.public(), null, [])).toString();
  write('iroh', { secretKey: Buffer.from(key.toBytes()).toString('base64') });
  const pins = { publisher, site: 'site-1', installationId: token(), nodeId: key.public().toString() };
  write('pins', pins);
  const { iss, sub, clientId, amr, jwks } = oidc;
  const provider = mode === 'better-auth' ? passkey : { kind: 'oidc-device', id: 'oidc-device', iss, sub, clientId, amr,
    algorithms: ['RS256'], jwks: { keys: [jwks.keys[1]] }, deviceAuthorizationEndpoint: `${iss}/device`, tokenEndpoint: `${iss}/token` };
  const opensAt = Date.now() - 1000;
  write('anchor', anchor({ ...pins, epoch: token(), serverName: 'Lab', origin, opensAt, closesAt: opensAt + 1800000, provider }));
  const consoleKey = ed25519FromSeed(randomBytes(32));
  write('public', { ticket, authEpoch: token(), authPublicKey: consoleKey.publicKey.toString('hex') });
  if (mode === 'better-auth') {
    write('session', token());
    write('console.pk8', consoleKey.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'));
  }
  const genesis = await entry(device, 'genesis', { device: device.record, recoveryKey: kit.record.publicKey,
    policy: { ...DEFAULT_RING_POLICY, sites: [publisher] } });
  write('history', [genesis]);
  write('pin', await ringEntryHash(genesis));
}

async function checkLink() {
  const { policy, policyDigest } = read('anchor');
  const { publisher, installationId, serverName, nodeId, origin, provider, closesAt } = policy;
  const output = (await Bun.stdin.text()).trim();
  const ref = JSON.parse(output).profile.ref;
  assert(/^[A-Za-z0-9_-]{22}$/u.test(ref));
  const profile = { installationId, publisher, serverName, origin, nodeId, ticket: read('public').ticket, relay: null,
    kind: provider.kind, ref, expiresAt: closesAt, policyDigest };
  const hash = await enrollmentHash(enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', profile));
  // Exact equality, including nested fields. A blacklist would miss new claims.
  const expected = { link: `#cyberbaser-enroll=${ref}`, profile, fingerprint: hash.slice(0, 16).match(/.{4}/gu).join(' ') };
  assert(output === JSON.stringify(expected), 'Unexpected data in public enrollment output');
}

// Use the executable's Bun shim in the actual namespaces. An unauthorized
// peer must first pass filesystem permissions, then get EOF without sending
// even a newline. A framing timeout or EACCES is not evidence of a UID check.
function frame(container, user, socket, request) {
  // Bun's async connect may report ECONNREFUSED when the server closes
  // immediately. Use synchronous Linux calls to distinguish connect from EOF.
  const probe = request ? `
    import net from 'node:net';
    const payload = await Bun.stdin.text();
    const socket = net.createConnection(process.argv[1]);
    socket.on('connect', () => socket.write(payload + '\\n'));
    socket.on('data', chunk => process.stdout.write(chunk));
    socket.setTimeout(2000, () => process.exit(2));` : `
    import { dlopen, ptr } from 'bun:ffi';
    const { symbols } = dlopen('libc.so.6', {
      socket: {args: ['i32','i32','i32'], returns: 'i32'},
      connect: {args: ['i32','ptr','i32'], returns: 'i32'},
      read: {args: ['i32','ptr','usize'], returns: 'i32'},
    });
    const address = Buffer.alloc(110); // sockaddr_un on Linux/amd64
    address.writeUInt16LE(1); address.write(process.argv[1], 2);
    const fd = symbols.socket(1, 1, 0); // AF_UNIX, SOCK_STREAM
    if (process.getuid() !== 65532 || fd < 0 || symbols.connect(fd, ptr(address), address.length) !== 0) process.exit(1);
    const start = performance.now();
    if (symbols.read(fd, ptr(address), 1) !== 0 || performance.now() - start > 1000) process.exit(2);
    process.stdout.write('EOF');`;
  const response = execFileSync('docker', ['exec', '-i', '--user', user, container, 'timeout', '-s', 'KILL', '6', 'bun', '-e', probe, socket],
    { input: request ? canonicalJson(request) : '', encoding: 'utf8' });
  if (!request) return assert.equal(response, 'EOF');
  const reply = JSON.parse(response);
  assert.equal(reply.ok, true);
  return reply.result;
}

async function peers(node, auth) {
  const owner = (op, record) => frame(node, '65532:65530', `${LAYOUT.publisherSocket}.owners`, { v: 1, op, record });
  const { body: { T, C } } = owner('enrollment-begin', { genesis: read('history')[0], candidatePairingPublicKey: pair.base64,
    deviceLabel: 'Lab', nodeId: read('pins').nodeId, clientEndpointId: SecretKey.generate().public().toString() });
  const proofs = await signEnrollmentProofs(device.cryptoKey, pair.cryptoKey, T, C);
  const expected = owner('enrollment-submit', proofs);
  const socket = '/run/cyberbaser-auth/publisher.sock';
  const request = { ref: expected.body.ref, B: proofs.B };
  const review = frame(auth, '65531:65531', socket, { v: 1, op: 'review', request });
  assert.deepEqual(review, expected);
  frame(auth, '65532:65531', socket, null);
}

if (action === 'provision') await provision(...args);
else if (action === 'link') await checkLink();
else if (action === 'peers') await peers(...args);
else throw new Error('Unknown fixture operation');
