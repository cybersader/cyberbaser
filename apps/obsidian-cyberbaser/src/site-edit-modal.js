// Public-site edit review modal for desktop Obsidian and OpenClast workspaces.
// Each authority boundary (Approve/Reject, Apply locally, Publish live) is its
// own screen and requires its own genuine click event.
import { Modal } from 'obsidian';

const MESSAGES = Object.freeze({
  'tap-required': 'Click the button directly to confirm this action.',
  'approval-review-required': 'Review the edit again before confirming.',
  'approval-tampered': 'The server response did not match the exact change you reviewed, so nothing was signed.',
  'approval-expired': 'This review timed out. Open it again to continue.',
  'approval-refused': 'The server refused this action. Refresh the inbox and check the latest state.',
  'ring-wrong-site': 'This device is paired to a different site and cannot approve edits here.',
  'ring-review-again': 'Your owner key ring changed. Refresh and review the edit again.',
  'ring-unlock-unavailable': 'Unlock your owner key on this device before confirming.',
  'site-edit-unavailable': 'Public-site editing is not enabled on this server.',
  'site-edit-refused': 'This action was refused by the server.',
});

export function siteEditMessage(error) {
  const code = typeof error?.reason === 'string' ? error.reason : typeof error?.code === 'string' ? error.code : '';
  return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : 'Could not complete that step. Refresh and try again.';
}

export class SiteEditReviewModal extends Modal {
  constructor(plugin, siteEditOwner) {
    super(plugin.app);
    this.plugin = plugin;
    this.owner = siteEditOwner;
  }

  onOpen() {
    this.modalEl.addClass('cyberbaser-modal', 'cyberbaser-site-edit-review');
    this.setTitle?.('Review public edits');
    void this.showInbox();
  }

  status(text, problem = false) {
    this.contentEl.querySelector('.cyberbaser-message')?.remove();
    return this.contentEl.createEl('p', {
      cls: problem ? 'cyberbaser-message cyberbaser-problem' : 'cyberbaser-message',
      text,
      attr: { role: 'status' },
    });
  }

  // Every action button passes its genuine MouseEvent directly to the tap gate.
  button(parent, text, run, cta = false) {
    const element = parent.createEl('button', { text, cls: cta ? 'mod-cta' : '' });
    element.type = 'button';
    element.addEventListener('click', async (event) => {
      element.disabled = true;
      try { await run(event); } catch (error) { this.status(siteEditMessage(error), true); }
      finally { element.disabled = false; }
    });
    return element;
  }

