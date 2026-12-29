// Pure checks for the images a page bundle carries (design: new notes and
// images through the gate, 2026-11-24).
//
// Environment-neutral: Uint8Array in, plain values out. No Node APIs, no
// decoding libraries, no I/O, so the Obsidian plugin (desktop and mobile), the
// owner node and the publisher all run the same code.
//
// What it decides:
//   - the image type from its magic bytes, and whether it matches the name;
//   - that the whole file is one well-formed image structure with nothing
//     after it (a polyglot or a trailing payload is refused);
//   - whether the file still records where it was taken (Exif GPS or opaque
//     MakerNote/IPTC/Photoshop-IRB, XMP/IPTC location properties in UTF-8 or
//     UTF-16 including Extended XMP, JPEG APP13 IPTC, or unreadable/compressed
//     metadata blocks);
//   - for the writing device only: the same bytes with the location removed.
//     The core never rewrites bytes; the device signs what it cleaned.
import { extractRefs } from '../../publish/src/links.js';

export const ASSET_LIMITS = Object.freeze({
  maxAssets: 4,
  maxAssetBytes: 5 * 1024 * 1024,
  maxBundleBytes: 12 * 1024 * 1024,
});

export const IMAGE_TYPES = Object.freeze({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' });
const EXTENSIONS = Object.freeze({ png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', gif: 'gif' });

export const MEDIA_CODES = Object.freeze(['asset-type-refused', 'asset-type-mismatch', 'asset-too-large', 'image-has-location']);

export class MediaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

const refuse = (code, message) => { throw new MediaError(code, message); };

/** The image type a path's extension names, or null (SVG and everything else). */
export function extensionType(path) {
  if (typeof path !== 'string') return null;
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return EXTENSIONS[name.slice(dot + 1).toLowerCase()] ?? null;
}

const ascii = (bytes, start, end) => {
  let text = '';
  for (let i = start; i < Math.min(end, bytes.length); i += 1) text += String.fromCharCode(bytes[i]);
  return text;
};

/** 'png' | 'jpeg' | 'webp' | 'gif' | 'svg' | null, from the bytes alone. */
export function sniffImage(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  if (ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  if (['GIF87a', 'GIF89a'].includes(ascii(bytes, 0, 6))) return 'gif';
  const head = ascii(bytes, 0, 1024).replace(/^\xef\xbb\xbf/u, '').trimStart().toLowerCase();
  if ((head.startsWith('<?xml') || head.startsWith('<svg') || head.startsWith('<!--') || head.startsWith('<!doctype svg'))
    && head.includes('<svg')) return 'svg';
  return null;
}

// ---------------------------------------------------------------------------
// XMP decoding and bounded XML/namespace location scanning.

const DECODERS = Object.freeze({
  'utf-8': new TextDecoder('utf-8', { fatal: true }),
  'utf-16le': new TextDecoder('utf-16le', { fatal: true }),
  'utf-16be': new TextDecoder('utf-16be', { fatal: true }),
});

// Location property local names across Exif, IPTC Core/Extension, Photoshop,
// DJI, and XMP schemas, matched regardless of namespace prefix.
const LOCATION_LOCAL_NAME = /^(?:gps[a-z0-9_-]*|location(?:created|shown|name|id|details)?|sub-?location|city|state|province-?state|country(?:name|code)?|worldregion|latitude|longitude|altitude|absolutealtitude|relativealtitude|coordinates|ciadr(?:city|region|ctry|extadr|pcode))$/iu;
const LOCATION_NAMESPACES = new Set([
  'http://www.w3.org/2003/01/geo/wgs84_pos#',
]);
const PLAIN_LOCATION_TEXT = /GPS(?:Latitude|Longitude|Altitude|Coordinates|Position)|Location(?:Created|Shown)|<x:xmpmeta|http:\/\/ns\.adobe\.com\/xap\/1\.0\//iu;
const MAX_XML_DEPTH = 128;

function encodingMatches(wire, declared) {
  const norm = declared.trim().toLowerCase();
  if (wire === 'utf-8') return norm === 'utf-8' || norm === 'utf8';
  if (wire === 'utf-16le') return norm === 'utf-16' || norm === 'utf-16le' || norm === 'utf16' || norm === 'utf16le';
  if (wire === 'utf-16be') return norm === 'utf-16' || norm === 'utf-16be' || norm === 'utf16' || norm === 'utf16be';
  return false;
}

/** Decode XMP payload bytes (UTF-8, UTF-16LE, UTF-16BE), or null when unreadable or encoding-mismatched. */
function decodeXmpBytes(u8) {
  if (!(u8 instanceof Uint8Array) || u8.length === 0) return null;
  let encoding = 'utf-8';
  let start = 0;
  // Refuse UTF-32 (with or without BOM): unsupported -> fail closed.
  if (u8.length >= 4 && ((u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0xfe && u8[3] === 0xff)
    || (u8[0] === 0xff && u8[1] === 0xfe && u8[2] === 0x00 && u8[3] === 0x00)
    || (u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0x00 && u8[3] >= 0x09 && u8[3] <= 0x7e)
    || (u8[0] >= 0x09 && u8[0] <= 0x7e && u8[1] === 0x00 && u8[2] === 0x00 && u8[3] === 0x00))) {
    return null;
  }
  if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
    encoding = 'utf-8'; start = 3;
  } else if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) {
    encoding = 'utf-16be'; start = 2;
  } else if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) {
    encoding = 'utf-16le'; start = 2;
  } else if (u8.length >= 2 && u8[0] === 0x00 && u8[1] >= 0x09 && u8[1] <= 0x7e) {
    encoding = 'utf-16be'; start = 0;
  } else if (u8.length >= 2 && u8[0] >= 0x09 && u8[0] <= 0x7e && u8[1] === 0x00) {
    encoding = 'utf-16le'; start = 0;
  }
  const body = u8.subarray(start);
  if ((encoding === 'utf-16le' || encoding === 'utf-16be') && body.length % 2 !== 0) return null;
  let text;
  try { text = DECODERS[encoding].decode(body); } catch { return null; }
  // Reject NULs (catches mixed UTF-8/UTF-16), illegal XML 1.0 control chars, and byte-swapped BOMs.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(text)) return null;
  // Check any declared encoding in <?xml ...?> or <?xpacket ...?> against the wire encoding.
  for (const match of text.matchAll(/<\?(?:xml|xpacket)\b([^?]*)\?>/giu)) {
    const enc = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(match[1]);
    if (enc !== null && !encodingMatches(encoding, enc[1] ?? enc[2] ?? '')) return null;
  }
  return { text, encoding };
}

function isNameChar(code) {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39) || code === 0x5f || code === 0x2d
    || code === 0x2e || code === 0x3a || code >= 0x80;
}

function isXmlSpace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isLocationQName(qname, scope, isAttr) {
  const colon = qname.indexOf(':');
  const prefix = colon < 0 ? '' : qname.slice(0, colon);
  const local = colon < 0 ? qname : qname.slice(colon + 1);
  if (local.length === 0) return true; // malformed name -> fail closed
  if (LOCATION_LOCAL_NAME.test(local)) return true;
  const nsUri = isAttr && prefix === '' ? '' : (scope.get(prefix) ?? '');
  if (LOCATION_NAMESPACES.has(nsUri)) return true;
  return false;
}

/**
 * Bounded XML/XMP scanner: returns true when a location property is found,
 * false when well-formed XMP has none, or null when malformed/unreadable.
 */
function xmpTextHasLocation(text) {
  if (/<!(?:DOCTYPE|ENTITY)\b/iu.test(text)) return null;
  const n = text.length;
  const stack = [new Map()];
  let sawElement = false;
  let foundLocation = false;
  let i = 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    i = lt;
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!', i)) return null;
    if (text.startsWith('</', i)) {
      const end = text.indexOf('>', i + 2);
      if (end < 0) return null;
      if (stack.length <= 1) return null;
      stack.pop();
      i = end + 1;
      continue;
    }
    // Opening or self-closing element tag.
    i += 1;
    const nameStart = i;
    while (i < n && isNameChar(text.charCodeAt(i))) i += 1;
    if (i === nameStart) return null;
    const tagName = text.slice(nameStart, i);
    sawElement = true;
    const scope = new Map(stack.at(-1));
    const attrs = [];
    let selfClosing = false;
    while (i < n) {
      while (i < n && isXmlSpace(text.charCodeAt(i))) i += 1;
      if (i >= n) return null;
      if (text[i] === '>') { i += 1; break; }
      if (text[i] === '/' && text[i + 1] === '>') { selfClosing = true; i += 2; break; }
      const attrStart = i;
      while (i < n && isNameChar(text.charCodeAt(i))) i += 1;
      if (i === attrStart) return null;
      const attrName = text.slice(attrStart, i);
      while (i < n && isXmlSpace(text.charCodeAt(i))) i += 1;
      if (text[i] !== '=') return null;
      i += 1;
      while (i < n && isXmlSpace(text.charCodeAt(i))) i += 1;
      const quote = text[i];
      if (quote !== '"' && quote !== "'") return null;
      i += 1;
      const valEnd = text.indexOf(quote, i);
      if (valEnd < 0) return null;
      const value = text.slice(i, valEnd);
      i = valEnd + 1;
      if (attrName === 'xmlns') scope.set('', value);
      else if (attrName.startsWith('xmlns:')) scope.set(attrName.slice(6), value);
      else attrs.push(attrName);
    }
    if (isLocationQName(tagName, scope, false)) foundLocation = true;
    for (const attrName of attrs) {
      if (isLocationQName(attrName, scope, true)) foundLocation = true;
    }
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) return null;
      stack.push(scope);
    }
  }
  if (!sawElement || stack.length !== 1) return null;
  return foundLocation;
}

