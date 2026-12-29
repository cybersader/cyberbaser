import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { checkAsset, hasLocation, MediaError, stripLocation, walkImage } from '../src/index.js';
import { exifTiff, GIF, jpeg, png, pngChunk, WEBP, webpWithExif, xmpPacket } from './fixtures.js';

const u16be = (v) => [v >>> 8, v & 255];
const u32be = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u32le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const textBytes = (s) => [...Buffer.from(s, 'latin1')];
const segment = (marker, data) => [0xff, marker, ...u16be(data.length + 2), ...data];

function jpegWithSegments(extraBefore = [], extraAfterSos = []) {
  const base = jpeg();
  const eoiAt = base.length - 2;
  return Uint8Array.from([
    base[0], base[1],
    ...extraBefore.flat(),
    ...base.subarray(2, eoiAt),
    ...extraAfterSos.flat(),
    0xff, 0xd9,
  ]);
}

function utf16beBytes(str) {
  const le = Buffer.from(str, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1];
    be[i + 1] = le[i];
  }
  return [...be];
}

function xmpSegment(payloadBytes) {
  return segment(0xe1, [...textBytes('http://ns.adobe.com/xap/1.0/\0'), ...payloadBytes]);
}

function extXmpSegments(fullPayloadBytes, splitAt, guid = '0123456789ABCDEF0123456789ABCDEF') {
  const full = Uint8Array.from(fullPayloadBytes);
  const part1 = full.subarray(0, splitAt);
  const part2 = full.subarray(splitAt);
  const make = (offset, part) => segment(0xe1, [
    ...textBytes('http://ns.adobe.com/xmp/extension/\0'),
    ...textBytes(guid),
    ...u32be(full.length),
    ...u32be(offset),
    ...part,
  ]);
  return [make(0, part1), make(splitAt, part2)];
}

function gifXmpExtension(xmpBytes) {
  const trailer = new Uint8Array(258);
  trailer[0] = 0x01;
  for (let k = 1; k <= 255; k += 1) trailer[k] = 256 - k;
  trailer[256] = 0x00;
  trailer[257] = 0x00;
  return [0x21, 0xff, 0x0b, ...textBytes('XMP DataXMP'), ...xmpBytes, ...trailer];
}

function gifWithExtension(extBytes) {
  return Uint8Array.from([...GIF.subarray(0, GIF.length - 1), ...extBytes, 0x3b]);
}

