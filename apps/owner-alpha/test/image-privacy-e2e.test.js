import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { checkAsset, hasLocation, stripLocation } from '../../../packages/media-check/src/index.js';
import { exifTiff, GIF, jpeg, png, pngChunk, WEBP, xmpPacket } from '../../../packages/media-check/test/fixtures.js';
import { checkPublicFile } from '../src/publisher/public-deploy/leak-check.js';
import { fileMetadata, isHarmlessToolComment } from '../src/publisher/public-deploy/metadata.js';

const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://100.70.1.2:4317'] };
const u16be = (v) => [v >>> 8, v & 255];
const u32be = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const u32le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const textBytes = (s) => [...Buffer.from(s, 'latin1')];
const segment = (marker, data) => [0xff, marker, ...u16be(data.length + 2), ...data];

// Made-up pictures stored with the tests, so running them needs no image library.
const stored = JSON.parse(readFileSync(new URL('./fixtures/image-privacy-samples.json', import.meta.url), 'utf8'));
const samples = Object.fromEntries(Object.entries(stored).filter(([name]) => name !== '_')
  .map(([name, text]) => [name, new Uint8Array(Buffer.from(text, 'base64'))]));
// Decoding the pictures as well is a second opinion for computers that have Pillow.
const hasPillow = (() => {
  try { execFileSync('python3', ['-c', 'from PIL import Image'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

/** Everything except metadata, so two files with equal results hold the same picture and colour profile. */
function pictureBytes(ext, bytes) {
  if (ext === 'jpg') {
    const exifAt = Buffer.from(bytes).indexOf(Buffer.from('Exif\0\0', 'latin1'));
    if (exifAt < 0) return Buffer.from(bytes);
    const start = exifAt - 4;
    const end = start + 2 + ((bytes[start + 2] << 8) | bytes[start + 3]);
    return Buffer.concat([bytes.subarray(0, start), bytes.subarray(end)]);
  }
  if (ext !== 'webp') return Buffer.from(bytes);
  const kept = [];
  for (let i = 12; i < bytes.length;) {
    const end = i + 8 + Buffer.from(bytes).readUInt32LE(i + 4);
    if (Buffer.from(bytes.subarray(i, i + 4)).toString('latin1') !== 'VP8X') kept.push(bytes.subarray(i, end));
    i = end + ((end - i) % 2);
  }
  return Buffer.concat(kept);
}

function pillowInspect(bytes) {
  const script = `
import base64, io, json, sys
from PIL import Image
data = sys.stdin.buffer.read()
im = Image.open(io.BytesIO(data))
pixels = im.convert("RGB").tobytes()
icc = im.info.get("icc_profile") or b""
orient = im.getexif().get(0x0112)
print(json.dumps({
    "pixels": base64.b64encode(pixels).decode("ascii"),
    "icc": base64.b64encode(icc).decode("ascii"),
    "orientation": orient,
    "size": list(im.size),
}))
`;
  const parsed = JSON.parse(execFileSync('python3', ['-c', script], { input: Buffer.from(bytes), encoding: 'utf8' }));
  return {
    pixels: Buffer.from(parsed.pixels, 'base64'),
    icc: Buffer.from(parsed.icc, 'base64'),
    orientation: parsed.orientation,
    size: parsed.size,
  };
}

function insertJpegBeforeEoi(jpegBytes, extraSegments) {
  const eoiAt = jpegBytes.length - 2;
  return Uint8Array.from([...jpegBytes.subarray(0, eoiAt), ...extraSegments.flat(), 0xff, 0xd9]);
}

function insertJpegAfterSoi(jpegBytes, extraSegments) {
  return Uint8Array.from([jpegBytes[0], jpegBytes[1], ...extraSegments.flat(), ...jpegBytes.subarray(2)]);
}

function insertPngBeforeIend(pngBytes, extraChunks) {
  const iendStart = pngBytes.length - 12;
  return Uint8Array.from([...pngBytes.subarray(0, iendStart), ...extraChunks.flat(), ...pngBytes.subarray(iendStart)]);
}

function insertGifBeforeTrailer(gifBytes, extBytes) {
  return Uint8Array.from([...gifBytes.subarray(0, gifBytes.length - 1), ...extBytes, 0x3b]);
}

function gifCommentExtension(text) {
  const raw = Buffer.from(text, 'utf8');
  const blocks = [];
  for (let i = 0; i < raw.length; i += 255) {
    const slice = raw.subarray(i, i + 255);
    blocks.push(slice.length, ...slice);
  }
  return [0x21, 0xfe, ...blocks, 0x00];
}

function gifXmpExtension(xmpText) {
  const trailer = new Uint8Array(258);
  trailer[0] = 0x01;
  for (let k = 1; k <= 255; k += 1) trailer[k] = 256 - k;
  trailer[256] = 0x00;
  trailer[257] = 0x00;
  return [0x21, 0xff, 0x0b, ...textBytes('XMP DataXMP'), ...Buffer.from(xmpText, 'utf8'), ...trailer];
}

function webpWithMeta(webpBytes, { exif = null, xmp = null } = {}) {
  const chunks = [];
  let flags = 0;
  let i = 12;
  while (i < webpBytes.length) {
    const type = Buffer.from(webpBytes.subarray(i, i + 4)).toString('latin1');
    const size = webpBytes[i + 4] | (webpBytes[i + 5] << 8) | (webpBytes[i + 6] << 16) | (webpBytes[i + 7] << 24);
    const end = i + 8 + size + (size % 2);
    if (type !== 'VP8X') chunks.push([...webpBytes.subarray(i, end)]);
    else flags = webpBytes[i + 8];
    i = end;
  }
  const widthMinus1 = 31;
  const heightMinus1 = 23;
  if (exif) {
    flags |= 0x08;
    chunks.push([...textBytes('EXIF'), ...u32le(exif.length), ...exif, ...(exif.length % 2 ? [0] : [])]);
  }
  if (xmp) {
    flags |= 0x04;
    chunks.push([...textBytes('XMP '), ...u32le(xmp.length), ...xmp, ...(xmp.length % 2 ? [0] : [])]);
  }
  const vp8x = [
    ...textBytes('VP8X'), ...u32le(10),
    flags, 0, 0, 0,
    widthMinus1 & 255, (widthMinus1 >>> 8) & 255, (widthMinus1 >>> 16) & 255,
    heightMinus1 & 255, (heightMinus1 >>> 8) & 255, (heightMinus1 >>> 16) & 255,
  ];
  const body = [...textBytes('WEBP'), ...vp8x, ...chunks.flat()];
  return Uint8Array.from([...textBytes('RIFF'), ...u32le(body.length), ...body]);
}

describe('pixel-identical cleaning across real baseline JPEG, progressive JPEG, PNG, WebP and GIF', () => {
  test('decoded pixels, orientation and ICC colour profile survive stripLocation byte-for-byte', () => {
    for (const [ext, cleanBytes] of [
      ['jpg', samples.jpg_base],
      ['jpg', samples.jpg_prog],
      ['png', samples.png],
      ['webp', samples.webp],
      ['gif', samples.gif],
    ]) {
      expect(checkAsset(`a/clean.${ext}`, cleanBytes)).toMatchObject({ ok: true });
      expect(stripLocation(cleanBytes).changed).toBe(false);
      expect(fileMetadata(ext, cleanBytes)).toBeNull();
    }

    const exifSeg = segment(0xe1, [...textBytes('Exif\0\0'), ...exifTiff()]);
    const xmpSeg = segment(0xe1, [...textBytes('http://ns.adobe.com/xap/1.0/\0'), ...Buffer.from(`\uFEFF${xmpPacket(true)}`, 'utf16le')]);
    const app13Seg = segment(0xed, [...textBytes('Photoshop 3.0\0'), ...textBytes('8BIM'), 0x04, 0x04, 0, 0, 0, 0, 0, 0]);

    const dirtyCases = [
      ['baseline.jpg', 'jpg', insertJpegAfterSoi(samples.jpg_base, [exifSeg, xmpSeg, app13Seg]), samples.jpg_base, true, true],
      ['progressive.jpg', 'jpg', insertJpegBeforeEoi(insertJpegAfterSoi(samples.jpg_prog, [exifSeg]), [xmpSeg, app13Seg]), samples.jpg_prog, true, true],
      ['sample.png', 'png', insertPngBeforeIend(samples.png, [pngChunk('eXIf', [...exifTiff()])]), samples.png, false, true],
      ['sample.webp', 'webp', webpWithMeta(samples.webp, { exif: exifTiff(), xmp: Buffer.from(xmpPacket(true), 'utf8') }), samples.webp, false, true],
      ['sample.gif', 'gif', insertGifBeforeTrailer(samples.gif, gifXmpExtension(xmpPacket(true))), samples.gif, false, false],
    ];

    for (const [name, ext, dirty, cleanRef, expectOrientation, expectIcc] of dirtyCases) {
      expect(hasLocation(dirty)).toBe(true);
      expect(checkAsset(`img/${name}`, dirty)).toEqual({ ok: false, code: 'image-has-location' });
      const cleaned = stripLocation(dirty);
      expect(cleaned.changed).toBe(true);
      expect(checkAsset(`img/${name}`, cleaned.bytes)).toMatchObject({ ok: true });

      expect(pictureBytes(ext, cleaned.bytes).equals(pictureBytes(ext, cleanRef))).toBe(true);
      // The Exif block stays when it holds the orientation, so the picture is not shown sideways.
      expect(Buffer.from(cleaned.bytes).includes('Exif\0\0', 0, 'latin1')).toBe(expectOrientation);
      if (!hasPillow) continue;
      const before = pillowInspect(cleanRef);
      const after = pillowInspect(cleaned.bytes);
      expect(after.pixels.equals(before.pixels)).toBe(true);
      expect(after.size).toEqual([32, 24]);
      if (expectIcc) {
        expect(before.icc.length).toBeGreaterThan(100);
        expect(after.icc.equals(before.icc)).toBe(true);
      }
      if (expectOrientation) {
        expect(after.orientation).toBe(6);
      }
    }
  });

  test('progressive JPEG with post-SOS metadata and trailing bytes is refused; clean progressive JPEG passes', () => {
    const progJpg = samples.jpg_prog;
    expect(() => checkPublicFile('img/prog-clean.jpg', progJpg, policy)).not.toThrow();

    // Harmless tool comment placed after SOS still passes.
    const progGimp = insertJpegBeforeEoi(progJpg, [segment(0xfe, textBytes('Created with GIMP'))]);
    expect(() => checkPublicFile('img/prog-gimp.jpg', progGimp, policy)).not.toThrow();

    // Exif, Extended XMP, APP13, or personal comment after SOS is refused.
    const progExif = insertJpegBeforeEoi(progJpg, [segment(0xe1, [...textBytes('Exif\0\0'), ...exifTiff({ gps: false })])]);
    const progExtXmp = insertJpegBeforeEoi(progJpg, [segment(0xe1, [
      ...textBytes('http://ns.adobe.com/xmp/extension/\0'),
      ...textBytes('0'.repeat(32)), ...u32be(20), ...u32be(0), ...textBytes('exif:ColorSpace="1" '),
    ])]);
    const progBadCom = insertJpegBeforeEoi(progJpg, [segment(0xfe, textBytes('Created with GIMP by Alice'))]);
    const progTrailing = Uint8Array.from([...progJpg, ...textBytes('trailing-secret')]);

    for (const [file, bytes] of [
      ['img/prog-exif.jpg', progExif],
      ['img/prog-extxmp.jpg', progExtXmp],
      ['img/prog-badcom.jpg', progBadCom],
      ['img/prog-trailing.jpg', progTrailing],
    ]) {
      expect(() => checkPublicFile(file, bytes, policy)).toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    }
  });
});

describe('public-deploy metadata.js: harmless tool comments, GIF, trailing data, owner messages, and fuzzing', () => {
  test('harmless tool-credit comment rule allows known tool credits and refuses names, places and free text', () => {
    const baseJpg = jpeg();
    const baseGif = GIF;
    const basePng = png();

    const allowed = [
      'Created with GIMP',
      'Created with GIMP\n',
      'Created with The GIMP',
      'Created with GIMP 2.10.38',
      'Generated by ImageMagick 7.1.1',
      'Optimized with oxipng',
      'CREATOR: gd-jpeg v1.0 (using IJG JPEG v62), quality = 90',
    ];
    for (const comment of allowed) {
      expect(isHarmlessToolComment(Buffer.from(comment, 'utf8'))).toBe(true);
      expect(() => checkPublicFile('img/a.jpg', insertJpegAfterSoi(baseJpg, [segment(0xfe, [...Buffer.from(comment, 'utf8')])]), policy)).not.toThrow();
      expect(() => checkPublicFile('img/a.gif', insertGifBeforeTrailer(baseGif, gifCommentExtension(comment)), policy)).not.toThrow();
      expect(() => checkPublicFile('img/a.png', insertPngBeforeIend(basePng, [pngChunk('tEXt', [...textBytes('Comment\0'), ...Buffer.from(comment, 'utf8')])]), policy)).not.toThrow();
    }

    const refused = [
      'Created with GIMP by Alice',
      'Created with GIMP in Seattle',
      'Owner Home Camera',
      'Author: Owner Name, Home Office',
      'Seattle, WA',
      'Alice Smith',
      'Created with MyCustomTool',
      'Created with GIMP\nAuthor: Alice',
      '',
    ];
    for (const comment of refused) {
      expect(isHarmlessToolComment(Buffer.from(comment, 'utf8'))).toBe(false);
      expect(() => checkPublicFile('img/a.jpg', insertJpegAfterSoi(baseJpg, [segment(0xfe, [...Buffer.from(comment, 'utf8')])]), policy))
        .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
      expect(() => checkPublicFile('img/a.gif', insertGifBeforeTrailer(baseGif, gifCommentExtension(comment)), policy))
        .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
      expect(() => checkPublicFile('img/a.png', insertPngBeforeIend(basePng, [pngChunk('tEXt', [...textBytes('Comment\0'), ...Buffer.from(comment, 'utf8')])]), policy))
        .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    }

    // GIF XMP and trailing bytes across formats are refused.
    expect(() => checkPublicFile('img/xmp.gif', insertGifBeforeTrailer(baseGif, gifXmpExtension(xmpPacket(false))), policy))
      .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/trail.gif', Uint8Array.from([...baseGif, 0x41]), policy))
      .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/trail.png', Uint8Array.from([...basePng, 0x41]), policy))
      .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
    expect(() => checkPublicFile('img/trail.webp', Uint8Array.from([...WEBP, 0x41]), policy))
      .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
  });

  test('owner-facing messages name the file and explain what to do in plain words', () => {
    const badGif = insertGifBeforeTrailer(GIF, gifCommentExtension('Taken at Home Office'));
    let caught;
    try { checkPublicFile('photos/trip.gif', badGif, policy); } catch (error) { caught = error; }
    expect(caught?.code).toBe('leak-file-metadata');
    expect(caught?.message).toContain('photos/trip.gif');
    expect(caught?.message).toContain('comment');
    expect(caught?.message).toContain('publish again');

    const badJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, ...textBytes('Exif\0\0')]);
    try { checkPublicFile('photos/broken.jpg', badJpg, policy); } catch (error) { caught = error; }
    expect(caught?.code).toBe('leak-file-metadata');
    expect(caught?.message).toContain('photos/broken.jpg');
    expect(caught?.message).toContain('Re-export');
  });

  test('seeded fuzz check on fileMetadata never crashes or hangs', () => {
    let seed = 987654321;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const started = performance.now();
    const exts = ['jpg', 'png', 'webp', 'gif'];
    for (let i = 0; i < 400; i += 1) {
      const ext = exts[i % exts.length];
      const len = Math.floor(rand() * 200);
      const bytes = new Uint8Array(len);
      for (let k = 0; k < len; k += 1) bytes[k] = Math.floor(rand() * 256);
      const res = fileMetadata(ext, bytes);
      expect(res === null || typeof res === 'string').toBe(true);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
