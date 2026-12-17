import { createInterface } from 'node:readline/promises';
import { realpath } from 'node:fs/promises';
import { fromB64url } from '../../packages/signed-intent/src/index.js';
import { approveRegistration } from '../../apps/owner-alpha/src/publisher/enrollment-host.js';
import { loadHostAnchor, requireEnrollment as check } from '../../apps/owner-alpha/src/publisher/enrollment-policy.js';
import { readPrivate } from '../../apps/owner-alpha/src/publisher/owner-keys.js';

// The private file is a raw base64url Ed25519 PKCS#8 key. Neither its
// contents nor a signature is ever printed, sent to the web app or put in argv.
export async function approveOnHost(source, keyFile, address, code) {
  check(process.getuid() === 0 && process.stdin.isTTY && process.stdout.isTTY);
  const { policy } = await loadHostAnchor(source);
  await approveRegistration({ policy, address, code: code.replaceAll(' ', ''),
    async loadHostKey() {
      check(await realpath(keyFile) === keyFile);
      const bytes = await readPrivate(keyFile, 0, (text) => fromB64url(text.trim(), 48));
      check(bytes);
      try { return await crypto.subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']); }
      finally { bytes.fill(0); }
    },
    async confirm({ server, origin, site, fingerprint, binding, registration }) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await terminal.question(`Compare directly with the plugin, not the authentication page:\n${server}, ${origin}, ${site}\nGenesis: ${fingerprint}\nDevice comparison: ${binding}\nOnly this registration code should match the intended browser: ${registration}\nType APPROVE only if all match: `) === 'APPROVE';
      } finally { terminal.close(); }
    } });
  process.stdout.write('Approved this registration only. Complete verification in the browser.\n');
}
