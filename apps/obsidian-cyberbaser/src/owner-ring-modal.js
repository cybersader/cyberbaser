import { Modal, Setting } from 'obsidian';
import { messageFor } from './core/controller.js';
import { PIN_WINDOWS_MS } from './core/pin-unlock.js';
import { AddPhoneSheet } from './setup-sheet.js';

export const unlockSetting = (required, available, touchId = false) => {
  const method = available ? (touchId ? 'Unlock with PIN or Touch ID' : 'Unlock with PIN') : 'Local unlock unavailable';
  return `${method}. ${required ? 'Required by your key ring.' : 'Protects the key on this device.'}`;
};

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

  action(label, callback, { warning = false, primary = false } = {}) {
    const button = this.contentEl.createEl('button', { text: label, cls: warning ? 'mod-warning' : primary ? 'mod-cta' : '' });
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
      if (identity === null || !paired?.grants.includes('publish')) {
        this.contentEl.createEl('p', { text: 'Open the Cyberbaser app on your computer and choose Add this computer to set up publishing. To add a phone, scan the code shown by a device already in your key ring.' });
        return;
      }
      this.localUnlockControls();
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

  localUnlockControls() {
    this.action('Change PIN or passphrase…', async (tap) => {
      await this.ring.changePin(tap);
      this.message.setText('Device PIN or passphrase changed. Your key ring is unchanged.');
    });
    if (this.plugin.touchIdProvider === null) return;
    new Setting(this.contentEl).setName('Touch ID for a short session')
      .setDesc('Enter your PIN first, then use Touch ID for each approval until the session ends or Obsidian goes into the background.')
      .addDropdown((dropdown) => {
        for (const ms of PIN_WINDOWS_MS) dropdown.addOption(String(ms), ms === 0 ? 'Off (PIN each time)' : `${ms / 1000} seconds`);
        dropdown.setValue(String(this.plugin.pinWindowMs()));
        dropdown.onChange((value) => this.plugin.setPinWindowMs(Number(value)));
      });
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
    this.contentEl.createEl('p', { text: unlockSetting(state.policy.requireLocalUnlock, this.plugin.pinUnlockAvailable(), this.plugin.pinWindowMs() > 0) });
    this.localUnlockControls();
    const addPhone = this.contentEl.createEl('button', { text: 'Add a phone' });
    addPhone.addEventListener('click', () => { this.close(); new AddPhoneSheet(this.plugin).open(); });
    const requests = await this.ring.pendingComparisons().catch(() => []);
    for (const request of requests) {
      this.contentEl.createEl('h3', { text: 'A device wants to join' });
      this.contentEl.createEl('p', { text: 'Does your other device show these four words, in this order?' });
      const list = this.contentEl.createEl('ol');
      for (const word of request.words) list.createEl('li', { text: word });
      this.action('Words match. Add device', async (tap) => {
        await this.ring.add(request.code, request.words.join(' '), tap);
        await this.devices();
        this.plugin.updateSetupMark?.();
        this.message.setText('Device added.');
      }, { primary: true });
    }
    this.contentEl.createEl('h3', { text: 'Your devices' });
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
