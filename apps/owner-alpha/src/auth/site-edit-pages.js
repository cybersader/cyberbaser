// Static first-party assets for the public-site editor. The shell carries only
// a validated site, host and page path. Everything else arrives as JSON and is
// placed on the page through textContent and form values, never as markup.

/**
 * Turn edited plain text into exact block-relative UTF-8 operations.
 *
 * originalBlocks is [{ blockId, text }] and editedTexts lines up with it by
 * index. Changes grow outward to whole words so the owner reviews "Friday"
 * becoming "Saturday" instead of "Fri" becoming "Satur". When the number of
 * lines is unchanged each line is compared alone, so existing line endings are
 * never part of an operation, even after a textarea turns CRLF into LF.
 *
 * This function is also sent to the browser as source text. Keep it free of
 * imports and outer variables.
 */
export function computeBlockOperations(originalBlocks, editedTexts) {
  const encoder = new TextEncoder();
  const size = points => encoder.encode(points.join('')).length;
  // Scripts written without spaces have no word edge to grow to.
  const inWord = point => point !== undefined && /[\p{L}\p{N}\p{M}_]/u.test(point)
    && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(point);
  if (originalBlocks.length !== editedTexts.length) throw new TypeError('Every block needs its edited text');
  const operations = [];
  function compare(blockId, base, original, edited) {
    // Whole code points, so a multi-byte UTF-8 sequence cannot be split.
    const before = Array.from(original);
    const after = Array.from(edited);
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let beforeEnd = before.length;
    let afterEnd = after.length;
    while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) { beforeEnd--; afterEnd--; }
    if (start === beforeEnd && start === afterEnd) return;
    // A pure insertion or deletion can often sit at several equal positions.
    // Prefer one between words, so adding "two " before "three" stays that small.
    if (start === beforeEnd || start === afterEnd) {
      const [points, end] = start === beforeEnd ? [after, afterEnd] : [before, beforeEnd];
      for (let shift = 0; shift <= start; shift++) {
        const [from, to] = [start - shift, end - shift];
        if (!(inWord(points[from - 1]) && inWord(points[from])) && !(inWord(points[to - 1]) && inWord(points[to]))) {
          start -= shift;
          beforeEnd -= shift;
          afterEnd -= shift;
          break;
        }
        if (points[from - 1] !== points[to - 1]) break;
      }
    }
    while (inWord(before[start - 1]) && ((start < beforeEnd && inWord(before[start])) || (start < afterEnd && inWord(after[start])))) start--;
    while (inWord(before[beforeEnd]) && ((beforeEnd > start && inWord(before[beforeEnd - 1])) || (afterEnd > start && inWord(after[afterEnd - 1])))) {
      beforeEnd++;
      afterEnd++;
    }
    const startByte = base + size(before.slice(0, start));
    const removed = before.slice(start, beforeEnd);
    operations.push({ blockId, startByte, endByte: startByte + size(removed),
      expectedText: removed.join(''), replacementText: after.slice(start, afterEnd).join('') });
  }
  originalBlocks.forEach(({ blockId, text }, index) => {
    // A lone surrogate has no UTF-8 form. Compare what would really be sent.
    const edited = new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoder.encode(editedTexts[index]));
    const lines = text.split(/(\r\n|\r|\n)/u);
    const editedLines = edited.split(/\r\n|\r|\n/u);
    if ((lines.length + 1) / 2 !== editedLines.length) {
      compare(blockId, 0, text, editedLines.join(lines[1] ?? '\n'));
      return;
    }
    let base = 0;
    lines.forEach((line, position) => {
      if (position % 2 === 0) compare(blockId, base, line, editedLines[position / 2]);
      base += encoder.encode(line).length;
    });
  });
  return operations;
}

