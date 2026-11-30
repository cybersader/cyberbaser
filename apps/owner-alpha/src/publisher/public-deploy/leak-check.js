// What must never go public (design/public-deployment.mdx, section 4).
// The publisher runs this on the exact bytes it is about to upload. Every
// finding is a refusal with a reason code, never a warning.
//
// Built-in defaults, which a per-install policy may only extend:
// - addresses: loopback, RFC 1918, CGNAT (100.64/10), link-local, unspecified,
//   `localhost`, `.ts.net` and any configured tailnet suffix, the owner and
//   reader origins of this site;
// - owner markers: `cb_owner_` / `cb_setup_` cookie names, `data-cb-node`,
//   `CYBERBASER_` strings, `*.provenance.json` files;
// - paths: dotfiles (except `.well-known/`), `.md` sources, unknown
//   extensions; and the size limits in public-artifact.js;
// - canonical links that point anywhere but the public address.
import { fail } from '../../errors.js';
import { PUBLIC_ARTIFACT_LIMITS, listPublicArtifact } from '../../public-artifact.js';

export const LEAK_CODES = Object.freeze(['leak-private-address', 'leak-localhost', 'leak-tailnet-name', 'leak-owner-origin',
  'leak-owner-marker', 'leak-provenance-file', 'leak-markdown-source', 'leak-dotfile', 'leak-file-type', 'leak-canonical-address']);

// Known static web file types. Anything else is refused rather than guessed at.
export const PUBLIC_EXTENSIONS = Object.freeze(['html', 'htm', 'css', 'js', 'mjs', 'json', 'xml', 'txt', 'svg', 'png', 'jpg', 'jpeg',
  'gif', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'pdf', 'mp4', 'webm', 'mp3', 'ogg', 'wav', 'webmanifest', 'map', 'rss',
  'atom', 'csv', 'wasm']);
const TEXT_EXTENSIONS = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'xml', 'txt', 'svg', 'webmanifest', 'map', 'rss', 'atom', 'csv']);
const DEFAULT_TAILNET_SUFFIXES = Object.freeze(['.ts.net']);
const OWNER_MARKERS = Object.freeze(['cb_owner_', 'cb_setup_', 'data-cb-node', 'CYBERBASER_']);
const IPV4 = /(?<![0-9.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![0-9]|\.[0-9])/gu;
const UTF8 = new TextDecoder('utf-8', { fatal: false });

/** True for loopback, RFC 1918, CGNAT, link-local and unspecified IPv4 addresses. */
export function isPrivateIpv4(a, b) {
  return a === 0 || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

function refuse(code, relativePath) {
  fail(code, 'the public build would expose something private, so it was not uploaded', { path: relativePath });
}

function extension(relativePath) {
  const name = relativePath.split('/').at(-1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/**
 * policy: { publicBaseUrl, ownerOrigins: string[], tailnetSuffixes?: string[], extraMarkers?: string[] }.
 * Throws an OwnerAlphaError with one LEAK_CODES code for the first finding.
 */
export function checkPublicFile(relativePath, bytes, policy) {
  const segments = relativePath.split('/');
  if (segments.some((segment) => segment.startsWith('.')) && !(segments[0] === '.well-known' && segments.slice(1).every((s) => !s.startsWith('.')))) {
    refuse('leak-dotfile', relativePath);
  }
  if (/\.provenance\.json$/iu.test(relativePath)) refuse('leak-provenance-file', relativePath);
  const ext = extension(relativePath);
  if (ext === 'md' || ext === 'markdown') refuse('leak-markdown-source', relativePath);
  if (!PUBLIC_EXTENSIONS.includes(ext)) refuse('leak-file-type', relativePath);
  if (!TEXT_EXTENSIONS.has(ext)) return;
  const text = UTF8.decode(bytes);
  for (const match of text.matchAll(IPV4)) {
    const octets = match.slice(1, 5).map(Number);
    if (octets.every((value) => value <= 255) && isPrivateIpv4(octets[0], octets[1])) refuse('leak-private-address', relativePath);
  }
  if (/\blocalhost\b/iu.test(text) || /\[::1\]/u.test(text)) refuse('leak-localhost', relativePath);
  const lower = text.toLowerCase();
  for (const suffix of [...DEFAULT_TAILNET_SUFFIXES, ...(policy.tailnetSuffixes ?? [])]) {
    const needle = suffix.toLowerCase();
    let index = lower.indexOf(needle);
    while (index !== -1) {
      // A host name ends here: the next character cannot continue a name.
      if (!/[a-z0-9-]/u.test(lower[index + needle.length] ?? '')) refuse('leak-tailnet-name', relativePath);
      index = lower.indexOf(needle, index + 1);
    }
  }
  for (const origin of policy.ownerOrigins ?? []) {
    if (typeof origin === 'string' && origin.length > 0 && text.includes(origin)) refuse('leak-owner-origin', relativePath);
  }
  for (const marker of [...OWNER_MARKERS, ...(policy.extraMarkers ?? [])]) {
    if (text.includes(marker)) refuse('leak-owner-marker', relativePath);
  }
  if (ext === 'html' || ext === 'htm') {
    const canonical = /<link\b[^>]*\brel=["']?canonical["']?[^>]*>/giu;
    const og = /<meta\b[^>]*\bproperty=["']?og:url["']?[^>]*>/giu;
    for (const tag of [...text.matchAll(canonical), ...text.matchAll(og)]) {
      const href = /\b(?:href|content)=["']([^"']*)["']/iu.exec(tag[0])?.[1];
      if (href !== undefined && /^[a-z][a-z0-9+.-]*:/iu.test(href) && !href.startsWith(policy.publicBaseUrl)) {
        refuse('leak-canonical-address', relativePath);
      }
    }
  }
}

/**
 * Re-hash and check the whole public build. Returns { files, artifactDigest }
 * computed from the bytes just read, never from the node's manifest.
 */
export async function checkPublicArtifact(siteDir, policy, { limits = PUBLIC_ARTIFACT_LIMITS } = {}) {
  if (typeof policy?.publicBaseUrl !== 'string' || !policy.publicBaseUrl.startsWith('https://')) {
    fail('invalid-leak-policy', 'the leak check needs the public address');
  }
  return listPublicArtifact(siteDir, { limits, onFile: (relativePath, bytes) => checkPublicFile(relativePath, bytes, policy) });
}
