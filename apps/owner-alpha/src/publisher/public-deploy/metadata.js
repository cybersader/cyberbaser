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

// PDF: one token-aware reader for everything. readPdf() tokenizes the file
// (comments, literal strings with nesting and escapes, hex strings, names
// with # escapes, numbers, keywords, dictionaries, arrays) and builds every
// object as values: dictionaries become Maps, `N G R` becomes a reference,
// and each `stream` is attached to the dictionary that precedes it in the
// same object. Every dictionary anywhere (nested ones included) is checked
// for /Author; every stream's /Filter is read from its own dictionary value.
// Anything the reader cannot resolve (unbalanced or unterminated structure,
// a stream without a dictionary, an indirect, unknown or malformed filter,
// a stream that cannot be decoded) fails the check. Decoded object streams
// (/Type /ObjStm) are read the same way.
// PDF whitespace is NUL, TAB, LF, FF, CR and space (ISO 32000 7.2.2).
const PDF_WHITESPACE = new Set(['\u0000', '\t', '\n', '\f', '\r', ' ']);
const PDF_DELIMITER = /[\u0000\t\n\f\r ()<>[\]{}/%]/u;
const MAX_PDF_TOKENS = 2_000_000;
const MAX_PDF_DEPTH = 64;
// Per file: objects built (dictionaries and arrays) and bytes inflated in total.
const MAX_PDF_OBJECTS = 200_000;
const MAX_PDF_INFLATED = 32 * 1024 * 1024;
class PdfUnresolved extends Error {}
const unresolved = () => { throw new PdfUnresolved('unresolved'); };