export const editCss = `
:root {
  color-scheme: light dark;
  --page: #f3f6f8; --paper: #fff; --ink: #182431; --muted: #526375;
  --line: #d5dfe5; --fill: #f5f8fa; --accent: #125d59; --on-accent: #fff;
  --tint: #def3ee; --danger: #983c40; --del: #fbe3e3; --ins: #d6f2e0;
  --mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #11161b; --paper: #192127; --ink: #ecf1f5; --muted: #b0bfca;
    --line: #374651; --fill: #141b20; --accent: #87d9c9; --on-accent: #102823;
    --tint: #203d3c; --danger: #f0aaa6; --del: #56292c; --ins: #1d4a37;
  }
}
* { box-sizing: border-box; min-width: 0; }
[hidden] { display: none !important; }
body {
  margin: 0; padding: 1rem; background: var(--page); color: var(--ink);
  font: 1rem/1.5 system-ui, sans-serif; overflow-wrap: anywhere;
  min-height: 100vh; min-height: 100dvh; display: flex;
}
main {
  width: 100%; max-width: 30rem; margin: auto; padding: 1.75rem;
  background: var(--paper); border: 1px solid var(--line); border-radius: 14px;
  box-shadow: 0 8px 28px rgb(0 0 0 / 5%);
}
main.wide { max-width: 46rem; }
header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem;
  margin-bottom: 1.25rem; color: var(--muted); font-size: .875rem; font-weight: 600; }
.domain { padding: .25rem .55rem; border: 1px solid var(--line); border-radius: 99px; background: var(--fill); font: .75rem/1.5 var(--mono); }
h1 { margin: 0; font-size: 1.5rem; line-height: 1.22; letter-spacing: -.025em; }
h1:focus { outline: none; }
p { margin: .5rem 0 1rem; color: var(--muted); font-size: .9375rem; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .3rem .9rem; margin: 0 0 1.25rem; font-size: .875rem; }
dt { color: var(--muted); }
dd { margin: 0; font-family: var(--mono); }
button {
  cursor: pointer; border: 1px solid var(--line); border-radius: 8px; background: var(--paper);
  color: var(--accent); font: 600 .875rem/1.4 system-ui, sans-serif; padding: .55rem .8rem;
}
button:hover:not(:disabled), button:focus-visible { border-color: currentColor; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
button:disabled { cursor: not-allowed; opacity: .6; }
.primary { background: var(--accent); color: var(--on-accent); border-color: transparent; }
.actions { display: flex; flex-wrap: wrap; gap: .6rem; margin-top: 1.25rem; }
.actions .primary { flex: 1 1 12rem; padding: .8rem; }
.notice { margin: 0 0 1.25rem; padding: .7rem .85rem; border: 1px solid var(--line); border-left: 4px solid var(--accent);
  border-radius: 8px; background: var(--tint); color: var(--ink); }
.notice.problem { border-left-color: var(--danger); background: var(--fill); }
.block { margin-top: .85rem; padding: .75rem; border: 1px solid var(--line); border-radius: 10px; background: var(--fill); }
.block.changed { border-color: var(--accent); }
.block-head { display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-height: 2.1rem; }
.block-head button { flex-shrink: 0; padding: .3rem .6rem; }
.label { color: var(--muted); font-weight: 600; font-size: .8125rem; }
textarea {
  display: block; width: 100%; margin-top: .4rem; padding: .6rem; resize: vertical; field-sizing: content;
  border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: inherit; font: inherit;
}
.heading textarea { font-size: 1.125rem; font-weight: 650; }
details { margin-top: .4rem; font-size: .875rem; }
summary { list-style: none; cursor: pointer; padding: .35rem 0; color: var(--accent); }
summary::-webkit-details-marker { display: none; }
summary::before { content: '+'; margin-right: .5rem; font-family: var(--mono); }
details[open] > summary::before { content: '-'; }
pre { margin: .3rem 0 0; padding: .6rem; border: 1px solid var(--line); border-radius: 8px; background: var(--paper);
  font: .8125rem/1.6 var(--mono); white-space: pre-wrap; }
.summary { margin: 1.25rem 0 0; color: var(--ink); font-weight: 600; }
del, ins { padding: .05rem .15rem; border-radius: 4px; color: var(--ink); }
del { background: var(--del); text-decoration: line-through; }
ins { background: var(--ins); text-decoration: underline; text-underline-offset: .2em; }
@media (max-width: 30rem) {
  body { padding: .5rem; }
  main { padding: 1rem; }
  .actions button { flex: 1 1 100%; }
}
`;

