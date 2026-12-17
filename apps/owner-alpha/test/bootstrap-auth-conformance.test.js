import { expect, test } from 'bun:test';
import { createBootstrapAuth } from '../src/sites/bootstrap-auth.js';

const provider = (id, kind) => ({ id, kind,
  isConfigured: (policy) => policy.enabled,
  start: async () => ({ ok: true, publicOptions: { id }, privateState: { kind } }),
  verify: async () => ({ ok: true, facts: { id } }) });
const providers = [provider('example-issuer', 'oidc'), provider('example-authenticator', 'passkey')];
const refused = { ok: false, code: 'bootstrap-refused' };

for (const p of providers) {
  const policy = { enabled: true, provider: { id: p.id, kind: p.kind } };
  test(`${p.kind}: only trusted config selects a provider, never raw evidence`, async () => {
    const registry = createBootstrapAuth({ providers });
    expect(registry.isConfigured(policy)).toBe(true);
    expect(await registry.start({ policy })).toEqual({ ok: true, publicOptions: { id: p.id }, privateState: { kind: p.kind } });
    expect(await registry.verify({ policy, rawEvidence: { id: 'other' } })).toEqual({ ok: true, facts: { id: p.id } });
    for (const bad of [null, {}, { ...policy, enabled: 1 }, { ...policy, enabled: false },
      { ...policy, provider: { ...policy.provider, id: 'unknown' } }, { ...policy, provider: { ...policy.provider, kind: 'other' } }]) {
      expect(registry.isConfigured(bad)).toBe(false);
      expect(await registry.start({ policy: bad })).toEqual(refused);
      expect(await registry.verify({ policy: bad })).toEqual(refused);
    }
  });
  test(`${p.kind}: ambiguous, malformed, throwing and timed out providers fail closed`, async () => {
    for (const list of [[], [null], [p, p], [p, { ...p, kind: 'other' }], [{ ...p, verify: true }], [{ ...p, id: '../module' }]]) {
      expect(() => createBootstrapAuth({ providers: list })).toThrow();
    }
    for (const method of ['start', 'verify']) {
      for (const fail of [() => true, () => ({ ok: true }), () => ({ ok: false, code: 'sensitive' }),
        () => { throw new Error('secret details'); }, () => new Promise(() => {})]) {
        const registry = createBootstrapAuth({ providers: [{ ...p, [method]: fail }], timeoutMs: 10 });
        expect(await registry[method]({ policy })).toEqual(refused);
      }
      const broken = createBootstrapAuth({ providers: [{ ...p, isConfigured() { throw new Error('bad config'); } }] });
      expect(await broken[method]({ policy })).toEqual(refused);
    }
  });
}
