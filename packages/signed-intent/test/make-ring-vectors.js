// Deterministic, synthetic fixtures. Generate with Node (OpenSSL signing, not the ring implementation).
import { createHash, sign } from 'node:crypto';
import { ed25519FromSeed } from '../src/crypto.js';
import { canonicalJson } from '../src/intent.js';

const domain = 'cyberbaser.owner-ring.v1';
const unlockDomain = 'fixture.proven-unlock.v1\n';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const frame = (value) => `${domain}\n${canonicalJson(value)}`;
const key = (n, type = 'ed25519') => {
  const pair = ed25519FromSeed(Buffer.alloc(32, n));
  const record = { type, publicKey: pair.publicKey.toString('base64url') };
  return { keyId: digest(canonicalJson(record)), record, privateKey: pair.privateKey };
};
const [a, b, c, kit, newKit, thirdKit, capable] = [1, 2, 3, 4, 5, 6, 7].map((n) => key(n, n === 7 ? 'fixture-unlock' : undefined));
const siteA = 'a'.repeat(64);
const siteB = 'b'.repeat(64);
const hour = 3_600_000;
const now = 1_800_000_000_000;
const wait = 72 * hour;
const policy = { approvalStrength: 'device', ringChangeStrength: 'device', requireLocalUnlock: true, recoveryWaitMs: wait, sites: [siteA] };
const stricter = { ...policy, approvalStrength: 'proven-unlock', ringChangeStrength: 'proven-unlock' };
const entries = {};
function register(name, entry, canonical) {
  entries[name] = canonical === undefined ? { entry } : { entry, canonical, hash: digest(frame(entry)) };
}
function write(name, prior, kind, body, signer, { by = signer, proven = false, patch = {} } = {}) {
  const parent = entries[prior];
  const envelope = { v: 1, ringId: parent ? parent.entry.ringId ?? parent.hash : null, seq: parent ? parent.entry.seq + 1 : 0,
    prev: parent?.hash ?? null, kind, body, signer: signer.keyId, ...patch };
  const canonical = frame(envelope);
  const signature = sign(null, Buffer.from((proven ? unlockDomain : '') + canonical), by.privateKey).toString('base64url');
  register(name, { ...envelope, signature }, canonical);
}
const bytes = (name) => entries[name].entry;
const hash = (name) => entries[name].hash;
const head = (name) => ({ ringId: bytes(name).ringId ?? hash(name), seq: bytes(name).seq, hash: hash(name) });
const start = (name) => ({ start: hash(name) });

write('genesis', null, 'genesis', { device: a.record, recoveryKey: kit.record.publicKey, policy }, a);
write('anotherGenesis', null, 'genesis', { device: a.record, recoveryKey: kit.record.publicKey, policy: { ...policy, sites: [] } }, a);
write('add', 'genesis', 'add-device', { device: b.record }, a);
write('otherAdd', 'genesis', 'add-device', { device: c.record }, a);
write('remove', 'add', 'remove-device', { keyId: a.keyId }, b);
write('lastDevice', 'genesis', 'remove-device', { keyId: a.keyId }, a);
write('reuse', 'remove', 'add-device', { device: a.record }, b);
write('revokedSigner', 'remove', 'add-device', { device: c.record }, a);
write('unknownSigner', 'genesis', 'add-device', { device: c.record }, c);
write('wrongSignature', 'genesis', 'add-device', { device: c.record }, a, { by: c });
write('addRecoveryKeyAsDevice', 'genesis', 'add-device', { device: kit.record }, a);
write('wrongPrev', 'genesis', 'add-device', { device: b.record }, a, { patch: { prev: '1'.repeat(64) } });
write('gap', 'genesis', 'add-device', { device: b.record }, a, { patch: { seq: 2 } });
write('invalidPoint', 'genesis', 'add-device', { device: { ...b.record, publicKey: Buffer.from([2, ...Array(31).fill(0)]).toString('base64url') } }, a);
write('smallOrder', 'genesis', 'add-device', { device: { ...b.record, publicKey: Buffer.alloc(32).toString('base64url') } }, a);

