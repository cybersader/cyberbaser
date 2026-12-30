import { Modal, Platform } from 'obsidian';
import { qrMatrix, qrPath } from '../../owner-alpha/src/qr.js';
import { messageFor } from './core/controller.js';
import { validNewPin } from './core/pin-key.js';
import { checkKitWords, recoveryKitDocument, saveRecoveryKit } from './core/recovery-kit.js';
import { ADD_RING_ACTION } from './core/setup-link.js';
import { desktopRecoveryStorage } from './recovery-kit-save.js';

const PIN_HINT = '8+ digits, or a passphrase of 12+ characters.';
const timedOut = 'Publishing setup timed out. Click Add this computer on your server page to try again.';
const notConfirmed = "Couldn't confirm publishing setup with your server. Nothing can publish yet.";
const otherRing = 'Publishing on this site is already set up by another device. Add this computer from that device instead.';

export function drawQr(container, link, label) {
  const matrix = qrMatrix(link);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = container.ownerDocument.createElementNS(ns, 'svg');
  const size = matrix.size + 8;
  // Give dense join codes square, whole-pixel modules at the default size.
  // The stylesheet still lets the symbol shrink on a narrow screen.
  const pixels = String(size * Math.max(2, Math.floor(384 / size)));
  for (const [name, value] of Object.entries({ viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': label,
    'shape-rendering': 'crispEdges', width: pixels, height: pixels, class: 'cyberbaser-pair-qr' })) svg.setAttribute(name, value);
  const back = container.ownerDocument.createElementNS(ns, 'rect');
  back.setAttribute('width', size); back.setAttribute('height', size); back.setAttribute('fill', '#fff');
  const modules = container.ownerDocument.createElementNS(ns, 'path');
  modules.setAttribute('d', qrPath(matrix)); modules.setAttribute('fill', '#000');
  svg.append(back, modules);
  container.append(svg);
}

function printKit(html) {
  const popup = window.open('', '_blank', 'popup,width=620,height=620');
  if (!popup) throw new Error('kit-print-unavailable');
  popup.opener = null;
  popup.addEventListener('afterprint', () => popup.close(), { once: true });
  popup.document.open();
  popup.document.write(html);
  popup.document.close();
  if (typeof popup.print !== 'function') { popup.close(); throw new Error('kit-print-unavailable'); }
  popup.print();
}

class GuidedModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.ring = plugin.controller.ring;
    this.fields = [];
  }

  close() { if (!this.busy) super.close(); }
  onClose() {
    this.visible = false;
    clearTimeout(this.timer);
    for (const field of this.fields) field.value = '';
    this.fields = [];
    this.contentEl.empty();
  }

  page(title) {
    this.modalEl.addClass('cyberbaser-modal');
    this.contentEl.empty();
    if (typeof this.setTitle === 'function') this.setTitle(title);
    else this.contentEl.createEl('h2', { text: title });
  }

  buttons(statusBelow = this.contentEl) {
    this.message = statusBelow.createEl('p', { cls: 'cyberbaser-hint', attr: { role: 'status' } });
    return statusBelow.createDiv({ cls: 'cyberbaser-actions' });
  }

  action(actions, title, run, primary = false) {
    const button = actions.createEl('button', { text: title, cls: primary ? 'mod-cta' : '', attr: { type: 'button' } });
    button.addEventListener('click', async (tap) => {
      if (this.busy) return;
      this.busy = true;
      button.disabled = true;
      this.message?.setText('');
      try { await run(tap); }
      catch (error) { this.showError(error); }
      finally { this.busy = false; button.disabled = false; }
    });
    return button;
  }

  dismiss(actions, title = 'Close') {
    actions.createEl('button', { text: title, attr: { type: 'button' } }).addEventListener('click', () => this.close());
  }

  showError(error) { this.message?.setText(messageFor(error)); }
}

export class SetupSheet extends GuidedModal {
  constructor(plugin, link, { storage = desktopRecoveryStorage(plugin.app), print = printKit } = {}) {
    super(plugin);
    this.link = link;
    this.siteName = link?.siteName ?? 'your Cyberbaser site';
    this.deviceName = Platform.isMobile ? 'phone' : 'computer';
    this.storage = storage;
    this.print = print;
    this.state = link ? 'pin' : 'confirm';
  }

