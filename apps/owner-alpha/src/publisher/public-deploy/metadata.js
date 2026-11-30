// File metadata a public upload must not carry (leak-check.js). Read by
// structure where the format allows, with a bounded byte search as the
// fallback, and refused rather than stripped: stripping would change bytes the
// owner approved, so the owner removes it at the source.
//
// - JPEG: APP1 Exif or XMP, APP13 (Photoshop/IPTC), COM comments.
// - PNG: eXIf, and tEXt/iTXt/zTXt chunks other than "Software".
// - WebP: EXIF and XMP chunks.
// - PDF: an /Author entry in any form (literal or hex string, #-escaped
//   name), XMP, in plain objects and in Flate-compressed streams. A stream
//   that cannot be inspected (a Flate stream that does not inflate, another
//   filter, a filter chain, encryption) fails the check: unreadable is refused.
// Every parser makes forward progress on each step and is bounded.
// - Any other image type: an Exif header or an XMP packet anywhere.
import { inflateSync } from 'node:zlib';

const LATIN1 = new TextDecoder('latin1');
const MAX_INFLATE = 8 * 1024 * 1024;
const MAX_STREAMS = 256;
const MAX_CHUNKS = 4096;
const u32be = (bytes, i) => bytes[i] * 0x1000000 + bytes[i + 1] * 0x10000 + bytes[i + 2] * 0x100 + bytes[i + 3];
const u32le = (bytes, i) => bytes[i] + bytes[i + 1] * 0x100 + bytes[i + 2] * 0x10000 + bytes[i + 3] * 0x1000000;

function jpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 'not-a-jpeg';
  let i = 2;
  for (let steps = 0; i + 4 <= bytes.length; steps += 1) {
    if (steps > MAX_CHUNKS) return 'too-many-segments';
    if (bytes[i] !== 0xff) return 'malformed';
    const marker = bytes[i + 1];
    if (marker === 0xd9 || marker === 0xda) return null; // end, or image data begins
    if (marker >= 0xd0 && marker <= 0xd7) { i += 2; continue; }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2 || i + 2 + length > bytes.length) return 'malformed';
    const segment = LATIN1.decode(bytes.subarray(i + 4, i + 2 + length));
    if (marker === 0xe1 && (segment.startsWith('Exif\u0000') || segment.startsWith('http://ns.adobe.com/xap/1.0/'))) return 'exif-or-xmp';
    if (marker === 0xed || marker === 0xfe) return 'comment-or-iptc';
    i += 2 + length;
  }
  return null;
}

function png(bytes) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((value, index) => bytes[index] === value)) return 'not-a-png';
  let i = 8;
  for (let steps = 0; i + 8 <= bytes.length; steps += 1) {
    if (steps > MAX_CHUNKS) return 'too-many-chunks';
    const length = u32be(bytes, i);
    const type = LATIN1.decode(bytes.subarray(i + 4, i + 8));
    if (i + 12 + length > bytes.length) return 'malformed';
    if (type === 'eXIf') return 'exif';
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const data = bytes.subarray(i + 8, i + 8 + length);
      const keyword = LATIN1.decode(data.subarray(0, Math.max(0, data.indexOf(0))));
      if (keyword !== 'Software') return 'text-chunk';
    }
    if (type === 'IEND') return null;
    i += 12 + length;
  }
  return null;
}

function webp(bytes) {
  if (LATIN1.decode(bytes.subarray(0, 4)) !== 'RIFF' || LATIN1.decode(bytes.subarray(8, 12)) !== 'WEBP') return 'not-a-webp';
  let i = 12;
  for (let steps = 0; i + 8 <= bytes.length; steps += 1) {
    if (steps > MAX_CHUNKS) return 'too-many-chunks';
    const type = LATIN1.decode(bytes.subarray(i, i + 4));
    // Unsigned, so a malformed size can never move backwards.
    const length = u32le(bytes, i + 4);
    if (type === 'EXIF' || type === 'XMP ') return 'exif-or-xmp';
    if (i + 8 + length > bytes.length) return 'malformed';
    i += 8 + length + (length % 2);
  }
  return i === bytes.length ? null : 'malformed';
}

