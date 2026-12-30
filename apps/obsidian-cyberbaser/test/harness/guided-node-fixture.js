// Used only by phone-step.mjs --guided. Real site app, setup management and
// gatekeeper; the trusted helper's admin transport is local Unix sockets.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { createFirstOwnerRing } from '../../src/core/ring-bootstrap.js';
import { ringClaimMac } from '../../../../packages/signed-intent/src/ring-claim.js';
import { createAgentProposalRehearsal } from '../../../owner-alpha/bin/agent-proposal-rehearsal.js';
import { AGENT_REHEARSAL_DELIVERY_PATH, REPOSITORY } from '../../../owner-alpha/bin/suggestions-rehearsal-fixture.js';
import { loadOwnerAlphaConfig } from '../../../owner-alpha/src/config.js';
import { ownerRequest } from '../../../owner-alpha/src/publisher/owner-control.js';
import { createOwnerRing } from '../../../owner-alpha/src/publisher/owner-ring.js';
import { startPublisher } from '../../../owner-alpha/src/publisher/server.js';
import { provisionSetupIdentity, startSetupManagement } from '../../../owner-alpha/src/setup-management.js';
import { prepareStore, storeContextFromConfig } from '../../../owner-alpha/src/store.js';
import { startServerSetup } from '../../../../packaging/src/setup-session.js';
import { PLUGIN_FILES, pluginDigest } from '../../../../packaging/src/setup-vault.js';

const SITE = 'Pairing rehearsal';
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const never = new Promise(() => {});

