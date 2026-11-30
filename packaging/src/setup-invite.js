// Invite owner, on the administrator's computer. One site's single-use,
// 30-minute owner pairing code (from the node) plus that site's gatekeeper's
// one-use first-device claim (administrator only, never the node) become one
// setup link and QR code, shown in a private window. Nothing is logged, and
// the page shows it once; closing the window discards it.
import { spawn } from 'node:child_process';
import { mkdtemp, open } from 'node:fs/promises';
import path from 'node:path';
import { exactKeys, isToken } from '../../apps/owner-alpha/src/setup-management.js';
import { qrMatrix, qrPath } from '../../apps/owner-alpha/src/qr.js';
import { removeTree } from '../../apps/owner-alpha/src/safe-remove.js';
import { INVITE_OWNER } from './setup-browser.js';
import { isFresh } from './setup-pair-computer.js';

export const INVITATION_TTL_MS = 30 * 60_000;
const hex256 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const cb1 = (v) => typeof v === 'string' && /^cb1\.[a-z0-9]{8,1800}\.[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u.test(v);
const SITE = /^[a-z][a-z0-9-]{0,31}$/u;

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** The owner setup link, in the app form and the browser-workspace form. */
export function ownerInvitationLinks({ code, publisher, claim, name }) {
  if (!cb1(code) || !hex256(publisher) || !hex256(claim) || typeof name !== 'string' || !/^[^\p{Cc}\p{Cf}]{1,80}$/u.test(name)) {
    throw new Error('invalid-invitation');
  }
  const query = new URLSearchParams({ p: code, g: publisher, k: claim, n: name }).toString();
  return Object.freeze({ app: `obsidian://cyberbaser-setup?${query}`, browser: `#cyberbaser-setup=${query}` });
}

/** The private invitation page: QR code, two copy buttons and the expiry. No network. */
export function invitationPage({ links, siteName, expiresAt }) {
  const matrix = qrMatrix(links.app);
  const size = matrix.size + 8;
  const svg = `<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ${size} ${size}" role="img" aria-label="QR code for the owner setup link" shape-rendering="crispEdges"><rect x="-4" y="-4" width="${size}" height="${size}" fill="#fff"/><path d="${qrPath(matrix)}" fill="#000"/></svg>`;
  const until = new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Invite the owner of ${escape(siteName)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}
.qr{width:18rem;max-width:100%;display:block;margin:1rem 0}button{font:inherit;padding:.5rem .9rem;margin:.25rem .5rem .25rem 0;cursor:pointer}
.note{color:#555}</style></head><body>
<h1>Invite the owner of ${escape(siteName)}</h1>
<p>Send this privately, or show the QR code in person. It works once and expires at ${escape(until)}.</p>
${svg}
<p><button type="button" id="copy-app">Copy link</button><button type="button" id="copy-browser">Copy for a browser workspace</button></p>
<p class="note">The owner opens the link in Obsidian, or adds the browser version to the end of their workspace address. Only their devices can approve publishing for ${escape(siteName)}.</p>
<p id="copied" class="note" role="status"></p>
<script>
const links = ${JSON.stringify(links).replaceAll('<', '\\u003c')};
for (const [id, key] of [['copy-app', 'app'], ['copy-browser', 'browser']]) {
  document.getElementById(id).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(links[key]); document.getElementById('copied').textContent = 'Copied.'; }
    catch { document.getElementById('copied').textContent = 'Copy was blocked. Use the QR code instead.'; }
  });
}
</script></body></html>
`;
}

/** Writes the page to a fresh private directory and opens it in a private window with no network. */
export async function showInvitation({ html, runtime, chromium, sandboxArgs, signal }) {
  const directory = await mkdtemp(path.join(runtime, 'invite-'));
  try {
    const file = path.join(directory, 'invitation.html');
    const handle = await open(file, 'wx', 0o600);
    try { await handle.writeFile(html); } finally { await handle.close(); }
    const [command, ...args] = sandboxArgs(directory, [chromium, `--user-data-dir=${directory}/profile`, '--incognito',
      '--disable-extensions', '--disable-sync', '--disable-background-networking', '--no-first-run', `--app=file://${file}`]);
    const child = spawn(command, args, { stdio: 'ignore' });
    child.on('error', () => {});
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    try { await new Promise((resolve) => child.once('close', resolve)); }
    finally { signal?.removeEventListener('abort', abort); }
  } finally { await removeTree(directory); }
}

export function inviteMessage(reason, site) {
  return ({
    'site-has-owner': `${site} already has an owner. Ask them to add devices from their own app.`,
    'invitation-unavailable': `Couldn’t get an invitation from ${site}. Check that it is running, then try again.`,
    'claim-unavailable': `Couldn’t open publishing setup for ${site}. Nothing was shown.`,
  })[reason] ?? 'Cyberbaser could not make the invitation. Click Invite owner to try again.';
}

/**
 * The console's Invite owner action for one `invite-owner <site>` line from the
 * console page. `desktop.showInvitation({ html, signal })` opens the private window.
 */
export function inviteOwnerAction({ session, request, checkCurrent, signal, clock, desktop, cooldownMs = 5_000 }) {
  let busy = false, next = -Infinity;
  return async (line) => {
    if (typeof line !== 'string' || !line.startsWith(`${INVITE_OWNER} `) || busy || clock() < next || signal.aborted) return;
    const slug = line.slice(INVITE_OWNER.length + 1);
    if (!SITE.test(slug)) return;
    busy = true;
    let issued = false;
    try {
      await checkCurrent();
      // The owner check comes first: a site whose gatekeeper already trusts
      // an owner refuses the claim, and no pairing code is ever made.
      let opened;
      try { opened = await session.publisher('ring-claim-open', slug); }
      catch (error) { throw new Error(error.message === 'genesis-already-pinned' ? 'site-has-owner' : 'claim-unavailable'); }
      if (!exactKeys(opened, 'publisher,claim,expiresAt') || !hex256(opened.publisher) || !hex256(opened.claim)
        || !isFresh(opened.expiresAt, clock(), INVITATION_TTL_MS)) throw new Error('claim-unavailable');
      let invitation;
      try {
        const envelope = { ...request('issue-invitation'), site: slug };
        invitation = await session.admin(envelope);
        if (!exactKeys(invitation, 'ok,requestId,code,expiresAt,label') || typeof invitation.label !== 'string' || invitation.ok !== true || !isToken(invitation.requestId)
          || invitation.requestId !== envelope.requestId || !cb1(invitation.code) || !isFresh(invitation.expiresAt, clock(), INVITATION_TTL_MS)) {
          throw new Error('invalid');
        }
        issued = true;
      } catch { throw new Error('invitation-unavailable'); }
      const links = ownerInvitationLinks({ code: invitation.code, publisher: opened.publisher, claim: opened.claim, name: invitation.label });
      await desktop.showInvitation({ html: invitationPage({ links, siteName: invitation.label, expiresAt: Math.min(invitation.expiresAt, opened.expiresAt) }), signal });
    } catch (error) {
      // Anything after the code was made: close it so it is never left live.
      if (issued) await session.admin({ ...request('revoke-invitation'), site: slug }).catch(() => {});
      if (!signal.aborted) await desktop.notice?.(inviteMessage(error.message, slug), { signal });
    } finally { busy = false; next = clock() + cooldownMs; }
  };
}
