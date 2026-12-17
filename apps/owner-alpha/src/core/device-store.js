import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { createDeviceKeyRegistry, createLiveDeviceKeyRegistry, isKeyId } from './device-keys.js';
import { SITE1_OWNER_GRANTS, validateSite1PairRequest } from '../../../../packages/signed-intent/src/admin-enrollment.js';
import { canonicalJson } from '../json.js';
import { readPrivateKeyJson } from './device-key-files.js';

// Devices and agents the owner paired, kept as create-once records in one
// owner-only directory outside the vault:
//   <keyId>.key.json      the enrolled registry entry, written once
//   <keyId>.site1.json    permanent reservation for a Site 1 signer, if any
//   <keyId>.revoked.json  the revocation, written once and never removed
// A key with a revocation record never verifies again, whatever else changes.
// Records from the optional static registry file are merged in read-only.

const KEY_SUFFIX = '.key.json';
const REVOKED_SUFFIX = '.revoked.json';
const MAX_RECORD_BYTES = 4096;
const YEAR_MS = 365 * 86_400_000;

async function privateDirectory(directory, { create = true } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory) {
    throw new Error('device store path must be absolute and normalized');
  }
  if (create) await mkdir(directory, { recursive: false, mode: 0o700 }).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700
    || await realpath(directory) !== directory) throw new Error('device store must be an owner-only real directory');
}

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

// Write a temporary file, flush it, then hard-link it into place. link() fails
// if the name exists, so a record is created exactly once and never replaced.
async function createOnce(directory, name, value) {
  const temporary = path.join(directory, `.tmp-${randomUUID()}`);
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
  try {
    await link(temporary, path.join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
  await syncDirectory(directory);
}

async function readRecords(directory) {
  const keys = [];
  const bindings = new Map();
  const revoked = new Set();
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith('.tmp-')) { await rm(path.join(directory, name), { force: true }); continue; }
    if (name.endsWith('.site1.json')) {
      const binding = await readPrivateKeyJson(path.join(directory, name), MAX_RECORD_BYTES);
      const id = bindingId(binding);
      if (name !== `${id}.site1.json`) throw new Error('invalid Site 1 binding');
      bindings.set(id, binding);
    } else if (name.endsWith(KEY_SUFFIX)) {
      const entry = await readPrivateKeyJson(path.join(directory, name), MAX_RECORD_BYTES);
      if (entry?.keyId !== name.slice(0, -KEY_SUFFIX.length)) throw new Error('device record name mismatch');
      keys.push(entry);
    } else if (name.endsWith(REVOKED_SUFFIX)) {
      const record = await readPrivateKeyJson(path.join(directory, name), MAX_RECORD_BYTES);
      const keyId = name.slice(0, -REVOKED_SUFFIX.length);
      if (record?.keyId !== keyId || !isKeyId(keyId)) throw new Error('revocation record name mismatch');
      revoked.add(keyId);
    } else throw new Error('unexpected file in device store');
  }
  for (const entry of keys) {
    if (entry.keyId.startsWith('site1-') && !matchesBinding(entry, bindings.get(entry.keyId))) throw new Error('invalid Site 1 device');
  }
  return { keys, revoked, bindings };
}

// Reserve one permanent slot per ring signer. Write the reservation before
// publishing the registry entry: a missing entry is never recreated by retry.
function bindingId(binding) {
  return `site1-${createHash('sha256').update(binding.signer).digest('hex')}`;
}
function matchesBinding(entry, binding) {
  return binding && entry.actor.kind === 'owner-device' && entry.actor.id === entry.keyId && entry.actor.label === binding.deviceLabel
    && entry.publicKey === binding.pairingPublicKey && entry.irohNodeId === binding.clientEndpointId
    && canonicalJson(entry.grants) === canonicalJson(SITE1_OWNER_GRANTS);
}

function merged(ownerId, staticEntries, records) {
  const entries = [...staticEntries, ...records.keys].map((entry) => (
    records.revoked.has(entry.keyId) ? { ...entry, revoked: true } : entry));
  return { ownerId, entries };
}

function publicView(key) {
  return Object.freeze({ keyId: key.keyId, kind: key.actor.kind, label: key.actor.label, grants: [...key.grants],
    revoked: key.revoked, notAfter: key.notAfter, paired: key.irohNodeId !== null });
}