// The publisher still validates its own objects, job and approval through the
// real gate. Translate only the policy URL in transport commands to this one
// bare repository. Every other transport is refused, independent of host Git.
async function localPublisher(fixture, { socketPath, owners, pushLog }) {
  const configRaw = JSON.parse(await readFile(fixture.configFile, 'utf8'));
  await writeFile(fixture.configFile, JSON.stringify({ ...configRaw, publisher: { socketPath } }));
  const config = await loadOwnerAlphaConfig(fixture.configFile);
  const context = storeContextFromConfig(config, fixture.projectRoot);
  await prepareStore(context);
  const shim = path.join(fixture.root, 'publisher-bin');
  await mkdir(shim, { mode: 0o700 });
  await writeFile(pushLog, '');
  await writeFile(path.join(shim, 'git'), `#!/bin/bash
set -euo pipefail
export GIT_ALLOW_PROTOCOL=file
globals=()
while [[ "$1" == --git-dir || "$1" == -c || "$1" == --no-pager ]]; do
  if [[ "$1" == --no-pager ]]; then globals+=("$1"); shift; else globals+=("$1" "$2"); shift 2; fi
done
if [[ "$1" == push || "$1" == ls-remote || "$1" == fetch ]]; then
  args=("$@"); matches=0
  for ((i=1; i<\${#args[@]}; i++)); do
    if [[ "\${args[i]}" == "$CB_GUIDED_POLICY_URL" ]]; then args[i]="$CB_GUIDED_LOCAL_FORGE"; matches=$((matches + 1)); fi
  done
  [[ "$matches" == 1 ]]
  if [[ "$1" == push ]]; then printf 'push\n' >> "$CB_GUIDED_PUSH_LOG"; fi
  exec /usr/bin/git "\${globals[@]}" -c protocol.file.allow=always "\${args[@]}"
fi
exec /usr/bin/git "\${globals[@]}" "$@"
`, { mode: 0o700 });
  const variables = { PATH: `${shim}:${process.env.PATH}`, CB_GUIDED_POLICY_URL: REPOSITORY,
    CB_GUIDED_LOCAL_FORGE: fixture.remote, CB_GUIDED_PUSH_LOG: pushLog };
  const before = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  try {
    return await startPublisher({ config, context, socketPath, repository: path.join(fixture.root, 'gatekeeper.git'),
      owners, forgeAccess: null, log: () => {} });
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

export async function guidedFixture({ relay, port, workspaceFile, pluginBuild }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/$/u.test(relay)) throw new Error('Guided walkthrough needs the disposable loopback relay');
  const scratch = await mkdtemp('/tmp/cb-guided-');
  const socketPath = path.join(scratch, 'pub.sock');
  const owners = { directory: path.join(scratch, 'owners'), checkpointDirectory: path.join(scratch, 'checkpoint') };
  const pushLog = path.join(scratch, 'pushes');
  const targetVault = path.join(scratch, 'vault');
  const managementDirectory = path.join(scratch, 'mgmt');
  const linkCalls = [];
  let fixture, publisher, management, helper;
  let pairingShift = 0;
  const input = createInterface({ input: process.stdin });
  const signalStop = () => input.close();
  process.on('SIGTERM', signalStop);
  try {
    const files = Object.fromEntries(await Promise.all(PLUGIN_FILES.map(async (name) => [name, await readFile(path.join(pluginBuild, name))])));
    const old = await readFile(workspaceFile, 'utf8');
    const revised = old.replace('red folder', 'green binder');
    if (old === revised) throw new Error('Missing synthetic change');
    const capture = (text) => ({ source: 'synthetic-workspace', path: AGENT_REHEARSAL_DELIVERY_PATH, text });
    fixture = await createAgentProposalRehearsal({ port, before: capture(old), after: capture(revised), siteTitle: SITE,
      iroh: relay, publication: { workspaceText: revised }, pairingClock: () => Date.now() + pairingShift,
      preparePublisher: async (value) => { publisher = await localPublisher(value, { socketPath, owners, pushLog }); } });
    const base = await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main']);
    const ring = await createOwnerRing({ ...owners, uid: process.getuid() });
    const status = () => ownerRequest({ socketPath, op: 'status' });
    const identity = await provisionSetupIdentity(managementDirectory);
    management = await startSetupManagement({ directory: managementDirectory, port, complete: () => true });
    management.markNormal(fixture.runtime);
    await mkdir(path.join(targetVault, '.obsidian'), { recursive: true, mode: 0o700 });
    const record = { version: 2, name: SITE, ...identity, app: 'native', port, repository: REPOSITORY, pluginSha256: pluginDigest(files),
      transport: { provider: 'ssh', host: '127.0.0.1', port: 22, login: 'fixture', credential: 'agent',
        hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } };
    const sockets = new Set();
    const adminActions = [];
    const candidateStreams = [];
    const providers = { ssh: { async connect() {
      return { closed: never, openService(name) {
        if (name !== 'setup') throw new Error('unexpected service');
        const stream = net.connect(path.join(managementDirectory, 'service.sock'));
        sockets.add(stream);
        const closed = new Promise((resolve) => stream.once('close', () => { sockets.delete(stream); resolve(); }));
        stream.on('error', () => {});
        return { input: stream, output: stream, closed, close: () => stream.destroy() };
      }, async admin(request) {
        adminActions.push(request.action);
        const stream = net.connect(path.join(managementDirectory, 'admin.sock'));
        stream.write(`${JSON.stringify(request)}\n`);
        const chunks = [];
        try { for await (const chunk of stream) chunks.push(chunk); }
        finally { stream.destroy(); }
        return JSON.parse(Buffer.concat(chunks));
      }, async publisher(op) {
        if (op !== 'ring-claim-open') throw new Error('unexpected publisher operation');
        candidateStreams.push(op);
        return ring.openClaim();
      }, pluginFile: async (name) => files[name], async close() { for (const stream of sockets) stream.destroy(); } };
    } } };
    let action;
    send({ ready: true, origin: fixture.runtime.ownerOrigin, path: AGENT_REHEARSAL_DELIVERY_PATH,
      ordinaryLogin: fixture.issueSignInUrl(), scratch, targetVault });
    for await (const line of input) {
      let id;
      try {
        const request = JSON.parse(line);
        ({ id } = request);
        let value;
        switch (request.op) {
          case 'substituted-genesis': {
            // Two freshly generated fixture histories. The proof for A must
            // not authorize B. No fixture key or claim enters the receipt.
            const { claim } = await ring.openClaim();
            const [a, b] = await Promise.all([createFirstOwnerRing({ sites: [ring.publisher] }), createFirstOwnerRing({ sites: [ring.publisher] })]);
            const mac = await ringClaimMac(claim, ring.publisher, a.publicHandoff.fingerprint);
            const refused = await ownerRequest({ socketPath, op: 'ring-claim', history: b.publicHandoff.history, mac });
            value = { reason: refused.body?.reason, ringState: (await status()).ringState };
            break;
          }
          case 'open': {
            if (helper) throw new Error('already open');
            helper = await startServerSetup(record, { runtime: scratch, providers, browser: async ({ directory, onAction }) => {
              action = onAction;
              return { closed: never, async close() {}, open(token) { value = { socket: path.join(directory, 'browser.sock'), token }; } };
            }, desktop: {
              discoverVaults: async () => [{ id: 'fixture-vault', directory: targetVault, open: false }],
              chooseVault: () => { throw new Error('unexpected vault chooser'); },
              openObsidian: async (link) => linkCalls.push(link),
              notice: (text) => { throw new Error(text); },
            } });
            break;
          }
          case 'click': {
            if (!action || request.payload !== 'add-this-computer') throw new Error('unexpected console action');
            await action(request.payload);
            if (linkCalls.length !== 1 || adminActions.join(',') !== 'issue-signin,issue-pairing'
              || candidateStreams.length !== 1) throw new Error('expected one private helper handoff');
            const actual = await readFile(path.join(targetVault, '.obsidian/plugins/cyberbaser/main.js'));
            if (!actual.equals(files['main.js'])) throw new Error('installed plugin differs from harness build');
            value = linkCalls.pop();
            break;
          }
          case 'ring': {
            const state = await status();
            value = { ringState: state.ringState, head: state.head, devices: state.devices };
            break;
          }
          case 'second-claim': {
            try { await ring.openClaim(); value = 'unexpected-success'; }
            catch (error) { value = error.details?.reason; }
            break;
          }
          case 'advance-pairing-clock': pairingShift += 301_000; value = true; break;
          case 'forge': {
            const head = await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main']);
            const changed = await fixture.git(fixture.remote, ['diff', '--name-only', base, head]);
            const bytes = await fixture.git(fixture.remote, ['show', `${head}:${AGENT_REHEARSAL_DELIVERY_PATH}`], { encoding: 'buffer' });
            const count = Number(await fixture.git(fixture.remote, ['rev-list', '--count', `${base}..${head}`]));
            const pushes = (await readFile(pushLog, 'utf8')).trim().split('\n').filter(Boolean).length;
            value = { pushes, count, changed, exact: bytes.equals(Buffer.from(revised)) };
            break;
          }
          default: throw new Error('unexpected fixture request');
        }
        send({ id, ok: true, value });
      } catch (error) { send({ id, ok: false, error: error.message }); }
    }
  } finally {
    input.close();
    process.off('SIGTERM', signalStop);
    await helper?.close();
    await management?.close();
    await fixture?.cleanup();
    await publisher?.close();
    await rm(scratch, { recursive: true });
  }
}
