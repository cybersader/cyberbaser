// Sites: Invite owner asks Manage Cyberbaser on this computer to make the
// invitation. The link and QR code open in its own window; none of it comes
// back to this page.
(() => {
  const root = document.getElementById('sites');
  if (!root || typeof window.cyberbaserDesktop !== 'function') return;
  document.getElementById('sites-desktop-note').hidden = true;
  const error = document.getElementById('sites-invite-error');
  for (const button of root.querySelectorAll('.site-invite')) {
    button.hidden = false;
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted) return;
      button.disabled = true;
      error.hidden = true;
      try { await window.cyberbaserDesktop(JSON.stringify({ action: 'invite-owner', site: button.dataset.site })); }
      catch {
        error.textContent = 'Couldn’t make the invitation. Click Invite owner to try again.';
        error.hidden = false;
      } finally { setTimeout(() => { button.disabled = false; }, 2000); }
    });
  }
})();