write('addCapable', 'genesis', 'add-device', { device: capable.record }, a);
write('setStrong', 'addCapable', 'policy', stricter, a);
write('tightenFromStrong', 'setStrong', 'policy', { ...stricter, sites: [] }, a);
write('mixedPolicy', 'setStrong', 'policy', { ...stricter, recoveryWaitMs: wait + hour, sites: [siteA, siteB] }, a);
write('lowerRingStrength', 'setStrong', 'policy', { ...stricter, ringChangeStrength: 'device' }, a);
write('raiseApprovalOnly', 'genesis', 'policy', { ...policy, approvalStrength: 'proven-unlock' }, a);
write('lowerApprovalOnly', 'raiseApprovalOnly', 'policy', policy, a);
write('dropLocalUnlock', 'setStrong', 'policy', { ...stricter, requireLocalUnlock: false }, a);
write('dropLocalUnlockWithProof', 'setStrong', 'policy', { ...stricter, requireLocalUnlock: false }, capable, { proven: true });
write('restoreLocalUnlock', 'dropLocalUnlockWithProof', 'policy', stricter, a);
write('lowerApprovalProperly', 'setStrong', 'policy', policy, capable, { proven: true });
write('lowerWithoutUnlock', 'setStrong', 'policy', policy, capable);
write('addWhenStrong', 'setStrong', 'add-device', { device: c.record }, a);
write('removeWhenStrong', 'setStrong', 'remove-device', { keyId: a.keyId }, capable, { proven: true });
write('addSiteDefault', 'genesis', 'policy', { ...policy, sites: [siteA, siteB] }, a);

write('start', 'add', 'recovery-start', { device: c.record, recoveryKey: newKit.record.publicKey }, kit);
write('cancel', 'start', 'recovery-cancel', start('start'), b);
write('cancelByKit', 'start', 'recovery-cancel', start('start'), kit);
write('complete', 'start', 'recovery-complete', start('start'), c);
write('completeByKit', 'start', 'recovery-complete', start('start'), kit);
write('completeAfterCancel', 'cancel', 'recovery-complete', start('start'), c);
write('oldDeviceAfterRecovery', 'complete', 'policy', policy, b);
const replacement = { device: key(8).record, recoveryKey: thirdKit.record.publicKey };
write('oldKitAfterRecovery', 'complete', 'recovery-start', replacement, kit);
write('newKitAfterRecovery', 'complete', 'recovery-start', replacement, newKit);
write('duplicatePending', 'start', 'recovery-start', replacement, kit);
write('wrongRecoveryStart', 'start', 'recovery-complete', { start: hash('genesis') }, c);
// Correctly signed, but v1 has no browser-approval switch: refuse, never ignore.
write('browserApprovalPolicy', 'genesis', 'policy', { ...policy, allowBrowserApproval: true }, a);
entries.browserApprovalPolicy = { entry: bytes('browserApprovalPolicy') }; // invalid: no canonical form
write('shorterPolicy', 'start', 'policy', { ...policy, recoveryWaitMs: hour }, a);
write('completeAfterShortening', 'shorterPolicy', 'recovery-complete', start('start'), c);
write('strongRecovery', 'setStrong', 'recovery-start', { device: c.record, recoveryKey: newKit.record.publicKey }, kit);
write('strongRecoveryCancel', 'strongRecovery', 'recovery-cancel', start('strongRecovery'), a);

register('unknownField', { ...bytes('add'), unlocked: true });
register('unknownNestedField', { ...bytes('add'), body: { device: { ...b.record, label: 'phone' } } });
register('reservedSiteScope', { ...bytes('add'), body: { device: { ...b.record, siteScope: null } } });
register('browserPasskey', { ...bytes('add'), body: { device: { ...b.record, type: 'webauthn' } } });
register('badSiteOrder', { ...bytes('addSiteDefault'), body: { ...policy, sites: [siteB, siteA] } });
const { requireLocalUnlock, ...missingUnlock } = policy;
const { recoveryWaitMs, ...missingWait } = policy;
for (const [name, invalidPolicy] of Object.entries({ missingUnlock, missingWait, nonBooleanUnlock: { ...policy, requireLocalUnlock: 'true' },
  retiredUnlockStrength: { ...policy, approvalStrength: 'device-unlock' } })) {
  write(name, 'genesis', 'policy', invalidPolicy, a);
  entries[name] = { entry: bytes(name) }; // Signed by the current device, but invalid before signature verification.
}
register('noncanonicalSignature', { ...bytes('add'), signature: `${bytes('add').signature}=` });
const malleated = Buffer.from(bytes('add').signature, 'base64url');
let carry = 2n ** 252n + 27742317777372353535851937790883648493n;
for (let i = 32; i < 64; i += 1) { carry += BigInt(malleated[i]); malleated[i] = Number(carry & 255n); carry >>= 8n; }
register('noncanonicalS', { ...bytes('add'), signature: malleated.toString('base64url') }, entries.add.canonical);

