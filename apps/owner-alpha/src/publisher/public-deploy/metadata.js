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

function pdfText(text) {
  // Names may hide letters as #xx escapes: decode them, then look for the key.
  const names = text.replace(/\/([^\s/<>[\]()%{}]+)/gu, (match, name) => `/${name.replace(/#([0-9a-fA-F]{2})/gu, (m, hex) => String.fromCharCode(parseInt(hex, 16)))}`);
  if (/\/Author(?![A-Za-z0-9])/u.test(names)) return 'pdf-author';
  if (names.includes('<x:xmpmeta') || names.includes('http://ns.adobe.com/xap/1.0/')) return 'pdf-xmp';
  return null;
}

// One linear pass over the file's PDF tokens, to real object boundaries:
// strings (with nesting and escapes), hex strings, comments, names,
// dictionaries and arrays. At each `stream` keyword the dictionary that just
// closed at the top level of that object is the stream's dictionary; its
// /Filter value is read as tokens. Anything that cannot be resolved this way
// (no dictionary before the stream, an unterminated string or dictionary, an
// indirect or unknown filter) fails the check.
function pdfStreams(text) {
  const endOfLine = /[\r\n]/gu;
  const streams = [];
  let i = 0;
  let depth = 0;
  let dictStart = -1;
  let lastDict = null;
  let lastToken = null;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '%') { endOfLine.lastIndex = i; const eol = endOfLine.exec(text); i = eol === null ? n : eol.index; continue; }
    if (c === '(') {
      let level = 1;
      i += 1;
      while (i < n && level > 0) {
        if (text[i] === '\\') i += 2;
        else { if (text[i] === '(') level += 1; else if (text[i] === ')') level -= 1; i += 1; }
      }
      if (level > 0) return null;
      lastToken = 'string';
      continue;
    }
    if (c === '<' && text[i + 1] === '<') {
      if (depth === 0) dictStart = i;
      depth += 1;
      i += 2;
      lastToken = '<<';
      continue;
    }
    if (c === '>' && text[i + 1] === '>') {
      depth -= 1;
      if (depth < 0) return null;
      i += 2;
      if (depth === 0) { lastDict = text.slice(dictStart, i); lastToken = '>>'; } else lastToken = 'inner>>';
      continue;
    }
    if (c === '<') {
      const end = text.indexOf('>', i + 1);
      if (end < 0) return null;
      i = end + 1;
      lastToken = 'hex';
      continue;
    }
    if (/\s/u.test(c)) { i += 1; continue; }
    // A regular token: a name, number or keyword.
    let j = i + 1;
    while (j < n && !/[\s()<>[\]{}/%]/u.test(text[j])) j += 1;
    const token = text.slice(i, j);
    i = j;
    if (token === 'stream' && depth === 0) {
      if (lastToken !== '>>' || lastDict === null) return null;
      const start = i + (text[i] === '\r' && text[i + 1] === '\n' ? 2 : text[i] === '\n' || text[i] === '\r' ? 1 : 0);
      const end = text.indexOf('endstream', start);
      if (end < 0) return null;
      streams.push({ dictionary: lastDict, start, end });
      i = end + 'endstream'.length;
      lastDict = null;
      lastToken = 'endstream';
      continue;
    }
    if (token === 'endobj' || token === 'obj') lastDict = null;
    lastToken = token;
  }
  return depth === 0 ? streams : null;
}

// The filters of one stream dictionary from its top-level tokens, or null.
function dictionaryFilters(dictionary) {
  const body = decodeNames(dictionary.slice(2, -2));
  // Walk top-level key/value pairs; nested dictionaries and arrays are skipped as values.
  let i = 0;
  const n = body.length;
  const skipSpace = () => { while (i < n && /\s/u.test(body[i])) i += 1; };
  const readValue = () => {
    skipSpace();
    const start = i;
    if (body.startsWith('<<', i)) {
      let level = 0;
      while (i < n) {
        if (body.startsWith('<<', i)) { level += 1; i += 2; } else if (body.startsWith('>>', i)) { level -= 1; i += 2; if (level === 0) break; } else i += 1;
      }
    } else if (body[i] === '[') {
      const end = body.indexOf(']', i);
      i = end < 0 ? n : end + 1;
    } else if (body[i] === '(') {
      let level = 0;
      while (i < n) { if (body[i] === '\\') { i += 2; continue; } if (body[i] === '(') level += 1; if (body[i] === ')') { level -= 1; if (level === 0) { i += 1; break; } } i += 1; }
    } else {
      i += 1;
      while (i < n && !/[\s/<>[\]()]/u.test(body[i])) i += 1;
      // An indirect reference: "N G R".
      const rest = /^\s+\d+\s+R(?![A-Za-z0-9])/u.exec(body.slice(i));
      if (/^\d+$/u.test(body.slice(start, i)) && rest) i += rest[0].length;
    }
    return body.slice(start, i).trim();
  };
  let filter = [];
  while (i < n) {
    skipSpace();
    if (i >= n) break;
    if (body[i] !== '/') return null;
    let j = i + 1;
    while (j < n && !/[\s/<>[\]()]/u.test(body[j])) j += 1;
    const key = body.slice(i + 1, j);
    i = j;
    const value = readValue();
    if (key === 'Filter') {
      if (/^\/[^\s/<>[\]()]+$/u.test(value)) filter = [value.slice(1)];
      else if (/^\[(?:\s*\/[^\s/<>[\]()]+)*\s*\]$/u.test(value)) filter = [...value.matchAll(/\/([^\s/<>[\]()]+)/gu)].map((m) => m[1]);
      else return null;
    }
  }
  return filter.every((name) => KNOWN_FILTERS.has(name)) ? filter : null;
}

function pdf(bytes) {
  const text = LATIN1.decode(bytes);
  if (!text.startsWith('%PDF-')) return 'not-a-pdf';
  const plain = pdfText(text);
  if (plain) return plain;
  if (/\/Encrypt(?![A-Za-z0-9])/u.test(decodeNames(text))) return 'encrypted';
  const streams = pdfStreams(text);
  if (streams === null) return 'structure-unresolved';
  if (streams.length > MAX_STREAMS) return 'too-many-streams';
  for (const stream of streams) {
    const filters = dictionaryFilters(stream.dictionary);
    if (filters === null) return 'filter-unresolved';
    const body = bytes.subarray(stream.start, stream.end);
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
