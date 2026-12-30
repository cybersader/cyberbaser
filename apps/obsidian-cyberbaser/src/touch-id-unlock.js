// Obsidian has no cross-platform native authentication API. Offer Touch ID
// only when the Electron bridge and OS say a real prompt can be presented.
export function desktopLocalUnlock({ platform, load = globalThis.require?.bind(globalThis) } = {}) {
  if (platform?.isMobile || !platform?.isMacOS || typeof load !== 'function') return null;
  let preferences;
  try { preferences = load('electron')?.remote?.systemPreferences; } catch { /* bridge absent */ }
  if (!preferences) {
    try { preferences = load('@electron/remote')?.systemPreferences; } catch { /* bridge absent */ }
  }
  try {
    if (typeof preferences?.promptTouchID !== 'function' || preferences.canPromptTouchID() !== true) return null;
  } catch { return null; }
  return Object.freeze({ async confirm(purpose) { await preferences.promptTouchID(purpose); return true; } });
}
