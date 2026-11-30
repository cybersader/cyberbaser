// What must never go public (design/public-deployment.mdx, section 4).
// The publisher runs this on the frozen snapshot it is about to upload.
// Every finding is a refusal with a reason code, never a warning.
//
// Policy, built in (a per-install policy may only extend it):
// - Paths: each segment is checked as given and percent-decoded. Refused:
//   empty, '.', '..', backslashes, control characters, encoded separators or
//   dots, names that are not NFC, dotfiles (except `.well-known/`), private
//   names (`.env`, keys, databases, backups, logs), `.md` sources, provenance
//   files and unknown file types.
// - Addresses are checked where a page *uses* one, not in prose: URL-bearing
//   HTML attributes, inline <script> and <style>, and CSS, JS, SVG and web
//   manifests. Refused hosts: loopback, RFC 1918, CGNAT (100.64/10),
//   link-local, unspecified, private IPv6 (::1, fc00::/7, fe80::/10, mapped
//   IPv4 of those), `localhost`, `.local`, `.internal`, `.home.arpa`,
//   `.ts.net` and configured tailnet suffixes, and this site's owner and
//   reader origins. A sentence saying "localhost" or "192.168.1.1" passes.
// - Owner markers anywhere in text: the owner origins, `cb_owner_` /
//   `cb_setup_`, `data-cb-node`, `CYBERBASER_`.
// - Canonical and og:url links must point at the public address.
// - Binary metadata is refused, not stripped (stripping would change bytes
//   the owner approved): EXIF and XMP in any image or PDF, and a PDF /Author.
import { fail } from '../../errors.js';
import { PUBLIC_ARTIFACT_LIMITS, freezeSnapshot } from '../../public-artifact.js';

export const LEAK_CODES = Object.freeze(['leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin',
  'leak-owner-marker', 'leak-provenance-file', 'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address',
  'leak-private-name', 'leak-unsafe-path', 'leak-file-metadata']);

export const PUBLIC_EXTENSIONS = Object.freeze(['html', 'htm', 'css', 'js', 'mjs', 'json', 'xml', 'txt', 'svg', 'png', 'jpg', 'jpeg',
  'gif', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'pdf', 'mp4', 'webm', 'mp3', 'ogg', 'wav', 'webmanifest', 'map', 'rss',
  'atom', 'csv', 'wasm']);