  onOpen() {
    this.visible = true;
    if (this.state === 'pin') void this.addStep();
    else if (this.state === 'kit') this.kitStep();
    else if (this.state === 'confirm') this.confirmStep();
    else if (this.state === 'waiting') this.waitForApproval(this.waitingPhone, this.waitingCode);
    this.plugin.updateSetupMark?.();
  }

  onClose() {
    super.onClose();
    if (!this.canResume()) {
      this.link = null;
      this.ticket = null;
      this.kit = null;
      if (this.plugin.setupSheet === this) this.plugin.setupSheet = null;
    }
    this.plugin.updateSetupMark?.();
  }

  canResume() { return this.state === 'kit' || this.state === 'confirm'; }

  // Default: no PIN. A PIN is only asked for when this device cannot keep its
  // key without one; the owner can switch either way later in Owner key ring.
  async addStep() {
    let method = null;
    try { method = await this.plugin.defaultUnlockMethod?.() ?? 'pin'; } catch { method = 'pin'; }
    if (!this.visible || this.state !== 'pin' || this.link === null) return;
    if (method === 'device') this.plainStep();
    else this.pinStep();
  }

  async connect(pin, tap) {
    this.message.setText(`Connecting to ${this.siteName}…`);
    if (this.link.claim !== null) {
      this.ticket = await this.ring.prepareClaim(this.link, pin, tap);
      this.kit = await recoveryKitDocument({ recoveryKit: this.ticket.recoveryKit, siteName: this.siteName });
      this.link = null;
      this.state = 'kit';
      this.kitStep();
    } else {
      const code = await this.ring.beginGuidedJoin(this.link, pin, tap);
      const phone = this.link.phone;
      if (phone) await this.ring.submitPhoneJoin(this.link);
      this.link = null;
      this.waitForApproval(phone, code);
    }
  }

  plainStep() {
    this.page(`Add this ${this.deviceName} to ${this.siteName}`);
    this.contentEl.createEl('p', { text: `This ${this.deviceName} will see your site, draft changes, and approve publishing.` });
    const actions = this.buttons();
    this.dismiss(actions, 'Cancel');
    this.action(actions, `Add this ${this.deviceName}`, (tap) => this.connect(null, tap), true).focus();
  }

  pinStep() {
    this.page(`Add this ${this.deviceName} to ${this.siteName}`);
    this.contentEl.createEl('p', { text: `This ${this.deviceName} will see your site, draft changes, and approve publishing.` });
    const form = this.contentEl.createEl('form');
    const input = (label) => {
      const wrapper = form.createEl('label', { cls: 'cyberbaser-pin-field' });
      wrapper.createSpan({ text: label });
      return wrapper.createEl('input', { attr: { type: 'password', maxlength: '256', autocomplete: 'new-password', spellcheck: 'false' } });
    };
    const pin = input(`Choose a PIN for this ${this.deviceName}`), repeat = input('Confirm PIN');
    this.fields = [pin, repeat];
    form.createEl('small', { text: `${PIN_HINT} You'll enter it each time you approve.` });
    const actions = this.buttons(form);
    this.dismiss(actions, 'Cancel');
    const submit = this.action(actions, `Add this ${this.deviceName}`, async (tap) => {
      if (!validNewPin(pin.value)) { this.message.setText(PIN_HINT); pin.focus(); return; }
      if (pin.value !== repeat.value) { this.message.setText("The entries don't match."); repeat.focus(); return; }
      const value = pin.value;
      pin.value = repeat.value = '';
      await this.connect(value, tap);
    }, true);
    submit.type = 'submit';
    form.addEventListener('submit', (event) => event.preventDefault());
    pin.focus();
  }

