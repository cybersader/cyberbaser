import { Modal, Setting } from 'obsidian';
import { messageFor } from './core/controller.js';

export const unlockSetting = (required) => `${required ? 'Unlock required' : 'Unlock not required'} · set by your key ring`;

// Obsidian does not expose a cross-platform native authentication API.
// Use the app's Electron bridge where it actually offers Touch ID. On any
// other runtime, the signed requirement must fail closed, never become a tap.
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
  return async (purpose) => { await preferences.promptTouchID(purpose); return true; };
}

export class OwnerRingModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.ring = plugin.controller.ring;
    this.busy = false;
  }

  onOpen() { void this.show(); }
  close() { if (!this.busy) super.close(); }
  onClose() { this.contentEl.empty(); }

  start() {
    this.contentEl.empty();
    this.contentEl.createEl('h2', { text: 'Owner key ring' });
    this.message = this.contentEl.createEl('p', { attr: { role: 'status' } });
  }

  field(label) {
    const wrapper = this.contentEl.createEl('label');
    wrapper.createEl('span', { text: label });
    return wrapper.createEl('textarea', { cls: 'cyberbaser-code', attr: { rows: '2', spellcheck: 'false', autocomplete: 'off' } });
  }

  output(label, value) {
    const field = this.field(label);
    field.readOnly = true;
    field.value = value;
    field.addEventListener('focus', () => field.select());
    return field;
  }

  action(label, callback, { warning = false } = {}) {
    const button = this.contentEl.createEl('button', { text: label, cls: warning ? 'mod-warning' : '' });
    button.addEventListener('click', async (event) => {
      if (this.busy) return;
      this.busy = true;
      button.disabled = true;
      this.message.setText('');
      try { await callback(event); } catch (error) { this.message.setText(messageFor(error)); }
      finally { this.busy = false; button.disabled = false; }
    });
  }

  async show() {
    this.start();
    try {
      const [identity, paired] = await Promise.all([this.ring.identity(), this.plugin.controller.paired()]);
      if (!paired?.grants.includes('publish')) {
        this.message.setText('Pair this vault with your site as an owner device with publishing access first.');
        return;
      }
      if (identity === null) {
        this.contentEl.createEl('p', { text: 'Enter the gatekeeper identity from your own server administrator. Do not take it from a site page.' });
        const publisher = this.field('Gatekeeper identity');
        this.action('Create the first device', async (tap) => {
          const { publicHandoff, recoveryKit } = await this.ring.bootstrap(publisher.value.trim(), tap);
          this.start();
          this.contentEl.createEl('p', { text: 'Save this recovery kit somewhere offline, away from the vault. This is the only time it is shown.' });
          const kit = this.output('Recovery kit (private)', recoveryKit);
          this.action('I saved the recovery kit', () => {
            kit.value = '';
            this.start();
            this.handoff(publicHandoff);
          });
        });
        this.contentEl.createEl('p', { text: 'Already have a key ring? Get its fingerprint from a device you already trust.' });
        const fingerprint = this.field('Key ring fingerprint');
        this.action('Get this device’s pairing code', async () => {
          const invitation = await this.ring.beginJoin({ publisher: publisher.value.trim(), fingerprint: fingerprint.value.trim() });
          this.start();
          this.invitation(invitation);
        });
        return;
      }
      if (identity.handoff !== null) {
        this.handoff(identity.handoff);
      } else if (!identity.joined) {
        this.invitation(await this.ring.joinCode());
      } else {
        await this.devices();
      }
    } catch (error) { this.message.setText(messageFor(error)); }
  }

  handoff(handoff) {
    this.contentEl.createEl('p', { text: 'Give your server administrator the public history. Compare this fingerprint with them before they pin it.' });
    this.output('Key ring fingerprint', handoff.fingerprint);
    this.output('Public history', JSON.stringify(handoff.history));
    this.action('Check whether the key ring is ready', () => this.devices());
  }

  invitation(invitation) {
    this.contentEl.createEl('p', { text: 'On a device already in the ring, open Owner key ring. Enter this code there and compare all four words using both screens.' });
    this.output('Device pairing code', invitation.code);
    this.output('Four words', invitation.words.join(' '));
    this.action('Check whether this device was added', () => this.devices());
  }

  async devices() {
    const { state, active } = await this.ring.refresh();
    if (!active) {
      this.message.setText('This device is not in your current key ring.');
      this.plugin.signingEnrolled = false;
      return;
    }
    const identity = await this.ring.identity();
    this.plugin.signingEnrolled = true;
    this.start();
    this.contentEl.createEl('p', { text: unlockSetting(state.policy.requireLocalUnlock) });
    this.output('Key ring fingerprint', state.head.ringId);
    this.output('Gatekeeper identity', identity.publisher);
    const code = this.field('Code shown on the new device');
    const words = this.field('Four words shown on the new device');
    this.action('Confirm and add device', async (tap) => {
      await this.ring.add(code.value, words.value, tap);
      await this.devices();
      this.message.setText('Device added.');
    });
    this.contentEl.createEl('h3', { text: 'Devices' });
    for (const { keyId } of state.devices) {
      const own = keyId === identity.keyId;
      const row = new Setting(this.contentEl).setName(own ? 'This device' : `Device ${keyId.slice(0, 16)}`).setDesc(keyId);
      if (state.devices.length > 1) row.addButton((button) => button.setButtonText('Remove…').onClick(() => {
        if (this.busy) return;
        this.start();
        this.contentEl.createEl('p', { text: own ? 'Remove this device? It will no longer be able to approve publishes.'
          : `Remove device ${keyId.slice(0, 16)}? It will no longer be able to approve publishes.` });
        this.action('Remove device', async (tap) => {
          const result = await this.ring.remove(keyId, tap);
          this.plugin.signingEnrolled = result.active;
          if (result.active) await this.devices();
          else this.start();
          this.message.setText('Device removed.');
        }, { warning: true });
        this.action('Cancel', () => this.devices());
      }));
    }
  }
}
