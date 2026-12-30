import { PAIRING_WORDS, utf8 } from './wire.js';
import { sha256 } from '../../../../packages/signed-intent/src/webcrypto.js';

const escapeHtml = (text) => text.replace(/[&<>"']/gu, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export async function recoveryKitDocument({ recoveryKit, siteName, date = new Date() }) {
  if (!/^[A-Za-z0-9_-]{64}$/u.test(recoveryKit)) throw new TypeError('invalid recovery kit');
  const stamp = date.toISOString().slice(0, 10);
  const digest = await sha256(utf8(`cyberbaser.recovery-kit-words.v1\n${recoveryKit}`));
  const words = Array.from(digest.subarray(0, 4), (byte) => PAIRING_WORDS[byte]);
  const name = siteName.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' ').slice(0, 80).trim() || 'Cyberbaser';
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Cyberbaser recovery kit</title><style>body{font:16px system-ui;max-width:38rem;margin:3rem auto;padding:0 1rem;color:#141414;background:#fff}code{overflow-wrap:anywhere}section{border-top:1px solid #aaa;margin:2rem 0;padding:1rem 0}</style><h1>Cyberbaser recovery kit</h1><p>${escapeHtml(siteName)}, ${stamp}</p><p>Keep this kit offline, separate from your vault. Anyone who has it can request recovery of your key ring. Keep it somewhere only you can reach.</p><section><h2>Recovery key</h2><code>${recoveryKit}</code></section><section><h2>Print check</h2><p>${words.join(', ')}</p></section></html>`;
  return { filename: `Cyberbaser recovery kit – ${name} – ${stamp}.html`, html, words };
}

export function checkKitWords(words, input) {
  const entered = typeof input === 'string' ? input.trim().toLowerCase().split(/[\s,]+/u) : [];
  return words.length === 4 && entered.length === 4 && words.every((word, i) => entered[i] === word);
}

// `choose` is the only path input. Resolve aliases before testing the vault and
// sync boundaries, use create-new, then independently read back the exact bytes.
export async function saveRecoveryKit(kit, { choose, checkPath, writeNew, read }) {
  const selected = await choose(kit.filename);
  if (selected === null) return false;
  const destination = await checkPath(selected);
  const bytes = utf8(kit.html);
  await writeNew(destination, bytes);
  const copy = await read(destination, bytes.length + 1);
  if (copy.length !== bytes.length || !bytes.every((byte, i) => copy[i] === byte)) throw new Error('kit-readback');
  return true;
}
