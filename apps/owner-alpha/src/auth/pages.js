// Static first-party assets. All dynamic data stays in HTML text, attributes or JSON.
export const css = `
:root {
  color-scheme: light dark;
  --page: #f3f6f8; --paper: #fff; --ink: #182431; --muted: #526375;
  --line: #d5dfe5; --fill: #f5f8fa; --accent: #125d59; --on-accent: #fff;
  --tint: #def3ee; --danger: #983c40;
  --mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #11161b; --paper: #192127; --ink: #ecf1f5; --muted: #b0bfca;
    --line: #374651; --fill: #141b20; --accent: #87d9c9; --on-accent: #102823;
    --tint: #203d3c; --danger: #f0aaa6;
  }
}
* { box-sizing: border-box; min-width: 0; }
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
header, .row, .tile { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
header { flex-wrap: wrap; margin-bottom: 1.5rem; color: var(--muted); font-size: .875rem; font-weight: 600; }
.domain, .steps li { padding: .25rem .55rem; border-radius: 99px; background: var(--fill); }
.domain { font: .75rem/1.5 var(--mono); border: 1px solid var(--line); }
.steps { display: flex; gap: .4rem; list-style: none; padding: 0; margin: 0 0 1.25rem; }
.steps li { flex: 1; text-align: center; color: var(--muted); font-size: .8125rem; }
.steps [aria-current] { background: var(--tint); color: var(--accent); font-weight: 650; }
h1 { margin: 0; font-size: 1.5rem; line-height: 1.22; letter-spacing: -.025em; }
p { color: var(--muted); margin: .5rem 0 1.25rem; font-size: .9375rem; }
a, summary { color: var(--accent); text-underline-offset: .2em; }
a { display: inline-block; margin-top: 1rem; }
button, .primary {
  cursor: pointer; border: 1px solid var(--line); border-radius: 8px; background: var(--paper);
  color: var(--accent); font: 600 .875rem/1.4 system-ui, sans-serif; padding: .55rem .8rem;
}
button:hover:not(:disabled), button:focus-visible { border-color: currentColor; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
button:disabled { cursor: wait; opacity: .6; }
.primary {
  width: 100%; display: block; text-align: center; margin-top: 1.25rem; padding: .8rem;
  background: var(--accent); color: var(--on-accent); border-color: transparent; text-decoration: none;
}
.danger, [role=alert] { color: var(--danger); }
.row { border-top: 1px solid var(--line); padding: .9rem 0; }
.row p { margin: .15rem 0 0; font-size: .85rem; }
.row button { flex-shrink: 0; }
.label, label { display: block; font-weight: 600; font-size: .875rem; margin-top: 1rem; }
.tile {
  margin-top: .4rem; padding: .7rem; border: 1px solid var(--line); border-radius: 10px;
  background: var(--fill); font: 600 1.125rem/1.5 var(--mono); font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.tile strong { font: inherit; }
.tile .label { margin: 0; font: 500 .875rem/1.5 system-ui, sans-serif; }
.tile .label strong { display: block; margin-top: .3rem; font: 600 1rem/1.5 var(--mono); }
.tile.small, textarea { font: .8125rem/1.6 var(--mono); font-variant-numeric: tabular-nums; }
.tile button { flex: 0 0 4.75rem; padding: .45rem .4rem; }
code { font-family: var(--mono); }
dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: .5rem; font-size: .875rem; margin: 1rem 0; }
dt { color: var(--muted); }
dd { margin: 0; text-align: right; }
.details { margin-top: .8rem; font-size: .875rem; }
summary { list-style: none; cursor: pointer; padding: .35rem 0; }
summary::-webkit-details-marker { display: none; }
summary::before { content: '+'; font-family: var(--mono); margin-right: .5rem; }
.details[open] > summary::before { content: '−'; }
textarea { display: block; resize: vertical; width: 100%; min-height: 6rem; padding: .6rem; margin: .4rem 0; border: 1px solid var(--line); border-radius: 8px; background: var(--fill); color: inherit; }
@media (max-width: 26rem) {
  body { padding: .5rem; } main { padding: 1rem; } .tile { font-size: 1rem; }
  .steps li { padding-inline: .15rem; } .row { flex-wrap: wrap; } .row > div { flex: 1 1 10rem; }
  .row > button { margin-left: auto; }
}
@media (max-width: 19rem) { .tile { flex-wrap: wrap; } }
`;

