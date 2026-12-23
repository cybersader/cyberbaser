// Starts what signed publish adds to a publisher: its owner-key list, the
// approval gate before every push, the owner control socket, and (when asked)
// the loopback page that shows the first-device code.
//
// `directory` and optional `checkpointDirectory` are trusted launch options,
// never node config. The checkpoint directory selects ring-only authority.
import { OwnerAlphaError } from '../errors.js';
import { validSocketPath } from './protocol.js';
import { createApprovalGate } from './approval-gate.js';
import { startEnrollPage, startOwnerControl } from './owner-control.js';
import { createOwnerKeys } from './owner-keys.js';
import { createOwnerRing } from './owner-ring.js';

// Only the installed Site 1 launcher and standalone publisher administration
// supply this option. Never read it from a reconciled site configuration.
export function installedEnrollment(source = process.env.CYBERBASER_ENROLLMENT_POLICY, env = process.env) {
  const { CYBERBASER_AUTH_SOCKET_PATH: address, CYBERBASER_AUTH_PEER_UID: peer } = env;
  let authSocket = null;
  if (address !== undefined || peer !== undefined) {
    const authUid = Number(peer);
    if (!source || process.platform !== 'linux' || !validSocketPath(address) || !/^[1-9][0-9]{0,9}$/u.test(peer)
      || authUid > 0x7fffffff || authUid === 65534 || authUid === process.getuid() || authUid === process.getgid()) {
      throw new OwnerAlphaError('invalid-config', 'Expected a dedicated auth socket, UID and enrollment policy.');
    }
    authSocket = Object.freeze({ address, authUid });
  }
  if (!source) return null;
  if (!source.startsWith('/')) throw new OwnerAlphaError('invalid-config', 'Expected an absolute policy path.');
  return Object.freeze({ source, fetchKeys: fetch, authSocket });
}

export function requireEnforcedOwners(owners) {
  if (owners != null && Object.hasOwn(owners, 'mode') && owners.mode !== 'enforce') {
    throw new OwnerAlphaError('invalid-config', 'Installed publishing requires enforced owner approvals.');
  }
}

// onBundlePushed(commit): after a signed page bundle was pushed (public website authorization).
export async function startOwnerServices({ owners, socketPath, uid, socketGroup = null, mirror = null, starterCheckout = null, onBundlePushed = null,
  log = (line) => process.stdout.write(`${line}\n`), now = Date.now }) {
  requireEnforcedOwners(owners);
  const { directory, checkpointDirectory } = owners;
  if (owners.enrollment != null && checkpointDirectory === undefined) throw new OwnerAlphaError('invalid-config', 'Enrollment requires ring authority.');
  const ownerKeys = checkpointDirectory === undefined ? await createOwnerKeys({ directory, uid, log, now })
    : await createOwnerRing({ directory, checkpointDirectory, uid, now, admin: owners.admin ?? null,
      siteGatekeepers: owners.siteGatekeepers ?? null, enrollment: owners.enrollment ?? null });
  const gate = createApprovalGate({ ownerKeys, now });
  const publishStarter = mirror === null || starterCheckout === null ? null
    : ({ commit, record }) => mirror.publishStarter({ checkout: starterCheckout, commit,
      authorize: (target) => gate.authorize(record, target) });
  // Page bundles go through the mirror like the starter, always signed.
  const publishBundle = mirror === null || starterCheckout === null || typeof mirror.publishBundle !== 'function' ? null
    : async ({ commit, record }) => { const result = await mirror.publishBundle({ checkout: starterCheckout, commit,
      authorize: (target) => gate.authorize(record, target) });
      if (onBundlePushed !== null) await onBundlePushed(commit);
      return result; }
  const opened = [];
  try {
    if (owners.enrollment != null) {
      const { startHostApproval } = await import('./enrollment-host.js');
      const { loadBootstrapPolicy } = await import('./enrollment-policy.js');
      const { policy } = await loadBootstrapPolicy(owners.enrollment.source, ownerKeys.publisher);
      if (owners.enrollment.authSocket) {
        if (policy.provider.kind !== 'passkey') throw new OwnerAlphaError('invalid-config', 'Expected a passkey policy.');
        const { startAuthSocket } = await import('./auth-socket.js');
        opened.push(await startAuthSocket({ ring: ownerKeys, ...owners.enrollment.authSocket }));
      }
      if (policy.provider.kind === 'passkey') opened.push(await startHostApproval({ checkpointDirectory, gate: ownerKeys.enrollment, uid }));
    }
    opened.push(await startOwnerControl({ socketPath, ownerKeys, uid, socketGroup, publishStarter, publishBundle }));
    // Only the independent administrative handoff or authorized loopback page
    // may display enrollment material. Never put it in service logs.
    if (await ownerKeys.ensureEnrollment() !== null) {
      log('No device can publish yet. A setup code is open; "cyberbaser publisher enroll-code" (as administrator) shows a new one.');
    }
    if (checkpointDirectory === undefined && owners.enrollPort !== null && owners.enrollPort !== undefined) {
      opened.push(await startEnrollPage({ ownerKeys, port: owners.enrollPort, authorizedUids: owners.authorizedUids }));
    }
  } catch (error) {
    for (const item of opened.reverse()) await item.close().catch(() => {});
    throw error;
  }
  return Object.freeze({
    ownerKeys,
    gate,
    async close() {
      for (const item of opened.reverse()) await item.close().catch(() => {});
      ownerKeys.enrollment?.cancelDevices();
    },
  });
}