function webpWithChunks(chunks, flags) {
  const image = WEBP.subarray(12);
  const vp8x = [...textBytes('VP8X'), ...u32le(10), flags, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const body = [...textBytes('WEBP'), ...vp8x, ...chunks.flat(), ...image];
  return Uint8Array.from([...textBytes('RIFF'), ...u32le(body.length), ...body]);
}

function webpChunk(fourcc, data) {
  return [...textBytes(fourcc), ...u32le(data.length), ...data, ...(data.length % 2 ? [0] : [])];
}

function exifWithSubIfdGps() {
  // IFD0 has Orientation=6 and ExifIFD pointer (0x8769); ExifIFD has GPS pointer (0x8825).
  const entry = (tag, type, count, value) => [...u16be(tag), ...u16be(type), ...u32be(count), ...value];
  const ifd0At = 8;
  const exifIfdAt = ifd0At + 2 + 2 * 12 + 4;
  const gpsAt = exifIfdAt + 2 + 12 + 4;
  const ifd0 = [
    ...u16be(2),
    ...entry(0x0112, 3, 1, [...u16be(6), 0, 0]),
    ...entry(0x8769, 4, 1, u32be(exifIfdAt)),
    ...u32be(0),
  ];
  const exifIfd = [
    ...u16be(1),
    ...entry(0x8825, 4, 1, u32be(gpsAt)),
    ...u32be(0),
  ];
  const gpsIfd = [
    ...u16be(1),
    ...entry(0x0001, 2, 2, [0x4e, 0, 0, 0]),
    ...u32be(0),
  ];
  return Uint8Array.from([0x4d, 0x4d, ...u16be(42), ...u32be(ifd0At), ...ifd0, ...exifIfd, ...gpsIfd]);
}

function exifWithMakerNote() {
  // IFD0 has Orientation=6 and ExifIFD (0x8769); ExifIFD has ColorSpace and MakerNote (0x927c).
  const entry = (tag, type, count, value) => [...u16be(tag), ...u16be(type), ...u32be(count), ...value];
  const makerPayload = textBytes('Apple iOS\0SECRET_GPS_47_122');
  const ifd0At = 8;
  const exifIfdAt = ifd0At + 2 + 2 * 12 + 4;
  const makerAt = exifIfdAt + 2 + 2 * 12 + 4;
  const ifd0 = [
    ...u16be(2),
    ...entry(0x0112, 3, 1, [...u16be(6), 0, 0]),
    ...entry(0x8769, 4, 1, u32be(exifIfdAt)),
    ...u32be(0),
  ];
  const exifIfd = [
    ...u16be(2),
    ...entry(0x927c, 7, makerPayload.length, u32be(makerAt)),
    ...entry(0xa001, 3, 1, [...u16be(1), 0, 0]),
    ...u32be(0),
  ];
  return Uint8Array.from([0x4d, 0x4d, ...u16be(42), ...u32be(ifd0At), ...ifd0, ...exifIfd, ...makerPayload]);
}

function exifWithCyclicIfd() {
  const entry = (tag, type, count, value) => [...u16be(tag), ...u16be(type), ...u32be(count), ...value];
  const ifd0 = [...u16be(1), ...entry(0x0112, 3, 1, [...u16be(1), 0, 0]), ...u32be(8)]; // points back to IFD0
  return Uint8Array.from([0x4d, 0x4d, ...u16be(42), ...u32be(8), ...ifd0]);
}

describe('XMP encodings, namespaces, and encoding mismatches', () => {
  test('UTF-16LE and UTF-16BE XMP (with and without BOM) are detected and stripped; clean UTF-16 passes', () => {
    const dirty = xmpPacket(true);
    const clean = xmpPacket(false);
    const variants = [
      ['utf16le+bom', [...Buffer.from(`\uFEFF${dirty}`, 'utf16le')], [...Buffer.from(`\uFEFF${clean}`, 'utf16le')]],
      ['utf16le-nobom', [...Buffer.from(dirty, 'utf16le')], [...Buffer.from(clean, 'utf16le')]],
      ['utf16be+bom', utf16beBytes(`\uFEFF${dirty}`), utf16beBytes(`\uFEFF${clean}`)],
      ['utf16be-nobom', utf16beBytes(dirty), utf16beBytes(clean)],
    ];
    for (const [, dirtyBytes, cleanBytes] of variants) {
      const badJpg = jpegWithSegments([xmpSegment(dirtyBytes)]);
      expect(hasLocation(badJpg)).toBe(true);
      expect(checkAsset('a/p.jpg', badJpg)).toEqual({ ok: false, code: 'image-has-location' });
      const stripped = stripLocation(badJpg);
      expect(stripped.changed).toBe(true);
      expect(checkAsset('a/p.jpg', stripped.bytes)).toMatchObject({ ok: true });

      const goodJpg = jpegWithSegments([xmpSegment(cleanBytes)]);
      expect(hasLocation(goodJpg)).toBe(false);
      expect(checkAsset('a/p.jpg', goodJpg)).toMatchObject({ ok: true });
      expect(stripLocation(goodJpg).changed).toBe(false);
    }

    // Also in PNG iTXt, WebP XMP, and GIF XMP DataXMP.
    const utf16Dirty = utf16beBytes(`\uFEFF${dirty}`);
    const pngBad = png({ extra: [pngChunk('iTXt', [...textBytes('XML:com.adobe.xmp\0'), 0, 0, 0, 0, ...utf16Dirty])] });
    expect(checkAsset('a/p.png', pngBad)).toEqual({ ok: false, code: 'image-has-location' });
    expect(checkAsset('a/p.png', stripLocation(pngBad).bytes)).toMatchObject({ ok: true });

    const webpBad = webpWithChunks([webpChunk('XMP ', utf16Dirty)], 0x04);
    expect(checkAsset('a/p.webp', webpBad)).toEqual({ ok: false, code: 'image-has-location' });
    expect(checkAsset('a/p.webp', stripLocation(webpBad).bytes)).toMatchObject({ ok: true });

    const gifSubBlocked = (payload) => {
      const blocks = [];
      for (let i = 0; i < payload.length; i += 255) {
        const part = payload.slice(i, i + 255);
        blocks.push(part.length, ...part);
      }
      return [0x21, 0xff, 0x0b, ...textBytes('XMP DataXMP'), ...blocks, 0x00];
    };
    const gifBadUtf16 = gifWithExtension(gifSubBlocked(utf16Dirty));
    expect(checkAsset('a/p.gif', gifBadUtf16)).toEqual({ ok: false, code: 'image-has-location' });
    expect(checkAsset('a/p.gif', stripLocation(gifBadUtf16).bytes)).toMatchObject({ ok: true });

    const gifBadMagic = gifWithExtension(gifXmpExtension(textBytes(dirty)));
    expect(checkAsset('a/p.gif', gifBadMagic)).toEqual({ ok: false, code: 'image-has-location' });
    expect(checkAsset('a/p.gif', stripLocation(gifBadMagic).bytes)).toMatchObject({ ok: true });

    // Unframed UTF-16 inside a GIF magic-trailer extension breaks GIF sub-block framing with NUL bytes: fails closed.
    const gifUnframedUtf16 = gifWithExtension(gifXmpExtension(utf16Dirty));
    expect(hasLocation(gifUnframedUtf16)).toBe(true);
    expect(checkAsset('a/p.gif', gifUnframedUtf16).ok).toBe(false);
  });

  test('XMP declaring one encoding while using another fails closed and is dropped on clean', () => {
    const utf8DeclaringUtf16 = Buffer.from(
      '<?xml version="1.0" encoding="UTF-16"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:ColorSpace="1"/></rdf:RDF></x:xmpmeta>',
      'utf8',
    );
    const utf16DeclaringUtf8 = Buffer.from(
      '\uFEFF<?xml version="1.0" encoding="UTF-8"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:ColorSpace="1"/></rdf:RDF></x:xmpmeta>',
      'utf16le',
    );
    const bomMismatch = Uint8Array.from([0xff, 0xfe, ...Buffer.from(xmpPacket(false), 'utf8')]);
    const mixedEnc = Uint8Array.from([...Buffer.from('<?xpacket begin=""?>', 'utf8'), ...Buffer.from(xmpPacket(false), 'utf16le')]);
    const utf32 = Uint8Array.from([0x00, 0x00, 0xfe, 0xff, 0, 0, 0, 0x3c]);

    for (const payload of [utf8DeclaringUtf16, utf16DeclaringUtf8, bomMismatch, mixedEnc, utf32]) {
      const photo = jpegWithSegments([xmpSegment([...payload])]);
      expect(hasLocation(photo)).toBe(true);
      expect(checkAsset('a/p.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
      const cleaned = stripLocation(photo);
      expect(cleaned.changed).toBe(true);
      expect(checkAsset('a/p.jpg', cleaned.bytes)).toMatchObject({ ok: true });
    }
  });

  test('UTF-8 XMP with alternate namespace prefixes and IPTC/geo location fields is detected and stripped', () => {
    const cases = [
      'xmlns:p="http://ns.adobe.com/photoshop/1.0/" p:City="Seattle"',
      'xmlns:p="http://ns.adobe.com/photoshop/1.0/" p:State="WA"',
      'xmlns:p="http://ns.adobe.com/photoshop/1.0/" p:Country="United States"',
      'xmlns:ic="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" ic:CountryCode="US"',
      'xmlns:ic="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" ic:Sublocation="Ballard"',
      'xmlns:ic="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" ic:Location="Home Office"',
      'xmlns:ie="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" ie:ProvinceState="Washington"',
      'xmlns:e="http://ns.adobe.com/exif/1.0/" e:GPSLatitude="47,36.0N"',
      'xmlns:geo="http://www.w3.org/2003/01/geo/wgs84_pos#" geo:lat="47.6062" geo:long="-122.3321"',
    ];
    for (const attrs of cases) {
      const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description ${attrs}/></rdf:RDF></x:xmpmeta>`;
      const photo = jpeg({ xmp });
      expect(hasLocation(photo)).toBe(true);
      expect(checkAsset('a/p.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
      expect(checkAsset('a/p.jpg', stripLocation(photo).bytes)).toMatchObject({ ok: true });
    }

    // Element form with default namespace and custom prefix.
    const elemXmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description><City xmlns="http://ns.adobe.com/photoshop/1.0/">Seattle</City></rdf:Description></rdf:RDF></x:xmpmeta>';
    expect(checkAsset('a/p.jpg', jpeg({ xmp: elemXmp }))).toEqual({ ok: false, code: 'image-has-location' });

    // Clean custom-prefix photoshop metadata with no location passes unchanged.
    const cleanCustom = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:p="http://ns.adobe.com/photoshop/1.0/" p:ColorMode="3"/></rdf:RDF></x:xmpmeta>';
    const cleanPhoto = jpeg({ xmp: cleanCustom });
    expect(checkAsset('a/p.jpg', cleanPhoto)).toMatchObject({ ok: true });
    expect(stripLocation(cleanPhoto).changed).toBe(false);
  });

  test('Extended XMP split across JPEG extension segments mid-field-name is detected and dropped', () => {
    const extDoc = xmpPacket(true);
    const splitAt = extDoc.indexOf('GPSLatitude') + 5; // splits "GPSLa" | "titude"
    const photo = jpegWithSegments([
      xmpSegment(textBytes(xmpPacket(false))),
      ...extXmpSegments(textBytes(extDoc), splitAt),
    ]);
    expect(hasLocation(photo)).toBe(true);
    expect(checkAsset('a/p.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
    const cleaned = stripLocation(photo);
    expect(cleaned.changed).toBe(true);
    expect(checkAsset('a/p.jpg', cleaned.bytes)).toMatchObject({ ok: true });
    expect(Buffer.from(cleaned.bytes).toString('latin1')).not.toContain('xmp/extension');

    // UTF-16LE Extended XMP split mid-code-unit.
    const utf16Ext = Buffer.from(`\uFEFF${extDoc}`, 'utf16le');
    const utf16Photo = jpegWithSegments(extXmpSegments(utf16Ext, Math.floor(utf16Ext.length / 2) | 1));
    expect(hasLocation(utf16Photo)).toBe(true);
    expect(checkAsset('a/p.jpg', stripLocation(utf16Photo).bytes)).toMatchObject({ ok: true });

    // Clean complete Extended XMP passes unchanged.
    const cleanExt = textBytes(xmpPacket(false));
    const cleanPhoto = jpegWithSegments(extXmpSegments(cleanExt, 30));
    expect(checkAsset('a/p.jpg', cleanPhoto)).toMatchObject({ ok: true });
    expect(stripLocation(cleanPhoto).changed).toBe(false);
  });
});

describe('Exif sub-directories, MakerNote, APP13 IPTC, and PNG compressed text', () => {
  test('GPS inside ExifIFD (0x8769) and MakerNote (0x927c) are detected and stripped while keeping Orientation', () => {
    const orientationTag = Buffer.from([0x01, 0x12, 0x00, 0x03, 0, 0, 0, 1, 0, 6]).toString('latin1');
    for (const exif of [exifWithSubIfdGps(), exifWithMakerNote()]) {
      const photo = jpeg({ exif });
      expect(hasLocation(photo)).toBe(true);
      expect(checkAsset('a/p.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
      const cleaned = stripLocation(photo);
      expect(cleaned.changed).toBe(true);
      expect(checkAsset('a/p.jpg', cleaned.bytes)).toMatchObject({ ok: true });
      const latin = Buffer.from(cleaned.bytes).toString('latin1');
      expect(latin).toContain(orientationTag);
      expect(latin).not.toContain('SECRET_GPS_47_122');
    }

    // Cyclic IFD fails closed and drops the unreadable Exif segment cleanly.
    const cyclic = jpeg({ exif: exifWithCyclicIfd() });
    expect(hasLocation(cyclic)).toBe(true);
    expect(checkAsset('a/p.jpg', cyclic)).toEqual({ ok: false, code: 'image-has-location' });
    expect(checkAsset('a/p.jpg', stripLocation(cyclic).bytes)).toMatchObject({ ok: true });
  });

  test('JPEG APP13 IPTC is refused and dropped while keeping ICC_PROFILE and Orientation byte-for-byte', () => {
    const iccPayload = [...textBytes('ICC_PROFILE\0'), 1, 1, 0xde, 0xad, 0xbe, 0xef];
    const iccSeg = segment(0xe2, iccPayload);
    const app13Seg = segment(0xed, [...textBytes('Photoshop 3.0\0'), ...textBytes('8BIM'), 0x04, 0x04, 0, 0, 0, 0, 0, 12, ...textBytes('\x1c\x02\x5a\x00\x07Seattle')]);
    const photo = jpegWithSegments([
      segment(0xe1, [...textBytes('Exif\0\0'), ...exifTiff({ gps: false })]),
      iccSeg,
      app13Seg,
    ]);
    expect(hasLocation(photo)).toBe(true);
    expect(checkAsset('a/p.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
    const cleaned = stripLocation(photo);
    expect(cleaned.changed).toBe(true);
    expect(checkAsset('a/p.jpg', cleaned.bytes)).toMatchObject({ ok: true });
    expect(Buffer.from(cleaned.bytes).includes(Buffer.from(iccSeg))).toBe(true);
    expect(Buffer.from(cleaned.bytes).includes(Buffer.from('Seattle'))).toBe(false);
  });

  test('PNG compressed text chunks (zTXt and compressed iTXt) with any keyword are refused and dropped while keeping iCCP', () => {
    const iccp = pngChunk('iCCP', [...textBytes('sRGB\0'), 0, ...deflateSync(Buffer.from('profile-bytes'))]);
    const ztxtComment = pngChunk('zTXt', [...textBytes('Comment\0'), 0, ...deflateSync(Buffer.from('GPSLatitude=47.6'))]);
    const itxtCompressed = pngChunk('iTXt', [...textBytes('Description\0'), 1, 0, 0, 0, ...deflateSync(Buffer.from('Seattle'))]);
    const rawIptc = pngChunk('tEXt', [...textBytes('Raw profile type iptc\0'), ...textBytes('iptc-hex')]);
    const software = pngChunk('tEXt', [...textBytes('Software\0Quartz')]);

    for (const badChunk of [ztxtComment, itxtCompressed, rawIptc]) {
      const img = png({ extra: [iccp, software, badChunk] });
      expect(checkAsset('a/p.png', img)).toEqual({ ok: false, code: 'image-has-location' });
      const cleaned = stripLocation(img);
      expect(cleaned.changed).toBe(true);
      expect(checkAsset('a/p.png', cleaned.bytes)).toMatchObject({ ok: true });
      expect(Buffer.from(cleaned.bytes).includes(Buffer.from(iccp))).toBe(true);
      expect(Buffer.from(cleaned.bytes).includes(Buffer.from(software))).toBe(true);
    }
  });
});

describe('bounded parsing and seeded fuzz/mutation checks', () => {
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test('seeded random and truncated inputs never crash or hang', () => {
    const rand = mulberry32(20261229);
    const prefixes = [
      ['a.jpg', [0xff, 0xd8, 0xff]],
      ['a.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
      ['a.webp', [...textBytes('RIFF'), 40, 0, 0, 0, ...textBytes('WEBP')]],
      ['a.gif', [...textBytes('GIF89a')]],
    ];
    const started = performance.now();
    for (let i = 0; i < 400; i += 1) {
      const [name, prefix] = prefixes[i % prefixes.length];
      const len = Math.floor(rand() * 240);
      const buf = new Uint8Array(prefix.length + len);
      buf.set(prefix);
      for (let k = prefix.length; k < buf.length; k += 1) buf[k] = Math.floor(rand() * 256);
      walkImage(name.split('.')[1], buf);
      hasLocation(buf);
      const res = checkAsset(name, buf);
      expect(typeof res.ok).toBe('boolean');
      try { stripLocation(buf); } catch (error) { expect(error).toBeInstanceOf(MediaError); }
    }
    // Truncations of every valid sample.
    const samples = [
      ['a.jpg', jpeg({ exif: exifTiff(), xmp: xmpPacket(true) })],
      ['a.png', png({ extra: [pngChunk('eXIf', [...exifTiff()])] })],
      ['a.webp', webpWithExif(exifTiff())],
      ['a.gif', gifWithExtension(gifXmpExtension(textBytes(xmpPacket(true))))],
    ];
    for (const [name, full] of samples) {
      for (let cut = 0; cut < full.length; cut += Math.max(1, Math.floor(full.length / 40))) {
        const slice = full.subarray(0, cut);
        expect(checkAsset(name, slice).ok).toBe(false);
        expect(hasLocation(slice)).toBe(true);
      }
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test('moving a location marker around inside a valid file never passes checkAsset', () => {
    const exifSeg = segment(0xe1, [...textBytes('Exif\0\0'), ...exifTiff()]);
    const utf16XmpSeg = xmpSegment([...Buffer.from(`\uFEFF${xmpPacket(true)}`, 'utf16le')]);
    const base = jpeg();
    const eoiAt = base.length - 2;
    const positions = [
      // Before tables (standard)
      Uint8Array.from([0xff, 0xd8, ...exifSeg, ...base.subarray(2)]),
      // Preceded by 0xFF fill bytes
      Uint8Array.from([0xff, 0xd8, 0xff, 0xff, ...exifSeg, ...base.subarray(2)]),
      // Placed after SOS scan data (progressive-style)
      Uint8Array.from([...base.subarray(0, eoiAt), ...exifSeg, 0xff, 0xd9]),
      // After stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 inside scan data
      Uint8Array.from([...base.subarray(0, eoiAt), 0xff, 0x00, 0xff, 0xd0, 0x12, ...utf16XmpSeg, 0xff, 0xd9]),
    ];
    for (const mutated of positions) {
      expect(hasLocation(mutated)).toBe(true);
      expect(checkAsset('a/moved.jpg', mutated)).toEqual({ ok: false, code: 'image-has-location' });
      const cleaned = stripLocation(mutated);
      expect(checkAsset('a/moved.jpg', cleaned.bytes)).toMatchObject({ ok: true });
    }
  });
});
