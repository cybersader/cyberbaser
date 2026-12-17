// Static same-origin script, no interpolated data, third-party assets or inline handlers.
export const script = String.raw`
'use strict';
const fragment = location.hash;
history.replaceState(null, '', location.pathname);
const main = document.querySelector('main');
function stop() { main.textContent = 'This request could not be verified. Start again from your device.'; }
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
        else main.textContent = action === 'confirm' ? 'Device approved. Return to the plugin.' : 'Signed out.';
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
  const attributes = Object.entries(csrf).map(([name, token]) => `data-${name}="${token}"`).join(' ');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Site 1 administration</title><script defer src="/auth.js"></script>
<main ${attributes} data-binding="${binding?.B ?? ''}"><h1>${escape(policy.serverName)}</h1>
<p>${escape(new URL(policy.origin).host)}, Site 1</p><p>${message}</p>
${binding ? `<dl><dt>Device</dt><dd><bdi>${escape(binding.C.deviceLabel)}</bdi></dd>
<dt>Compare with your plugin</dt><dd><strong>${binding.display}</strong></dd>
<dt>Genesis fingerprint</dt><dd><code>${binding.T.genesisFingerprint}</code></dd></dl>` : ''}
${code ? `<p>Compare the request with the plugin on the host first. Then check this registration code on the host: <strong>${code.match(/.{4}/gu).join(' ')}</strong>.</p>` : ''}
${action ? `<button disabled data-action="${action}">${labels[action]}</button>` : ''}</main></html>`;
}
