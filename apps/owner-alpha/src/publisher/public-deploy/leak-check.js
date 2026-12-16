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
// - Addresses are checked where a page *uses* one, not in prose. HTML and
//   SVG are tokenized (markup.js): every URL-bearing attribute, decoded as a
//   browser decodes it (character references included), inline style
//   attributes and <style> sheets (url(), @import, CSS escapes decoded), and
//   <script> code. CSS, JS and web manifests are checked as code. Refused hosts: loopback, RFC 1918, CGNAT (100.64/10),
//   link-local, unspecified, private IPv6 (::1, fc00::/7, fe80::/10, mapped
//   IPv4 of those), `localhost`, `.local`, `.internal`, `.home.arpa`,
//   `.ts.net` and configured tailnet suffixes, and this site's owner and
//   reader origins. A sentence saying "localhost" or "192.168.1.1" passes.
// - Owner markers anywhere in text: the owner origins, `cb_owner_` /
//   `cb_setup_`, `data-cb-node`, `CYBERBASER_`.
// - Canonical and og:url links must point at the public address.
// - File metadata is refused, not stripped (stripping would change bytes the
//   owner approved), read by file structure (metadata.js): EXIF, XMP, IPTC,
//   comments and text chunks in images, and any PDF /Author or XMP, also in
//   compressed streams.
// - An attribute with a named character reference this check cannot decode
//   is refused rather than guessed (leak-unsafe-markup).
import { fail } from '../../errors.js';
import { PUBLIC_ARTIFACT_LIMITS, freezeSnapshot } from '../../public-artifact.js';
import { cssUrls, tokenizeHtml, urlsIn } from './markup.js';
import { fileMetadata } from './metadata.js';

export const LEAK_CODES = Object.freeze(['leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin',
  'leak-owner-marker', 'leak-provenance-file', 'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address',
  'leak-private-name', 'leak-unsafe-path', 'leak-file-metadata', 'leak-unsafe-markup']);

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
const URL_ATTRIBUTES = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'data', 'cite', 'background', 'manifest', 'ping',
  'xlink:href', 'imagesrcset', 'codebase', 'longdesc', 'usemap', 'icon', 'archive', 'profile', 'lowsrc', 'dynsrc']);
const UTF8 = new TextDecoder('utf-8', { fatal: false });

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
  try { url = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate); }
  catch {
    // A bracketed host the URL parser rejects (for example with a zone ID):
    // judge the address text itself rather than let it pass unread.
    const bracketed = /\/\/(?:[^/?#@[\]]*@)?\[([^\]]{1,64})\]/u.exec(candidate)?.[1];
    if (bracketed !== undefined && isPrivateIpv6(`[${bracketed.replace(/%.*$/u, '')}]`)) refuse('leak-private-address', relativePath);
    return;
  }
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


function checkMarkup(text, policy, relativePath) {
  const { attributes, elements, rawText } = tokenizeHtml(text);
  const markers = [...OWNER_MARKERS, ...(policy.extraMarkers ?? [])];
  for (const attribute of attributes) {
    const { name, value } = attribute;
    // Decoded values can carry markers or origins that the raw text hid.
    for (const marker of markers) if (value.includes(marker)) refuse('leak-owner-marker', relativePath);
    for (const origin of policy.ownerOrigins ?? []) if (origin && value.includes(origin)) refuse('leak-owner-origin', relativePath);
    const handler = /^on/u.test(name);
    const urlBearing = URL_ATTRIBUTES.has(name) || name === 'content' || name === 'style' || handler;
    if (urlBearing && attribute.unknownReferences.length > 0) refuse('leak-unsafe-markup', relativePath);
    if (name === 'style') for (const url of cssUrls(value)) checkUrl(url, policy, relativePath);
    else if (name === 'srcset' || name === 'imagesrcset') {
      for (const part of value.split(',')) checkUrl(part.trim().split(/\s+/u)[0] ?? '', policy, relativePath);
    } else if (name === 'content' || handler) {
      for (const candidate of urlsIn(value)) checkUrl(candidate, policy, relativePath);
    } else if (URL_ATTRIBUTES.has(name)) {
      checkUrl(value.trim(), policy, relativePath);
      for (const candidate of urlsIn(value)) checkUrl(candidate, policy, relativePath);
    }
  }
  for (const block of rawText) {
    if (block.tag === 'style') for (const url of cssUrls(block.text)) checkUrl(url, policy, relativePath);
    else for (const candidate of urlsIn(block.text)) checkUrl(candidate, policy, relativePath);
  }
  // canonical and og:url must point at the public address.
  for (const { attributes: element } of elements) {
    const rel = element.get('rel')?.toLowerCase().split(/\s+/u) ?? [];
    const target = rel.includes('canonical') ? element.get('href') : element.get('property')?.toLowerCase() === 'og:url' ? element.get('content') : undefined;
    if (target !== undefined && /^[a-z][a-z0-9+.-]*:/iu.test(target.trim()) && !target.trim().startsWith(policy.publicBaseUrl)) {
      refuse('leak-canonical-address', relativePath);
    }
  }
}

function checkMetadata(ext, bytes, relativePath) {
  if (fileMetadata(ext, bytes) !== null) refuse('leak-file-metadata', relativePath);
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
  if (ext === 'html' || ext === 'htm' || ext === 'svg') checkMarkup(text, policy, relativePath);
  else if (ext === 'css') for (const url of cssUrls(text)) checkUrl(url, policy, relativePath);
  else if (CODE.has(ext)) for (const candidate of urlsIn(text)) checkUrl(candidate, policy, relativePath);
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
