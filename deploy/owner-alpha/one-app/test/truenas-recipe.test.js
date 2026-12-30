import { expect, test } from 'bun:test';
import { LAYOUT } from '../../../../packaging/src/platform/linux-systemd.js';
import { CONTAINER_CONFIG } from '../../../../packaging/src/platform/container-config.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../truenas/', import.meta.url);
const read = (name) => Bun.file(new URL(name, root)).text();
const { services } = Bun.YAML.parse(await read('compose.yaml'));
const rows = Object.fromEntries((await read('paths.tsv')).trim().split('\n').filter((line) => !line.startsWith('#')).map((line) => {
  const [rel, uid, gid, mode] = line.split(/\s+/u);
  return [rel, `${uid}:${gid}:${mode}`];
}));
const source = (v) => v.source.split('}/').at(-1);
const access = (role) => Object.fromEntries(role.volumes.map((v) => [v.target, `${source(v)}:${v.read_only ? 'ro' : 'rw'}`]));

test('TrueNAS app keeps the publisher off host networking and publishes no ports', () => {
  expect(Object.keys(services).sort()).toEqual(['config-reconciler', 'node', 'publisher']);
  expect(services.node.network_mode).toBe('host');
  expect(services.publisher.network_mode).toBeUndefined();
  expect(services.publisher.networks).toBeUndefined();
  expect(services['config-reconciler'].network_mode).toBe('none');
  for (const role of Object.values(services)) {
    expect(role.ports).toBeUndefined();
    expect(role.privileged).toBeUndefined();
    expect(role.init).toBe(true);
    expect(role.pull_policy).toBe('never');
    expect(role.read_only).toBe(true);
    expect(role.restart).toBe('unless-stopped');
    expect(role.cap_drop).toEqual(['ALL']);
    expect(role.security_opt).toEqual(['no-new-privileges:true']);
    expect(role.mem_limit).toBe(role.memswap_limit);
    expect(role.cpus).toBeGreaterThan(0);
    for (const v of role.volumes) {
      expect(v.type).toBe('bind');
      expect(v.bind.create_host_path).toBe(false);
      expect(rows[source(v)]).toBeDefined();
    }
  }
  expect(services.node.cap_add).toBeUndefined();
  expect(services.publisher.cap_add).toBeUndefined();
  expect(services['config-reconciler'].cap_add).toEqual(['CHOWN', 'DAC_OVERRIDE']);
});

test('TrueNAS host paths have precise owners and disjoint private-state mounts', () => {
  const { node, publisher, 'config-reconciler': reconciler } = services;
  const pubConfigDir = path.dirname(CONTAINER_CONFIG);
  const nodeConfigDir = path.dirname(LAYOUT.config);
  const workspace = `${LAYOUT.appRoot}/.workspace`;
  expect(access(node)).toEqual({ [LAYOUT.nodeHome]: 'node/state:rw', [nodeConfigDir]: 'node/config:rw',
    [workspace]: 'shared/workspace:rw', [LAYOUT.notes]: 'shared/notes:rw',
    [LAYOUT.mirrorParent]: 'shared/mirror:ro', [LAYOUT.publisherRun]: 'shared/publisher-sockets:ro' });
  expect(access(publisher)).toEqual({ [LAYOUT.publisherHome]: 'publisher/state:rw', [LAYOUT.publisherRingCheckpoint]: 'publisher/checkpoint:rw',
    [pubConfigDir]: 'publisher/config:ro',
    [workspace]: 'shared/workspace:rw', [LAYOUT.notes]: 'shared/notes:ro',
    [LAYOUT.mirrorParent]: 'shared/mirror:rw', [LAYOUT.publisherRun]: 'shared/publisher-sockets:rw' });
  expect(access(reconciler)).toEqual({ [nodeConfigDir]: 'node/config:ro', [pubConfigDir]: 'publisher/config:rw' });
  expect([node.user, publisher.user, reconciler.user]).toEqual(['65532:65530', '65533:65530', '0:0']);
  expect(rows).toEqual({ '.': '0:0:0700', node: '0:0:0700', publisher: '0:0:0700', shared: '0:0:0700',
    'node/state': '65532:65530:0700', 'node/config': '65532:65530:0700',
    'publisher/state': '65533:65530:0700', 'publisher/checkpoint': '65533:65530:0700', 'publisher/config': '65533:65530:0700',
    'shared/workspace': '65532:65530:0770', 'shared/notes': '65532:65530:0770',
    'shared/mirror': '65533:65530:0750', 'shared/publisher-sockets': '65533:65530:0710' });
});

const compose = Bun.which('docker') && Bun.spawnSync(['docker', 'compose', 'version']).exitCode === 0;
test.skipIf(!compose)('Compose resolves off, oidc-device and better-auth without sidecars or extra authority', () => {
  function resolve(mode) {
    const args = ['docker', 'compose', '-p', 'cyberbaser', '-f', 'compose.yaml'];
    if (mode !== 'off') args.push('-f', `compose.${mode}.yaml`);
    const result = Bun.spawnSync([...args, 'config', '--no-path-resolution', '--format', 'json'], {
      cwd: fileURLToPath(root), env: { PATH: process.env.PATH, HOME: process.env.HOME,
        CYBERBASER_IMAGE: 'cyberbaser:test', CYBERBASER_DATA: '/mnt/synthetic', CYBERBASER_ENROLLMENT_TICKET: 'endpoint1',
        CYBERBASER_AUTH_PUBLIC_KEY: 'a'.repeat(64), CYBERBASER_AUTH_EPOCH: 'x'.repeat(43) },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString()).services;
  }
  const base = resolve('off');
  const device = resolve('oidc-device');
  const passkey = resolve('better-auth');
  expect(Object.keys(base).sort()).toEqual(['config-reconciler', 'node', 'publisher']);
  expect(Object.keys(device).sort()).toEqual(Object.keys(base).sort());
  expect(Object.keys(passkey).sort()).toEqual(['auth', 'config-reconciler', 'node', 'publisher']);
  for (const roles of [base, device, passkey]) {
    expect(roles['config-reconciler']).toEqual(base['config-reconciler']);
    for (const role of Object.values(roles)) {
      expect(role.image).toBe('cyberbaser:test');
      expect(role.ports).toBeUndefined();
    }
  }
  expect(passkey.node).toEqual(device.node);
  expect(passkey.publisher.group_add).toEqual(['65531']);
  expect(passkey.auth.user).toBe('65531:65531');
  expect(passkey.auth.volumes.map((v) => v.source).sort()).toEqual(['auth/ingress', 'auth/policy.json', 'auth/secrets', 'auth/state',
    'shared/auth-socket'].map((name) => `/mnt/synthetic/${name}`));
  expect(passkey.auth.volumes.every((v) => v.type === 'bind' && v.bind.create_host_path === false)).toBe(true);
});