  kitStep() {
    this.page('Save your recovery kit');
    this.contentEl.createEl('p', { text: 'If you lose every device, this kit is the only way back in. Keep it off this computer: a USB stick, printed in a drawer, or your password manager.' });
    this.contentEl.createEl('p', { text: "Don't keep it in your vault. Your vault syncs.", cls: 'cyberbaser-hint' });
    const actions = this.buttons();
    if (this.storage !== null) this.action(actions, 'Save recovery kit…', () => this.finishKit(() => saveRecoveryKit(this.kit, this.storage)), true);
    this.action(actions, 'Print instead', () => {
      this.print(this.kit.html);
      this.printCheck();
    });
  }

  printCheck() {
    this.page('Confirm your printed kit');
    const label = this.contentEl.createEl('label', { text: 'Type the four words at the bottom of your printed kit.' });
    const field = label.createEl('input', { attr: { type: 'text', autocomplete: 'off', spellcheck: 'false' } });
    this.fields = [field];
    const actions = this.buttons();
    this.action(actions, 'Back', () => { field.value = ''; this.kitStep(); });
    this.action(actions, 'Confirm', async () => {
      if (!checkKitWords(this.kit.words, field.value)) { this.message.setText("The words don't match. Use the four words printed at the bottom."); return; }
      field.value = '';
      await this.finishKit(async () => true);
    }, true);
    field.focus();
  }

  async finishKit(save) {
    const result = await this.ring.bootstrapWithClaim(this.ticket, async () => {
      if (!await save()) return false;
      this.message.setText('Setting up publishing…');
      return true;
    });
    if (result !== null) this.ready();
  }

  confirmStep() {
    this.page('Finish setting up publishing');
    this.contentEl.createEl('p', { text: notConfirmed });
    const actions = this.buttons();
    this.dismiss(actions);
    this.action(actions, 'Try again', async () => { await this.ring.resumeClaim(); this.ready(); }, true);
  }

  showError(error) {
    const reason = error?.reason ?? error?.message;
    if (reason === 'ring-claim-unconfirmed') {
      this.ticket = this.kit = null;
      this.state = 'confirm';
      this.confirmStep();
    } else if (reason === 'ring-claim-refused' || reason === 'ring-claim-other-ring') {
      this.ticket = this.kit = null;
      this.state = 'failed';
      this.page('Publishing isn’t ready yet');
      this.contentEl.createEl('p', { text: reason === 'ring-claim-refused' ? timedOut : otherRing });
      this.dismiss(this.buttons());
    } else if (reason === 'kit-in-vault') {
      this.message.setText('That folder is inside your vault or a sync folder. Choose another place.');
    } else if (reason === 'kit-readback') {
      this.message.setText("Couldn't verify the saved recovery kit. Try saving it in a different place.");
    } else if (reason === 'kit-print-unavailable') {
      this.message.setText("Printing isn't available here. Set up publishing on a computer instead.");
    } else if (error?.code === 'EEXIST') {
      this.message.setText('A file already has that name. Choose another name for this kit.');
    } else if (this.state === 'pin' && ['invalid-code', 'refused'].includes(error?.kind) && !error?.reason) {
      this.message.setText(this.link.phone ? 'This code expired. Your computer shows a fresh one.'
        : 'This link expired. Click Add this computer again on your server page.');
    } else super.showError(error);
  }

  prepareWaiting(phone, code) {
    this.waitingPhone = phone;
    this.waitingCode = code;
    this.state = 'waiting';
    return this;
  }

  waitForApproval(phone, code) {
    this.state = 'waiting';
    this.page(phone ? 'Waiting for your computer' : 'Approve this computer from your phone');
    if (!phone) {
      const link = `obsidian://${ADD_RING_ACTION}?${new URLSearchParams({ c: code })}`;
      drawQr(this.contentEl, link, 'QR code for approving this computer');
      this.contentEl.createEl('p', { text: 'Scan this code with your phone, then open it in Obsidian.' });
    }
    const actions = this.buttons();
    this.dismiss(actions);
    this.action(actions, "Can't scan? Compare words instead", async () => {
      const words = await this.ring.requestComparison();
      if (!this.visible || this.state === 'done') return;
      this.page('Compare these four words');
      this.contentEl.createEl('p', { text: 'Open Owner key ring on a device you already trust. Check that it shows the same words in the same order.' });
      const list = this.contentEl.createEl('ol');
      for (const word of words) list.createEl('li', { text: word });
      this.dismiss(this.buttons());
    });
    const check = async () => {
      if (!this.visible || this.state === 'done') return;
      try {
        const current = await this.ring.refresh();
        if (this.visible && current.active) { this.ready(phone); return; }
      } catch { /* leave the sheet in the waiting state during interruption */ }
      if (this.visible) this.timer = setTimeout(check, 1800);
    };
    this.timer = setTimeout(check, 1800);
  }

