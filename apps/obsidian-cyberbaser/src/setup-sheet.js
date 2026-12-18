import { Modal, Platform } from 'obsidian';
import { qrMatrix, qrPath } from '../../owner-alpha/src/qr.js';
import { messageFor } from './core/controller.js';
import { validNewPin } from './core/pin-key.js';
import { checkKitWords, downloadRecoveryKit, recoveryKitClipboardText, recoveryKitDocument, saveRecoveryKit } from './core/recovery-kit.js';
import { ADD_RING_ACTION, enrollmentRef } from './core/setup-link.js';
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

function disclosure(parent, title) {
  const details = parent.createEl('details', { cls: 'cyberbaser-details' });
  details.createEl('summary', { text: title });
  return details;
}

function field(parent, label, attr, tag = 'input') {
  const wrapper = parent.createEl('label', { cls: 'cyberbaser-field' });
  wrapper.createSpan({ text: label });
  return wrapper.createEl(tag, { attr: { autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...attr } });
}

function codeTile(parent, label, value, small = false) {
  const tile = parent.createDiv({ cls: small ? 'cyberbaser-tile small' : 'cyberbaser-tile' });
  const body = tile.createDiv();
  body.createDiv({ text: label, cls: 'cyberbaser-hint' });
  body.createEl('code', { text: value });
  const hint = body.createDiv({ cls: 'cyberbaser-hint', attr: { 'aria-live': 'polite' } });
  const copy = tile.createEl('button', { text: 'Copy', attr: { type: 'button', 'aria-label': `Copy ${label}` } });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value);
      hint.setText('');
      copy.setText('Copied');
      setTimeout(() => copy.setText('Copy'), 1800);
    } catch { hint.setText('Select the text to copy it manually.'); }
  });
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
    clearTimeout(this.retryTimer);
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
    this.plugin.visibleSettings?.display();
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
    this.contentEl.createEl('p', { text: 'If you lose every device, this is the only way back in. Keep it in your password manager or offline outside your vault.' });
    const actions = this.buttons();
    const copyKit = async () => {
      try { await navigator.clipboard.writeText(recoveryKitClipboardText(this.kit)); }
      catch { this.message.setText('Clipboard unavailable. Save or print your kit instead.'); return; }
      this.copiedKit = true;
      this.printCheck();
      this.message.setText('Kit copied. Paste it into your password manager, then clear your clipboard.');
    };
    if (this.storage !== null) {
      this.action(actions, 'Save recovery kit…', () => this.finishKit(() => saveRecoveryKit(this.kit, this.storage)), true);
      this.action(actions, 'Copy for password manager', copyKit);
    } else {
      this.action(actions, 'Copy for password manager', copyKit, true);
      this.action(actions, 'Download file', () => {
        try { downloadRecoveryKit(this.kit); }
        catch { this.message.setText('Download unavailable. Copy or print your kit instead.'); return; }
        this.printCheck();
      });
    }
    this.action(actions, 'Print', () => {
      this.print(this.kit.html);
      this.printCheck();
    });
  }

  printCheck() {
    this.page('Confirm you saved your recovery kit');
    this.contentEl.createEl('p', { text: 'Type or paste the four check words from your kit.' });
    const grid = this.contentEl.createDiv({ cls: 'cyberbaser-words-grid' });
    const words = Array.from({ length: 4 }, (_, index) => {
      const box = field(grid, String(index + 1), { type: 'text', autocorrect: 'off', 'aria-label': `Check word ${index + 1}` });
      const advance = event => {
        if (event.isComposing || ![' ', ','].includes(event.key ?? event.data)) return;
        event.preventDefault();
        if (box.value.trim()) words[index + 1]?.focus();
      };
      box.addEventListener('keydown', advance);
      box.addEventListener('beforeinput', advance); // soft keyboards can omit keydown
      return box;
    });
    words[0].addEventListener('paste', event => {
      const list = event.clipboardData?.getData('text/plain').trim().split(/[\s,]+/u);
      if (list?.length !== 4) return;
      event.preventDefault();
      words.forEach((box, index) => { box.value = list[index]; });
      words[3].focus();
    });
    this.fields = words;
    const clear = () => { for (const box of words) box.value = ''; this.fields = []; };
    const actions = this.buttons();
    this.action(actions, 'Back', () => { clear(); this.kitStep(); });
    this.action(actions, 'Confirm', async () => {
      const entered = words.map(box => box.value.trim());
      if (!entered.every(word => /^[a-z]+$/iu.test(word)) || !checkKitWords(this.kit.words, entered.join(' '))) {
        this.message.setText("The words don't match. Check the order in your kit.");
        return;
      }
      clear();
      if (this.copiedKit) {
        this.copiedKit = false;
        await navigator.clipboard?.writeText('').catch(() => {});
      }
      await this.finishKit(async () => true);
    }, true);
    words[0].focus();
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
      this.message.setText("Printing isn't available here. Choose another way to save your kit.");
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

export class ServerProfileSheet extends GuidedModal {
  onOpen() {
    this.page('Add server');
    this.contentEl.createEl('p', { text: 'Paste the setup code or choose the profile file from your server.' });
    const code = field(this.contentEl, 'Setup code', { rows: '3', placeholder: 'cyberbaser-setup:v1.…' }, 'textarea');
    const file = field(this.contentEl, 'Or choose profile file (.json)', { type: 'file', accept: '.json' });
    code.addEventListener('input', () => { if (code.value) file.value = ''; });
    file.addEventListener('change', () => { if (file.files?.length) code.value = ''; });
    const pin = field(this.contentEl, 'Profile fingerprint', { type: 'text', placeholder: 'e.g. 82a4 bbee c922 b349' });
    pin.addEventListener('input', () => {
      // Format valid hex without silently discarding invalid or extra characters.
      const raw = pin.value.replaceAll(' ', '');
      if (!/^[0-9a-f]*$/iu.test(raw)) return;
      const before = pin.value.slice(0, pin.selectionStart).replaceAll(' ', '').length;
      pin.value = raw.replace(/(.{4})(?=.)/gu, '$1 ');
      const caret = before + Math.max(0, Math.floor((before - 1) / 4));
      pin.setSelectionRange(caret, caret);
    });
    this.contentEl.createEl('p', { cls: 'cyberbaser-hint', text: 'Get the fingerprint independently, not from the download page.' });
    const actions = this.buttons();
    this.dismiss(actions, 'Cancel');
    this.action(actions, 'Verify server', async () => {
      const selected = file.files?.[0];
      if (selected?.size > 8192 || Boolean(selected) === Boolean(code.value.trim())) throw new Error('profile-required');
      const text = selected ? new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()) : code.value;
      await this.plugin.controller.enrollment.install(text, pin.value);
      this.busy = false;
      this.close();
      await this.plugin.openEnrollment(null);
    }, true);
    const resume = disclosure(this.contentEl, 'Resume a pending setup');
    resume.createEl('p', { cls: 'cyberbaser-hint', text: 'Already verified this server? The reference is optional on this device.' });
    const input = field(resume, 'Enrollment reference', { type: 'text' });
    this.fields = [code, file, pin, input];
    this.action(resume.createDiv({ cls: 'cyberbaser-actions' }), 'Continue', async () => {
      const ref = input.value ? enrollmentRef(input.value.trim()) : null;
      if (input.value && !ref) throw new Error('invalid-reference');
      this.busy = false;
      this.close();
      await this.plugin.openEnrollment(ref);
    });
    code.focus();
  }
  showError() { this.message.setText('Check the public profile, independent fingerprint or enrollment reference.'); }
}