  async showInbox(notice = null) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Review public edits');
    const line = this.status('Checking pending edits...');
    let ids;
    try { ids = await this.owner.listInbox(); } catch (error) {
      line.setText(siteEditMessage(error));
      return;
    }
    if (notice) line.setText(notice); else line.remove();
    contentEl.createEl('p', {
      cls: 'cyberbaser-muted',
      text: 'Each step below needs its own confirmation. Approving an edit does not save or publish it until you confirm those steps separately.',
    });
    if (ids.length === 0) {
      contentEl.createEl('p', { text: 'No pending public edits right now.' });
    } else {
      const list = contentEl.createEl('ul', { cls: 'cyberbaser-site-list' });
      for (const queueId of ids) {
        const row = list.createEl('li', { cls: 'cyberbaser-site-row' });
        const meta = row.createDiv({ cls: 'cyberbaser-site-name' });
        meta.createEl('strong', { text: queueId });
        const actions = row.createDiv({ cls: 'cyberbaser-actions' });
        this.button(actions, 'Review', () => this.showProposal(queueId), true);
      }
    }
    const footer = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(footer, 'Refresh', () => this.showInbox());
  }

  async showProposal(queueId) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Review public edit');
    const line = this.status('Verifying exact change...');
    let review;
    try { review = await this.owner.inspect(queueId); } catch (error) {
      line.setText(siteEditMessage(error));
      const back = contentEl.createDiv({ cls: 'cyberbaser-actions' });
      this.button(back, 'Back to inbox', () => this.showInbox());
      return;
    }
    line.remove();
    if (review.revokedAfterSubmission) {
      this.status('This editor passkey was revoked after submitting this change. Review carefully before approving.', true);
    }
    const details = contentEl.createEl('dl', { cls: 'cyberbaser-meta-list' });
    details.createEl('dt', { text: 'Public page' });
    details.createEl('dd', { text: review.publicAddress });
    details.createEl('dt', { text: 'Repository file' });
    details.createEl('dd', { text: review.repoPath });
    details.createEl('dt', { text: 'Submitted by' });
    details.createEl('dd', { text: `${review.scopedPrincipal} (verified by the sign-in service)` });

    const diffBox = contentEl.createDiv({ cls: 'cyberbaser-diff-list' });
    for (const change of review.diff.changes) {
      const card = diffBox.createDiv({ cls: 'cyberbaser-diff-item' });
      card.createEl('span', { cls: 'cyberbaser-muted', text: 'Removed' });
      card.createEl('pre').createEl('del', { text: change.before });
      card.createEl('span', { cls: 'cyberbaser-muted', text: 'Added' });
      card.createEl('pre').createEl('ins', { text: change.after });
    }

    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(actions, 'Approve edit', async (tap) => {
      const decision = await this.owner.decide(review, 'approve', tap);
      await this.showApproved(review, decision);
    }, true);
    this.button(actions, 'Reject edit', async (tap) => {
      await this.owner.decide(review, 'reject', tap);
      await this.showInbox('Edit rejected. The public page stays unchanged.');
    });
    this.button(actions, 'Back to inbox', () => this.showInbox());
  }

  async showApproved(review, decision) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Apply approved edit');
    this.status('Decision recorded. Nothing has been saved or published yet.');
    contentEl.createEl('p', {
      cls: 'cyberbaser-muted',
      text: `Confirm below to save this exact change to ${review.repoPath} as a local commit. Pushing and publishing still require a separate confirmation.`,
    });
    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(actions, 'Apply to local repository', async (tap) => {
      const applied = await this.owner.apply(decision, tap);
      await this.showPublishReady(review, applied);
    }, true);
    this.button(actions, 'Back to inbox', () => this.showInbox());
  }

  async showPublishReady(review, applied, notice = null) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Confirm publication');
    const line = this.status(notice ?? 'Preparing publication details...');
    let pubTicket;
    try { pubTicket = await this.owner.preparePublish(review.queueId); } catch (error) {
      line.setText(siteEditMessage(error));
      const back = contentEl.createDiv({ cls: 'cyberbaser-actions' });
      this.button(back, 'Back to inbox', () => this.showInbox());
      return;
    }
    if (notice) line.setText(notice); else line.remove();
    const details = contentEl.createEl('dl', { cls: 'cyberbaser-meta-list' });
    details.createEl('dt', { text: 'Destination repository' });
    details.createEl('dd', { text: pubTicket.target.remote });
    details.createEl('dt', { text: 'Branch' });
    details.createEl('dd', { text: pubTicket.target.branch });
    details.createEl('dt', { text: 'File' });
    details.createEl('dd', { text: pubTicket.changes[0].path });
    details.createEl('dt', { text: 'Commit' });
    details.createEl('dd', { text: applied.commit.slice(0, 12) });

    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(actions, notice ? 'Retry deployment' : 'Publish to live site', async (tap) => {
      const result = await this.owner.publish(pubTicket, tap);
      if (result?.ok === true) {
        await this.showDone(review);
      } else if (result?.status === 'saved-not-published') {
        await this.showPublishReady(
          review,
          applied,
          'Saved, public site not updated. Your commit was pushed, so you can retry the deployment without pushing again.',
        );
      } else {
        this.status('Publication could not be completed. Check the server status before retrying.', true);
      }
    }, true);
    this.button(actions, 'Back to inbox', () => this.showInbox());
  }

  async showDone(review) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Published to the public site');
    this.status('The updated page is live and verified.');
    contentEl.createEl('p', {
      cls: 'cyberbaser-muted',
      text: `${review.publicAddress} now serves the approved change.`,
    });
    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(actions, 'Back to inbox', () => this.showInbox(), true);
  }
}