const cases = [];
function accept(name, history, { devices = [a], current = policy, recovery = kit, pendingRecovery = null, ...options } = {}) {
  const state = { head: head(history.at(-1)), devices: devices.map(({ keyId, record }) => ({ keyId, ...record })), policy: current,
    recoveryKey: recovery.record.publicKey, pendingRecovery };
  cases.push({ name, history, ...options, expected: { ok: true, state } });
}
function refuse(name, history, code, at, options = {}) {
  cases.push({ name, history, ...options, expected: { ok: false, code, ...(at === undefined ? {} : { at }) } });
}
const branch = ['genesis', 'addCapable', 'setStrong'];
const registered = { authenticator: 'fixture-unlock' };
const begun = ['genesis', 'add', 'start'];
const observed = { observations: { [hash('start')]: now } };
const mature = { ...observed, now: now + wait };
const done = [...begun, 'complete'];

accept('genesis is a self-signed, separately pinned root', ['genesis']);
accept('an enrolled device can add and remove another device', ['genesis', 'add', 'remove'], { devices: [b], anchor: head('add') });
accept('an exact pinned history can be reread', ['genesis', 'add'], { devices: [a, b], anchor: head('add') });
accept('default policy lets a device adopt a second site', ['genesis', 'addSiteDefault'], { current: bytes('addSiteDefault').body });
accept('a device alone can tighten even when ring changes require proven unlock', [...branch, 'tightenFromStrong'],
  { ...registered, devices: [a, capable], current: bytes('tightenFromStrong').body });
accept('a proven unlock can turn off the local requirement', [...branch, 'dropLocalUnlockWithProof'],
  { ...registered, devices: [a, capable], current: bytes('dropLocalUnlockWithProof').body });
accept('any ring device can turn the local requirement back on', [...branch, 'dropLocalUnlockWithProof', 'restoreLocalUnlock'],
  { ...registered, devices: [a, capable], current: stricter });
accept('a proven unlock can loosen policy', [...branch, 'lowerApprovalProperly'], { ...registered, devices: [a, capable] });
accept('a proven unlock can remove the other device', [...branch, 'removeWhenStrong'], { ...registered, devices: [capable], current: stricter });
accept('a pending start initially leaves all devices and the policy intact', begun,
  { devices: [a, b], pendingRecovery: { start: hash('start'), observedAt: now, notBefore: now + wait } });
accept('a surviving device cancels within the wait', [...begun, 'cancel'], { ...observed, now: now + hour, anchor: head('start'), devices: [a, b] });
accept('cancellation does not require the configured proven unlock', [...branch, 'strongRecovery', 'strongRecoveryCancel'],
  { ...registered, devices: [a, capable], current: stricter });
accept('explicit completion at the wait boundary rotates all keys', done, { ...mature, anchor: head('start'), devices: [c], recovery: newKit });
accept('the replacement kit can start the next recovery', [...done, 'newKitAfterRecovery'],
  { ...mature, devices: [c], recovery: newKit, pendingRecovery: { start: hash('newKitAfterRecovery'), observedAt: now + wait, notBefore: now + 2 * wait } });