/** true when XMP bytes hold a location, false when clean, null when unreadable. */
function xmpBytesHasLocation(u8) {
  const decoded = decodeXmpBytes(u8);
  if (decoded === null) return null;
  return xmpTextHasLocation(decoded.text);
}

// ---------------------------------------------------------------------------
// TIFF (Exif) structure: full IFD chain + sub-IFD walk, GPS / MakerNote /
// embedded IPTC / Photoshop IRB / embedded XMP detection and safe removal.

const TYPE_SIZES = Object.freeze({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 });
const GPS_POINTER = 0x8825;
const EXIF_IFD_POINTER = 0x8769;
const INTEROP_IFD_POINTER = 0xa005;
const SUB_IFDS_POINTER = 0x014a;
const MAKER_NOTE_TAG = 0x927c;
const TIFF_XMP_TAG = 0x02bc;
const TIFF_IPTC_TAG = 0x83bb;
const TIFF_PHOTOSHOP_TAG = 0x8649;
const MAX_IFD_ENTRIES = 1024;
const MAX_IFDS = 64;
const MAX_SUB_IFDS = 32;

function tiff(t) {
  if (t.length < 8) return null;
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const u16 = (o) => (o < 0 || o + 2 > t.length ? -1 : le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
  const u32 = (o) => {
    if (o < 0 || o + 4 > t.length) return -1;
    return le ? t[o] + t[o + 1] * 0x100 + t[o + 2] * 0x10000 + t[o + 3] * 0x1000000
      : t[o] * 0x1000000 + t[o + 1] * 0x10000 + t[o + 2] * 0x100 + t[o + 3];
  };
  const w16 = (o, v) => { if (le) { t[o] = v & 255; t[o + 1] = v >>> 8; } else { t[o] = v >>> 8; t[o + 1] = v & 255; } };
  if (u16(2) !== 42) return null;
  return { t, u16, u32, w16, ifd0: u32(4) };
}

function readIfd(r, offset) {
  if (offset < 8) return null;
  const count = r.u16(offset);
  if (count < 0 || count > MAX_IFD_ENTRIES || offset + 2 + count * 12 + 4 > r.t.length) return null;
  const entries = [];
  for (let n = 0; n < count; n += 1) {
    const at = offset + 2 + n * 12;
    const tag = r.u16(at);
    const type = r.u16(at + 2);
    const items = r.u32(at + 4);
    const size = (TYPE_SIZES[type] ?? 1) * items;
    const dataAt = size <= 4 ? at + 8 : r.u32(at + 8);
    entries.push({ at, tag, type, items, size, dataAt, inline: size <= 4 });
  }
  return { offset, count, entries, next: r.u32(offset + 2 + count * 12) };
}

/** Walk a full IFD chain and all Exif/Interop/SubIFDs sub-directories, or null when unreadable/cyclic. */
function walkTiff(r) {
  const visited = new Set();
  const ifds = [];
  const queue = [{ offset: r.ifd0, parent: null, parentTag: null, root: true }];
  while (queue.length > 0) {
    const seed = queue.shift();
    let offset = seed.offset;
    let firstInChain = true;
    while (offset !== 0) {
      if (visited.has(offset) || visited.size >= MAX_IFDS) return null;
      const ifd = readIfd(r, offset);
      if (ifd === null) return null;
      visited.add(offset);
      const node = {
        ifd,
        parent: firstInChain ? seed.parent : null,
        parentTag: firstInChain ? seed.parentTag : null,
        root: firstInChain && seed.root,
      };
      ifds.push(node);
      for (const entry of ifd.entries) {
        if (entry.tag === EXIF_IFD_POINTER || entry.tag === INTEROP_IFD_POINTER) {
          if ((entry.type !== 4 && entry.type !== 13) || entry.items !== 1) return null;
          const target = r.u32(entry.at + 8);
          if (target !== 0) queue.push({ offset: target, parent: node, parentTag: entry.tag, root: false });
        } else if (entry.tag === SUB_IFDS_POINTER) {
          if ((entry.type !== 4 && entry.type !== 13) || entry.items === 0 || entry.items > MAX_SUB_IFDS) return null;
          if (entry.items === 1) {
            const target = r.u32(entry.at + 8);
            if (target !== 0) queue.push({ offset: target, parent: node, parentTag: null, root: false });
          } else {
            if (entry.dataAt < 8 || entry.dataAt + entry.items * 4 > r.t.length) return null;
            for (let k = 0; k < entry.items; k += 1) {
              const target = r.u32(entry.dataAt + k * 4);
              if (target !== 0) queue.push({ offset: target, parent: node, parentTag: null, root: false });
            }
          }
        }
      }
      firstInChain = false;
      offset = ifd.next;
    }
  }
  return ifds;
}

/** true if this entry must be refused/removed, false if clean, null if unreadable. */
function entryLocationStatus(r, entry) {
  if (entry.tag === GPS_POINTER || entry.tag === MAKER_NOTE_TAG
    || entry.tag === TIFF_IPTC_TAG || entry.tag === TIFF_PHOTOSHOP_TAG) return true;
  if (entry.tag === TIFF_XMP_TAG) {
    if (entry.inline || entry.dataAt < 8 || entry.dataAt + entry.size > r.t.length) return null;
    const verdict = xmpBytesHasLocation(r.t.subarray(entry.dataAt, entry.dataAt + entry.size));
    return verdict === false ? false : true;
  }
  return false;
}

/** true / false, or null when the Exif block cannot be read (treated as location). */
function tiffHasLocation(bytes) {
  const r = tiff(bytes);
  if (r === null) return null;
  const nodes = walkTiff(r);
  if (nodes === null) return null;
  for (const { ifd } of nodes) {
    for (const entry of ifd.entries) {
      const status = entryLocationStatus(r, entry);
      if (status !== false) return status;
    }
  }
  return false;
}

/** Copy of TIFF with GPS directories, MakerNote, embedded IPTC/IRB and location XMP zeroed and removed; null when unreadable. */
function tiffWithoutLocation(bytes) {
  const t = bytes.slice();
  const r = tiff(t);
  if (r === null) return null;
  const nodes = walkTiff(r);
  if (nodes === null) return null;

  const removedByIfd = new Map(nodes.map((node) => [node, new Set()]));
  const zeroRanges = [];
  const prunedNodes = new Set();

  for (const node of nodes) {
    for (const entry of node.ifd.entries) {
      const status = entryLocationStatus(r, entry);
      if (status === null) return null;
      if (status === true) removedByIfd.get(node).add(entry);
    }
  }

  // If removing entries leaves a single-pointer sub-IFD (ExifIFD / InteropIFD)
  // empty, prune that sub-IFD and remove its pointer from its parent.
  let prunedAny = true;
  while (prunedAny) {
    prunedAny = false;
    for (const node of nodes) {
      if (prunedNodes.has(node) || node.root || node.parent === null || node.parentTag === null || node.ifd.next !== 0) continue;
      const removed = removedByIfd.get(node);
      if (removed.size === node.ifd.entries.length) {
        prunedNodes.add(node);
        zeroRanges.push([node.ifd.offset, node.ifd.offset + 2 + node.ifd.count * 12 + 4]);
        const parentEntry = node.parent.ifd.entries.find((e) => e.tag === node.parentTag);
        if (parentEntry) removedByIfd.get(node.parent).add(parentEntry);
        prunedAny = true;
      }
    }
  }

  // Collect zero ranges for every removed entry's referenced data and GPS IFD chains.
  for (const node of nodes) {
    for (const entry of removedByIfd.get(node)) {
      if (entry.tag === GPS_POINTER) {
        if ((entry.type !== 4 && entry.type !== 13) || entry.items !== 1) return null;
        let gpsOffset = r.u32(entry.at + 8);
        const gpsSeen = new Set();
        while (gpsOffset !== 0) {
          if (gpsSeen.has(gpsOffset) || gpsSeen.size >= MAX_IFDS) return null;
          const gps = readIfd(r, gpsOffset);
          if (gps === null) return null;
          gpsSeen.add(gpsOffset);
          zeroRanges.push([gps.offset, gps.offset + 2 + gps.count * 12 + 4]);
          for (const gEntry of gps.entries) {
            if (!gEntry.inline) {
              if (gEntry.dataAt < 8 || gEntry.dataAt + gEntry.size > t.length) return null;
              zeroRanges.push([gEntry.dataAt, gEntry.dataAt + gEntry.size]);
            }
          }
          gpsOffset = gps.next;
        }
      } else if (entry.tag === MAKER_NOTE_TAG || entry.tag === TIFF_IPTC_TAG
        || entry.tag === TIFF_PHOTOSHOP_TAG || entry.tag === TIFF_XMP_TAG) {
        if (!entry.inline) {
          if (entry.dataAt < 8 || entry.dataAt + entry.size > t.length) return null;
          zeroRanges.push([entry.dataAt, entry.dataAt + entry.size]);
        }
      }
    }
  }

  // Verify no zero range overlaps any kept IFD table or kept entry payload.
  const protectedRanges = [];
  for (const node of nodes) {
    if (prunedNodes.has(node)) continue;
    const removed = removedByIfd.get(node);
    protectedRanges.push([node.ifd.offset, node.ifd.offset + 2 + node.ifd.count * 12 + 4]);
    for (const entry of node.ifd.entries) {
      if (removed.has(entry) || entry.inline) continue;
      if (entry.dataAt >= 8 && entry.dataAt + entry.size <= t.length) {
        protectedRanges.push([entry.dataAt, entry.dataAt + entry.size]);
      }
    }
  }
  for (const [zStart, zEnd] of zeroRanges) {
    for (const [pStart, pEnd] of protectedRanges) {
      if (zStart < pEnd && pStart < zEnd) return null;
    }
  }

  for (const [zStart, zEnd] of zeroRanges) t.fill(0, zStart, zEnd);

  // Rewrite each kept IFD that lost entries in place (everything is offset-addressed).
  for (const node of nodes) {
    if (prunedNodes.has(node)) continue;
    const removed = removedByIfd.get(node);
    if (removed.size === 0) continue;
    const kept = node.ifd.entries.filter((entry) => !removed.has(entry));
    if (node.root && kept.length === 0 && node.ifd.next === 0) return null;
    const ifdStart = node.ifd.offset;
    const oldTail = ifdStart + 2 + node.ifd.count * 12 + 4;
    const nextBytes = t.slice(oldTail - 4, oldTail);
    const keptRaw = kept.map((entry) => t.slice(entry.at, entry.at + 12));
    let cursor = ifdStart + 2;
    for (const rawEntry of keptRaw) {
      t.set(rawEntry, cursor);
      cursor += 12;
    }
    t.set(nextBytes, cursor);
    cursor += 4;
    t.fill(0, cursor, oldTail);
    r.w16(ifdStart, kept.length);
  }

  return tiffHasLocation(t) === false ? t : null;
}

// ---------------------------------------------------------------------------
// Structure walkers. Each returns { blocks, end } or null when malformed or
// exceeding bounds. Every loop strictly advances forward.

const MAX_CHUNKS = 8192;
const EXIF_HEADER = 'Exif\0\0';
const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXTENSION_HEADER = 'http://ns.adobe.com/xmp/extension/\0';

function walkJpeg(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const blocks = [];
  let i = 2;
  let steps = 0;
  while (i < b.length) {
    if (++steps > MAX_CHUNKS) return null;
    if (b[i] !== 0xff) return null;
    const start = i;
    while (i < b.length && b[i] === 0xff) i += 1;
    if (i >= b.length) return null;
    const marker = b[i];
    i += 1;
    if (marker === 0xd9) return { blocks, end: i };
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || marker === 0x00) return null;
    if (i + 2 > b.length) return null;
    const length = (b[i] << 8) | b[i + 1];
    if (length < 2 || i + length > b.length) return null;
    const dataStart = i + 2;
    const end = i + length;
    if (marker === 0xe1) {
      if (dataStart + 6 <= end && ascii(b, dataStart, dataStart + 6) === EXIF_HEADER) {
        blocks.push({ kind: 'exif', start, end, tiffStart: dataStart + 6, tiffEnd: end });
      } else if (dataStart + 5 <= end && ascii(b, dataStart, dataStart + 5) === 'Exif\0') {
        blocks.push({ kind: 'opaque-metadata', start, end });
      } else if (dataStart + XMP_HEADER.length <= end && ascii(b, dataStart, dataStart + XMP_HEADER.length) === XMP_HEADER) {
        blocks.push({ kind: 'xmp', start, end, payloadStart: dataStart + XMP_HEADER.length, payloadEnd: end });
      } else if (dataStart + XMP_EXTENSION_HEADER.length <= end
        && ascii(b, dataStart, dataStart + XMP_EXTENSION_HEADER.length) === XMP_EXTENSION_HEADER) {
        blocks.push({ kind: 'xmp-extension', start, end, payloadStart: dataStart + XMP_EXTENSION_HEADER.length, payloadEnd: end });
      } else {
        const probe = ascii(b, dataStart, Math.min(end, dataStart + 40)).toLowerCase();
        if (probe.includes('xmp') || probe.includes('xap') || probe.includes('exif')) {
          blocks.push({ kind: 'opaque-metadata', start, end });
        }
      }
    } else if (marker === 0xed) {
      blocks.push({ kind: 'iptc', start, end, payloadStart: dataStart, payloadEnd: end });
    } else if (marker === 0xfe) {
      blocks.push({ kind: 'comment', start, end, payloadStart: dataStart, payloadEnd: end });
    }
    i = end;
    if (marker === 0xda) {
      // Entropy-coded scan data runs until the next marker that is not a
      // stuffed 0xFF 0x00 byte or a restart marker (0xFF 0xD0..0xD7).
      while (i < b.length) {
        if (b[i] !== 0xff) { i += 1; continue; }
        let j = i + 1;
        while (j < b.length && b[j] === 0xff) j += 1;
        if (j >= b.length) return null;
        const next = b[j];
        if (j === i + 1 && next === 0x00) { i += 2; continue; }
        if (next >= 0xd0 && next <= 0xd7) { i = j + 1; continue; }
        break;
      }
    }
  }
  return null;
}

