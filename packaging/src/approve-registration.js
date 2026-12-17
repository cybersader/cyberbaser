import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { realpath } from 'node:fs/promises';
import { canonicalJson, fromB64url, parseUniqueJson } from '../../packages/signed-intent/src/index.js';
import { approveRegistration } from '../../apps/owner-alpha/src/publisher/enrollment-host.js';
import { loadHostAnchor, requireEnrollment as check } from '../../apps/owner-alpha/src/publisher/enrollment-policy.js';
import { publisherCall } from '../../apps/owner-alpha/src/publisher/socket-client.js';
import { readPrivate } from '../../apps/owner-alpha/src/publisher/owner-keys.js';

// Only the public request and signed grant cross docker exec. The host key
// stays outside all containers and is loaded only after the human comparison.
function containerCall(id) {
  check(/^[0-9a-f]{64}$/u.test(id));
  return (op, request) => {
    check(op === 'grant' || op === 'approve');
    const result = spawnSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', 'exec', '-i', '--user', '65533:65530', id,
      '/opt/cyberbaser/bin/cyberbaser', 'publisher', 'registration-exchange', op], {
      input: canonicalJson(request), timeout: 15000, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin' },
    });
    check(result.status === 0);
    return parseUniqueJson(result.stdout);
  };
}

export async function registrationExchange(op) {
  check(process.getuid() === 65533 && (op === 'grant' || op === 'approve'));
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= 8192);
    chunks.push(chunk);
  }
  const call = publisherCall('/var/lib/cyberbaser-publisher-checkpoint/host-approval.sock');
  const result = await call(op, parseUniqueJson(Buffer.concat(chunks)));
  process.stdout.write(canonicalJson(result));
}

// The private file is a raw base64url Ed25519 PKCS#8 key. Neither its
// contents nor a signature is ever printed, sent to the web app or put in argv.
export async function approveOnHost(source, keyFile, address, code) {
  check(process.getuid() === 0 && process.stdin.isTTY && process.stdout.isTTY);
  const { policy } = await loadHostAnchor(source);
  const call = address.startsWith('docker:') ? containerCall(address.slice(7)) : publisherCall(address);
  await approveRegistration({ policy, call, code: code.replaceAll(' ', ''),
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