refuse('pinned rollback', ['genesis'], 'rollback', undefined, { anchor: head('add') });
refuse('different valid branch at the pinned sequence', ['genesis', 'otherAdd'], 'fork', 1, { anchor: head('add') });
refuse('two distinct entries at the same sequence', ['genesis', 'add', 'otherAdd'], 'fork', 2);
refuse('cross-ring replay of a valid signed entry', ['anotherGenesis', 'add'], 'wrong-ring', 1);
refuse('different root under a pinned head', ['anotherGenesis'], 'wrong-ring', 0, { anchor: head('genesis') });
refuse('replayed signed entry', ['genesis', 'add', 'add'], 'replay', 2);
refuse('entry without genesis', ['add'], 'missing-genesis', 0);
refuse('unknown active signer', ['genesis', 'unknownSigner'], 'wrong-signer', 1);
refuse('signature made by the wrong key', ['genesis', 'wrongSignature'], 'bad-signature', 1);
refuse('removed device cannot sign', ['genesis', 'add', 'remove', 'revokedSigner'], 'wrong-signer', 3);
refuse('cannot remove the last device', ['genesis', 'lastDevice'], 'last-device', 1);
refuse('cannot reuse a revoked key', ['genesis', 'add', 'remove', 'reuse'], 'key-reused', 3);
refuse('recovery kit cannot be enrolled as a device', ['genesis', 'addRecoveryKeyAsDevice'], 'key-reused', 1);
refuse('missing sequence', ['genesis', 'gap'], 'sequence-gap', 1);
refuse('wrong previous hash', ['genesis', 'wrongPrev'], 'fork', 1);
refuse('off-curve device key', ['genesis', 'invalidPoint'], 'invalid-key', 1);
refuse('small-order device key', ['genesis', 'smallOrder'], 'invalid-key', 1);
refuse('non-canonical Ed25519 S', ['genesis', 'noncanonicalS'], 'bad-signature', 1);
refuse('unknown, unregistered authenticator', ['genesis', 'addCapable'], 'invalid-key', 1);
refuse('strength does not come from the provider type name', [...branch, 'lowerWithoutUnlock'], 'insufficient-strength', 3, registered);
refuse('mixed policy is still a loosening', [...branch, 'mixedPolicy'], 'insufficient-strength', 3, registered);
refuse('lowering the ring strength requires the old strength', [...branch, 'lowerRingStrength'], 'insufficient-strength', 3, registered);
refuse('plain Ed25519 cannot prove the old unlock strength', ['genesis', 'raiseApprovalOnly', 'lowerApprovalOnly'], 'insufficient-strength', 2);
refuse('turning off local unlock requires the current ring-change strength', [...branch, 'dropLocalUnlock'], 'insufficient-strength', 3, registered);
refuse('ordinary ring updates use the current strength', [...branch, 'addWhenStrong'], 'insufficient-strength', 3, registered);
refuse('the recovery kit cannot cancel', [...begun, 'cancelByKit'], 'wrong-signer', 3, observed);
refuse('the recovery kit cannot complete in place of the new device', [...begun, 'completeByKit'], 'wrong-signer', 3, mature);
refuse('a matching cancellation defeats a later completion', [...begun, 'cancel', 'completeAfterCancel'], 'wrong-recovery-start', 4, mature);
refuse('the replaced device cannot sign', [...done, 'oldDeviceAfterRecovery'], 'wrong-signer', 4, mature);
refuse('the replaced kit cannot start recovery', [...done, 'oldKitAfterRecovery'], 'wrong-signer', 4, mature);
refuse('recovery start cannot be overwritten', [...begun, 'duplicatePending'], 'recovery-pending', 3, observed);
refuse('completion must name the pending start', [...begun, 'wrongRecoveryStart'], 'wrong-recovery-start', 3, mature);
refuse('a start and completion first seen together do not wait', done, 'recovery-wait', 3, { now: now + wait });
refuse('completion one millisecond early', done, 'recovery-wait', 3, { ...observed, now: now + wait - 1 });
refuse('shorter new wait does not shorten a pending wait', [...begun, 'shorterPolicy', 'completeAfterShortening'], 'recovery-wait', 4,
  { ...observed, now: now + hour });
refuse('future trusted observation is invalid', begun, 'invalid-recovery-observation', 2, { observations: { [hash('start')]: now + 1 } });
for (const name of ['unknownField', 'unknownNestedField', 'reservedSiteScope', 'browserPasskey', 'badSiteOrder', 'missingWait', 'missingUnlock', 'nonBooleanUnlock', 'retiredUnlockStrength', 'noncanonicalSignature']) {
  refuse(name, ['genesis', name], 'invalid-entry', 1);
}
refuse('signed v1 policy with allowBrowserApproval is refused', ['genesis', 'browserApprovalPolicy'], 'invalid-entry', 1);

process.stdout.write(`${JSON.stringify({ note: 'Synthetic keys only. No production key material.', domain, unlockDomain, now, entries, cases }, null, 2)}\n`);