export const script = String.raw`
'use strict';
const fragment = location.hash;
history.replaceState(null, '', location.pathname);
const main = document.querySelector('main');
const content = document.querySelector('#content');
const error = document.querySelector('#error');
function stop() {
  content.hidden = true;
  error.hidden = false;
  error.textContent = 'This request could not be verified. Start again from your device.';
  if (['/browser', '/login'].includes(location.pathname)) add('a', 'Back to sign-in', main).href = '/login';
}
async function post(action, data = {}, token = main.dataset[action]) {
  const response = await fetch('/' + action, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify(data) });
  if (!response.ok) throw Error();
  return response.json();
}
async function authenticate(publicKey) {
  const options = PublicKeyCredential.parseRequestOptionsFromJSON(publicKey);
  return (await navigator.credentials.get({ publicKey: options })).toJSON();
}
function add(tag, text, parent = content, className = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  parent.append(el);
  return el;
}
function screen(title) {
  content.replaceChildren();
  const heading = add('h1', title);
  heading.tabIndex = -1;
  heading.focus();
}
function copy(button, source) {
  const original = button.textContent;
  button.onclick = async () => {
    try {
      // Spacing is for comparison. The host accepts the ungrouped code.
      await navigator.clipboard.writeText(source.value ?? source.textContent.replaceAll(' ', ''));
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = original; }, 1200);
    } catch {
      if (source.select) source.select();
      else getSelection().selectAllChildren(source);
    }
  };
}
function tile(parent, label, value, small = false) {
  add('span', label, parent, 'label');
  const box = add('div', '', parent, small ? 'tile small' : 'tile');
  const code = add(small ? 'code' : 'strong', value, box);
  copy(add('button', 'Copy', box), code);
}
function details(title, parent = content) {
  const more = add('details', '', parent, 'details');
  add('summary', title, more);
  return more;
}
function facts(parent, rows) {
  const list = add('dl', '', parent);
  for (const [name, value] of rows) {
    add('dt', name, list);
    add('dd', value, list);
  }
}
const grouped = value => value.match(/.{1,4}/g).join(' ');
async function manage(mode) {
  let options = await post(mode);
  if (mode === 'targets') {
    screen('Revoke lost passkey');
    add('p', options.length ? 'Choose by creation time and credential ID. Revocation is permanent once approved in the plugin.' : 'No passkeys to revoke.');
    for (const { credentialIdHash, createdAt } of options) {
      const entry = add('div', '');
      const row = add('div', '', entry, 'row');
      const info = add('div', '', row);
      add('b', new Date(createdAt).toLocaleString(), info);
      add('code', '...' + credentialIdHash.slice(-8), info, 'tile small');
      const choose = add('button', 'Revoke', row, 'danger');
      tile(details('Show full credential ID', entry), 'Credential ID (SHA-256)', grouped(credentialIdHash), true);
      choose.onclick = async () => {
        for (const button of content.querySelectorAll('button')) button.disabled = true;
        try { review(await post('lost', { credentialIdHash })); } catch { stop(); }
      };
    }
    add('a', 'Back to sign-in').href = '/login';
    return;
  }
  if (mode === 'create') {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
    const registration = (await navigator.credentials.create({ publicKey })).toJSON();
    options = await post('attest', { registration });
  }
  review(await post('prove', { authentication: await authenticate(options) }));
}
function review({ request, comparison, csrf, rendezvousId }) {
  main.dataset.certify = csrf;
  const revoke = request.action !== 'allow';
  screen(request.action === 'revoke-lost' ? 'Revoke lost passkey' : revoke ? 'Revoke browser sign-in' : 'Allow browser sign-in');
  add('p', 'Only approve your own request. Check that the match code is the same in both places.');
  tile(content, 'Match code', grouped(comparison));
  const status = add('p', 'Open Manage server → Browser sign-in in your plugin to approve.');
  status.setAttribute('role', 'status');
  const b = request.binding;
  facts(content, [['Access', 'Read-only server status'], ['Request expires', new Date(request.expiresAt).toLocaleTimeString()]]);
  facts(details('Show technical details'), [['Origin', b.origin], ['RP ID', b.rpId], ['Scope', b.scope],
    ['Credential ID (SHA-256)', grouped(b.credentialIdHash)], ['COSE key (SHA-256)', grouped(b.cosePublicKeyHash)],
    ['Principal', b.principal], ['Auth epoch', b.authEpoch], ['One-use challenge', b.challenge]]);
  const manual = details('Manual copy-paste fallback');
  const output = add('textarea', JSON.stringify(request), add('label', 'Browser request', manual));
  output.readOnly = true;
  copy(add('button', 'Copy request', manual), output);
  const input = add('textarea', '', add('label', 'Paste signed response', manual));
  input.maxLength = 8192;
  input.spellcheck = false;
  input.autocomplete = 'off';
  const finish = add('button', revoke ? 'Finish revocation' : 'Finish setup', manual, revoke ? 'danger' : 'primary');
  add('a', 'Cancel and return to sign-in').href = '/login';
  let finishing = false;
  let timer;
  async function certify(reply) {
    if (finishing) return;
    finishing = true;
    clearTimeout(timer);
    finish.disabled = true;
    try {
      await post('certify', { reply });
      screen(revoke ? 'Browser sign-in revoked. Sessions closed.' : 'Passkey allowed for read-only status.');
      add('a', 'Back to sign-in', content, 'primary').href = '/login';
    } catch { stop(); }
  }
  finish.onclick = () => certify(input.value.trim());
  async function poll() {
    try {
      const result = await post('rendezvous/status', { rendezvousId }, csrf);
      if (finishing) return;
      if (result.ready) return certify(JSON.stringify(result.reply));
      timer = setTimeout(poll, 2000);
    } catch {
      if (!finishing) {
        status.setAttribute('role', 'alert');
        status.textContent = 'Could not check for approval. Use the manual fallback or start again if the request expired.';
      }
    }
  }
  timer = setTimeout(poll, 1000);
}
async function run() {
  if (location.pathname === '/') {
    const match = /^#ref=([\w-]{22})&(?:binding|b)=([0-9a-f]{64})$/.exec(fragment);
    if (!match) throw Error();
    const { B } = await post('review', { ref: match[1], B: match[2] });
    if (B !== match[2]) throw Error();
    location.replace('/review');
    return;
  }
  if (fragment && (!main.dataset.binding || fragment !== '#b=' + main.dataset.binding)) throw Error();
  for (const box of content.querySelectorAll('.tile')) copy(box.querySelector('button'), box.querySelector('strong, code'));
  const buttons = content.querySelectorAll('button[data-action]');
  if (location.pathname === '/browser') {
    for (const button of buttons) {
      button.disabled = false;
      button.onclick = () => {
        for (const item of buttons) item.disabled = true;
        manage(button.dataset.action).catch(stop);
      };
    }
    return;
  }
  const button = buttons[0];
  if (!button) return;
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const action = button.dataset.action;
      if (action === 'register') {
        const opts = await post('register');
        const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(opts);
        const registration = (await navigator.credentials.create({ publicKey })).toJSON();
        const assertion = await post('assertion', { registration });
        await post('finish', { authentication: await authenticate(assertion) });
        location.replace('/confirm');
      } else if (action === 'login') {
        const options = await post('login');
        await post('signin', { authentication: await authenticate(options) });
        location.replace('/console');
      } else {
        const result = await post(action);
        if (action === 'start') location.assign(result.location);
        else if (action === 'confirm') {
          main.querySelector('[aria-current]').removeAttribute('aria-current');
          main.querySelector('.steps li:last-child').setAttribute('aria-current', 'step');
          screen('Device approved. Return to the plugin.');
          if (result.browser) add('a', 'Set up read-only browser sign-in', content, 'primary').href = '/browser';
        } else {
          screen('Signed out.');
          add('a', 'Back to sign-in').href = '/login';
        }
      }
    } catch { stop(); }
  };
}
run().catch(stop);
`;

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const grouped = value => escape(value.match(/.{1,4}/gu).join(' '));
const labels = { start: 'Continue to verification', register: 'Create and verify passkey',
  confirm: 'Make this device administrator', login: 'Sign in with a passkey', logout: 'Sign out' };
