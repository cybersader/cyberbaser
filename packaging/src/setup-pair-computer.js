import { exactKeys, isToken } from '../../apps/owner-alpha/src/setup-management.js';
import { ADD_COMPUTER, desktopAction } from './setup-browser.js';
import { discoverVaults, installVaultPlugin, PLUGIN_FILES, rankVaults } from './setup-vault.js';

const hex256 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const cb1 = (v) => typeof v === 'string' && /^cb1\.[a-z0-9]{8,1800}\.[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u.test(v);
export const isFresh = (expiresAt, now, ttl) => Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt - now <= ttl;

// The contract in design/owner-identity.mdx. This is never returned to the
// console or passed to an HTTP client. Only the local Obsidian launch uses it.
export function computerSetupLink({ code, publisher, claim, name, vault }) {
  if (!cb1(code) || !hex256(publisher) || (claim !== undefined && !hex256(claim))
    || typeof name !== 'string' || typeof vault !== 'string' || !/^[a-z0-9_-]{1,64}$/iu.test(vault)) {
    throw new Error('invalid-setup-link');
  }
  const fields = [['p', code], ['g', publisher], ...(claim === undefined ? [] : [['k', claim]]), ['n', name], ['vault', vault]];
  return `obsidian://cyberbaser-setup?${fields.map(([k, value]) => `${k}=${encodeURIComponent(value)}`).join('&')}`;
}

export function computerSetupMessage(reason, site) {
  return ({
    'pairing-unavailable': `Couldn’t get a fresh link for ${site}. Click Add this computer to try again.`,
    'claim-unavailable': `Couldn’t verify publishing setup with ${site}. Nothing was opened in Obsidian.`,
    'plugin-unavailable': 'The Obsidian plugin could not be loaded from your server. No other download was tried.',
    'plugin-integrity': 'The server’s Obsidian plugin does not match the trusted release. Nothing was installed.',
    'vault-unavailable': `No Obsidian vault was found for ${site}. Open the folder as a vault in Obsidian, then click Add this computer again.`,
    'unsafe-vault': 'Cyberbaser could not safely install the plugin in this vault. Your notes were not changed.',
    'obsidian-unavailable': 'Obsidian couldn’t open on this computer. Open Obsidian, then click Add this computer again.',
    'reload-obsidian': 'If the setup sheet does not appear, reload Obsidian (Ctrl+R), then click Add this computer again.',
    'wrong-instance': `Cyberbaser couldn’t verify ${site}. No weaker connection was tried.`,
  })[reason] ?? 'Cyberbaser could not add this computer. Click Add this computer to try again.';
}

export function addComputerAction({ record, session, request, checkCurrent, signal, clock, desktop, cooldownMs = 5_000 }) {
  let busy = false, next = -Infinity;
  const active = () => !signal.aborted;
  const requireActive = () => { if (!active()) throw new Error('cancelled'); };
  const notify = (reason) => active() && desktop.notice?.(computerSetupMessage(reason, record.name), { signal });
  return async (payload) => {
    if (desktopAction(payload) !== ADD_COMPUTER || busy || clock() < next || !active()) return;
    busy = true;
    try {
      let vault;
      try {
        const { automatic, candidates } = await rankVaults(await (desktop.discoverVaults ?? discoverVaults)(), record.repository);
        if (automatic) vault = automatic;
        else {
          const selected = await desktop.chooseVault(candidates, record.name, { signal });
          if (!selected) return;
          // Never take an arbitrary directory from the page, or even an
          // unregistered name from the dialog. The URI targets a registry ID.
          vault = candidates.find((candidate) => candidate.id === selected.id && candidate.directory === selected.directory);
        }
      } catch { throw new Error('vault-unavailable'); }
      if (!vault) throw new Error('vault-unavailable');
      requireActive();
      await checkCurrent();
      let files;
      try {
        files = {};
        for (const name of PLUGIN_FILES) { requireActive(); files[name] = await session.pluginFile(name); }
      } catch { throw new Error('plugin-unavailable'); }
      requireActive();
      let reload;
      try { ({ reload } = await installVaultPlugin(vault, files, record.pluginSha256)); }
      catch (error) { throw new Error(error.message === 'plugin-integrity' ? 'plugin-integrity' : 'unsafe-vault'); }
      requireActive();
      let pairing;
      try {
        const envelope = request('issue-pairing');
        pairing = await session.admin(envelope);
        if (!exactKeys(pairing, 'ok,requestId,code,expiresAt') || pairing.ok !== true || !isToken(pairing.requestId)
          || pairing.requestId !== envelope.requestId || !cb1(pairing.code) || !isFresh(pairing.expiresAt, clock(), 300_000)) {
          throw new Error('invalid-pairing');
        }
      } catch { throw new Error('pairing-unavailable'); }
      requireActive();
      let publisher, claim;
      try {
        let opened;
        try { opened = await session.publisher('ring-claim-open'); }
        catch (error) {
          if (error.message !== 'genesis-already-pinned') throw error;
          publisher = await session.publisher('ring-site');
        }
        if (opened !== undefined) {
          if (!exactKeys(opened, 'publisher,claim,expiresAt') || !hex256(opened.claim) || !isFresh(opened.expiresAt, clock(), 1_800_000)) {
            throw new Error('invalid-claim');
          }
          ({ publisher, claim } = opened);
        }
        if (!hex256(publisher)) throw new Error('invalid-publisher');
      } catch { throw new Error('claim-unavailable'); }
      requireActive();
      if (pairing.expiresAt <= clock()) throw new Error('pairing-unavailable');
      try {
        await desktop.openObsidian(computerSetupLink({ code: pairing.code, publisher, claim, name: record.name, vault: vault.id }), vault);
      } catch { throw new Error('obsidian-unavailable'); }
      if (reload) await notify('reload-obsidian');
    } catch (error) {
      if (error.message !== 'cancelled') await notify(error.message);
    } finally { busy = false; next = clock() + cooldownMs; }
  };
}
