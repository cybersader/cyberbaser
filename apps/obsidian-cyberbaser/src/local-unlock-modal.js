import { Modal } from 'obsidian';
import { validNewPin } from './core/pin-key.js';

const PIN_HINT = 'Use a unique PIN of at least 8 digits or, for better protection, a long passphrase (at least 12 characters).';

class LocalUnlockModal extends Modal {
  constructor(app, request, resolve) {
    super(app);
    this.request = request;
    this.resolve = resolve;
    this.fields = [];
  }

  onOpen() {
    const { kind, purpose } = this.request;
    const changing = kind === 'change';
    const setting = kind === 'setup';
    this.modalEl.addClass('cyberbaser-modal');
    const title = changing ? 'Change PIN or passphrase' : setting ? 'Set a device PIN or passphrase' : 'Unlock this device';
    if (typeof this.setTitle === 'function') this.setTitle(title);
    else this.contentEl.createEl('h2', { text: title });
    if (purpose) this.contentEl.createEl('p', { text: `Enter your ${setting ? 'new ' : ''}PIN or passphrase to ${purpose}.` });
    if (setting || changing) this.contentEl.createEl('p', { text: `${PIN_HINT} If you forget it, use another ring device or your recovery kit.` });
    const form = this.contentEl.createEl('form');
    const field = (label) => {
      const wrapper = form.createEl('label');
      wrapper.createEl('span', { text: label });
      const input = wrapper.createEl('input', { cls: 'cyberbaser-code', attr: { type: 'password', maxlength: '256',
        required: '', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' } });
      this.fields.push(input);
      return input;
    };
    const current = setting ? null : field(changing ? 'Current PIN or passphrase' : 'PIN or passphrase');
    const next = setting || changing ? field('New PIN or passphrase') : null;
    const repeat = next ? field('Confirm new PIN or passphrase') : null;
    const message = form.createEl('p', { attr: { role: 'status' } });
    const actions = form.createDiv({ cls: 'cyberbaser-actions' });
    actions.createEl('button', { text: changing ? 'Change PIN' : setting ? 'Set PIN' : 'Unlock', cls: 'mod-cta', attr: { type: 'submit' } });
    actions.createEl('button', { text: 'Cancel', attr: { type: 'button' } }).addEventListener('click', () => this.close());
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (next && !validNewPin(next.value)) { message.setText(PIN_HINT); next.focus(); return; }
      if (repeat && repeat.value !== next.value) { message.setText('The entries do not match.'); repeat.focus(); return; }
      this.answer = changing ? { current: current.value, next: next.value } : (next ?? current).value;
      this.close();
    });
    this.fields[0].focus();
  }

  onClose() {
    for (const field of this.fields) field.value = '';
    this.fields = [];
    const answer = this.answer ?? null;
    this.answer = null;
    this.contentEl.empty();
    this.resolve(answer);
  }
}

export function createLocalUnlockPrompt(app) {
  let active = null;
  return Object.freeze({
    prompt: (request) => new Promise((resolve) => {
      if (active !== null || document.hidden) { resolve(null); return; }
      active = new LocalUnlockModal(app, request, (answer) => { active = null; resolve(answer); });
      active.open();
    }),
    close: () => active?.close(),
  });
}