export async function openDeviceStore({ directory, ownerId, staticInput = null, clock = Date.now, onRevoke = () => {}, parentDirectory = null }) {
  if (parentDirectory !== null) {
    if (path.dirname(directory) !== parentDirectory) throw new Error('device store must sit in the Iroh state directory');
    await privateDirectory(parentDirectory, { create: false });
  }
  await privateDirectory(directory);
  const staticEntries = staticInput === null ? [] : [...staticInput.entries];
  if (staticInput !== null && staticInput.ownerId !== ownerId) throw new Error('registry owner mismatch');
  let records = await readRecords(directory);
  const live = createLiveDeviceKeyRegistry(merged(ownerId, staticEntries, records));
  let queue = Promise.resolve();
  const serial = (task) => {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  };
  let revokeListener = onRevoke;

  return Object.freeze({
    registry: live.registry,
    directory,
    list: () => live.registry.entries().map((key) => publicView(live.registry.find(key.keyId))),
    setRevokeListener(listener) { revokeListener = listener; },

    enrol({ kind, label, grants, publicKey, irohNodeId }) {
      return serial(async () => {
        const keyId = `${kind === 'agent' ? 'agent' : 'device'}-${randomUUID()}`;
        const notBefore = clock();
        const entry = { keyId, publicKey, actor: { kind, id: keyId, label }, grants: [...grants],
          notBefore, notAfter: notBefore + YEAR_MS, revoked: false, irohNodeId };
        const next = { ...records, keys: [...records.keys, entry] };
        // Validate the whole next set (agent grant limit, unique public key,
        // curve point) before anything is written.
        createDeviceKeyRegistry(merged(ownerId, staticEntries, next));
        await createOnce(directory, `${keyId}${KEY_SUFFIX}`, entry);
        records = next;
        live.replace(merged(ownerId, staticEntries, records));
        return Object.freeze({ keyId });
      });
    },

    installSite1(request) {
      const P = validateSite1PairRequest(request);
      return serial(async () => {
        const { installationId, publisher, head, keyId: signer, pairingPublicKey, nodeId, clientEndpointId, deviceLabel } = P;
        const binding = { installationId, publisher, ringId: head.ringId, signer, pairingPublicKey, nodeId, clientEndpointId, deviceLabel };
        const keyId = bindingId(binding);
        const at = clock();
        const refuse = () => { throw new Error('Site 1 pairing refused'); };
        if (!Number.isSafeInteger(at) || at < P.issuedAt || at >= P.expiresAt || records.revoked.has(keyId)) refuse();
        const existing = records.bindings.get(keyId);
        if (existing) {
          const key = live.registry.find(keyId);
          if (!key || key.revoked || at < key.notBefore || at >= key.notAfter || canonicalJson(existing) !== canonicalJson(binding)) refuse();
          const stored = await readPrivateKeyJson(path.join(directory, `${keyId}${KEY_SUFFIX}`), MAX_RECORD_BYTES);
          if (canonicalJson(stored) !== canonicalJson(records.keys.find((entry) => entry.keyId === keyId))) refuse();
          return { keyId };
        }
        if ([...records.bindings.values()].some((b) => b.clientEndpointId === clientEndpointId || b.pairingPublicKey === pairingPublicKey)
          || [...staticEntries, ...records.keys].some((e) => e.irohNodeId === clientEndpointId)) refuse();
        const entry = { keyId, publicKey: pairingPublicKey, actor: { kind: 'owner-device', id: keyId, label: deviceLabel },
          grants: [...SITE1_OWNER_GRANTS], notBefore: at, notAfter: at + YEAR_MS, revoked: false, irohNodeId: clientEndpointId };
        const next = { ...records, keys: [...records.keys, entry] };
        createDeviceKeyRegistry(merged(ownerId, staticEntries, next));
        await createOnce(directory, `${keyId}.site1.json`, binding);
        records.bindings.set(keyId, binding);
        await createOnce(directory, `${keyId}${KEY_SUFFIX}`, entry);
        records = next;
        live.replace(merged(ownerId, staticEntries, records));
        return { keyId };
      });
    },

    revoke(keyId) {
      return serial(async () => {
        const key = isKeyId(keyId) ? live.registry.find(keyId) : null;
        if (!key) throw new Error('unknown device');
        if (!records.revoked.has(keyId)) {
          await createOnce(directory, `${keyId}${REVOKED_SUFFIX}`, { keyId, revokedAt: clock() })
            .catch((error) => { if (error?.code !== 'EEXIST') throw error; });
          records = { ...records, revoked: new Set([...records.revoked, keyId]) };
          live.replace(merged(ownerId, staticEntries, records));
        }
        try { revokeListener(key); } catch { /* closing connections is best effort */ }
      });
    },
  });
}