const titles = { start: 'Compare your device', register: 'Verify your passkey', confirm: 'Confirm your device',
  login: 'Sign in', logout: 'Server status', browser: 'Browser sign-in', error: 'Request refused', resume: 'Continue verification' };
function browserChoices(initial) {
  const choices = [
    ['create', 'Create a passkey', 'Set up read-only access.', 'Create'],
    ['existing', 'Renew an existing passkey', 'Keep using a passkey you have.', 'Renew'],
    ['revoke', 'Revoke browser sign-in', 'Remove a passkey you have.', 'Revoke'],
    ['targets', 'Revoke lost passkey', 'Find a lost or stolen passkey.', 'Choose'],
  ];
  if (initial) choices.unshift(['initial', 'Use the passkey just created', 'Allow it to read server status.', 'Use']);
  return choices.map(([action, title, description, verb]) => `<div class="row"><div><b>${title}</b><p>${description}</p></div>
<button disabled data-action="${action}" aria-label="${title}"${['revoke', 'targets'].includes(action) ? ' class="danger"' : ''}>${verb}</button></div>`).join('');
}
export function page(policy, state, action, message) {
  const { binding, code, csrf = {} } = state;
  const controls = action === 'browser' ? browserChoices(state.initial)
    : action === 'resume' ? '<a class="primary" href="/confirm">Continue to device comparison</a>'
    : labels[action] ? `<button class="primary" disabled data-action="${action}">${labels[action]}</button>` : '';
  const attributes = Object.entries(csrf).map(([name, token]) => `data-${name}="${escape(token)}"`).join(' ');
  const step = action === 'start' ? 1 : 2;
  const steps = ['1 Compare', '2 Verify', '3 Done'].map((title, i) => `<li${step === i + 1 ? ' aria-current="step"' : ''}>${title}</li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Site 1 administration</title>
<link rel="stylesheet" href="/auth.css">${['error', 'resume'].includes(action) ? '' : '<script defer src="/auth.js"></script>'}</head><body>
<main ${attributes} data-binding="${escape(binding?.B ?? '')}">
<header>Cyberbaser <span class="domain">${escape(new URL(policy.origin).host)}</span></header>
${binding ? `<ol class="steps" aria-label="Enrollment">${steps}</ol>` : ''}
<p id="error" role="alert"${action === 'error' ? '' : ' hidden'}>${action === 'error' ? escape(message) : ''}</p>
<section id="content"><h1>${titles[action] ?? 'Check your device'}</h1>
${binding ? '' : `<p><bdi>${escape(policy.serverName)}</bdi>, Site 1</p>`}
${action === 'error' ? '' : `<p>${escape(message)}</p>`}
${binding ? `<span class="label">Match code</span>
<div class="tile"><strong>${escape(binding.display)}</strong><button>Copy</button></div>
<dl><dt>Server</dt><dd><bdi>${escape(policy.serverName)}</bdi>, Site 1</dd><dt>Device</dt><dd><bdi>${escape(binding.C.deviceLabel)}</bdi></dd></dl>
<details class="details"><summary>Show technical details</summary>
<span class="label">Genesis fingerprint</span><div class="tile small"><code>${grouped(binding.T.genesisFingerprint)}</code><button>Copy</button></div></details>` : ''}
${code ? `<div class="tile"><div><span class="label">Check the registration code on the host: <strong>${grouped(code)}</strong></span></div><button>Copy</button></div>` : ''}
${controls}
${['login', 'logout'].includes(action) ? '<a href="/browser">Manage browser sign-in</a>' : ''}
${action === 'browser' ? '<a href="/login">Back to sign-in</a>' : ''}</section></main></body></html>`;
}
