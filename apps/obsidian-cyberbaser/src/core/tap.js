// A signature needs a real tap in this plugin's own dialog.
//
// Obsidian runs every plugin in one page, so another plugin can call this
// plugin's methods or dispatch a synthetic click on its button. Neither counts:
// the browser marks only events from real input as trusted, and this reads
// that mark with the genuine Event.prototype getter, captured before any other
// plugin's code runs, so an object that merely claims `isTrusted: true` fails.
// Each tap signs at most once.
//
// Same-page code can use legacy IndexedDB CryptoKeys, or intercept a ring PIN
// at entry. The tap and local unlock are not isolation from other plugins.

const getter = (read) => { try { return read() ?? null; } catch { return null; } };
const trustedGetter = getter(() => Object.getOwnPropertyDescriptor(globalThis.Event?.prototype ?? {}, 'isTrusted')?.get
  ?? Object.getOwnPropertyDescriptor(new globalThis.Event('probe'), 'isTrusted')?.get);
const typeGetter = getter(() => Object.getOwnPropertyDescriptor(globalThis.Event?.prototype ?? {}, 'type')?.get);
const buttonGetter = getter(() => Object.getOwnPropertyDescriptor(globalThis.MouseEvent?.prototype ?? {}, 'button')?.get);

// Brand checks, not `instanceof`: Obsidian opens modals in whichever window is
// active (Settings and popouts are separate windows, so separate realms), and
// an event from another window is never an instance of this window's
// MouseEvent. The captured getters still throw for anything that is not a
// genuine Event or MouseEvent, from any window.
export function isRealTap(event) {
  if (trustedGetter === null || typeGetter === null || buttonGetter === null) return false;
  try {
    return trustedGetter.call(event) === true && typeGetter.call(event) === 'click'
      && typeof buttonGetter.call(event) === 'number';
  } catch { return false; }
}

export class TapRequired extends Error {
  constructor() { super('tap-required'); this.reason = 'tap-required'; }
}

export class LocalUnlockProblem extends Error {
  constructor(reason, retryMs = 0) { super(reason); this.reason = reason; this.retryMs = retryMs; }
}

/** One gate per plugin instance. `check` is replaceable only by tests. */
export function createTapGate(check = isRealTap) {
  const used = new WeakSet();
  function consume(event) {
    if (event === null || typeof event !== 'object' || used.has(event) || check(event) !== true) throw new TapRequired();
    used.add(event);
  }
  return Object.freeze({
    consume,
    /**
     * A tap only authorizes trying a ring-key provider. A provider reports
     * availability, can seal/rewrap the local key, and only hands a usable
     * key to a signing callback after its own independent local unlock.
     */
    authorize(event, provider, strength = 'device') {
      consume(event);
      if (strength !== 'device') throw new LocalUnlockProblem('ring-proven-unlock-required');
      if (provider?.available?.() !== true) throw new LocalUnlockProblem('ring-unlock-unavailable');
      return provider;
    },
  });
}
