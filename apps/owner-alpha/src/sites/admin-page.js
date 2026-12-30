// Sites, on the administrator's own owner pages (site 1). The signed-in owner
// of site 1 is the server administrator: they add a site (name and
// repository), connect its repository, pause it, and invite its owner. They
// cannot publish to an added site: only that site's own owner devices can.
//
// The invitation itself is made by Manage Cyberbaser on the administrator's
// computer: it combines this site's single-use pairing code with the site
// gatekeeper's first-device claim, which only the administrator can open, and
// shows the link and QR code there. No invitation passes through this page.

const LABEL_MAX = 48;

function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const STATE_TEXT = Object.freeze({
  'setting-up': 'Connect the repository', 'waiting-for-owner': 'Waiting for the owner', ready: 'Ready', paused: 'Paused',
});

function siteRow(site, csrf) {
  if (site.layout === 'legacy') {
    return `<li class="site-row" data-site="${escape(site.slug)}"><div class="site-name"><strong>This site</strong>
<span class="site-detail">The first site on this server</span></div></li>`;
  }
  const form = (action, label, kind = '') => `<form method="post" action="/owner/sites/${action}" class="site-action">
<input type="hidden" name="csrf" value="${escape(csrf)}"><input type="hidden" name="slug" value="${escape(site.slug)}">
<button type="submit"${kind ? ` class="${kind}"` : ''}>${escape(label)}</button></form>`;
  const needsAttention = site.mode === 'setup' || site.mode === 'failed' || site.state === 'waiting-for-owner';
  const actions = [
    site.mode === 'setup' ? form('setup', 'Connect repository', 'primary') : '',
    site.mode === 'normal' || site.mode === 'setup'
      ? `<button type="button" class="site-invite" data-site="${escape(site.slug)}" hidden>Invite owner</button>` : '',
    site.state === 'paused' ? form('resume', 'Resume') : form('pause', 'Pause'),
  ].join('');
  const status = site.mode === 'failed'
    ? `Could not start. ${site.reason} (${site.problem})` : STATE_TEXT[site.state] ?? '';
  return `<li class="site-row" data-site="${escape(site.slug)}"><div class="site-name"><strong>${escape(site.label)}</strong>
<span class="site-detail">${escape(site.repository ?? '')}</span>
${needsAttention ? `<span class="site-status">${escape(status)}</span>` : ''}</div>
<div class="site-actions">${actions}</div></li>`;
}

export function sitesPage({ csrfToken, sites, notice = null }) {
  return `<main id="sites" class="sites-page" data-csrf="${escape(csrfToken)}">
<h1>Sites</h1>
<p class="sites-lede">Each site has its own notes, repository and owner. Only a site's own owner devices can approve its publishes.</p>
${notice ? `<p class="sites-notice" role="status">${escape(notice)}</p>` : ''}
<ul class="site-list">${sites.map((site) => siteRow(site, csrfToken)).join('')}</ul>
<p id="sites-desktop-note" class="site-detail">To invite an owner, open this page from Manage Cyberbaser on your computer.</p>
<p id="sites-invite-error" class="sites-notice" role="alert" hidden></p>
<section class="sites-add" aria-labelledby="add-site-heading"><h2 id="add-site-heading">Add a site</h2>
<form method="post" action="/owner/sites/add" class="sites-add-form">
<input type="hidden" name="csrf" value="${escape(csrfToken)}">
<label>Name <input name="label" required maxlength="${LABEL_MAX}" autocomplete="off" placeholder="Cyberchief"></label>
<label>Repository <input name="repository" required maxlength="140" autocomplete="off" placeholder="owner/notes"></label>
<label>Owner's name <input name="owner" maxlength="${LABEL_MAX}" autocomplete="off" placeholder="Optional"></label>
<button type="submit" class="primary">Add site</button>
</form></section>
</main>`;
}

const NOTICES = Object.freeze({
  added: 'Site added. Connect its repository next.',
  'site-exists': 'A site with that name already exists.',
  'repository-in-use': 'That repository already belongs to a site here.',
  'invalid-repository': 'Enter the repository as owner/name.',
  'invalid-site-name': 'Use letters, numbers and spaces for the name.',
  'site-limit': 'This server already has as many sites as it can run.',
  paused: 'Site paused. Its owner cannot publish until you resume it.',
  resumed: 'Site resumed.',
  refused: 'That did not finish. Check the list below before trying again.',
});

