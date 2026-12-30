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
// - Public edit links (design/public-site-editing.mdx), only when the policy
//   names a public editor: on top of every check above, the editor may appear
//   only as an exact "Edit this page" anchor for a page in this build.
import { fail } from '../../errors.js';
import { canonicalPublicPagePath, parsePublicEditQuery } from '../../../../../packages/signed-intent/src/public-site-editing.js';
import { PUBLIC_ARTIFACT_LIMITS, freezeSnapshot } from '../../public-artifact.js';
import { cssUrls, tokenizeHtml, urlsIn } from './markup.js';
import { fileMetadata } from './metadata.js';

export const LEAK_CODES = Object.freeze(['leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin',
  'leak-owner-marker', 'leak-provenance-file', 'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address',
  'leak-private-name', 'leak-unsafe-path', 'leak-file-metadata', 'leak-unsafe-markup',
  'leak-invalid-public-edit-link']);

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

function refuse(code, relativePath, message = 'the public build would expose something private, so it was not uploaded', extra = {}) {
  fail(code, message, { path: relativePath, ...extra });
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

const UNREADABLE_METADATA_REASONS = new Set([
  'malformed', 'trailing-data', 'not-a-jpeg', 'not-a-png', 'not-a-webp', 'not-a-gif', 'not-a-pdf',
  'too-many-segments', 'too-many-chunks', 'structure-unresolved', 'stream-not-inspectable',
  'filter-chain', 'encrypted', 'too-many-streams', 'too-much-inflated',
]);

function metadataMessage(relativePath, reason) {
  if (reason === 'comment') {
    return `The file "${relativePath}" contains a comment that may identify a person or place, so the site was not uploaded. Remove the comment or re-export the file without comments, then publish again.`;
  }
  if (UNREADABLE_METADATA_REASONS.has(reason)) {
    return `The file "${relativePath}" could not be read cleanly to check for hidden metadata, so the site was not uploaded. Re-export or replace that file, then publish again.`;
  }
  return `The file "${relativePath}" still contains hidden metadata, so the site was not uploaded. Remove its metadata or re-export it without metadata, then publish again.`;
}

function checkMetadata(ext, bytes, relativePath) {
  const reason = fileMetadata(ext, bytes);
  if (reason !== null) refuse('leak-file-metadata', relativePath, metadataMessage(relativePath, reason), { reason });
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

/**
 * Exact public HTTPS origin check for the public editor (no port, path, IP
 * literal, single-label host, or private-network suffix). Shared with
 * renderer-slot.js and kept in agreement with editLink.ts by tests.
 */
export function isValidPublicEditorOrigin(editorOrigin, { tailnetSuffixes = [] } = {}) {
  if (typeof editorOrigin !== 'string') return false;
  let url;
  try { url = new URL(editorOrigin); } catch { return false; }
  const host = url.hostname;
  const labels = host.split('.');
  return url.protocol === 'https:' && url.origin === editorOrigin && url.port === '' && host.length <= 253
    && labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
    && /[a-z]/u.test(labels.at(-1))
    && ![...DEFAULT_PRIVATE_SUFFIXES, ...tailnetSuffixes]
      .some((suffix) => `.${host}`.endsWith(`.${suffix.toLowerCase().replace(/^\./u, '')}`));
}

/**
 * Canonical rooted base path check for the public editor link. Matches the
 * basePath rule in editLink.ts (optional single trailing slash; empty string
 * means no prefix; canonical percent-encoding and 512-byte limit).
 */
export function isValidPublicEditBasePath(basePath) {
  if (typeof basePath !== 'string' || !basePath.startsWith('/')) return false;
  const base = basePath.replace(/\/$/u, '');
  if (base === '') return true;
  if (base === '/') return false;
  try { return canonicalPublicPagePath(base) === base; } catch { return false; }
}

// The policy's own editor address, held to the rule the renderer applies
// (renderers/quartz-cyberbase/components/editLink.ts). A private name here is
// a refusal: naming an editor never makes an address publishable.
function publicEditPolicy(policy) {
  const bad = () => fail('leak-invalid-public-edit-link', 'the public editor address or site name is not valid, so nothing was uploaded');
  const { editorOrigin, site } = policy.publicEdit ?? {};
  if (!isValidPublicEditorOrigin(editorOrigin, { tailnetSuffixes: policy.tailnetSuffixes })
    || (policy.ownerOrigins ?? []).includes(editorOrigin)) bad();
  const host = new URL(editorOrigin).hostname;
  if (host === new URL(policy.publicBaseUrl).hostname) bad();
  // The editor's own parser decides which site names exist.
  try { parsePublicEditQuery(new URLSearchParams({ site, pagePath: '/' }).toString()); } catch { bad(); }
  return { editorOrigin, site, host };
}

/** Map each HTML file in the build to its canonical public pathname, as `pagePath` spells it. */
function htmlRoutes(files, publicBaseUrl) {
  const base = new URL(publicBaseUrl).pathname.replace(/\/$/u, '');
  const routes = new Map();
  for (const { path: name } of files) {
    if (!/\.html?$/iu.test(name)) continue;
    const route = name.replace(/\.html?$/iu, '').replace(/(^|\/)index$/u, '');
    routes.set(name, base + (route === '' ? '' : `/${route.split('/').map(encodeURIComponent).join('/')}`) || '/');
  }
  return routes;
}

function checkEditLinks(relativePath, bytes, edit, routes, publicBaseUrl) {
  const ext = extension(relativePath);
  const markup = ext === 'html' || ext === 'htm' || ext === 'svg';
  if (!markup && !CODE.has(ext)) return;
  const bad = () => refuse('leak-invalid-public-edit-link', relativePath);
  const named = (text) => text.toLowerCase().includes(edit.host);
  const targets = (value) => {
    try { return new URL(value, publicBaseUrl).hostname.replace(/\.$/u, '') === edit.host; } catch { return named(value); }
  };
  const text = UTF8.decode(bytes);
  if (!markup) {
    if (named(text) || cssUrls(text).some(targets)) bad();
    return;
  }
  // The tokenizer lists attributes without saying which element each belongs
  // to. Numbering every anchor's tag name (after a NUL, which no page may
  // contain here) groups them and leaves the rest of the parse as it was.
  // <noscript> is renamed too, so that links inside it are read as markup.
  if (text.includes('\0')) bad();
  let count = 0;
  const { attributes, rawText } = tokenizeHtml(text.replace(/<(?:a|noscript)(?=[\s/>])/giu, (tag) => `${tag}\0${count++}`));
  const anchors = new Map();
  for (const { tag, name, value } of attributes) {
    if (tag.startsWith('a\0')) {
      if (!anchors.has(tag)) anchors.set(tag, new Map());
      // A browser keeps the first of two attributes with the same name.
      if (!anchors.get(tag).has(name)) anchors.get(tag).set(name, value);
      if (name === 'href') continue;
    }
    const direct = name === 'srcset' || name === 'imagesrcset' ? value.split(',').map((part) => part.trim().split(/\s+/u)[0])
      : name === 'ping' ? value.trim().split(/\s+/u) : URL_ATTRIBUTES.has(name) ? [value] : [];
    if ([...direct, ...urlsIn(value), ...(name === 'style' ? cssUrls(value) : [])].some(targets)) bad();
  }
  for (const block of rawText) if (named(block.text) || cssUrls(block.text).some(targets)) bad();
  const prefix = `${edit.editorOrigin}/edit?`;
  const ownRoute = routes.get(relativePath);
  for (const anchor of anchors.values()) {
    const href = anchor.get('href');
    if (href === undefined || !targets(href)) continue;
    if (ext === 'svg' || !href.startsWith(prefix)) bad();
    let query;
    try { query = parsePublicEditQuery(href.slice(prefix.length)); } catch { bad(); }
    const rel = (anchor.get('rel') ?? '').toLowerCase().split(/\s+/u);
    if (query.site !== edit.site || ownRoute === undefined || query.pagePath !== ownRoute || !rel.includes('noopener') || !rel.includes('noreferrer')
      || anchor.get('referrerpolicy') !== 'no-referrer') bad();
  }
}

/**
 * Freeze and check one snapshot. Returns the frozen snapshot (see public-artifact.js).
 * policy.publicEdit ({ editorOrigin, site }) adds the edit link check; it exempts nothing.
 */
export function checkPublicSnapshot(snapshot, policy, { limits = PUBLIC_ARTIFACT_LIMITS } = {}) {
  if (typeof policy?.publicBaseUrl !== 'string' || !policy.publicBaseUrl.startsWith('https://')) {
    fail('invalid-leak-policy', 'the leak check needs the public address');
  }
  const edit = policy.publicEdit === undefined ? null : publicEditPolicy(policy);
  const frozen = freezeSnapshot(snapshot, limits);
  const routes = edit === null ? null : htmlRoutes(frozen.files, policy.publicBaseUrl);
  for (const file of frozen.files) {
    const bytes = frozen.read(file.path);
    checkPublicFile(file.path, bytes, policy);
    if (edit !== null) checkEditLinks(file.path, bytes, edit, routes, policy.publicBaseUrl);
  }
  return frozen;
}
