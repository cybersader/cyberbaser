// Static BootstrapAuthProvider registry. Select by provisioned identity only,
// never a field in a response. A relay's registry is not the publisher's.
const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
  && [null, Object.prototype].includes(Object.getPrototypeOf(x));
const refused = Object.freeze({ ok: false, code: 'bootstrap-refused' });

export function createBootstrapAuth({ providers, timeoutMs = 5000 }) {
  if (!Array.isArray(providers) || !providers.length || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('invalid bootstrap registry');
  }
  const registry = new Map();
  for (const p of providers) {
    if (typeof p?.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/u.test(p.id) || registry.has(p.id)
      || !['oidc', 'passkey'].includes(p.kind) || !['isConfigured', 'start', 'verify'].every((k) => typeof p[k] === 'function')) {
      throw new TypeError('invalid bootstrap provider');
    }
    registry.set(p.id, Object.freeze({ id: p.id, kind: p.kind, isConfigured: p.isConfigured, start: p.start, verify: p.verify }));
  }
  function configured(policy) {
    const p = registry.get(policy?.provider?.id);
    return p && p.kind === policy.provider.kind && p.isConfigured(policy) === true ? p : null;
  }
  async function run(method, input) {
    let timer;
    try {
      const p = configured(input.policy);
      if (!p) return refused;
      const result = await Promise.race([p[method](input), new Promise((resolve) => {
        timer = setTimeout(() => resolve(refused), timeoutMs);
      })]);
      const fields = method === 'start' ? ['publicOptions', 'privateState'] : ['facts'];
      if (!object(result) || result.ok !== true || Object.keys(result).length !== fields.length + 1
        || !fields.every((field) => Object.hasOwn(result, field) && object(result[field]))) return refused;
      return Object.freeze({ ...result });
    } catch { return refused; } finally { clearTimeout(timer); }
  }
  return Object.freeze({ providers: Object.freeze([...registry.keys()]),
    isConfigured(policy) { try { return configured(policy) !== null; } catch { return false; } },
    start: (input) => run('start', input), verify: (input) => run('verify', input) });
}
