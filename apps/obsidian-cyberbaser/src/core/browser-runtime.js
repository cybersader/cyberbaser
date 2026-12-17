// Obsidian running as a web page (for example OpenClast) instead of the
// desktop or mobile app. Such a tab never receives obsidian:// links, so setup
// and join links can also arrive in the page address:
//   #cyberbaser-enroll=<one raw non-secret reference>
//   #cyberbaser-setup=<the query string of the obsidian://cyberbaser-setup link>
//   #cyberbaser-join=<the query string of the obsidian://cyberbaser-join link>
// The payload is read once and removed from the address and history at once.
import { ENROLL_ACTION, enrollmentRef, JOIN_ACTION, SETUP_ACTION } from './setup-link.js';

export const HASH_ACTIONS = Object.freeze([ENROLL_ACTION, SETUP_ACTION, JOIN_ACTION]);
const MAX_HASH_LENGTH = 4096;

/** True only in a plain browser tab: http(s) page, not the Obsidian desktop (app://) or mobile app. */
export function isBrowserRuntime({ location = globalThis.location, platform = {} } = {}) {
  const protocol = location?.protocol;
  return (protocol === 'http:' || protocol === 'https:') && platform.isMobileApp !== true;
}

/**
 * { action, params } when the hash is a Cyberbaser payload; params is null
 * when it is malformed (duplicate or empty keys, too long). null otherwise.
 */
export function readHashPayload(hash) {
  if (typeof hash !== 'string') return null;
  if (hash.startsWith(`#${ENROLL_ACTION}`) || /[&#]cyberbaser-enroll=/u.test(hash)) {
    const ref = hash.length <= MAX_HASH_LENGTH && enrollmentRef(hash);
    return { action: ENROLL_ACTION, params: ref ? { action: ENROLL_ACTION, ref } : null };
  }
  const action = HASH_ACTIONS.find((name) => hash.startsWith(`#${name}=`));
  if (action === undefined) return null;
  const query = hash.slice(action.length + 2);
  if (hash.length > MAX_HASH_LENGTH || query.length === 0) return { action, params: null };
  const params = { action };
  try {
    for (const [key, value] of new URLSearchParams(query)) {
      if (key === '' || key === 'action' || Object.hasOwn(params, key)) return { action, params: null };
      params[key] = value;
    }
  } catch { return { action, params: null }; }
  return { action, params };
}

/** Reads a Cyberbaser payload from the address and strips it, valid or not. Never logs it. */
export function takeHashPayload({ location = globalThis.location, history = globalThis.history } = {}) {
  const payload = readHashPayload(location?.hash);
  if (payload === null) return null;
  try { history.replaceState(history.state, '', `${location.pathname}${location.search}`); } catch { /* still handled once */ }
  return payload;
}

/** Ask the browser once to keep this origin's storage (best effort; failures are ignored). */
export function persistStorageOnce({ storage = globalThis.navigator?.storage } = {}) {
  let asked = false;
  return () => {
    if (asked) return;
    asked = true;
    try { void Promise.resolve(storage?.persist?.()).catch(() => {}); } catch { /* best effort */ }
  };
}

/** Run load, then draw only if no newer render started meanwhile (overlapping display() calls). */
export function createRenderGate() {
  let generation = 0;
  return Object.freeze({
    async run(load, draw) {
      const mine = ++generation;
      const state = await load();
      if (mine !== generation) return false;
      draw(state);
      return true;
    },
    cancel() { generation += 1; },
  });
}