// Reuse the same local unlock choice, verified save and printed-kit challenge
// as helper setup, never its claim, pairing code or automatic success path.
export class EnrollmentSheet extends SetupSheet {
  constructor(plugin, info) {
    super(plugin, { siteName: `${info.serverName}, Site 1` });
    this.enrollment = plugin.controller.enrollment;
    this.info = info;
  }
  onOpen() {
    if (this.info.pending || this.info.member) { this.visible = true; this.compare(this.info.review); }
    else super.onOpen();
  }
  async connect(pin, tap) {
    this.ticket = await this.enrollment.prepare({ pin, deviceLabel: this.deviceName, ref: this.info.ref }, tap);
    this.kit = await recoveryKitDocument({ recoveryKit: this.ticket.recoveryKit, siteName: this.siteName });
    this.state = 'kit';
    this.kitStep();
  }
  async finishKit(save) {
    try {
      const review = await this.enrollment.saveKit(this.ticket, save);
      if (review) { this.info = { ...this.info, canSubmit: true }; this.compare(review); }
    } catch (error) {
      const info = await this.enrollment.inspect().catch(() => null);
      if (!info?.pending) throw error;
      this.info = info;
      this.compare(info.review);
    }
  }
  compare(review) {
    this.ticket = this.kit = null;
    this.state = 'pending';
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    this.page(this.siteName);
    const generation = this.pollGeneration = Symbol();
    const current = () => this.visible && this.state === 'pending' && this.pollGeneration === generation;
    const failed = review?.state === 'failed';
    const line = this.contentEl.createDiv({ cls: 'cyberbaser-step-line' });
    const step = line.createSpan({ text: review || this.info.canSubmit ? 'Step 2 of 3' : 'Step 3 of 3' });
    const host = this.info.origin ? new URL(this.info.origin).host : this.info.serverName;
    line.createSpan({ text: host, cls: 'cyberbaser-domain-pill' });
    let browserStep;
    if (failed) {
      this.contentEl.createEl('p', { text: 'Sign-in failed. Try to sign in fresh at your identity provider.' });
    } else if (review) {
      const lead = review.flow ? 'Sign in to approve this device.' : 'Check that both match codes are identical before approving.';
      this.contentEl.createEl('p', { text: lead });
      if (review.display) codeTile(this.contentEl, 'Match code', review.display);
      const technical = disclosure(this.contentEl, 'Show technical details');
      technical.createEl('p', { text: `Device: ${review.deviceLabel}` });
      if (review.fingerprint) codeTile(technical, 'Genesis fingerprint', review.fingerprint.match(/.{4}/gu).join(' '), true);
      const destination = review.url ?? review.verificationUriComplete ?? review.verificationUri;
      if (destination && Date.now() < review.expiresAt) {
        browserStep = this.contentEl.createDiv({ cls: 'cyberbaser-browser-step' });
        if (review.userCode) {
          browserStep.createEl('p', { text: 'Approve only this code at your identity provider, never one sent by someone else.' });
          browserStep.createEl('code', { text: review.userCode });
        }
        const open = browserStep.createEl('button', { text: 'Continue in browser', cls: 'mod-cta', attr: { type: 'button' } });
        open.addEventListener('click', () => window.open(destination, '_blank', 'noopener,noreferrer'));
        browserStep.createDiv({ text: new URL(destination).host, cls: 'cyberbaser-destination' });
        if (review.url) browserStep.createEl('p', { cls: 'cyberbaser-hint',
          text: 'Using admin-setup in the server terminal? Skip the browser and confirm the Match code there.' });
      }
    } else if (this.info.canSubmit) {
      this.contentEl.createEl('p', { text: 'Retry the request using your saved keys.' });
    }
    const help = disclosure(this.contentEl, 'Interrupted setup?');
    if (review?.flow && !review.userCode && !failed) {
      help.createEl('p', { cls: 'cyberbaser-hint', text: 'Use Retry request to reopen sign-in.' });
    }
    help.createEl('p', { cls: 'cyberbaser-hint', text: 'If already approved, pair with your saved keys even after expiry. Otherwise retry the request when it expires.' });
    const actions = this.buttons();
    let approvalReported = false;
    const pair = this.action(actions, 'Pair and verify', async (tap) => {
      // A real tap may arrive before the next scheduled exchange. Poll once,
      // then try the independent ring path even if the pin reply was lost.
      if (!failed && review?.flow && !approvalReported && Date.now() < review.expiresAt) {
        const result = await this.enrollment.pollDevice(review.B).catch(() => null);
        if (result?.state === 'failed') return this.compare({ ...review, state: 'failed' });
      }
      try { await this.enrollment.pair(tap, this.info.member ? { ref: this.info.ref, deviceLabel: this.deviceName } : null); }
      catch (error) {
        const current = await this.enrollment.inspect().catch(() => null);
        if (current?.pending) this.info = current;
        throw error;
      }
      clearTimeout(this.timer);
      clearTimeout(this.retryTimer);
      this.state = 'done';
      this.plugin.signingEnrolled = true;
      this.plugin.serverAdminProbe = null;
      this.plugin.visibleSettings?.display();
      this.page('Administrator device verified');
      this.action(this.buttons(), 'Manage server', () => this.plugin.openManageServer(), true);
    }, !review && !this.info.canSubmit);
    this.dismiss(actions);
    let retry;
    if (this.info.canSubmit) {
      const retryAt = review?.retryAt ?? review?.expiresAt ?? 0;
      const waiting = (failed || !review?.flow) && retryAt > Date.now();
      retry = this.action(failed || !review ? actions : help.createDiv({ cls: 'cyberbaser-actions' }),
        'Retry request', async tap => this.compare(await this.enrollment.resubmit(tap)), failed || !review);
      retry.disabled = waiting;
      if (failed) {
        const ready = () => { this.message.setText('Retry with your saved keys.'); retry.disabled = false; };
        if (waiting) {
          this.message.setText(`Retry with your saved keys after ${new Date(retryAt).toLocaleTimeString()}.`);
          this.timer = setTimeout(ready, retryAt - Date.now());
        } else ready();
      } else if (waiting) {
        this.retryTimer = setTimeout(() => { if (current() && !approvalReported) retry.disabled = false; }, retryAt - Date.now());
      }
    }
    if (!review || failed) return;
    const expired = () => {
      browserStep?.remove();
      this.message.setText('Approval expired or was denied. Check the retry instructions.');
    };
    if (Date.now() >= review.expiresAt) { expired(); return; }
    this.message.setText('Waiting for approval…');
    let delay = review.flow ? review.intervalSeconds * 1000 : 2000;
    const schedule = () => { this.timer = setTimeout(poll, Math.min(delay, review.expiresAt - Date.now())); };
    const poll = async () => {
      if (!current()) return;
      if (Date.now() >= review.expiresAt) { expired(); return; }
      let state = review.flow ? (await this.enrollment.pollDevice(review.B).catch(() => null))?.state : null;
      // A device-poll hint alone isn't proof. Check the signed status for this
      // exact candidate, also recovering a lost device authorization reply.
      if (current() && (!state || state === 'pinned')) {
        state = await this.enrollment.status(review.B).catch(() => false) ? 'pinned' : null;
      }
      if (!current()) return;
      if (state === 'failed') return this.compare({ ...review, state });
      if (state === 'pinned') {
        approvalReported = true;
        browserStep?.remove();
        retry?.remove();
        step.setText('Step 3 of 3');
        this.message.setText('Approved!');
        pair.classList.add('mod-cta');
        pair.focus();
      } else if (state === 'expired' || state === 'denied') expired();
      else {
        if (!review.flow) delay = Math.min(delay * 2, 10000);
        else if (state === 'slow-down' || !state) delay += 5000;
        schedule();
      }
    };
    schedule();
  }
  showError(error) {
    if (this.state === 'pending') this.message.setText('Not verified. Check approval and connectivity, then retry with this device.');
    else super.showError(error);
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