function formParser(fields) {
  return (text) => {
    const params = new URLSearchParams(text);
    const keys = [...params.keys()];
    if (keys.length !== new Set(keys).size || keys.some((key) => !fields.includes(key)) || !params.has('csrf')) throw new Error('invalid-form');
    return Object.fromEntries(fields.map((key) => [key, params.get(key)]));
  };
}

/**
 * Routes under /owner/sites. Null for any other path. Called only for a
 * signed-in owner of site 1, after the handler's Origin check on every POST.
 */
export async function handleSiteAdminRoutes({ request, url, csrfToken, siteAdmin, tools }) {
  if (url.pathname !== '/owner/sites' && !url.pathname.startsWith('/owner/sites/')) return null;
  const { html, errorResponse, response, pageShell, sameSecret, readBoundedJson } = tools;
  if (siteAdmin === null || siteAdmin === undefined) return errorResponse(404, 'sites-unavailable');
  if (url.pathname === '/owner/sites') {
    if (!['GET', 'HEAD'].includes(request.method)) return response(null, 405, { Allow: 'GET, HEAD' });
    const keys = [...url.searchParams.keys()];
    if (keys.some((key) => key !== 'notice') || keys.length > 1) return errorResponse(400, 'unexpected-query');
    const notice = NOTICES[url.searchParams.get('notice')] ?? null;
    if (request.method === 'HEAD') return html(null);
    const sites = await siteAdmin.list();
    const page = html(pageShell({ title: 'Sites', script: '/owner/assets/sites.js',
      body: sitesPage({ csrfToken, sites, notice }) }));
    // Connect repository answers with a redirect to that site's own setup
    // address, and browsers apply form-action to redirects. Allow exactly the
    // owner origins of sites still in setup, nothing wider.
    const setupOrigins = sites.filter((site) => site.mode === 'setup' && Number.isSafeInteger(site.port))
      .map((site) => `http://127.0.0.1:${site.port}`);
    const csp = page.headers.get('content-security-policy');
    if (csp && setupOrigins.length) page.headers.set('Content-Security-Policy', csp.replace("form-action 'self'", `form-action 'self' ${setupOrigins.join(' ')}`));
    // Plain HTML form posts carry `Origin: null` under no-referrer, which the
    // Origin check refuses. Same-origin still sends no referrer off this site.
    page.headers.set('Referrer-Policy', 'same-origin');
    return page;
  }
  const action = /^\/owner\/sites\/(add|setup|pause|resume)$/u.exec(url.pathname)?.[1];
  if (!action || url.search !== '') return errorResponse(404, 'not-found');
  if (request.method !== 'POST') return response(null, 405, { Allow: 'POST' });
  let form;
  try {
    form = await readBoundedJson(request, 2048, formParser(action === 'add' ? ['csrf', 'label', 'repository', 'owner'] : ['csrf', 'slug']),
      'application/x-www-form-urlencoded');
  }
  catch { return errorResponse(400, 'invalid-sites-body'); }
  if (!sameSecret(form.csrf, csrfToken)) return errorResponse(403, 'invalid-csrf');
  const back = (notice) => response(null, 303, { Location: `/owner/sites?notice=${notice}` });
  try {
    if (action === 'add') {
      const owner = form.owner?.trim() ? form.owner.trim() : null;
      await siteAdmin.addSite({ label: (form.label ?? '').trim(), repository: (form.repository ?? '').trim(), owner });
      return back('added');
    }
    if (action === 'setup') {
      // The added site's own setup, on its own address, with its own cookie.
      return response(null, 303, { Location: siteAdmin.setupLink(form.slug), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    }
    await siteAdmin.setPaused(form.slug, action === 'pause');
    return back(action === 'pause' ? 'paused' : 'resumed');
  } catch (error) {
    return back(Object.hasOwn(NOTICES, error?.code) ? error.code : 'refused');
  }
}
