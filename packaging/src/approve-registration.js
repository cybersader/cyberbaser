import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ADMIN_ENROLLMENT_HOST_CONFIRM_DOMAIN, canonicalJson, encodeSetupDescriptor, enrollmentFrame,
  fromB64url, parseUniqueJson, signHostConfirmation } from '../../packages/signed-intent/src/index.js';
import { approveRegistration, verifiedSetupProfile } from '../../apps/owner-alpha/src/publisher/enrollment-host.js';
import { hash, loadHostAnchor, requireEnrollment as check, time } from '../../apps/owner-alpha/src/publisher/enrollment-policy.js';
import { DEFAULT_ACCOUNTS, userEntry } from './accounts.js';
import { isCompiled } from './runtime.js';
import { publisherCall } from '../../apps/owner-alpha/src/publisher/socket-client.js';
import { readPrivate } from '../../apps/owner-alpha/src/publisher/owner-keys.js';

// Only the public request and signed grant cross docker exec. The host key
// stays outside all containers and is loaded only after the human comparison.
const exchanges = new Set(['grant', 'approve', 'pending', 'host-confirm']);
const commands = new Set(['enroll-status', 'enroll-arm', 'enroll-link']);
const checkpointSocket = '/var/lib/cyberbaser-publisher-checkpoint/host-approval.sock';
function runPublisher(program, args, { input, env } = {}) {
  const result = spawnSync(program, args, { input, timeout: 15000, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin', ...env } });
  check(result.status === 0);
  return parseUniqueJson(result.stdout);
}
function containerCall(id, policyDigest) {
  check(hash(id));
  return (op, request) => {
    const admin = commands.has(op) && hash(policyDigest);
    check(admin || exchanges.has(op));
    const options = admin ? ['--env', `CYBERBASER_SETUP_POLICY_DIGEST=${policyDigest}`] : ['-i'];
    const result = runPublisher('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', 'exec', ...options,
      '--user', '65533:65530', id, '/opt/cyberbaser/bin/cyberbaser', 'publisher',
      ...(admin ? [op] : ['registration-exchange', op])], admin ? {} : { input: canonicalJson(request) });
    return op === 'pending' ? result.candidates : result;
  };
}

export async function registrationExchange(op) {
  check(process.getuid() === 65533 && exchanges.has(op));
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 8192);
    chunks.push(chunk);
  }
  const call = publisherCall(checkpointSocket);
  const result = await call(op, parseUniqueJson(Buffer.concat(chunks)));
  process.stdout.write(canonicalJson(op === 'pending' ? { candidates: result } : result));
}

// The private file is a raw base64url Ed25519 PKCS#8 key. Neither its
// contents nor a signature is ever printed, sent to the web app or put in argv.
export async function approveOnHost(source, keyFile, address, code) {
  check(process.getuid() === 0 && process.stdin.isTTY && process.stdout.isTTY);
  const { policy } = await loadHostAnchor(source);
  const call = address.startsWith('docker:') ? containerCall(address.slice(7)) : publisherCall(address);
  await approveRegistration({ policy, call, code: code.replaceAll(' ', ''),
    async loadHostKey() {
      check(await realpath(keyFile) === keyFile);
      const bytes = await readPrivate(keyFile, 0, (text) => fromB64url(text.trim(), 48));
      check(bytes);
      try { return await crypto.subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']); }
      finally { bytes.fill(0); }
    },
    async confirm({ server, origin, site, fingerprint, binding, registration }) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await terminal.question(`Compare directly with the plugin, not the authentication page:\n${server}, ${origin}, ${site}\nGenesis: ${fingerprint}\nDevice comparison: ${binding}\nOnly this registration code should match the intended browser: ${registration}\nType APPROVE only if all match: `) === 'APPROVE';
      } finally { terminal.close(); }
    } });
  process.stdout.write('Approved this registration only. Complete verification in the browser.\n');
}

// Local management commands drop to the installed publisher account in cli.js.
// Don't arm that installation while polling an unrelated socket.
async function localSetupCall(address, source, policyDigest) {
  check(address === checkpointSocket && await realpath(address) === address);
  const socket = await lstat(address);
  check(socket.isSocket() && socket.uid === userEntry(DEFAULT_ACCOUNTS.publisher)?.id && (socket.mode & 0o7777) === 0o600);
  const call = publisherCall(address);
  const env = { CYBERBASER_ENROLLMENT_POLICY: source, CYBERBASER_SETUP_POLICY_DIGEST: policyDigest,
    CYBERBASER_ENROLLMENT_TICKET: process.env.CYBERBASER_ENROLLMENT_TICKET,
    CYBERBASER_ENROLLMENT_RELAY: process.env.CYBERBASER_ENROLLMENT_RELAY };
  return (op, request) => commands.has(op)
    ? runPublisher(process.execPath, [...(isCompiled() ? [] : [`${import.meta.dir}/cli.js`]), 'publisher', op], { env })
    : call(op, request);
}