  ready(phone = false) {
    this.ticket = this.kit = null;
    this.state = 'done';
    this.plugin.signingEnrolled = true;
    this.plugin.updateSetupMark?.();
    this.page(phone ? 'Phone added' : 'Publishing is ready');
    this.contentEl.createEl('p', { text: `This ${this.deviceName} approves changes to ${this.siteName}.` });
    if (!phone) this.contentEl.createEl('p', { text: "Add your phone too, so you're never down to one device." });
    const actions = this.buttons();
    this.dismiss(actions, phone ? 'Done' : 'Later');
    if (!phone) actions.createEl('button', { text: 'Add a phone', cls: 'mod-cta' }).addEventListener('click', () => {
      this.close();
      new AddPhoneSheet(this.plugin, this.siteName).open();
    });
  }
}

export class AddPhoneSheet extends GuidedModal {
  constructor(plugin, siteName = undefined) { super(plugin); this.siteName = siteName; }

  onOpen() { this.visible = true; void this.invite(); }

  async invite() {
    this.page('Add a phone');
    this.message = this.contentEl.createEl('p', { text: 'Getting a code…', attr: { role: 'status' } });
    try {
      const invite = await this.ring.openPhoneInvite(this.siteName);
      if (!this.visible) return;
      this.message.remove();
      drawQr(this.contentEl, invite.link, 'QR code for adding your phone');
      this.contentEl.createEl('p', { text: "Scan with your phone's camera. It opens Obsidian there." });
      this.contentEl.createEl('p', { text: "The phone needs Obsidian with the Cyberbaser plugin. If your vault syncs its settings, it's already there.", cls: 'cyberbaser-hint' });
      this.message = this.contentEl.createEl('p', { text: 'Waiting for your phone…', attr: { role: 'status' } });
      const waiting = async () => {
        if (!this.visible) return;
        try {
          const candidate = await this.ring.waitPhone(invite);
          if (!this.visible) return;
          if (candidate) { this.confirm(invite); return; }
        } catch (error) {
          if (error?.reason === 'ring-join-unverified') { if (this.visible) this.showError(error); return; }
        }
        if (!this.visible) return;
        if (Date.now() >= invite.expiresAt - 30_000) void this.invite();
        else this.timer = setTimeout(waiting, 1800);
      };
      this.timer = setTimeout(waiting, 1800);
    } catch (error) { if (this.visible) this.showError(error); }
  }

  confirm(invite) {
    this.page('Add “Phone” to your key ring?');
    this.contentEl.createEl('p', { text: 'Allow the phone you just scanned with to approve publishing.' });
    const actions = this.buttons();
    this.dismiss(actions, 'Cancel');
    this.action(actions, 'Add', async (tap) => {
      await this.ring.addPhone(invite, tap);
      this.page('Phone added');
      this.dismiss(this.buttons(), 'Done');
    }, true);
  }
}

export class ScanRingSheet extends GuidedModal {
  constructor(plugin, code) { super(plugin); this.code = code; }
  onOpen() {
    this.visible = true;
    this.page('Add this computer to your key ring?');
    this.contentEl.createEl('p', { text: 'Only approve if you just scanned the code on the computer in front of you.' });
    const actions = this.buttons();
    this.dismiss(actions, 'Cancel');
    this.action(actions, 'Add', async (tap) => {
      await this.ring.addScanned(this.code, tap);
      this.page('Computer added');
      this.dismiss(this.buttons(), 'Done');
    }, true);
  }
}
