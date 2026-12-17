// Static same-origin script, no interpolated data, third-party assets or inline handlers.
export const script = String.raw`
'use strict';
const fragment = location.hash;
history.replaceState(null, '', location.pathname);
const main = document.querySelector('main');
function stop() {
  main.textContent = 'This request could not be verified. Start again from your device. ';
  if (['/browser', '/login'].includes(location.pathname)) add('a', 'Back to sign-in').href = '/login';
}
async function post(action, data = {}) {
  const response = await fetch('/' + action, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': main.dataset[action] }, body: JSON.stringify(data) });
  if (!response.ok) throw Error();
  return response.json();
}
async function authenticate(publicKey) {
  const options = PublicKeyCredential.parseRequestOptionsFromJSON(publicKey);
  return (await navigator.credentials.get({ publicKey: options })).toJSON();
}
function add(tag, text, parent = main) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}
async function manage(mode) {
  let options = await post(mode);
  if (mode === 'targets') {
    main.replaceChildren();
    add('h1', 'Revoke lost passkey');
    if (!options.length) {
      add('p', 'No passkeys to revoke.');
      add('a', 'Back to sign-in').href = '/login';
      return;
    }
    add('p', 'Select the lost or stolen passkey by creation time and credential ID (SHA-256). Nothing changes until you sign the request in the plugin and finish here.');
    for (const { credentialIdHash, createdAt } of options) {
      const row = add('p', 'Created ' + new Date(createdAt).toLocaleString() + ' ');
      const choose = add('button', '', row);
      for (const part of credentialIdHash.match(/.{1,16}/g)) { choose.append(part); add('wbr', '', choose); }
      choose.onclick = async () => {
        for (const button of main.querySelectorAll('button')) button.disabled = true;
        try { review(await post('lost', { credentialIdHash })); } catch { stop(); }
      };
    }
    return;
  }
  if (mode === 'create') {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
    const registration = (await navigator.credentials.create({ publicKey })).toJSON();
    options = await post('attest', { registration });
  }
  review(await post('prove', { authentication: await authenticate(options) }));
}
function review({ request, comparison, csrf }) {
  main.dataset.certify = csrf;
  main.replaceChildren();
  const revoke = request.action !== 'allow';
  add('h1', request.action === 'revoke-lost' ? 'Revoke lost passkey' : revoke ? 'Revoke browser sign-in' : 'Allow browser sign-in');
  add('p', 'In your plugin, open Manage server, then Browser sign-in. Only approve your own request. Compare this code before signing:');
  add('strong', comparison.match(/.{4}/g).join(' '));
  const facts = add('dl', '');
  const b = request.binding;
  for (const [name, value] of [['Origin', b.origin], ['RP ID', b.rpId], ['Scope', b.scope],
    ['Credential ID (SHA-256)', b.credentialIdHash], ['COSE key (SHA-256)', b.cosePublicKeyHash],
    ['Principal', b.principal], ['Auth epoch', b.authEpoch], ['One-use challenge', b.challenge],
    ['Request expires', new Date(request.expiresAt).toLocaleString()]]) {
    add('dt', name, facts);
    const detail = add('dd', '', facts);
    for (const part of value.match(/.{1,24}/gu)) { detail.append(part); add('wbr', '', detail); }
  }
  const output = add('textarea', JSON.stringify(request), add('label', 'Browser request '));
  output.readOnly = true;
  add('button', 'Copy request').onclick = async () => {
    try { await navigator.clipboard.writeText(output.value); } catch { output.select(); }
  };
  add('p', 'Paste the signed response from the plugin here.');
  const input = add('textarea', '', add('label', 'Signed response '));
  input.maxLength = 8192;
  input.spellcheck = false;
  input.autocomplete = 'off';
  const finish = add('button', revoke ? 'Finish revocation' : 'Finish setup');
  finish.onclick = async () => {
    finish.disabled = true;
    try {
      await post('certify', { reply: input.value.trim() });
      main.textContent = revoke ? 'Browser sign-in revoked. Sessions closed.' : 'Passkey allowed for read-only status. ';
      add('a', 'Back to sign-in').href = '/login';
    } catch { stop(); }
  };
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
  if (location.pathname === '/browser') {
    const buttons = main.querySelectorAll('button');
    for (const button of buttons) {
      button.disabled = false;
      button.onclick = () => {
        for (const item of buttons) item.disabled = true;
        manage(button.dataset.action).catch(stop);
      };
    }
    return;
  }
  const button = main.querySelector('button');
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
        else {
          main.textContent = action === 'confirm' ? 'Device approved. Return to the plugin.' : 'Signed out.';
          if (result.browser) add('a', ' Set up read-only browser sign-in').href = '/browser';
        }
      }
    } catch { stop(); }
  };
}
run().catch(stop);
`;
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const labels = { start: 'Continue to verification', register: 'Create and verify passkey',
  confirm: 'Make this device administrator', login: 'Sign in with a passkey', logout: 'Sign out' };
export function page(policy, state, action, message) {
  const { binding, code, csrf } = state;
  const controls = action === 'browser' ? `
${state.initial ? '<button disabled data-action="initial">Use the passkey just created</button>' : ''}
<button disabled data-action="create">Create a passkey</button>
<button disabled data-action="existing">Renew an existing passkey</button>
<button disabled data-action="revoke">Revoke browser sign-in</button>
<button disabled data-action="targets">Revoke lost passkey</button>`
    : action ? `<button disabled data-action="${action}">${labels[action]}</button>` : '';
  const attributes = Object.entries(csrf).map(([name, token]) => `data-${name}="${token}"`).join(' ');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Site 1 administration</title><script defer src="/auth.js"></script>
<main ${attributes} data-binding="${binding?.B ?? ''}"><h1>${escape(policy.serverName)}</h1>
<p>${escape(new URL(policy.origin).host)}, Site 1</p><p>${message}</p>
${binding ? `<dl><dt>Device</dt><dd><bdi>${escape(binding.C.deviceLabel)}</bdi></dd>
<dt>Compare with your plugin</dt><dd><strong>${binding.display}</strong></dd>
<dt>Genesis fingerprint</dt><dd><code>${binding.T.genesisFingerprint}</code></dd></dl>` : ''}
${code ? `<p>Compare the request with the plugin on the host first. Then check this registration code on the host: <strong>${code.match(/.{4}/gu).join(' ')}</strong>.</p>` : ''}
${controls}
${['login', 'logout'].includes(action) ? '<p><a href="/browser">Manage browser sign-in</a></p>' : ''}</main></html>`;
}
