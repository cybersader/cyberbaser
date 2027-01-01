import { expect, test } from 'bun:test';
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPrivateFile } from '../src/proposal-decisions.js';
import { createForgeStateFile } from '../src/publisher/forge-access.js';
import { readPrivate } from '../src/publisher/owner-keys.js';
import { openSiteRegistry } from '../src/sites/registry.js';
import { expectRejected } from './async-assert.js';

const uid = process.getuid();

test('site registry read while atomically replaced succeeds and still refuses hardlinks and loose permissions', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cb-registry-swap-'));
  try {
    const file = path.join(directory, 'sites.json');
    const registry = openSiteRegistry({ file, clock: () => 1 });
    await registry.migrateLegacy({ port: 4517, repository: 'cybersader/site' });
    const makeRegistry = (createdAt) => JSON.stringify({
      v: 1,
      nextPort: 4521,
      sites: [{
        slug: 'site-1',
        label: 'First site',
        layout: 'legacy',
        state: 'ready',
        ports: { owner: 4517, reader: 4518 },
        publisher: null,
        owners: [],
        runner: 'node-render',
        repository: 'cybersader/site',
        createdAt,
      }],
    });
    const swap = async (n) => {
      await writeFile(`${file}.next`, makeRegistry(n), { mode: 0o600 });
      await rename(`${file}.next`, file);
    };
    await swap(0);
    let writing = true;
    let stopWriter = false;
    const writer = (async () => {
      for (let n = 1; n <= 3000 && !stopWriter; n += 1) await swap(n);
      writing = false;
    })();
    try {
      let last = 0;
      while (writing) {
        const current = await registry.read();
        expect(current.sites[0].createdAt).toBeGreaterThanOrEqual(last);
        last = current.sites[0].createdAt;
      }
    } finally {
      stopWriter = true;
      await writer;
    }

    // A second name (hardlink) is still refused.
    const extraName = path.join(directory, 'sites-other.json');
    await link(file, extraName);
    await expectRejected(registry.read(), { code: 'unsafe-site-registry' });
    await unlink(extraName);

    // Loose permissions are still refused.
    await chmod(file, 0o644);
    await expectRejected(registry.read(), { code: 'unsafe-site-registry' });
    await chmod(file, 0o600);

    // A symlink is still refused.
    const target = path.join(directory, 'target.json');
    await rename(file, target);
    await symlink(target, file);
    await expect(registry.read()).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('owner-keys readPrivate succeeds across mid-read replacements and still refuses hardlinks, loose permissions, and wrong owner', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cb-owner-keys-swap-'));
  try {
    const file = path.join(directory, 'owners.json');
    const swap = async (n) => {
      await writeFile(`${file}.next`, JSON.stringify({ n }), { mode: 0o600 });
      await rename(`${file}.next`, file);
    };
    await swap(0);
    let writing = true;
    let stopWriter = false;
    const writer = (async () => {
      for (let n = 1; n <= 3000 && !stopWriter; n += 1) await swap(n);
      writing = false;
    })();
    try {
      let last = 0;
      while (writing) {
        const { n } = await readPrivate(file, uid);
        expect(n).toBeGreaterThanOrEqual(last);
        last = n;
      }
    } finally {
      stopWriter = true;
      await writer;
    }

    // Hardlink (nlink > 1) is still refused.
    const extraName = path.join(directory, 'owners-link.json');
    await link(file, extraName);
    await expectRejected(readPrivate(file, uid), { code: 'publisher-unsafe-owner-state' });
    await unlink(extraName);

    // Wrong owner is still refused.
    await expectRejected(readPrivate(file, uid + 1), { code: 'publisher-unsafe-owner-state' });

    // Loose permissions are still refused.
    await chmod(file, 0o640);
    await expectRejected(readPrivate(file, uid), { code: 'publisher-unsafe-owner-state' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test('forge-access state file read succeeds across mid-read replacements and still refuses hardlinks, loose permissions, and wrong owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cb-forge-swap-'));
  const directory = path.join(root, 'forge');
  try {
    await mkdir(directory, { mode: 0o700 });
    const state = createForgeStateFile({ directory, name: 'token.json', uid });
    const file = path.join(directory, 'token.json');
    const swap = async (n) => {
      await writeFile(`${file}.next`, JSON.stringify({ v: 1, n }), { mode: 0o600 });
      await rename(`${file}.next`, file);
    };
    await swap(0);
    let writing = true;
    let stopWriter = false;
    const writer = (async () => {
      for (let n = 1; n <= 3000 && !stopWriter; n += 1) await swap(n);
      writing = false;
    })();
    try {
      let last = 0;
      while (writing) {
        const value = await state.read();
        expect(value.n).toBeGreaterThanOrEqual(last);
        last = value.n;
      }
    } finally {
      stopWriter = true;
      await writer;
    }

    // Hardlink (nlink > 1) is still refused.
    const extraName = path.join(directory, 'token-link.json');
    await link(file, extraName);
    await expectRejected(state.read(), { code: 'forge-unsafe-state' });
    await unlink(extraName);

    // Wrong owner is still refused.
    const wrongOwner = createForgeStateFile({ directory, name: 'token.json', uid: uid + 1 });
    await expectRejected(wrongOwner.read(), { code: 'forge-unsafe-state' });

    // Loose permissions are still refused.
    await chmod(file, 0o640);
    await expectRejected(state.read(), { code: 'forge-unsafe-state' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test('a job status read while it is replaced is the new status, and a second name is still refused', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cb-job-swap-'));
  try {
    const file = path.join(directory, 'state.json');
    const swap = async (n) => {
      await writeFile(`${file}.next`, JSON.stringify({ n }), { mode: 0o600 });
      await rename(`${file}.next`, file);
    };
    await swap(0);
    let writing = true;
    const writer = (async () => {
      try { for (let n = 1; n <= 3000; n += 1) await swap(n); } finally { writing = false; }
    })();
    let last = 0;
    while (writing) {
      const { n } = JSON.parse((await readPrivateFile(file, 'job status', 1024)).toString('utf8'));
      expect(n).toBeGreaterThanOrEqual(last);
      last = n;
    }
    await writer;
    await link(file, `${file}.second`);
    await expectRejected(readPrivateFile(file, 'job status', 1024), { code: 'unsafe-decision-artifact' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
