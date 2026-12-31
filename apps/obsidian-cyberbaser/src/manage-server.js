// Manage server: the server administrator's sites, from this plugin.
// Shown only when this device is in the key ring of the server's first site.
// Every change waits for a real tap on its button here and is signed by this
// device's ring key. Connecting a repository needs GitHub's own pages, so it
// is finished on the administrator's computer for now.
import { Modal } from 'obsidian';
import { messageFor } from './core/controller.js';
import { drawQr } from './setup-sheet.js';

const STATE_TEXT = Object.freeze({ 'setting-up': 'Connect the repository', 'waiting-for-owner': 'Waiting for the owner',
  paused: 'Paused' });
const FINISH_ON_COMPUTER = 'Finish on your computer: open Manage Cyberbaser, choose Sites, then Connect repository. GitHub asks you to sign in there.';

export class ManageServerModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.invite = null;
  }

  get server() { return this.plugin.controller.server; }

  onOpen() {
    this.modalEl.addClass('cyberbaser-modal', 'cyberbaser-manage-server');
    this.setTitle?.('Manage server');
    void this.showSites();
  }

  status(text) {
    this.contentEl.querySelector('.cyberbaser-message')?.remove();
    return this.contentEl.createEl('p', { cls: 'cyberbaser-message', text, attr: { role: 'status' } });
  }

  // Each button's own click is the tap that authorizes its one signature.
  button(parent, text, run, cta = false) {
    const element = parent.createEl('button', { text, cls: cta ? 'mod-cta' : '' });
    element.addEventListener('click', async (event) => {
      element.disabled = true;
      try { await run(event); } catch (error) { this.status(messageFor(error)); } finally { element.disabled = false; }
    });
    return element;
  }

  async showSites(notice = null) {
    await this.forgetInvite();
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Manage server');
    const line = this.status('Asking your server…');
    let sites;
    // Re-checked every time the view opens: a device removed from the ring or
    // unpaired since loses the view at once.
    try { sites = await this.server.sites(); } catch (error) {
      this.plugin.serverAdmin = false;
      this.plugin.serverAdminProbe = null;
      line.setText(messageFor(error));
      return;
    }
    this.plugin.serverAdmin = true;
    if (notice) line.setText(notice); else line.remove();
    contentEl.createEl('p', { cls: 'cyberbaser-muted',
      text: "Each site has its own notes, repository and owner. After a site's owner claims it, only their devices can approve its publishes." });
    const list = contentEl.createEl('ul', { cls: 'cyberbaser-site-list' });
    for (const site of sites) {
      const row = list.createEl('li', { cls: 'cyberbaser-site-row', attr: { 'data-site': site.slug } });
      const name = row.createDiv({ cls: 'cyberbaser-site-name' });
      name.createEl('strong', { text: site.first ? 'This site' : site.label });
      name.createSpan({ cls: 'cyberbaser-muted', text: site.first ? 'The first site on this server' : site.repository ?? '' });
      // Quiet: a state shows only when the site needs something.
      const attention = site.mode === 'failed' ? 'Could not start' : STATE_TEXT[site.state] ?? null;
      if (!site.first && attention) name.createSpan({ cls: 'cyberbaser-site-status', text: attention });
      // Trust on first use: whoever opens the invitation becomes the owner.
      // Compare this with the owner's Owner key ring view.
      if (!site.first && site.ownerFingerprint) name.createSpan({ text: `Owner key ring ${site.ownerFingerprint}. Check it matches the owner's.` });
      if (site.first) continue;
      const actions = row.createDiv({ cls: 'cyberbaser-actions' });
      if (site.mode === 'setup') this.button(actions, 'Connect repository', () => this.status(FINISH_ON_COMPUTER), true);
      if (site.mode === 'normal' || site.mode === 'setup') {
        this.button(actions, 'Invite owner', async (tap) => this.showInvite(await this.server.inviteOwner(site.slug, tap), site));
      }
      // Quiet: nothing shows while the public website is current; one mark when it needs something.
      const pub = site.publicWebsite;
      if (pub?.connection === 'needs-new-token') name.createSpan({ cls: 'cyberbaser-site-status', text: 'Public website needs a new token' });
      else if (pub?.queueFault) name.createSpan({ cls: 'cyberbaser-site-status', text: 'Public website queue needs attention' });
      else if (pub?.warnings?.length) name.createSpan({ cls: 'cyberbaser-site-status', text: 'Public website reachable at another address' });
      else if (pub?.lastProblem) name.createSpan({ cls: 'cyberbaser-site-status', text: 'Public website not updated' });
      if (pub) this.button(actions, 'Public website', () => this.showPublicWebsite(site));
      if (site.state === 'paused') this.button(actions, 'Resume', async (tap) => { await this.server.resume(site.slug, tap); await this.showSites('Site resumed.'); });
      else this.button(actions, 'Pause', async (tap) => {
        await this.server.pause(site.slug, tap);
        await this.showSites('Site paused. Its owner cannot publish until you resume it.');
      });
    }
    this.addSiteForm();
    const origin = await this.server.browserOrigin().catch(() => null);
    if (origin && list.isConnected) this.button(contentEl, 'Browser sign-in', () => this.showBrowserSignIn(origin));
  }

  showBrowserSignIn(origin) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Browser sign-in');
    const help = contentEl.createEl('p');
    help.appendText('Open ');
    help.createEl('a', { text: `${origin}/browser`, href: `${origin}/browser` });
    help.appendText(' and verify your passkey, or choose Revoke lost passkey and select its fingerprint without the device. Paste the browser request here.');
    const input = contentEl.createEl('textarea', { cls: 'cyberbaser-code', attr: { rows: '4', maxlength: '8192',
      autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Browser request' } });
    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(actions, 'Review request', async () => {
      const ticket = await this.server.prepareBrowserSignIn(input.value.trim());
      if (!input.isConnected) return;
      const cert = ticket.certificate;
      const allow = ticket.action === 'allow';
      const lost = ticket.action === 'revoke-lost';
      const title = allow ? 'Allow browser sign-in' : lost ? 'Revoke lost passkey' : 'Revoke browser sign-in';
      contentEl.empty();
      this.setTitle?.(title);
      contentEl.createEl('p', { text: allow ? 'Read-only status only — cannot publish or change sites.'
        : lost ? 'Revokes this lost or stolen browser passkey permanently without needing the device. Its open sessions will close immediately.'
        : 'This permanently revokes the passkey and closes its open sessions immediately.' });
      contentEl.createEl('p', { text: 'Only continue if this code matches your own browser request.' });
      contentEl.createEl('strong', { text: ticket.comparison });
      const facts = contentEl.createEl('dl', { cls: 'cyberbaser-facts' });
      const fact = (name, text) => { facts.createEl('dt', { text: name }); facts.createEl('dd', { text }); };
      fact('Origin', cert.origin);
      fact('RP ID', cert.rpId);
      fact('Credential ID (SHA-256)', cert.credentialIdHash);
      fact('COSE key (SHA-256)', cert.cosePublicKeyHash);
      fact('Request expires', new Date(ticket.expiresAt).toLocaleTimeString());
      if (allow) fact('Sign-in expires', new Date(cert.expiresAt).toLocaleString());
      const buttons = contentEl.createDiv({ cls: 'cyberbaser-actions' });
      this.button(buttons, title, async (tap) => {
        const text = JSON.stringify(await this.server.confirmBrowserSignIn(ticket, tap));
        if (!buttons.isConnected) return;
        contentEl.empty();
        contentEl.createEl('p', { text: 'Paste this signed response into the same browser tab to finish. Nothing changes until then.' });
        const output = contentEl.createEl('textarea', { cls: 'cyberbaser-code', attr: { rows: '4', readonly: '', 'aria-label': 'Signed response' } });
        output.value = text;
        const done = contentEl.createDiv({ cls: 'cyberbaser-actions' });
        this.button(done, 'Copy signed response', async () => {
          try { await navigator.clipboard.writeText(text); this.status('Copied.'); }
          catch { output.select(); this.status('Copy the selected response.'); }
        }, true);
        this.button(done, 'Done', () => this.showSites());
      }, true);
      this.button(buttons, 'Back', () => this.showBrowserSignIn(origin));
    }, true);
    this.button(actions, 'Back', () => this.showSites());
  }

  addSiteForm() {
    const section = this.contentEl.createDiv({ cls: 'cyberbaser-add-site' });
    section.createEl('h3', { text: 'Add a site' });
    const form = section.createEl('form');
    const field = (label, attrs) => {
      const wrapper = form.createEl('label', { cls: 'cyberbaser-field' });
      wrapper.createSpan({ text: label });
      return wrapper.createEl('input', { attr: { autocomplete: 'off', spellcheck: 'false', ...attrs } });
    };
    const name = field('Name', { maxlength: '48', placeholder: 'Cyberchief', required: '' });
    const repository = field('Repository', { maxlength: '140', placeholder: 'owner/notes', required: '' });
    const owner = field("Owner's name", { maxlength: '48', placeholder: 'Optional' });
    form.addEventListener('submit', (event) => event.preventDefault());
    this.button(form, 'Add site', async (tap) => {
      await this.server.addSite({ label: name.value, repository: repository.value, owner: owner.value }, tap);
      await this.showSites('Site added. Connect its repository next, on your computer.');
    }, true);
  }

  // Public website (design/public-deployment.mdx): connect a Cloudflare
  // token for one site. The token is sealed on this device to the site's
  // gatekeeper and never shown again; only the administrator does this.
  showPublicWebsite(site) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.(`Public website of ${site.label}`);
    const pub = site.publicWebsite;
    if (pub.connection === 'connected') {
      contentEl.createEl('p', { text: `Connected to ${pub.label}${pub.publicBaseUrl ? ` at ${pub.publicBaseUrl}` : ''}. Each approved change goes live there automatically.` });
      if (pub.restored) contentEl.createEl('p', { cls: 'cyberbaser-muted', text: 'An earlier version is live. The next approved change replaces it.' });
    } else if (pub.connection === 'needs-new-token') {
      contentEl.createEl('p', { text: 'The saved token stopped working. Connect a new one below.' });
    }
    const form = contentEl.createEl('form');
    form.addEventListener('submit', (event) => event.preventDefault());
    const field = (label, attrs) => {
      const wrapper = form.createEl('label', { cls: 'cyberbaser-field' });
      wrapper.createSpan({ text: label });
      return wrapper.createEl('input', { attr: { autocomplete: 'off', spellcheck: 'false', ...attrs } });
    };
    const account = field('Cloudflare account ID', { maxlength: '32', placeholder: '32 letters and digits', required: '' });
    const worker = field('Worker name', { maxlength: '63', placeholder: 'cyberchief', required: '' });
    const address = field('Public address', { maxlength: '200', placeholder: 'https://example.com/', value: pub.publicBaseUrl ?? '', required: '' });
    const token = field('API token', { type: 'password', maxlength: '200', required: '' });
    const help = form.createEl('p', { cls: 'cyberbaser-muted' });
    help.appendText('Create an account-owned API token (Manage Account, then Account API Tokens) with one permission, Workers Scripts: Edit. ');
    help.createEl('a', { text: 'How to create an account-owned token',
      href: 'https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/' });
    help.appendText('. Cloudflare cannot limit a token to one Worker, so it can change other Workers in that account.');
    this.button(form, pub.connection === 'connected' ? 'Replace token' : 'Connect', async (tap) => {
      const value = token.value;
      token.value = '';
      await this.server.connectPublicWebsite(site.slug, { provider: pub.provider, target: { accountId: account.value.trim().toLowerCase(),
        script: worker.value.trim() }, publicBaseUrl: address.value.trim(), token: value }, tap);
      await this.showSites('Public website connected.');
    }, true);
    const more = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    if (pub.connection === 'connected') {
      // Not a signing tap: this only fetches and verifies what would be published.
      this.button(more, 'Publish current version…', () => this.showRedeploy(site), true);
    }
    if (pub.hasPrevious) {
      this.button(more, 'Restore previous version', async (tap) => {
        await this.server.restorePublicWebsite(site.slug, pub, tap);
        await this.showSites('The previous public version is live again.');
      });
    }
    if (pub.connection !== 'not-connected') {
      this.button(more, 'Disconnect', async (tap) => {
        await this.server.disconnectPublicWebsite(site.slug, tap);
        await this.showSites('Public website disconnected. Approved changes now stay private.');
      });
    }
    this.button(more, 'Back', () => this.showSites());
  }

  // Publish current version: the certified challenge is fetched and verified
  // first, shown, and only the tap on Publish (or Check only) signs exactly it.
  // If it expired or the version moved on, it is fetched again.
  // keepDigest: the expected digest typed before a refresh, kept so a retry
  // never goes out unpinned by accident.
  async showRedeploy(site, notice = null, keepDigest = '', prefetched = null) {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.('Publish current version');
    const line = this.status(notice ?? 'Asking the site for its current version…');
    let prepared = prefetched;
    if (prepared === null) {
      try { prepared = await this.server.prepareRedeploy(site.slug); } catch (error) { line.setText(messageFor(error)); return; }
    }
    if (!notice) line.remove();
    const shown = prepared.display;
    // Titled with the site as the certified challenge names it.
    this.setTitle?.(`Publish ${shown.site}`);
    const facts = contentEl.createEl('dl', { cls: 'cyberbaser-facts' });
    const fact = (label, value) => { facts.createEl('dt', { text: label }); facts.createEl('dd', { text: value }); };
    // The site as the gatekeeper's certified challenge names it, not the node's label.
    fact('Site', shown.site);
    fact('Worker', shown.worker ?? 'unknown');
    fact('Address', shown.address ?? 'unknown');
    fact('Version', shown.subject ? `${shown.commit} ${shown.subject}` : shown.commit);
    const form = contentEl.createEl('form');
    form.addEventListener('submit', (event) => event.preventDefault());
    const wrapper = form.createEl('label', { cls: 'cyberbaser-field' });
    wrapper.createSpan({ text: 'Expected digest (optional)' });
    const expected = wrapper.createEl('input', { attr: { autocomplete: 'off', spellcheck: 'false', placeholder: 'sha256:…', maxlength: '71' } });
    expected.value = keepDigest;
    const outcome = (reply) => {
      if (reply?.state === 'checked') return `Checked: ${reply.fileCount} files, digest ${reply.artifactDigest}. Nothing was uploaded.`;
      if (reply?.state === 'artifact-mismatch') return `Not published: the built site is ${reply.artifactDigest} (${reply.fileCount} files), not the expected digest. The public website is unchanged.`;
      return 'This version is live on the public website.';
    };
    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    let busy = false;
    const controls = [expected];
    const setBusy = (value) => {
      busy = value;
      for (const control of controls) control.disabled = value;
    };
    const run = (options) => async (tap) => {
      if (busy) return;
      setBusy(true);
      this.status(options.dryRun
        ? 'Building and checking the site. This can take a few minutes.'
        : 'Building and publishing the site. This can take a few minutes.');
      try {
        const reply = await this.server.confirmRedeploy(prepared, options, tap);
        if (reply?.state === 'checked' || reply?.state === 'artifact-mismatch') {
          const resultText = outcome(reply);
          const checkedCommit = prepared.challenge.commit;
          const checkedGeneration = prepared.challenge.generation;
          let fresh = null;
          try { fresh = await this.server.prepareRedeploy(site.slug); } catch { /* handled below */ }
          if (!actions.isConnected) return;
          if (fresh !== null) {
            if (fresh.challenge.commit !== checkedCommit || fresh.challenge.generation !== checkedGeneration) {
              const movedNotice = reply.state === 'checked'
                ? `Checked the earlier version (${reply.fileCount} files, digest ${reply.artifactDigest}), but a newer version is now ready. Review the new version below before publishing.`
                : `${resultText} A newer version is now ready. Review it below before publishing.`;
              await this.showRedeploy(site, movedNotice, '', fresh);
              return;
            }
            prepared = fresh;
            if (reply.state === 'checked' && typeof reply.artifactDigest === 'string') expected.value = reply.artifactDigest;
            this.status(resultText);
          } else {
            if (reply.state === 'checked' && typeof reply.artifactDigest === 'string') expected.value = reply.artifactDigest;
            this.status(`${resultText} Could not refresh the confirmation yet. Open Public website again before publishing.`);
          }
        } else {
          await this.showSites(outcome(reply));
          return;
        }
      } catch (error) {
        if (['public-redeploy-expired', 'public-deploy-superseded', 'deploy-refused'].includes(error?.reason ?? error?.code)) {
          await this.showRedeploy(site, 'The version changed or the confirmation expired. Here is the current one.', expected.value.trim());
          return;
        }
        if (error?.kind === 'unreachable') {
          this.status(options.dryRun
            ? 'The connection dropped while checking the site. Open Public website again to check or try again.'
            : 'The connection dropped while waiting for the site to publish. The publish may still finish on the server. Open Public website again to check.');
        } else this.status(messageFor(error));
      } finally {
        if (actions.isConnected) setBusy(false);
      }
    };
    controls.push(
      this.button(actions, 'Publish', (tap) => run({ expectArtifactDigest: expected.value.trim() || null })(tap), true),
      this.button(actions, 'Check only', run({ dryRun: true })),
      this.button(actions, 'Back', () => { if (!busy) void this.showSites(); }),
    );
  }

  // The link lives only in this view. Closing it discards it; the
  // invitation itself still expires on its own.
  showInvite(invite, site) {
    this.invite = invite;
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle?.(`Invite the owner of ${invite.siteName}`);
    const until = new Date(invite.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    contentEl.createEl('p', { text: `Send this privately, or show the QR code in person. It works once and expires at ${until}.` });
    drawQr(contentEl, invite.links.app, 'QR code for the owner setup link');
    const actions = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    const copied = contentEl.createEl('p', { cls: 'cyberbaser-muted', attr: { role: 'status' } });
    const copy = (text) => async () => {
      try { await navigator.clipboard.writeText(text); this.copied = text; copied.setText('Copied.'); }
      catch { copied.setText('Copy was blocked. Use the QR code instead.'); }
    };
    this.button(actions, 'Copy link', copy(invite.links.app), true);
    this.button(actions, 'Copy for a browser workspace', copy(invite.links.browser));
    contentEl.createEl('p', { cls: 'cyberbaser-muted',
      text: `The owner opens the link in Obsidian, or adds the browser version to the end of their workspace address. Whoever opens it first becomes the owner. After the owner claims it, only their devices can approve publishing for ${invite.siteName}; check the key ring fingerprint shown here then matches theirs.` });
    const done = contentEl.createDiv({ cls: 'cyberbaser-actions' });
    this.button(done, 'Cancel invitation', async (tap) => {
      await this.server.revokeInvitation(site.slug, tap);
      await this.showSites('Invitation cancelled.');
    });
    this.button(done, 'Done', () => this.showSites());
  }

  // Done or close: drop the link and QR, and clear the clipboard if it still
  // holds a link copied here.
  async forgetInvite() {
    const copied = this.copied;
    this.invite = null;
    this.copied = null;
    this.contentEl.querySelectorAll('svg.cyberbaser-pair-qr').forEach((svg) => svg.remove());
    if (!copied) return;
    try {
      const current = await navigator.clipboard.readText().catch(() => copied);
      if (current === copied) await navigator.clipboard.writeText('');
    } catch { /* clipboard unavailable: nothing more to clear */ }
  }

  onClose() {
    void this.forgetInvite();
    this.contentEl.empty();
  }
}
