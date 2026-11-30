// File metadata a public upload must not carry (leak-check.js). Read by
// structure where the format allows, with a bounded byte search as the
// fallback, and refused rather than stripped: stripping would change bytes the
// owner approved, so the owner removes it at the source.
//
// - JPEG: APP1 Exif or XMP, APP13 (Photoshop/IPTC), COM comments.
// - PNG: eXIf, and tEXt/iTXt/zTXt chunks other than "Software".
// - WebP: EXIF and XMP chunks.
// - PDF: an /Author entry in any form (literal or hex string, #-escaped
//   name), XMP, in plain objects and in Flate-compressed streams.
// - Any other image type: an Exif header or an XMP packet anywhere.
import { inflateSync } from 'node:zlib';

const LATIN1 = new TextDecoder('latin1');
const MAX_INFLATE = 8 * 1024 * 1024;
const MAX_STREAMS = 256;

function jpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 'not-a-jpeg';
  let i = 2;
  while (i + 4 <= bytes.length) {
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
  while (i + 8 <= bytes.length) {
    const length = ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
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
  while (i + 8 <= bytes.length) {
    const type = LATIN1.decode(bytes.subarray(i, i + 4));
    const length = bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | ((bytes[i + 7] << 24) >>> 0);
    if (type === 'EXIF' || type === 'XMP ') return 'exif-or-xmp';
    i += 8 + length + (length % 2);
  }
  return null;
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
  const plain = pdfText(text);
  if (plain) return plain;
  let count = 0;
  for (const match of text.matchAll(/stream\r?\n/gu)) {
    if (++count > MAX_STREAMS) return 'too-many-streams';
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) break;
    let inflated;
    try { inflated = inflateSync(bytes.subarray(start, end), { maxOutputLength: MAX_INFLATE }); } catch { continue; }
    const found = pdfText(LATIN1.decode(inflated));
    if (found) return found;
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
