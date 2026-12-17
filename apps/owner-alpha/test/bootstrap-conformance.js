import { expect, test } from 'bun:test';
import { createBootstrapAuth } from '../src/sites/bootstrap-auth.js';

const refused = { ok: false, code: 'bootstrap-refused' };
export function bootstrapConformance(p, policy) {
  test(`${p.id}: ambiguous, malformed, throwing and timed out providers fail closed`, async () => {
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
