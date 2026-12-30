import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { UNIT_TEXTS } from '../src/units.js';
import { LAYOUT, desktopEnrollUid, nodeServiceArgs, publisherServiceMode } from '../src/platform/linux-systemd.js';

// The installed services choose their mode from what exists: setup until the
// node config (and the publisher's copy of it) exists, then the normal modes.

test.skipIf(existsSync(LAYOUT.publisherConfig) || existsSync(LAYOUT.config))('before setup: the publisher runs in setup mode with the mirror and notes copy', () => {
  const plan = publisherServiceMode({ version: 1, github: { clientId: 'Iv23liFAKEcyberbaser', origin: 'http://127.0.0.1:9' } });
  expect(plan).toEqual({
    mode: 'setup', socketPath: LAYOUT.publisherSocket, stateDirectory: LAYOUT.publisherForge, clientId: 'Iv23liFAKEcyberbaser',
    mirror: LAYOUT.mirror, checkout: `${LAYOUT.notes}/notes`, github: { clientId: 'Iv23liFAKEcyberbaser', origin: 'http://127.0.0.1:9' },
    // Signed publish: the owner keys are the publisher's own state, never the node config copy.
    owners: LAYOUT.publisherOwners, enrollPort: 4319,
  });
  expect(LAYOUT.publisherOwners.startsWith(`${LAYOUT.publisherHome}/`)).toBe(true);
  expect(LAYOUT.publisherOwners).not.toBe(LAYOUT.publisherConfig);
  expect(publisherServiceMode(null).clientId).toBeNull();
  expect(nodeServiceArgs().mode).toBe('setup');
  // The mirror lives where the node can read it and only the publisher can write.
  expect(LAYOUT.mirror.startsWith(`${LAYOUT.shared}/`)).toBe(true);
});

test('the trusted install setting selects a protected ring checkpoint rather than legacy enrollment', () => {
  const plan = publisherServiceMode({ version: 1, state: 'installed', ownerRing: true });
  expect(plan.owners).toBe(LAYOUT.publisherOwners);
  expect(plan.checkpointDirectory).toBe(LAYOUT.publisherRingCheckpoint);
  expect(plan.checkpointDirectory.startsWith(`${LAYOUT.publisherHome}/`)).toBe(false);
  expect(plan.enrollPort).toBeUndefined();
});

test.skipIf(existsSync(LAYOUT.publisherRingCheckpoint))('container owner authority comes only from a boolean install-record choice', () => {
  const record = { version: 1, state: 'container', port: 4517 };
  for (const legacy of [record, { ...record, ownerRing: false }]) {
    expect(publisherServiceMode(legacy).enrollPort).toBe(4519);
    expect(publisherServiceMode(legacy).checkpointDirectory).toBeUndefined();
  }
  expect(publisherServiceMode({ ...record, ownerRing: true }).checkpointDirectory).toBe(LAYOUT.publisherRingCheckpoint);
  for (const ownerRing of ['true', 1, null, {}]) {
    expect(() => publisherServiceMode({ ...record, ownerRing })).toThrow('Invalid installed owner-ring setting');
  }
});

test('the publisher can write the separate checkpoint but the node cannot access it', () => {
  const unit = UNIT_TEXTS['cyberbaser-publisher.service'];
  expect(unit).not.toContain('ConditionPathExists');
  expect(unit).toContain('ExecStart=/opt/cyberbaser/bin/cyberbaser service-publisher');
  expect(unit).toContain(`ReadWritePaths=${LAYOUT.publisherHome} ${LAYOUT.mirrorParent} -${LAYOUT.publisherRingCheckpoint}`);
  expect(unit).toContain('InaccessiblePaths=-/var/lib/cyberbaser');
  expect(UNIT_TEXTS['cyberbaser-node.service']).toContain(`InaccessiblePaths=-${LAYOUT.publisherHome} -${LAYOUT.publisherRingCheckpoint}`);
});


test('native enrollment supports only a selected desktop UID, never either service account', () => {
  for (const uid of [undefined, 0, 100, 101, 65534, 0xffffffff, '1000']) {
    expect(desktopEnrollUid(uid, { id: 100 }, { id: 101 })).toBeNull();
  }
  expect(desktopEnrollUid(1000, { id: 100 }, { id: 101 })).toBe(1000);
});