const clientScript = String.raw`
const main = document.querySelector('main');
const content = document.querySelector('#content');
const notice = document.querySelector('#notice');
const pagePath = main.dataset.pagePath;
const routes = { start: '/auth/login/start', finish: '/auth/login/finish', logout: '/auth/logout',
  open: '/edit/open', submit: '/edit/submit', status: '/edit/status' };
const pageChanged = 'Page changed or not verified. Reopen after publishing finishes.';
const kinds = { heading: 'Heading', paragraph: 'Paragraph', 'list-item': 'List item' };
// Drafts, handles and tokens live only in these variables, for this tab.
const csrf = {};
for (const meta of document.querySelectorAll('meta[name^="csrf:"]')) csrf[meta.name.slice(5)] = meta.content;
let page = null;
let draft = null;
let timer = null;
let busy = false;

async function post(route, body) {
  const response = await fetch(route, { method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf[route] ?? '' }, body: JSON.stringify(body) });
  if (response.ok) return response.json();
  const error = new Error('Request refused');
  error.status = response.status;
  if (response.status === 409) error.changed = (await response.json()).code === 'page-unverified';
  throw error;
}
function add(tag, text, parent = content, className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  parent.append(element);
  return element;
}
function say(text, problem = false) {
  notice.textContent = text;
  notice.className = problem ? 'notice problem' : 'notice';
  notice.hidden = !text;
}
function screen(title, wide = false) {
  clearTimeout(timer);
  say('');
  main.className = wide ? 'wide' : '';
  content.replaceChildren();
  const heading = add('h1', title);
  heading.tabIndex = -1;
  heading.focus();
}
// One request at a time across the whole page. A second click does nothing.
function button(label, parent, work, className = '') {
  const element = add('button', label, parent, className);
  element.type = 'button';
  element.onclick = async () => {
    if (busy || element.disabled) return;
    busy = true;
    element.disabled = true;
    try { await work(); } catch { say('Something went wrong. Your edits are still in this tab. Try again.', true); }
    finally { busy = false; element.disabled = false; }
  };
  return element;
}
const count = (number, noun) => number + ' ' + noun + (number === 1 ? '' : 's');
const operations = () => computeBlockOperations(page.blocks, page.edits);
const dirty = () => page !== null && !page.sent && operations().length > 0;
const signOutButton = parent => button('Sign out', parent, signOut);

function welcome(message = '', problem = false) {
  screen('Edit this page');
  add('p', 'Your changes go to the site owner for review. Nothing here changes the public page.');
  const actions = add('div', '', content, 'actions');
  button('Sign in with a passkey', actions, signIn, 'primary');
  if (message) say(message, problem);
}
// The shell issues a new pre-session and its tokens. Read only the tokens.
async function refreshTokens() {
  const response = await fetch(location.pathname + location.search, { credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (!response.ok) throw new Error('Request refused');
  for (const [, route, value] of (await response.text()).matchAll(/<meta name="csrf:([a-z/]+)" content="([\w-]{43})">/gu)) csrf[route] = value;
}
async function signIn() {
  say('Waiting for your passkey.');
  try {
    let started;
    try { started = await post(routes.start, {}); } catch (error) {
      if (error.status !== 403) throw error;
      // The five-minute pre-session expired or was already used.
      await refreshTokens();
      started = await post(routes.start, {});
    }
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(started.publicKey);
    const authentication = (await navigator.credentials.get({ publicKey })).toJSON();
    Object.assign(csrf, (await post(routes.finish, { authentication })).csrf);
  } catch (error) {
    say(error.name === 'NotAllowedError' ? 'Sign-in was cancelled or timed out.'
      : 'Sign-in did not work. Only a passkey the site owner has already allowed can edit here.', true);
    return;
  }
  await openPage();
}
async function signOut() {
  if (dirty() && !page.leaving) {
    page.leaving = true;
    say('Signing out discards your unsent changes. Choose Sign out again to continue.', true);
    return;
  }
  try { await post(routes.logout, {}); } catch {
    say('Sign-out could not be confirmed. Try again, or reload this page.', true);
    return;
  }
  for (const route of [routes.logout, routes.open, routes.submit, routes.status]) delete csrf[route];
  page = null;
  draft = null;
  welcome('Signed out.');
}

// Fetch the verified page. A handle lasts five minutes, so this also renews it.
// Edits carry over only when the page still has exactly the same text.
async function loadPage() {
  const opened = await post(routes.open, { pagePath });
  const texts = opened.blocks.map(block => block.text);
  if (page) {
    const same = texts.length === page.blocks.length && page.blocks.every((block, index) => block.text === texts[index]
      && block.kind === opened.blocks[index].kind);
    if (!same) throw Object.assign(new Error('Page changed'), { changed: true });
  }
  page = { blocks: opened.blocks, handle: opened.handle, openedAt: Date.now(), edits: page ? page.edits : texts, sent: false };
}
async function openPage() {
  try { await loadPage(); } catch (error) {
    if (page) {
      editor();
      explain(error);
    } else if (error.changed) unavailable();
    else if (error.status === 403) welcome('This page could not be opened. It may not be editable, or your sign-in may have ended.', true);
    else welcome('The editor could not be reached. Check your connection and sign in again.', true);
    return;
  }
  editor();
}
function unavailable() {
  screen('Edit this page');
  say(pageChanged, true);
  const actions = add('div', '', content, 'actions');
  button('Try again', actions, openPage, 'primary');
  signOutButton(actions);
}
// Failures while a draft exists. The draft always stays on screen.
function explain(error) {
  const recovery = add('div', '', content, 'actions');
  if (error.changed) {
    say(pageChanged, true);
    button('Discard my edits and reopen', recovery, () => { page = null; draft = null; return openPage(); });
  } else if (error.status === 403) {
    say('The request was refused. Your sign-in may have ended, or the change may contain something other than plain text, such as a link. Your edits are still in this tab.', true);
    button('Sign in again', recovery, signIn);
  } else say('No reply arrived. Your edits are still in this tab. Sending the same changes again cannot create a second request.', true);
}

function problemWith(changes) {
  const bytes = text => new TextEncoder().encode(text).length;
  if (changes.some(change => /[\r\n]/u.test(change.replacementText))) return 'Line breaks cannot be added here. Remove the added line break to continue.';
  if (changes.length > 50 || changes.some(change => Math.max(bytes(change.expectedText), bytes(change.replacementText)) > 16384)
    || bytes(JSON.stringify(changes)) > 47 * 1024) return 'This is too much for one request. Undo some changes and send them separately.';
  return '';
}
function editor() {
  screen('Edit this page', true);
  add('p', 'Change the text below, then preview exactly what the site owner will see.');
  const summary = add('p', '', content, 'summary');
  summary.setAttribute('role', 'status');
  const rows = page.blocks.map((block, index) => {
    const label = (kinds[block.kind] ?? 'Text') + ' ' + (index + 1);
    const box = add('div', '', content, 'block');
    const head = add('div', '', box, 'block-head');
    add('span', label, head, 'label');
    const input = document.createElement('textarea');
    const undo = button('Undo', head, () => { page.edits[index] = block.text; input.value = block.text; update(); input.focus(); });
    undo.setAttribute('aria-label', 'Undo changes to ' + label);
    input.setAttribute('aria-label', label);
    input.setAttribute('autocomplete', 'off');
    input.rows = Math.min(12, block.text.split('\n').length + Math.floor(block.text.length / 70));
    input.value = page.edits[index];
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); };
    input.oninput = () => { page.edits[index] = input.value; page.leaving = false; update(); };
    box.append(input);
    const inspect = add('details', '', box);
    add('summary', 'Inspect exact block text', inspect);
    add('pre', block.text, inspect);
    return { block, box, input, undo };
  });
  const actions = add('div', '', content, 'actions');
  const next = button('Preview changes', actions, preview, 'primary');
  const reset = button('Undo all changes', actions, () => {
    page.edits = page.blocks.map(block => block.text);
    rows.forEach(row => { row.input.value = row.block.text; });
    update();
  });
  signOutButton(actions);
  function update() {
    const changes = operations();
    const changed = new Set(changes.map(change => change.blockId));
    for (const { block, box, undo } of rows) {
      box.className = 'block ' + block.kind + (changed.has(block.blockId) ? ' changed' : '');
      undo.hidden = !changed.has(block.blockId);
    }
    const problem = problemWith(changes);
    summary.textContent = problem || (changes.length ? count(changes.length, 'change') + ' in ' + count(changed.size, 'block') + '.' : 'No changes yet.');
    next.hidden = !changes.length || Boolean(problem);
    reset.hidden = !changes.length;
  }
  update();
}

// Slice by the same byte offsets the owner receives, so the preview is exact.
function side(parent, label, block, changes, tag, key) {
  add('span', label, parent, 'label');
  const box = add('pre', '', parent);
  const bytes = new TextEncoder().encode(block.text);
  const text = (from, to) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(from, to));
  let at = 0;
  for (const change of changes) {
    box.append(text(at, change.startByte));
    if (change[key]) add(tag, change[key], box);
    at = change.endByte;
  }
  box.append(text(at, bytes.length));
}
function preview() {
  const changes = operations();
  if (!changes.length || problemWith(changes)) return;
  // The same edits always keep the same request ID, so a retry is recognized.
  const key = JSON.stringify(page.edits);
  if (draft?.key !== key) draft = { key, requestId: crypto.randomUUID(), body: null };
  screen('Check your changes', true);
  add('p', 'This is exactly what the site owner will review.');
  page.blocks.forEach((block, index) => {
    const own = changes.filter(change => change.blockId === block.blockId);
    if (!own.length) return;
    const box = add('div', '', content, 'block changed');
    add('span', (kinds[block.kind] ?? 'Text') + ' ' + (index + 1), add('div', '', box, 'block-head'), 'label');
    side(box, 'Before', block, own, 'del', 'expectedText');
    side(box, 'After', block, own, 'ins', 'replacementText');
  });
  const actions = add('div', '', content, 'actions');
  button('Send for review', actions, send, 'primary');
  button('Keep editing', actions, editor);
}
async function send() {
  say('Sending your changes.');
  let receipt;
  try {
    if (!draft.body) {
      if (Date.now() - page.openedAt > 240000) await loadPage();
      draft.body = { handle: page.handle, requestId: draft.requestId, operations: operations() };
    }
    receipt = await post(routes.submit, draft.body);
    if (typeof receipt?.receiptId !== 'string' || !receipt.receiptId || !Object.hasOwn(outcomes, receipt.status)) {
      throw new Error('Submission was not confirmed.');
    }
  } catch (error) {
    // A refusal recorded nothing, so the next attempt may use a fresh handle.
    // With no reply at all, repeat the identical body and let it deduplicate.
    if (error.status === 403 || error.changed) {
      draft.body = null;
      page.openedAt = 0;
    }
    editor();
    explain(error);
    return;
  }
  page.sent = true;
  waiting(receipt.receiptId, receipt.status);
}

const outcomes = {
  'waiting-for-owner': ['Waiting for the site owner', 'Your changes were sent. You can close this tab without losing them.'],
  approved: ['Approved by the site owner', 'The public page changes only after the owner applies and publishes this edit.'],
  applying: ['Saving your changes', 'The site owner accepted your edit and is saving it to the repository.'],
  'awaiting-publish-approval': ['Waiting for publish confirmation', 'Your edit was applied locally and waits for the site owner to confirm publication.'],
  publishing: ['Publishing to the public site', 'Your edit is saved and the public site update is in progress.'],
  published: ['Published to the public site', 'The updated page is live and verified.'],
  'saved-not-published': ['Saved, public site not updated', 'Your edit was saved to the repository, but the public site update did not finish yet.'],
  'apply-failed': ['Could not apply this edit', 'The owner needs to check the repository before editing again.'],
  rejected: ['Not accepted by the site owner', 'The page stays as it was.'],
};
const activeStatuses = new Set(['waiting-for-owner', 'approved', 'applying', 'awaiting-publish-approval', 'publishing']);
function waiting(receiptId, first) {
  let checks = 0;
  let shown;
  let actions;
  function show(status) {
    if (status === shown) return;
    if (!Object.hasOwn(outcomes, status)) throw new Error('Unknown status');
    shown = status;
    screen(outcomes[status][0]);
    add('p', outcomes[status][1]);
    actions = add('div', '', content, 'actions');
    if (status === 'saved-not-published') {
      button('Check again', actions, () => { say(''); checks = 0; return poll(); }, 'primary');
    } else if (!activeStatuses.has(status)) {
      button('Edit this page again', actions, () => { page = null; draft = null; return openPage(); }, 'primary');
    }
    signOutButton(actions);
  }
  function pause(text) {
    say(text, true);
    if (shown === 'saved-not-published') return;
    const again = button('Check again', actions, () => { again.remove(); say(''); checks = 0; return poll(); });
  }
  async function poll() {
    const current = actions;
    try {
      if (!document.hidden) {
        const { status } = await post(routes.status, { receiptId });
        // Signing out while this request was in flight replaced the screen.
        if (actions !== current || !page?.sent) return;
        show(status);
      }
    } catch (error) {
      if (!page?.sent) return;
      pause(error.status === 403 ? 'The status is not available. Your sign-in may have ended. Your changes were already sent.'
        : 'The status could not be checked. Your changes were already sent.');
      return;
    }
    if (!activeStatuses.has(shown)) return;
    // Checking forever would keep an unattended session alive.
    if (++checks >= 30) pause('Automatic checks have stopped. Your changes were already sent.');
    else schedule();
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(poll, Math.min(5000 * (checks + 1), 30000));
  }
  show(first);
  if (activeStatuses.has(shown)) schedule();
}

addEventListener('beforeunload', event => { if (dirty()) event.preventDefault(); });
if (main.dataset.signedIn === 'true') {
  // Following a link must not open anything by itself. Wait for a click.
  screen('Edit this page');
  add('p', 'You are signed in. Your changes go to the site owner for review.');
  const actions = add('div', '', content, 'actions');
  button('Open the editor', actions, openPage, 'primary');
  signOutButton(actions);
} else welcome();
`;

export const editScript = `'use strict';\nconst computeBlockOperations = ${computeBlockOperations.toString()};\n${clientScript}`;

const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** csrf maps fixed route names to tokens. Pass only validated site and page values. */
export function renderEditShell({ site, host, pagePath, signedIn, csrf }) {
  const [safeSite, safeHost, safePath] = [site, host, pagePath].map(escapeHtml);
  const meta = Object.entries(csrf).map(([route, value]) => `<meta name="csrf:${escapeHtml(route)}" content="${escapeHtml(value)}">`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta name="viewport" content="width=device-width,initial-scale=1">${meta}<title>Edit this page</title>
<link rel="stylesheet" href="/edit.css"><script defer src="/edit.js"></script></head><body>
<main data-site="${safeSite}" data-page-path="${safePath}" data-signed-in="${signedIn === true}">
<header>Cyberbaser <span class="domain">${safeHost}</span></header>
<dl><dt>Site</dt><dd>${safeSite}</dd><dt>Page</dt><dd>${safePath}</dd></dl>
<p id="notice" class="notice" role="alert" hidden></p>
<section id="content"><h1>Edit this page</h1><noscript><p>This editor needs JavaScript.</p></noscript></section>
</main></body></html>`;
}
