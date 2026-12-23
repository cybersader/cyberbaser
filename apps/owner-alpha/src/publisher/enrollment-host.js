// A separate host-only socket in the publisher's private checkpoint directory.
// It accepts a signed host decision, never new candidates or arbitrary signing.
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { lstat, unlink } from 'node:fs/promises';
import { canonicalJson, enrollmentFrame, enrollmentHash, fromB64url, parseEnrollmentJson, sha256Hex, registrationCode, signRegistrationGrant, verifyRegistrationGrant } from '../../../../packages/signed-intent/src/index.js';
import { verifiedReview } from '../auth/publisher.js';
import { exact, requireEnrollment as check } from './enrollment-policy.js';
import { readFrame, READ_TIMEOUT_MS, restrictSocket, validSocketPath } from './protocol.js';
import { publisherCall } from './socket-client.js';

export function enrollmentLinks(ref) {
  check(fromB64url(ref, 16));
  return { browser: `#cyberbaser-enroll=${ref}`, app: `obsidian://cyberbaser-enroll?ref=${ref}` };
}

// Separate from the links. The operator conveys this public file and its
// fingerprint independently. Never include provider account details or keys.
export async function enrollmentProfile(policy, ticket) {
  const { EndpointTicket } = await import('@number0/iroh');
  const target = EndpointTicket.fromString(ticket).endpointAddr();
  const relay = target.relayUrl();
  check(target.id().toString() === policy.nodeId);
  return publicEnrollmentProfile(policy, ticket, relay);
}

// The bridged publisher has a noexec tmpfs. Do not load the native Iroh
// binding there. Use operator-provided public routing hints; the plugin
// verifies the actual ticket relay and authenticated endpoint on every use.
export async function publicEnrollmentProfile(policy, ticket, relay) {
  return profileFor(policy, ticket, relay, randomBytes(16).toString('base64url'));
}

export async function verifiedSetupProfile(policy, { link, profile, fingerprint }) {
  check(link === enrollmentLinks(profile.ref).browser);
  const expected = await profileFor(policy, profile.ticket, profile.relay, profile.ref);
  check(canonicalJson(profile) === canonicalJson(expected.profile) && fingerprint === expected.fingerprint);
  return expected;
}

async function profileFor(policy, ticket, relay, ref) {
  const { installationId, publisher, serverName, origin, nodeId, closesAt } = policy;
  check(typeof ticket === 'string' && /^endpoint[a-z0-9]{1,4096}$/u.test(ticket)
    && (relay === null || (typeof relay === 'string' && relay.length <= 512 && new URL(relay).protocol === 'https:'
      && !new URL(relay).username && !new URL(relay).password && new URL(relay).href === relay)));
  const profile = { installationId, publisher, serverName, origin, nodeId, ticket, relay, kind: policy.provider.kind,
    ref, expiresAt: closesAt, policyDigest: sha256Hex(canonicalJson(policy)) };
  const hash = await enrollmentHash(enrollmentFrame('cyberbaser.admin-enrollment.profile.v1', profile));
  return { profile, fingerprint: group(hash.slice(0, 16)) };
}

export async function startHostApproval({ checkpointDirectory, gate, uid = process.getuid() }) {
  const address = path.join(checkpointDirectory, 'host-approval.sock');
  const dir = await lstat(checkpointDirectory);
  check(dir.isDirectory() && dir.uid === uid && !(dir.mode & 0o077) && validSocketPath(address));
  const stale = await lstat(address).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (stale) {
    check(stale.isSocket() && stale.uid === uid);
    await unlink(address);
  }
  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), READ_TIMEOUT_MS);
    socket.once('close', () => clearTimeout(timer));
    readFrame(socket, async (text) => {
      clearTimeout(timer);
      try {
        const frame = parseEnrollmentJson(text);
        check(exact(frame, ['v', 'op', 'request']) && frame.v === 1);
        const { op, request } = frame;
        let result;
        if (op === 'grant' && exact(request, ['code'])) result = await gate.grantForCode(request);
        else if (op === 'approve') result = await gate.approve(request);
        else if (op === 'pending' && exact(request, [])) result = await gate.pending();
        else if (op === 'host-confirm') result = await gate.hostConfirm(request);
        else check(false);
        socket.end(`${JSON.stringify({ ok: true, result })}\n`, () => socket.destroy());
      } catch { socket.destroy(); }
    }, () => socket.destroy(), { maxBytes: 8192 });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(address, resolve));
  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    await unlink(address).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  };
  try { await restrictSocket(address, uid, null); } catch (error) { await close(); throw error; }
  return { address, close };
}

const group = (text) => text.match(/.{4}/gu).join(' ');
export async function approveRegistration({ address, call = publisherCall(address), policy, code, confirm, loadHostKey, now = Date.now }) {
  check(policy.provider.kind === 'passkey' && /^[0-9a-f]{16}$/u.test(code));
  const { G, review } = await call('grant', { code });
  const binding = await verifiedReview(policy, review, { ref: review.body.ref, B: G.B }, now());
  check(G.D === binding.D && G.B === binding.B && G.policyDigest === binding.C.policyDigest && G.origin === policy.origin
    && G.rpId === policy.provider.rpId && G.expiresAt <= binding.T.expiresAt && now() < G.expiresAt
    && await registrationCode(G) === code);
  const approved = await confirm({ server: policy.serverName, origin: policy.origin, site: 'Site 1',
    fingerprint: binding.T.genesisFingerprint, binding: binding.display, registration: group(code) });
  check(approved === true && now() < G.expiresAt);
  const signature = await signRegistrationGrant(await loadHostKey(), G);
  check((await verifyRegistrationGrant({ G, signature, hostPublicKey: policy.provider.hostPublicKey, expected: G,
    T: binding.T, C: binding.C, now: now() })).ok);
  check((await call('approve', { G, signature })).approved === true);
}