const be32 = (b, o) => b[o] * 0x1000000 + b[o + 1] * 0x10000 + b[o + 2] * 0x100 + b[o + 3];
const le32 = (b, o) => b[o] + b[o + 1] * 0x100 + b[o + 2] * 0x10000 + b[o + 3] * 0x1000000;

function walkPng(b) {
  if (b.length < 8 || ascii(b, 0, 8) !== '\x89PNG\r\n\x1a\n') return null;
  const blocks = [];
  let i = 8;
  let first = true;
  let steps = 0;
  while (i + 12 <= b.length) {
    if (++steps > MAX_CHUNKS) return null;
    const length = be32(b, i);
    const type = ascii(b, i + 4, i + 8);
    const end = i + 12 + length;
    if (!/^[A-Za-z]{4}$/u.test(type) || end > b.length || (first && type !== 'IHDR')) return null;
    first = false;
    const dataStart = i + 8;
    const dataEnd = dataStart + length;
    if (type === 'eXIf') {
      blocks.push({ kind: 'exif', start: i, end, tiffStart: dataStart, tiffEnd: dataEnd });
    } else if (type === 'tEXt') {
      const zero = b.indexOf(0, dataStart);
      if (zero < 0 || zero >= dataEnd) return null;
      const keyword = ascii(b, dataStart, zero);
      const payloadStart = zero + 1;
      if (keyword === 'XML:com.adobe.xmp') blocks.push({ kind: 'xmp', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
      else if (/^raw profile type /iu.test(keyword)) blocks.push({ kind: 'opaque-metadata', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
      else blocks.push({ kind: 'text', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
    } else if (type === 'iTXt') {
      const zero = b.indexOf(0, dataStart);
      if (zero < 0 || zero + 2 >= dataEnd) return null;
      const keyword = ascii(b, dataStart, zero);
      const compressionFlag = b[zero + 1];
      const langEnd = b.indexOf(0, zero + 3);
      const transEnd = langEnd < 0 || langEnd >= dataEnd ? -1 : b.indexOf(0, langEnd + 1);
      if (transEnd < 0 || transEnd >= dataEnd) return null;
      const payloadStart = transEnd + 1;
      if (compressionFlag !== 0) {
        blocks.push({ kind: 'opaque-metadata', start: i, end, keyword, compressed: true, payloadStart, payloadEnd: dataEnd });
      } else if (keyword === 'XML:com.adobe.xmp') {
        blocks.push({ kind: 'xmp', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
      } else if (/^raw profile type /iu.test(keyword)) {
        blocks.push({ kind: 'opaque-metadata', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
      } else {
        blocks.push({ kind: 'text', start: i, end, keyword, payloadStart, payloadEnd: dataEnd });
      }
    } else if (type === 'zTXt') {
      const zero = b.indexOf(0, dataStart);
      if (zero < 0 || zero + 1 >= dataEnd) return null;
      const keyword = ascii(b, dataStart, zero);
      blocks.push({ kind: 'opaque-metadata', start: i, end, keyword, compressed: true, payloadStart: zero + 2, payloadEnd: dataEnd });
    }
    i = end;
    if (type === 'IEND') return { blocks, end: i };
  }
  return null;
}

function walkWebp(b) {
  if (b.length < 12 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 12) !== 'WEBP') return null;
  const riffEnd = 8 + le32(b, 4);
  if (riffEnd > b.length || riffEnd < 12) return null;
  const blocks = [];
  let vp8x = null;
  let image = false;
  let i = 12;
  let steps = 0;
  while (i < riffEnd) {
    if (++steps > MAX_CHUNKS) return null;
    if (i + 8 > riffEnd) return null;
    const type = ascii(b, i, i + 4);
    const size = le32(b, i + 4);
    const end = i + 8 + size + (size % 2);
    if (end > riffEnd) return null;
    if (type === 'VP8X') {
      if (size < 10) return null;
      vp8x = i + 8;
    }
    if (type === 'VP8 ' || type === 'VP8L' || type === 'ANIM') image = true;
    if (type === 'EXIF') {
      const dataStart = i + 8;
      const offset = size >= 6 && ascii(b, dataStart, dataStart + 6) === EXIF_HEADER ? 6 : 0;
      blocks.push({ kind: 'exif', start: i, end, tiffStart: dataStart + offset, tiffEnd: dataStart + size });
    }
    if (type === 'XMP ') blocks.push({ kind: 'xmp', start: i, end, payloadStart: i + 8, payloadEnd: i + 8 + size });
    i = end;
  }
  return image ? { blocks, end: riffEnd, vp8x } : null;
}

function subBlocks(b, i) {
  for (;;) {
    if (i >= b.length) return -1;
    const n = b[i];
    if (i + 1 + n > b.length) return -1;
    i += 1 + n;
    if (n === 0) return i;
  }
}

/** Join GIF sub-blocks starting at `start` into one Uint8Array, or null when malformed. */
export function gifSubBlockBytes(b, start) {
  const parts = [];
  let total = 0;
  let i = start;
  for (;;) {
    if (i >= b.length) return null;
    const n = b[i];
    if (i + 1 + n > b.length) return null;
    if (n === 0) break;
    parts.push(b.subarray(i + 1, i + 1 + n));
    total += n;
    i += 1 + n;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

function walkGif(b) {
  if (b.length < 13 || !['GIF87a', 'GIF89a'].includes(ascii(b, 0, 6))) return null;
  const blocks = [];
  let i = 13 + (b[10] & 0x80 ? 3 * 2 ** ((b[10] & 7) + 1) : 0);
  if (i > b.length) return null;
  let steps = 0;
  while (i >= 0 && i < b.length) {
    if (++steps > MAX_CHUNKS) return null;
    const introducer = b[i];
    if (introducer === 0x3b) return { blocks, end: i + 1 };
    if (introducer === 0x2c) {
      if (i + 10 > b.length) return null;
      const packed = b[i + 9];
      const dataStart = i + 10 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0) + 1;
      if (dataStart > b.length) return null;
      i = subBlocks(b, dataStart);
    } else if (introducer === 0x21) {
      if (i + 2 >= b.length) return null;
      const start = i;
      const label = b[i + 1];
      const end = subBlocks(b, i + 2);
      if (end < 0) return null;
      if (label === 0xfe) {
        blocks.push({ kind: 'comment', start, end, subBlockStart: i + 2 });
      } else if (label === 0xff && b[i + 2] === 11 && ascii(b, i + 3, i + 14) === 'XMP DataXMP') {
        blocks.push({ kind: 'xmp', start, end, payloadStart: i + 14, payloadEnd: end, gifXmp: true });
      }
      i = end;
    } else return null;
  }
  return null;
}

const WALKERS = Object.freeze({ jpeg: walkJpeg, png: walkPng, webp: walkWebp, gif: walkGif });

/**
 * Walk one image structure by type ('jpeg' | 'png' | 'webp' | 'gif').
 * Returns { blocks, end, ... } or null when malformed or over chunk bounds.
 */
export function walkImage(type, bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  return WALKERS[type]?.(bytes) ?? null;
}

// ---------------------------------------------------------------------------
// Block-level and Extended-XMP location evaluation.

const GIF_XMP_TRAILER = (() => {
  const trailer = new Uint8Array(258);
  trailer[0] = 0x01;
  for (let k = 1; k <= 255; k += 1) trailer[k] = 256 - k;
  trailer[256] = 0x00;
  trailer[257] = 0x00;
  return trailer;
})();

function hasGifXmpTrailer(b, start, end) {
  if (end - start < GIF_XMP_TRAILER.length) return false;
  const at = end - GIF_XMP_TRAILER.length;
  for (let k = 0; k < GIF_XMP_TRAILER.length; k += 1) {
    if (b[at + k] !== GIF_XMP_TRAILER[k]) return false;
  }
  return true;
}

function gifXmpPayload(b, block) {
  if (hasGifXmpTrailer(b, block.payloadStart, block.payloadEnd)) {
    return b.subarray(block.payloadStart, block.payloadEnd - GIF_XMP_TRAILER.length);
  }
  const joined = gifSubBlockBytes(b, block.payloadStart);
  if (joined !== null && joined.length > 0) return joined;
  return b.subarray(block.payloadStart, Math.max(block.payloadStart, block.payloadEnd - 1));
}

function plainTextBytesHaveLocation(u8) {
  if (u8.length === 0) return false;
  const decoded = decodeXmpBytes(u8);
  if (decoded !== null) return PLAIN_LOCATION_TEXT.test(decoded.text);
  // Plain Latin-1 fallback for non-UTF-8 comments (e.g. accented ISO-8859-1);
  // refuse if NUL bytes are present (may hide UTF-16).
  if (u8.includes(0)) return true;
  return PLAIN_LOCATION_TEXT.test(ascii(u8, 0, u8.length));
}

/** Reassemble JPEG Extended XMP chunks by GUID and inspect them; fail closed on any inconsistency. */
function extendedXmpHasLocation(b, extBlocks) {
  if (extBlocks.length === 0) return false;
  const groups = new Map();
  for (const block of extBlocks) {
    const payload = b.subarray(block.payloadStart, block.payloadEnd);
    if (payload.length < 40) return true;
    const guid = ascii(payload, 0, 32);
    if (!/^[0-9A-Fa-f]{32}$/u.test(guid)) return true;
    const fullLength = be32(payload, 32);
    const offset = be32(payload, 36);
    const chunk = payload.subarray(40);
    if (fullLength === 0 || fullLength > ASSET_LIMITS.maxAssetBytes || offset + chunk.length > fullLength) return true;
    const key = guid.toUpperCase();
    let group = groups.get(key);
    if (group === undefined) {
      group = { fullLength, chunks: [] };
      groups.set(key, group);
    } else if (group.fullLength !== fullLength) {
      return true;
    }
    group.chunks.push({ offset, chunk });
  }
  for (const group of groups.values()) {
    group.chunks.sort((a, c) => a.offset - c.offset);
    const assembled = new Uint8Array(group.fullLength);
    let cursor = 0;
    for (const { offset, chunk } of group.chunks) {
      if (offset !== cursor) return true; // gap or overlap -> unreadable -> fail closed
      assembled.set(chunk, offset);
      cursor += chunk.length;
    }
    if (cursor !== group.fullLength) return true; // incomplete -> fail closed
    if (xmpBytesHasLocation(assembled) !== false) return true;
  }
  return false;
}

function blockHasLocation(b, block) {
  if (block.kind === 'exif') return tiffHasLocation(b.subarray(block.tiffStart, block.tiffEnd ?? block.end)) !== false;
  if (block.kind === 'opaque-metadata' || block.kind === 'iptc') return true;
  if (block.kind === 'xmp') {
    const payload = block.gifXmp ? gifXmpPayload(b, block) : b.subarray(block.payloadStart, block.payloadEnd);
    return xmpBytesHasLocation(payload) !== false;
  }
  if (block.kind === 'text') {
    if (typeof block.keyword === 'string' && LOCATION_LOCAL_NAME.test(block.keyword)) return true;
    return plainTextBytesHaveLocation(b.subarray(block.payloadStart, block.payloadEnd));
  }
  if (block.kind === 'comment') {
    const raw = block.subBlockStart !== undefined
      ? gifSubBlockBytes(b, block.subBlockStart)
      : b.subarray(block.payloadStart, block.payloadEnd);
    if (raw === null) return true;
    return plainTextBytesHaveLocation(raw);
  }
  return true;
}

function walkedHasLocation(b, walked) {
  const extBlocks = walked.blocks.filter((block) => block.kind === 'xmp-extension');
  if (extendedXmpHasLocation(b, extBlocks)) return true;
  return walked.blocks.some((block) => block.kind !== 'xmp-extension' && blockHasLocation(b, block));
}

/** true when the image records where it was taken, or cannot be shown not to. */
export function hasLocation(bytes) {
  const walked = WALKERS[sniffImage(bytes)]?.(bytes) ?? null;
  return walked === null || walkedHasLocation(bytes, walked);
}

/**
 * The node's and the publisher's check for one image in a bundle.
 * { ok: true, type, mediaType } or { ok: false, code }.
 */
export function checkAsset(path, bytes) {
  if (!(bytes instanceof Uint8Array)) return { ok: false, code: 'asset-type-refused' };
  if (bytes.length > ASSET_LIMITS.maxAssetBytes) return { ok: false, code: 'asset-too-large' };
  const named = extensionType(path);
  const sniffed = sniffImage(bytes);
  if (named === null || sniffed === null || sniffed === 'svg') return { ok: false, code: 'asset-type-refused' };
  if (named !== sniffed) return { ok: false, code: 'asset-type-mismatch' };
  const walked = WALKERS[sniffed](bytes);
  // Malformed, or anything after the image ends (a polyglot or appended payload).
  if (walked === null || walked.end !== bytes.length) return { ok: false, code: 'asset-type-refused' };
  if (walkedHasLocation(bytes, walked)) return { ok: false, code: 'image-has-location' };
  return { ok: true, type: sniffed, mediaType: IMAGE_TYPES[sniffed] };
}

// ---------------------------------------------------------------------------
// The writing device's cleaner. Removes location metadata and anything after
// the image ends; leaves every other byte as it was (orientation, colour
// profile and pixels are untouched). Throws MediaError when it cannot.

function cut(bytes, ranges, end) {
  const keep = [];
  let cursor = 0;
  for (const [start, stop] of [...ranges].sort((a, b) => a[0] - b[0])) {
    keep.push(bytes.subarray(cursor, start));
    cursor = stop;
  }
  keep.push(bytes.subarray(cursor, end));
  const out = new Uint8Array(keep.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of keep) { out.set(part, at); at += part.length; }
  return out;
}

function stripJpeg(bytes, walked) {
  const out = bytes.slice(0, walked.end);
  const drop = [];
  const extBlocks = walked.blocks.filter((block) => block.kind === 'xmp-extension');
  // An XMP packet may continue across extension segments: one location taints all XMP segments.
  const xmpLocation = extendedXmpHasLocation(bytes, extBlocks)
    || walked.blocks.some((block) => block.kind === 'xmp' && blockHasLocation(bytes, block));
  for (const block of walked.blocks) {
    if (block.kind === 'exif') {
      const slice = bytes.subarray(block.tiffStart, block.tiffEnd ?? block.end);
      const has = tiffHasLocation(slice);
      if (has === false) continue;
      const cleaned = has === null ? null : tiffWithoutLocation(slice);
      if (cleaned === null) drop.push([block.start, block.end]);
      else out.set(cleaned, block.tiffStart);
    } else if (block.kind === 'xmp' || block.kind === 'xmp-extension') {
      if (xmpLocation) drop.push([block.start, block.end]);
    } else if (blockHasLocation(bytes, block)) {
      drop.push([block.start, block.end]);
    }
  }
  return cut(out, drop, out.length);
}

function stripPng(bytes, walked) {
  return cut(bytes, walked.blocks.filter((block) => blockHasLocation(bytes, block)).map((block) => [block.start, block.end]), walked.end);
}

function stripWebp(bytes, walked) {
  const dropped = walked.blocks.filter((block) => blockHasLocation(bytes, block));
  const kept = walked.blocks.filter((block) => !dropped.includes(block));
  const out = cut(bytes, dropped.map((block) => [block.start, block.end]), walked.end);
  const size = out.length - 8;
  out[4] = size & 255; out[5] = (size >>> 8) & 255; out[6] = (size >>> 16) & 255; out[7] = (size >>> 24) & 255;
  if (walked.vp8x !== null) {
    // VP8X comes before every metadata chunk, so its offset is unchanged.
    if (!kept.some((block) => block.kind === 'exif')) out[walked.vp8x] &= ~0x08;
    if (!kept.some((block) => block.kind === 'xmp')) out[walked.vp8x] &= ~0x04;
  }
  return out;
}

function stripGif(bytes, walked) {
  return cut(bytes, walked.blocks.filter((block) => blockHasLocation(bytes, block)).map((block) => [block.start, block.end]), walked.end);
}

const STRIPPERS = Object.freeze({ jpeg: stripJpeg, png: stripPng, webp: stripWebp, gif: stripGif });

/** { bytes, type, changed }: the same image without its location or trailing data. */
export function stripLocation(bytes) {
  if (!(bytes instanceof Uint8Array)) refuse('asset-type-refused', 'not image bytes');
  const type = sniffImage(bytes);
  if (type === null || type === 'svg') refuse('asset-type-refused', 'only PNG, JPEG, WebP and GIF images can be sent');
  const walked = WALKERS[type](bytes);
  if (walked === null) refuse('asset-type-refused', 'the image file is damaged');
  const cleaned = STRIPPERS[type](bytes, walked);
  const again = WALKERS[type](cleaned);
  if (again === null || again.end !== cleaned.length) refuse('asset-type-refused', 'the image could not be cleaned');
  if (walkedHasLocation(cleaned, again)) refuse('image-has-location', 'the location could not be removed');
  const changed = cleaned.length !== bytes.length || cleaned.some((value, index) => value !== bytes[index]);
  return { bytes: changed ? cleaned : bytes, type, changed };
}

// ---------------------------------------------------------------------------
// Image embeds in Markdown.

const REMOTE = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/iu;
const IMAGE_ATTRIBUTE = /<(?:img|source|video|audio|image|input)\b[^>]*?\s(?:srcset|poster|href|xlink:href)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/giu;

/** Every image the text embeds: [{ target, kind, raw, index }]. Code is ignored. */
export function imageEmbeds(markdown) {
  const refs = extractRefs(typeof markdown === 'string' ? markdown : '');
  return [
    ...refs.embeds.map((ref) => ({ target: ref.target, kind: 'wiki-embed', raw: ref.raw, index: ref.index })),
    ...refs.mdImages.map((ref) => ({ target: ref.target, kind: 'md-image', raw: ref.raw, index: ref.index })),
    ...refs.htmlSrcs.map((ref) => ({ target: ref.target, kind: 'html-src', raw: ref.raw, index: ref.index })),
  ].sort((a, b) => a.index - b.index);
}

/** Embeds that would load from elsewhere: http(s):, protocol-relative, data:, or any other scheme. */
export function remoteImageEmbeds(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  const found = imageEmbeds(text).filter((embed) => REMOTE.test(embed.target));
  for (const match of text.matchAll(IMAGE_ATTRIBUTE)) {
    const value = match[1] ?? match[2] ?? '';
    if (value.split(',').some((part) => REMOTE.test(part.trim()))) {
      found.push({ target: value, kind: 'html-attribute', raw: match[0], index: match.index });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}