const TEXT = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'xml', 'txt', 'svg', 'webmanifest', 'map', 'rss', 'atom', 'csv']);
// Text whose URLs are code, not prose. JSON, XML feeds, text and maps carry
// page prose (search indexes, feeds), so only owner markers are checked there.
const CODE = new Set(['css', 'js', 'mjs', 'svg', 'webmanifest']);
const METADATA_CHECKED = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'pdf', 'tif', 'tiff']);
const DEFAULT_PRIVATE_SUFFIXES = Object.freeze(['.ts.net', '.local', '.internal', '.home.arpa', '.localhost']);
const OWNER_MARKERS = Object.freeze(['cb_owner_', 'cb_setup_', 'data-cb-node', 'CYBERBASER_']);
const PRIVATE_NAME = /^(?:\.env.*|\.git|\.ssh|\.htpasswd|id_rsa.*|id_ed25519.*|.*\.(?:pem|key|p12|pfx|sqlite3?|db|bak|swp|log|orig|tmp))$/iu;
const URL_ATTRIBUTE = /\s(href|src|srcset|action|formaction|poster|data|cite|background|manifest|ping|xlink:href|content|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/giu;
const EMBEDDED_URL = /(?:\b[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>`)\],;]+/giu;
const BLOCK = /<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu;
const UTF8 = new TextDecoder('utf-8', { fatal: false });
const LATIN1 = new TextDecoder('latin1');

function refuse(code, relativePath) {
  fail(code, 'the public build would expose something private, so it was not uploaded', { path: relativePath });
}

/** True for loopback, RFC 1918, CGNAT, link-local and unspecified IPv4 addresses. */
export function isPrivateIpv4(a, b) {
  return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

/** True for ::, ::1, fc00::/7, fe80::/10 and IPv4-mapped private addresses (as the URL parser writes them). */
export function isPrivateIpv6(host) {
  const value = host.replace(/^\[|\]$/gu, '').toLowerCase();
  if (value === '::' || value === '::1') return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(value);
  if (mapped) { const high = parseInt(mapped[1], 16); return isPrivateIpv4(high >> 8, high & 0xff); }
  const dotted = /^::ffff:(\d+)\.(\d+)\.\d+\.\d+$/u.exec(value);
  if (dotted) return isPrivateIpv4(Number(dotted[1]), Number(dotted[2]));
  const first = parseInt(value.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

function extension(name) {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function checkPath(relativePath) {
  const segments = relativePath.split('/');
  segments.forEach((raw, index) => {
    if (raw === '' || raw === '.' || raw === '..' || /[\\\u0000-\u001f\u007f]/u.test(raw) || raw.normalize('NFC') !== raw
      || /%(?:2f|5c|2e|00)/iu.test(raw)) refuse('leak-unsafe-path', relativePath);
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { refuse('leak-unsafe-path', relativePath); }
    for (const name of new Set([raw, decoded])) {
      if (name.startsWith('.') && !(index === 0 && name === '.well-known' && segments.length > 1)) refuse('leak-dotfile', relativePath);
      if (PRIVATE_NAME.test(name)) refuse('leak-private-name', relativePath);
    }
  });
  const name = segments.at(-1);
  if (/\.provenance\.json$/iu.test(name)) refuse('leak-provenance-file', relativePath);
  const ext = extension(name);
  if (ext === 'md' || ext === 'markdown') refuse('leak-markdown-source', relativePath);
  if (!PUBLIC_EXTENSIONS.includes(ext)) refuse('leak-file-type', relativePath);
  return ext;
}

function checkUrl(candidate, policy, relativePath) {
  let url;
  try { url = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate); } catch { return; }
  if (!['http:', 'https:', 'ws:', 'wss:', 'ftp:'].includes(url.protocol)) return;
  const host = url.hostname.toLowerCase();
  if ((policy.ownerOrigins ?? []).includes(url.origin)) refuse('leak-owner-origin', relativePath);
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(host);
  if (v4 && isPrivateIpv4(Number(v4[1]), Number(v4[2]))) refuse('leak-private-address', relativePath);
  if (host.startsWith('[') && isPrivateIpv6(host)) refuse('leak-private-address', relativePath);
  if (host === 'localhost') refuse('leak-localhost', relativePath);
  for (const suffix of [...DEFAULT_PRIVATE_SUFFIXES, ...(policy.tailnetSuffixes ?? [])]) {
    const lower = suffix.toLowerCase();
    if (host.endsWith(lower) || host === lower.slice(1)) refuse('leak-tailnet-name', relativePath);
  }
}

function urlsIn(text) {
  return [...text.matchAll(EMBEDDED_URL)].map((match) => match[0]);
}

function checkHtml(text, policy, relativePath) {
  for (const match of text.matchAll(URL_ATTRIBUTE)) {
    const value = (match[2] ?? match[3] ?? match[4] ?? '').replaceAll('&amp;', '&').trim();
    const name = match[1].toLowerCase();
    const candidates = name === 'srcset' || name === 'imagesrcset' ? value.split(',').map((part) => part.trim().split(/\s+/u)[0])
      : name === 'content' ? urlsIn(value) : [value, ...urlsIn(value)];
    for (const candidate of candidates) if (candidate) checkUrl(candidate, policy, relativePath);
  }
  for (const block of text.matchAll(BLOCK)) for (const candidate of urlsIn(block[2])) checkUrl(candidate, policy, relativePath);
  const canonical = /<link\b[^>]*\brel=["']?canonical["']?[^>]*>/giu;
  const og = /<meta\b[^>]*\bproperty=["']?og:url["']?[^>]*>/giu;
  for (const tag of [...text.matchAll(canonical), ...text.matchAll(og)]) {
    const href = /\b(?:href|content)=["']([^"']*)["']/iu.exec(tag[0])?.[1];
    if (href !== undefined && /^[a-z][a-z0-9+.-]*:/iu.test(href) && !href.startsWith(policy.publicBaseUrl)) {
      refuse('leak-canonical-address', relativePath);
    }
  }
}

function checkMetadata(ext, bytes, relativePath) {
  const text = LATIN1.decode(bytes);
  if (text.includes('Exif\u0000\u0000') || text.includes('<x:xmpmeta') || text.includes('http://ns.adobe.com/xap/1.0/')) {
    refuse('leak-file-metadata', relativePath);
  }
  if (ext === 'png' && /eXIf|zTXt|iTXt/u.test(text)) refuse('leak-file-metadata', relativePath);
  if (ext === 'webp' && /EXIF|XMP /u.test(text.slice(12, 4096))) refuse('leak-file-metadata', relativePath);
  if (ext === 'pdf' && /\/Author\s*\(/u.test(text)) refuse('leak-file-metadata', relativePath);
}

/**
 * policy: { publicBaseUrl, ownerOrigins: string[], tailnetSuffixes?: string[], extraMarkers?: string[] }.
 * Throws an OwnerAlphaError with one LEAK_CODES code for the first finding.
 */
export function checkPublicFile(relativePath, bytes, policy) {
  const ext = checkPath(relativePath);
  if (METADATA_CHECKED.has(ext)) checkMetadata(ext, bytes, relativePath);
  if (!TEXT.has(ext)) return;
  const text = UTF8.decode(bytes);
  for (const origin of policy.ownerOrigins ?? []) {
    if (typeof origin === 'string' && origin.length > 0 && text.includes(origin)) refuse('leak-owner-origin', relativePath);
  }
  for (const marker of [...OWNER_MARKERS, ...(policy.extraMarkers ?? [])]) if (text.includes(marker)) refuse('leak-owner-marker', relativePath);
  if (ext === 'html' || ext === 'htm') checkHtml(text, policy, relativePath);
  else if (CODE.has(ext)) {
    if (ext === 'svg') checkHtml(text, policy, relativePath);
    for (const candidate of urlsIn(text)) checkUrl(candidate, policy, relativePath);
  }
}

/** Freeze and check one snapshot. Returns the frozen snapshot (see public-artifact.js). */
export function checkPublicSnapshot(snapshot, policy, { limits = PUBLIC_ARTIFACT_LIMITS } = {}) {
  if (typeof policy?.publicBaseUrl !== 'string' || !policy.publicBaseUrl.startsWith('https://')) {
    fail('invalid-leak-policy', 'the leak check needs the public address');
  }
  const frozen = freezeSnapshot(snapshot, limits);
  for (const file of frozen.files) checkPublicFile(file.path, frozen.read(file.path), policy);
  return frozen;
}
