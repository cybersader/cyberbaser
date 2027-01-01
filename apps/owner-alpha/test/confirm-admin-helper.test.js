// Tests deploy/owner-alpha/one-app/truenas/confirm-admin.py against the real
// runHostAdminSetup with a throwaway enrollment fixture and a small fake
// ssh+sudo wrapper standing in for the remote appliance command.
import { afterEach, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { canonicalJson, sha256Hex } from '../../../packages/signed-intent/src/index.js';
import * as wire from '../../../packages/signed-intent/src/admin-enrollment.js';
import { serverProfile } from '../../obsidian-cyberbaser/src/core/admin-enrollment.js';
import { startHostApproval } from '../src/publisher/enrollment-host.js';
import { removeTree } from '../src/safe-remove.js';
import { anchor, cleanup, entry, fixture, host, key, other, passkey } from './enrollment-fixture.js';

const HELPER = fileURLToPath(new URL('../../../deploy/owner-alpha/one-app/truenas/confirm-admin.py', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUN = process.execPath;

const extraClean = [];
afterEach(async () => {
  for (const dispose of extraClean.splice(0).reverse()) await dispose();
  await cleanup();
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitPidDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await Bun.sleep(40);
  }
  return !pidAlive(pid);
}

// Writes a small fake ssh+sudo wrapper script that:
//   - records its PID (for leak/orphan checks),
//   - prompts for a sudo password on the PTY,
//   - validates the password against EXPECTED_PASSWORD (or rejects with Sorry, try again.),
//   - invokes the real `runHostAdminSetup` against the throwaway fixture's host-approval socket.
async function buildFakeSshSudoFixture({ dieStage = null, expectedPassword = 'synth-sudo-password-94821', arm = false } = {}) {
  const f = await fixture({ provider: passkey, arm });
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cb-confirm-admin-')));
  await chmod(dir, 0o700);
  extraClean.push(() => removeTree(dir));

  const socket = await startHostApproval({ checkpointDirectory: f.options.checkpointDirectory, gate: f.gate });
  extraClean.push(() => socket.close());

  const policyFile = path.join(dir, 'policy.json');
  await writeFile(policyFile, anchor(f.policy), { mode: 0o600 });

  const hostKeyFile = path.join(dir, 'host.pk8');
  const pk8 = host.privateKey.export({ type: 'pkcs8', format: 'der' });
  await writeFile(hostKeyFile, Buffer.from(pk8).toString('base64url'), { mode: 0o600 });

  const pidFile = path.join(dir, 'child.pid');
  const wrapper = path.join(dir, 'fake-ssh-sudo.mjs');
  const runnerScript = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { runHostAdminSetup } from ${JSON.stringify(path.join(REPO_ROOT, 'packaging/src/approve-registration.js'))};
import { publisherEnrollmentCommand } from ${JSON.stringify(path.join(REPO_ROOT, 'packaging/src/cli.js'))};
import { publisherCall } from ${JSON.stringify(path.join(REPO_ROOT, 'apps/owner-alpha/src/publisher/socket-client.js'))};
import { fromB64url } from ${JSON.stringify(path.join(REPO_ROOT, 'packages/signed-intent/src/index.js'))};

writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));

async function readLine(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ac = new AbortController();
  rl.once('SIGINT', () => ac.abort());
  rl.once('close', () => ac.abort());
  try { return await rl.question(prompt, { signal: ac.signal }); }
  finally { rl.close(); }
}

const expectedPw = ${JSON.stringify(expectedPassword)};
for (let attempt = 0; attempt < 3; attempt++) {
  const pw = await readLine('[sudo] password for admin: ');
  if (pw === expectedPw) break;
  process.stdout.write('Sorry, try again.\\n');
  if (attempt === 2) process.exit(1);
}

const dieStage = ${JSON.stringify(dieStage)};
if (dieStage === 'before-ready') process.exit(42);

const anchorText = readFileSync(${JSON.stringify(policyFile)}, 'utf8');
const { policy, policyDigest } = JSON.parse(anchorText);
const exchange = publisherCall(${JSON.stringify(socket.address)});
const env = { CYBERBASER_ENROLLMENT_TICKET: 'endpoint1', CYBERBASER_SETUP_POLICY_DIGEST: policyDigest };
const options = {
  directory: ${JSON.stringify(f.options.directory)},
  checkpointDirectory: ${JSON.stringify(f.options.checkpointDirectory)},
  now: () => ${f.clock.at},
  enrollment: { source: () => anchorText },
};
const call = async (op, request) => {
  if (!op.startsWith('enroll-')) return exchange(op, request);
  return publisherEnrollmentCommand(options, op, undefined, env);
};

await runHostAdminSetup({
  policy,
  call,
  now: () => ${f.clock.at},
  write(text) {
    process.stdout.write(text);
    if (dieStage === 'after-ready' && text.includes('Waiting for your Cyberbaser plugin')) {
      process.exit(43);
    }
  },
  async loadHostKey() {
    const raw = readFileSync(${JSON.stringify(hostKeyFile)}, 'utf8').trim();
    const bytes = fromB64url(raw, 48);
    return crypto.subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']);
  },
  async question(prompt) {
    if (dieStage === 'at-prompt') {
      process.stdout.write(prompt);
      process.exit(44);
    }
    return readLine(prompt);
  },
});
`;
  await writeFile(wrapper, runnerScript, { mode: 0o700 });

  const pwFile = path.join(dir, 'sudo.pw');
  await writeFile(pwFile, `${expectedPassword}\n`, { mode: 0o600 });
  const profileOut = path.join(dir, 'profile.json');
  const decisionFile = path.join(dir, 'decision.txt');

  return { f, dir, wrapper, pwFile, profileOut, decisionFile, pidFile, expectedPassword };
}

function startHelper({ pwFile, profileOut, decisionFile, timeout = 20, cmd }) {
  const args = [HELPER, '--profile-out', profileOut, '--decision-file', decisionFile, '--timeout', String(timeout)];
  if (pwFile !== null) args.push('--password-file', pwFile);
  args.push('--', ...cmd);
  const child = spawn('python3', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const events = [];
  const waiters = [];
  let stdoutAll = '';
  let stderrAll = '';
  let partial = '';

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stdoutAll += text;
    partial += text;
    let idx;
    while ((idx = partial.indexOf('\n')) !== -1) {
      const line = partial.slice(0, idx);
      partial = partial.slice(idx + 1);
      const parsed = JSON.parse(line);
      events.push(parsed);
      for (const w of waiters.splice(0)) w();
    }
  });
  child.stderr.on('data', (chunk) => { stderrAll += chunk.toString('utf8'); });

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const waitForEvent = async (predicate, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await Promise.race([
        new Promise((resolve) => waiters.push(resolve)),
        exited,
        Bun.sleep(50),
      ]);
      const foundAfter = events.find(predicate);
      if (foundAfter) return foundAfter;
      if (child.exitCode !== null) break;
    }
    throw new Error(`Timed out waiting for event; got ${JSON.stringify(events)}; stderr=${stderrAll}`);
  };
  return {
    child,
    events,
    exited,
    waitForEvent,
    output: () => ({ stdout: stdoutAll, stderr: stderrAll }),
  };
}

function assertNoSecretsLeaked(output, password, profileBytes = null) {
  const combined = `${output.stdout}\n${output.stderr}`;
  expect(combined).not.toContain(password);
  expect(combined).not.toContain('cyberbaser-setup:v1.');
  if (profileBytes) {
    const b64Payload = Buffer.from(profileBytes).toString('base64url');
    expect(combined).not.toContain(b64Payload);
  }
}

async function addSecondCandidate(f) {
  const pairing = await key(11);
  const genesis = await entry(other, 'genesis', { ...f.tuple.genesis.body, device: other.record });
  const { body: { T, C } } = await f.gate.begin({
    ...f.tuple,
    genesis,
    candidatePairingPublicKey: pairing.base64,
    clientEndpointId: 'c'.repeat(64),
    deviceLabel: 'Other laptop',
  });
  const proofs = await wire.signEnrollmentProofs(other.cryptoKey, pairing.cryptoKey, T, C);
  await f.gate.submit(proofs);
  return { B: proofs.B, display: proofs.B.slice(0, 16).match(/.{4}/gu).join(' ') };
}

test('confirm-admin.py: end-to-end success against real runHostAdminSetup, 0600 profile accepted by real serverProfile parser, no secret leaks', async () => {
  const env = await buildFakeSshSudoFixture();
  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    cmd: [BUN, env.wrapper],
  });

  const ready = await h.waitForEvent((e) => e.event === 'ready');
  expect(ready.fingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/u);

  // Verify --profile-out mode is 0600 and accepted by the real plugin parser (`serverProfile`).
  const profileStat = await lstat(env.profileOut);
  expect(profileStat.mode & 0o777).toBe(0o600);
  const profileText = await readFile(env.profileOut, 'utf8');
  const parsedProfile = await serverProfile(profileText, ready.fingerprint);
  expect(parsedProfile).toMatchObject({
    publisher: env.f.policy.publisher,
    serverName: env.f.policy.serverName,
    policyDigest: sha256Hex(canonicalJson(env.f.policy)),
    ticket: 'endpoint1',
  });

  // Submit one candidate device to the real enrollment gatekeeper.
  const submitted = await env.f.prepare();
  const expectedMatch = submitted.B.slice(0, 16).match(/.{4}/gu).join(' ');

  const dev = await h.waitForEvent((e) => e.event === 'device');
  expect(dev).toEqual({
    event: 'device',
    server: env.f.policy.serverName,
    device: env.f.tuple.deviceLabel,
    match: expectedMatch,
  });

  // Ensure it does NOT approve on its own before --decision-file appears.
  await Bun.sleep(200);
  expect((await env.f.ring.status()).ringState).toBe('uninitialized');

  // Write the exact Match code to --decision-file.
  await writeFile(env.decisionFile, `${expectedMatch}\n`, { mode: 0o600 });

  const approved = await h.waitForEvent((e) => e.event === 'approved');
  expect(approved).toEqual({ event: 'approved' });
  const exit = await h.exited;
  expect(exit.code).toBe(0);
  expect((await env.f.ring.status()).ringState).toBe('pinned');

  const childPid = Number(await readFile(env.pidFile, 'utf8'));
  expect(await waitPidDead(childPid)).toBe(true);
  assertNoSecretsLeaked(h.output(), env.expectedPassword, profileText);
}, 30_000);

test('confirm-admin.py: refuses password file readable by other users without spawning child', async () => {
  const env = await buildFakeSshSudoFixture();
  await chmod(env.pwFile, 0o644);
  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    cmd: [BUN, env.wrapper],
  });
  const exit = await h.exited;
  expect(exit.code).not.toBe(0);
  expect(h.events).toEqual([{ event: 'failed', reason: 'password-file-permissions' }]);
  await expect(readFile(env.pidFile, 'utf8')).rejects.toThrow();
  assertNoSecretsLeaked(h.output(), env.expectedPassword);
}, 15_000);

test('confirm-admin.py: wrong sudo password fails immediately, exits non-zero, leaves no child running, leaks no password', async () => {
  const env = await buildFakeSshSudoFixture();
  const wrongPw = 'wrong-sudo-password-77123';
  await writeFile(env.pwFile, `${wrongPw}\n`, { mode: 0o600 });
  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    cmd: [BUN, env.wrapper],
  });
  const exit = await h.exited;
  expect(exit.code).not.toBe(0);
  expect(h.events.at(-1)).toEqual({ event: 'failed', reason: 'wrong-password' });
  const childPid = Number(await readFile(env.pidFile, 'utf8'));
  expect(await waitPidDead(childPid)).toBe(true);
  assertNoSecretsLeaked(h.output(), wrongPw);
}, 20_000);

test('confirm-admin.py: wrong match code in decision file refuses approval, exits non-zero, leaves ring unpinned and no child running', async () => {
  const env = await buildFakeSshSudoFixture();
  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    cmd: [BUN, env.wrapper],
  });
  await h.waitForEvent((e) => e.event === 'ready');
  await env.f.prepare();
  const dev = await h.waitForEvent((e) => e.event === 'device');
  // Write a slightly wrong match code (trailing space or different hex).
  await writeFile(env.decisionFile, `${dev.match} \n`, { mode: 0o600 });
  const exit = await h.exited;
  expect(exit.code).not.toBe(0);
  expect(h.events.at(-1)).toEqual({ event: 'failed', reason: 'decision-mismatch' });
  expect((await env.f.ring.status()).ringState).toBe('uninitialized');
  const childPid = Number(await readFile(env.pidFile, 'utf8'));
  expect(await waitPidDead(childPid)).toBe(true);
  assertNoSecretsLeaked(h.output(), env.expectedPassword, await readFile(env.profileOut, 'utf8'));
}, 25_000);

test('confirm-admin.py: two waiting devices reports both, approves neither, exits non-zero, leaves no child running', async () => {
  // Arm beforehand and submit BOTH candidates before starting runHostAdminSetup
  // so `pending` returns both candidates together.
  const env = await buildFakeSshSudoFixture({ arm: true });
  const first = await env.f.prepare();
  const second = await addSecondCandidate(env.f);
  const firstMatch = first.B.slice(0, 16).match(/.{4}/gu).join(' ');

  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    cmd: [BUN, env.wrapper],
  });
  const exit = await h.exited;
  expect(exit.code).not.toBe(0);
  const deviceEvents = h.events.filter((e) => e.event === 'device');
  expect(deviceEvents).toHaveLength(2);
  expect(deviceEvents.map((e) => e.match).sort()).toEqual([firstMatch, second.display].sort());
  expect(h.events.at(-1)).toEqual({ event: 'failed', reason: 'multiple-devices' });
  expect((await env.f.ring.status()).ringState).toBe('uninitialized');
  const childPid = Number(await readFile(env.pidFile, 'utf8'));
  expect(await waitPidDead(childPid)).toBe(true);
  assertNoSecretsLeaked(h.output(), env.expectedPassword, await readFile(env.profileOut, 'utf8'));
}, 25_000);

test('confirm-admin.py: timeout fails non-zero and terminates the child process group', async () => {
  const env = await buildFakeSshSudoFixture();
  const h = startHelper({
    pwFile: env.pwFile,
    profileOut: env.profileOut,
    decisionFile: env.decisionFile,
    timeout: 2.0,
    cmd: [BUN, env.wrapper],
  });
  await h.waitForEvent((e) => e.event === 'ready');
  const exit = await h.exited;
  expect(exit.code).not.toBe(0);
  expect(h.events.at(-1)).toEqual({ event: 'failed', reason: 'timeout' });
  const childPid = Number(await readFile(env.pidFile, 'utf8'));
  expect(await waitPidDead(childPid)).toBe(true);
  assertNoSecretsLeaked(h.output(), env.expectedPassword, await readFile(env.profileOut, 'utf8'));
}, 25_000);

test('confirm-admin.py: child dying midway (before ready, after ready, at prompt) always fails non-zero', async () => {
  for (const dieStage of ['before-ready', 'after-ready', 'at-prompt']) {
    const env = await buildFakeSshSudoFixture({ dieStage, arm: dieStage === 'at-prompt' });
    if (dieStage === 'at-prompt') await env.f.prepare();
    const h = startHelper({
      pwFile: env.pwFile,
      profileOut: env.profileOut,
      decisionFile: env.decisionFile,
      timeout: 15,
      cmd: [BUN, env.wrapper],
    });
    const exit = await h.exited;
    expect(exit.code).not.toBe(0);
    expect(h.events.at(-1)?.event).toBe('failed');
    const childPid = Number(await readFile(env.pidFile, 'utf8'));
    expect(await waitPidDead(childPid)).toBe(true);
    assertNoSecretsLeaked(h.output(), env.expectedPassword);
  }
}, 30_000);
