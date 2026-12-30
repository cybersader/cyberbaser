import { PAIRING_WORDS, utf8 } from './wire.js';
import { sha256 } from '../../../../packages/signed-intent/src/webcrypto.js';

const escapeHtml = (text) => text.replace(/[&<>"']/gu, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export async function recoveryKitDocument({ recoveryKit, siteName, date = new Date() }) {
  if (!/^[A-Za-z0-9_-]{64}$/u.test(recoveryKit)) throw new TypeError('invalid recovery kit');
  const stamp = date.toISOString().slice(0, 10);
  const digest = await sha256(utf8(`cyberbaser.recovery-kit-words.v1\n${recoveryKit}`));
  const words = Array.from(digest.subarray(0, 4), (byte) => PAIRING_WORDS[byte]);
  const name = siteName.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' ').slice(0, 80).trim() || 'Cyberbaser';
  const keyLines = recoveryKit.match(/.{16}/gu).join('\n');
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Cyberbaser recovery kit</title>
<style>body{font:16px system-ui;max-width:38rem;margin:3rem auto;padding:0 1rem;color:#141414;background:#fff;overflow-wrap:anywhere}code{font:1.2em/1.5 monospace;white-space:pre-wrap}section{border-top:1px solid #aaa;margin:1rem 0;padding:1rem 0;break-inside:avoid}li{line-height:1.6}</style>
<h1>Cyberbaser recovery kit</h1><p>${escapeHtml(siteName)}, ${stamp}</p>
<p>Keep this kit offline, separate from your vault. Anyone who has it can request recovery of your key ring. Keep it somewhere only you can reach.</p>
<section><h2>Recovery key</h2><code>${keyLines}</code></section>
<section><h2>Check words (you will enter these once)</h2><ol>${words.map(word => `<li>${word}</li>`).join('')}</ol></section></html>`;
  return { filename: `Cyberbaser recovery kit – ${name} – ${stamp}.html`, html, words, recoveryKit, name, stamp };
}

export function recoveryKitClipboardText({ name, stamp, recoveryKit, words }) {
  // Keep the password manager copy usable without stripping line breaks.
  return `Cyberbaser recovery kit: ${name}, ${stamp}\n\nRecovery key\n${recoveryKit}\n\nCheck words (you will enter these once)\n${words.join(' ')}`;
}

export function downloadRecoveryKit(kit) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([kit.html], { type: 'text/html;charset=utf-8' }));
  try {
    link.href = url;
    link.download = kit.filename;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Let the browser start the download before releasing the local blob.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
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