// Decode unpadded 48-byte PKCS#8 base64url straight from bytes so no JS string holds the private key.
function decodePkcs8B64url(raw) {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === 0x0a || raw[end - 1] === 0x0d)) end -= 1;
  if (end !== 64) return null;
  const out = new Uint8Array(48);
  for (let i = 0, o = 0; i < 64; i += 4, o += 3) {
    let v = 0;
    for (let j = 0; j < 4; j += 1) {
      const c = raw[i + j];
      const sextet = c >= 0x41 && c <= 0x5a ? c - 0x41
        : c >= 0x61 && c <= 0x7a ? c - 0x47
          : c >= 0x30 && c <= 0x39 ? c + 4
            : c === 0x2d ? 62 : c === 0x5f ? 63 : -1;
      if (sextet < 0) { out.fill(0); return null; }
      v = (v << 6) | sextet;
    }
    out[o] = (v >> 16) & 0xff;
    out[o + 1] = (v >> 8) & 0xff;
    out[o + 2] = v & 0xff;
  }
  return out;
}

async function setupKey(file) {
  check(await realpath(file) === file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw, bytes;
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.uid === 0 && stat.gid === 0 && (stat.mode & 0o7777) === 0o400 && stat.size <= 66);
    raw = await handle.readFile();
    bytes = decodePkcs8B64url(raw);
    check(bytes);
    return await crypto.subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']);
  } finally {
    raw?.fill(0);
    bytes?.fill(0);
    await handle.close();
  }
}

export async function runHostAdminSetup({ policy, call, write, question, loadHostKey, now = Date.now, wait = delay, timeoutMs = 900_000 }) {
  check(policy.provider.kind === 'passkey' && policy.opensAt <= now() && now() < policy.closesAt);
  let status = await call('enroll-status', {});
  if (status.pinned === true) {
    write('Site 1 is already configured. Return to your Cyberbaser plugin to finish pairing.\n');
    check(false);
  }
  check(status.mode === 'passkey' && status.pinned === false);
  if (status.armed === false) status = await call('enroll-arm', {});
  check(status.mode === 'passkey' && status.armed === true && status.pinned === false && status.window);
  const { profile, fingerprint } = await verifiedSetupProfile(policy, await call('enroll-link', {}));
  check(now() < profile.expiresAt);
  write(`Setup code: ${encodeSetupDescriptor(profile)}\nProfile fingerprint: ${fingerprint}\nWaiting for your Cyberbaser plugin to connect...\n`);
  const deadline = now() + timeoutMs;
  let candidates;
  for (;;) {
    check(now() < deadline);
    candidates = await call('pending', {});
    check(Array.isArray(candidates) && candidates.length <= 16 && now() < deadline);
    if (candidates.length) break;
    await wait(1500);
  }
  // Never trust a presentation string independently of the full signed B.
  const choices = new Map();
  for (const item of candidates) {
    const { display, deviceLabel, B, genesisFingerprint, expiresAt } = item;
    check(hash(B) && display === B.slice(0, 16).match(/.{4}/gu).join(' ') && !choices.has(display)
      && hash(genesisFingerprint) && time(expiresAt) && now() < expiresAt && typeof deviceLabel === 'string'
      && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(deviceLabel));
    choices.set(display, item);
  }
  for (const { display, deviceLabel, genesisFingerprint } of choices.values()) {
    write(`Server: ${policy.serverName}\nDevice: ${deviceLabel}\n\nMatch code: ${display}\n\nGenesis fingerprint: ${genesisFingerprint}\n`);
  }
  const chosen = choices.get(await question('Enter the exact Match code shown in your plugin to approve: '));
  check(chosen);
  const { B, genesisFingerprint, genesisDigest, candidateDeviceId, candidatePairingPublicKey, expiresAt } = chosen;
  const issuedAt = now();
  check(issuedAt < deadline && issuedAt < expiresAt);
  const body = { installationId: policy.installationId, publisher: policy.publisher, site: 'site-1', policyDigest: profile.policyDigest,
    B, genesisFingerprint, genesisDigest, candidateDeviceId, candidatePairingPublicKey, issuedAt, expiresAt: Math.min(issuedAt + 300_000, expiresAt) };
  const signature = await signHostConfirmation(await loadHostKey(), body);
  const pin = await crypto.subtle.importKey('raw', Buffer.from(policy.provider.hostPublicKey, 'hex'), 'Ed25519', false, ['verify']);
  check(await crypto.subtle.verify('Ed25519', pin, fromB64url(signature, 64), enrollmentFrame(ADMIN_ENROLLMENT_HOST_CONFIRM_DOMAIN, body)));
  check(now() < body.expiresAt);
  const result = await call('host-confirm', { body, signature });
  check(result.pinned === true && result.B === B);
  write('Approved. Return to your Cyberbaser plugin to finish setup.\n');
}

export async function adminSetupOnHost(source, keyFile, address) {
  check(process.getuid() === 0 && process.stdin.isTTY && process.stdout.isTTY);
  const { policy, policyDigest } = await loadHostAnchor(source);
  const call = address.startsWith('docker:') ? containerCall(address.slice(7), policyDigest)
    : await localSetupCall(address, source, policyDigest);
  await runHostAdminSetup({ policy, call, loadHostKey: () => setupKey(keyFile), write: (text) => process.stdout.write(text),
    async question(prompt) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      const controller = new AbortController();
      terminal.once('SIGINT', () => controller.abort());
      terminal.once('close', () => controller.abort());
      try { return await terminal.question(prompt, { signal: controller.signal }); }
      finally { terminal.close(); }
    } });
}