function readPdf(text, { allowStreams = true, budget = { objects: 0 } } = {}) {
  const n = text.length;
  const endOfLine = /[\r\n]/gu;
  const stack = [{ kind: 'top', items: [] }];
  const dictionaries = [];
  const streams = [];
  let tokens = 0;
  let i = 0;
  const push = (value) => {
    const frame = stack.at(-1);
    // `N G R` folds into one reference value.
    if (value?.keyword === 'R') {
      const items = frame.items;
      const generation = items.at(-1);
      const number = items.at(-2);
      if (typeof number !== 'number' || typeof generation !== 'number') unresolved();
      items.splice(-2, 2, { ref: [number, generation] });
      return;
    }
    frame.items.push(value);
  };
  while (i < n) {
    if (++tokens > MAX_PDF_TOKENS) unresolved();
    const c = text[i];
    if (PDF_WHITESPACE.has(c)) { i += 1; continue; }
    if (c === '%') { endOfLine.lastIndex = i; const eol = endOfLine.exec(text); i = eol === null ? n : eol.index; continue; }
    if (c === '(') {
      let level = 1;
      const start = i;
      i += 1;
      while (i < n && level > 0) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '(') level += 1;
        else if (text[i] === ')') level -= 1;
        i += 1;
      }
      if (level > 0) unresolved();
      push({ string: text.slice(start + 1, i - 1) });
      continue;
    }
    if (c === '<' && text[i + 1] === '<') {
      if (stack.length > MAX_PDF_DEPTH) unresolved();
      stack.push({ kind: 'dict', items: [] });
      i += 2;
      continue;
    }
    if (c === '>' && text[i + 1] === '>') {
      const frame = stack.pop();
      if (frame?.kind !== 'dict' || frame.items.length % 2 !== 0) unresolved();
      const map = new Map();
      for (let k = 0; k < frame.items.length; k += 2) {
        const key = frame.items[k];
        if (typeof key?.name !== 'string') unresolved();
        map.set(key.name, frame.items[k + 1]);
      }
      if (++budget.objects > MAX_PDF_OBJECTS) unresolved();
      dictionaries.push(map);
      push({ dict: map });
      i += 2;
      continue;
    }
    if (c === '<') {
      const end = text.indexOf('>', i + 1);
      if (end < 0 || !/^[0-9A-Fa-f\u0000\t\n\f\r ]*$/u.test(text.slice(i + 1, end))) unresolved();
      push({ hex: text.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (c === '[') { if (stack.length > MAX_PDF_DEPTH) unresolved(); stack.push({ kind: 'array', items: [] }); i += 1; continue; }
    if (c === ']') {
      const frame = stack.pop();
      if (frame?.kind !== 'array') unresolved();
      if (++budget.objects > MAX_PDF_OBJECTS) unresolved();
      push({ array: frame.items });
      i += 1;
      continue;
    }
    if (c === '{' || c === '}' || c === ')' || c === '>') unresolved();
    let j = i + 1;
    while (j < n && !PDF_DELIMITER.test(text[j])) j += 1;
    const raw = text.slice(i, j);
    i = j;
    if (raw.startsWith('/')) {
      push({ name: raw.slice(1).replace(/#([0-9a-fA-F]{2})/gu, (m, hex) => String.fromCharCode(parseInt(hex, 16))) });
      continue;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(raw)) { push(Number(raw)); continue; }
    if (raw === 'stream') {
      if (!allowStreams || stack.length !== 1) unresolved();
      const dictionary = stack[0].items.at(-1)?.dict;
      if (!(dictionary instanceof Map)) unresolved();
      const start = i + (text[i] === '\r' && text[i + 1] === '\n' ? 2 : text[i] === '\n' || text[i] === '\r' ? 1 : 0);
      const end = text.indexOf('endstream', start);
      if (end < 0) unresolved();
      streams.push({ dictionary, start, end });
      i = end + 'endstream'.length;
      continue;
    }
    if (raw === 'obj' || raw === 'endobj') {
      if (stack.length !== 1) unresolved();
      stack[0].items.length = 0;
      continue;
    }
    push({ keyword: raw });
  }
  if (stack.length !== 1) unresolved();
  return { dictionaries, streams };
}

// The filters a stream dictionary names, or unresolved.
function filtersOf(dictionary) {
  const value = dictionary.get('Filter');
  if (value === undefined) return [];
  const names = typeof value?.name === 'string' ? [value.name]
    : Array.isArray(value?.array) && value.array.every((item) => typeof item?.name === 'string') ? value.array.map((item) => item.name)
      : unresolved();
  if (!names.every((name) => KNOWN_FILTERS.has(name))) unresolved();
  return names;
}

function pdfAuthor(dictionaries) {
  return dictionaries.some((map) => map.has('Author'));
}

function pdf(bytes) {
  const text = LATIN1.decode(bytes);
  if (!text.startsWith('%PDF-')) return 'not-a-pdf';
  // A conservative text check as well: any XMP packet, or an /Author name anywhere.
  const plain = pdfText(text);
  if (plain) return plain;
  try {
    const budget = { objects: 0 };
    let inflatedTotal = 0;
    const { dictionaries, streams } = readPdf(text, { budget });
    if (pdfAuthor(dictionaries)) return 'pdf-author';
    if (dictionaries.some((map) => map.has('Encrypt'))) return 'encrypted';
    if (streams.length > MAX_STREAMS) return 'too-many-streams';
    for (const stream of streams) {
      const filters = filtersOf(stream.dictionary);
      const body = bytes.subarray(stream.start, stream.end);
      let decoded;
      if (filters.length === 0) decoded = body;
      else if (filters.length > 1) return 'filter-chain';
      else if (filters[0] === 'FlateDecode' || filters[0] === 'Fl') {
        try { decoded = inflateSync(body, { maxOutputLength: Math.min(MAX_INFLATE, MAX_PDF_INFLATED - inflatedTotal) }); }
        catch { return inflatedTotal >= MAX_PDF_INFLATED ? 'too-much-inflated' : 'stream-not-inspectable'; }
        inflatedTotal += decoded.length;
        if (inflatedTotal >= MAX_PDF_INFLATED) return 'too-much-inflated';
      } else if (filters[0] === 'DCTDecode' || filters[0] === 'DCT') {
        const embedded = jpeg(body);
        if (embedded !== null) return embedded;
        continue;
      } else return 'stream-not-inspectable';
      const content = LATIN1.decode(decoded);
      const found = pdfText(content);
      if (found) return found;
      // Objects packed into an object stream are read as objects too.
      if (stream.dictionary.get('Type')?.name === 'ObjStm' && pdfAuthor(readPdf(content, { allowStreams: false, budget }).dictionaries)) return 'pdf-author';
    }
    return null;
  } catch (error) {
    if (error instanceof PdfUnresolved) return 'structure-unresolved';
    throw error;
  }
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
