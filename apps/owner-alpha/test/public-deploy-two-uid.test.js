// The public deploy with the real two-account layout (test/two-uid/): the
// node writes the job records, the publisher (another uid, sharing only the
// job store's group) renders the approved commit from its own mirror with the
// pinned renderer under render isolation, and deploys it to a fake Cloudflare.
// The node cannot read the publisher's credential or home. Runs in a private
// user namespace with several mapped uids; skipped where the host cannot.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/u, '');
const script = path.join(repo, 'apps/owner-alpha/test/two-uid/public-deploy.sh');
const launcher = path.join(repo, 'deploy/owner-alpha/one-app/render-offline.c');
const capable = spawnSync('unshare', ['--user', '--map-auto', '--map-root-user', '--', 'true']).status === 0
  && spawnSync('cc', ['--version']).status === 0;

test.skipIf(!capable)('node and publisher as two accounts: the publisher builds and deploys; the node cannot read its credential', () => {
  const result = spawnSync('sh', [script, repo, process.execPath, launcher], { encoding: 'utf8', timeout: 180_000 });
  const lines = result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const step = (name) => lines.find((line) => line.step === name);
  expect(result.status, result.stderr).toBe(0);
  expect(step('node-job').uid).toBe(1001);
  const deployed = step('publisher-deploy');
  expect(deployed).toMatchObject({ uid: 1002, state: 'public-live', commit: step('mirror').commit, deployUid: 1002, scratchLeft: 0 });
  expect(deployed.page).toContain('Approved words.');
  // The credential directory and file stay private to the publisher.
  expect(deployed.deployMode).toBe(0o700);
  expect(deployed.credentialMode).toBe(0o600);
  expect(step('node-probe')).toEqual({ step: 'node-probe', uid: 1001, credential: 'EACCES', home: 'EACCES' });
}, 200_000);