const KNOWN_FILTERS = new Set(['FlateDecode', 'Fl', 'DCTDecode', 'DCT', 'ASCIIHexDecode', 'AHx', 'ASCII85Decode', 'A85', 'LZWDecode',
  'LZW', 'RunLengthDecode', 'RL', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode', 'JPXDecode', 'Crypt']);
const decodeNames = (text) => text.replace(/\/([^\s/<>[\]()%{}]+)/gu,
  (match, name) => `/${name.replace(/#([0-9a-fA-F]{2})/gu, (m, hex) => String.fromCharCode(parseInt(hex, 16)))}`);

// The filters a stream dictionary names, or null when they cannot be
// resolved here: an indirect reference, an unknown name, or any other value.
function streamFilters(dictionary) {
  const at = dictionary.search(/\/Filter(?![A-Za-z0-9])/u);
  if (at < 0) return [];
  const value = dictionary.slice(at + '/Filter'.length).trimStart();
  let names;
  if (value.startsWith('/')) names = [/^\/([^\s/<>[\]()%{}]+)/u.exec(value)?.[1]];
  else if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return null;
    const inner = value.slice(1, close).trim();
    if (!/^(?:\/[^\s/<>[\]()%{}]+\s*)*$/u.test(inner)) return null;
    names = [...inner.matchAll(/\/([^\s/<>[\]()%{}]+)/gu)].map((found) => found[1]);
  } else return null;
  return names.every((name) => KNOWN_FILTERS.has(name)) ? names : null;
}

function pdfText(text) {
  // Names may hide letters as #xx escapes: decode them, then look for the key.
  const names = text.replace(/\/([^\s/<>[\]()%{}]+)/gu, (match, name) => `/${name.replace(/#([0-9a-fA-F]{2})/gu, (m, hex) => String.fromCharCode(parseInt(hex, 16)))}`);
  if (/\/Author(?![A-Za-z0-9])/u.test(names)) return 'pdf-author';
  if (names.includes('<x:xmpmeta') || names.includes('http://ns.adobe.com/xap/1.0/')) return 'pdf-xmp';
  return null;
}

function pdf(bytes) {
  const text = LATIN1.decode(bytes);
  if (!text.startsWith('%PDF-')) return 'not-a-pdf';
  const plain = pdfText(text);
  if (plain) return plain;
  if (/\/Encrypt(?![A-Za-z0-9])/u.test(text)) return 'encrypted';
  let count = 0;
  const streams = /stream\r?\n/gu;
  for (let match = streams.exec(text); match !== null; match = streams.exec(text)) {
    if (++count > MAX_STREAMS) return 'too-many-streams';
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) return 'unterminated-stream';
    streams.lastIndex = end + 'endstream'.length;
    // The dictionary just before this stream names its filters. It must be
    // found, and its /Filter must be a direct name or an array of names this
    // check knows; an indirect reference, an unknown name or anything else is
    // not resolved here and fails the check.
    const window = text.slice(Math.max(0, match.index - 65536), match.index);
    const opened = window.lastIndexOf('obj');
    if (opened < 0) return 'stream-dictionary-unresolved';
    const dictionary = decodeNames(window.slice(opened));
    const filters = streamFilters(dictionary);
    if (filters === null) return 'filter-unresolved';
    const body = bytes.subarray(start, end);
    if (filters.length === 0) {
      const found = pdfText(LATIN1.decode(body));
      if (found) return found;
      continue;
    }
    if (filters.length > 1) return 'filter-chain';
    if (filters[0] === 'FlateDecode' || filters[0] === 'Fl') {
      let inflated;
      try { inflated = inflateSync(body, { maxOutputLength: MAX_INFLATE }); } catch { return 'stream-not-inspectable'; }
      const found = pdfText(LATIN1.decode(inflated));
      if (found) return found;
      continue;
    }
    if (filters[0] === 'DCTDecode' || filters[0] === 'DCT') {
      // An embedded JPEG: its own segments are checked.
      const embedded = jpeg(body);
      if (embedded !== null) return embedded;
      continue;
    }
    return 'stream-not-inspectable';
  }
  return null;
}

function generic(bytes) {
  const text = LATIN1.decode(bytes);
  return text.includes('Exif\u0000\u0000') || text.includes('<x:xmpmeta') || text.includes('http://ns.adobe.com/xap/1.0/') ? 'exif-or-xmp' : null;
}

/** A reason string when the file carries metadata, else null. */
export function fileMetadata(extension, bytes) {
  switch (extension) {
    case 'jpg': case 'jpeg': return jpeg(bytes);
    case 'png': return png(bytes);
    case 'webp': return webp(bytes);
    case 'pdf': return pdf(bytes);
    case 'gif': case 'avif': case 'tif': case 'tiff': case 'ico': return generic(bytes);
    default: return null;
  }
}
