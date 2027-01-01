import { expect, test } from 'bun:test';
import { checkAsset, hasLocation, stripLocation } from '../src/index.js';
import { jpeg, xmpPacket } from './fixtures.js';

const u16be = (v) => [v >>> 8, v & 255];
const u32be = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const segment = (marker, data) => [0xff, marker, ...u16be(data.length + 2), ...data];

function jpegWithRawSegments(extraSegments) {
  const base = jpeg();
  return Uint8Array.from([base[0], base[1], ...extraSegments.flat(), ...base.subarray(2)]);
}

function exifWithGpsInIfd2() {
  const entry = (tag, type, count, value) => [...u16be(tag), ...u16be(type), ...u32be(count), ...value];
  const ifd0At = 8;
  const ifd1At = ifd0At + 2 + 12 + 4;
  const ifd2At = ifd1At + 2 + 12 + 4;
  const gpsAt = ifd2At + 2 + 12 + 4;
  const ifd0 = [...u16be(1), ...entry(0x0112, 3, 1, [...u16be(6), 0, 0]), ...u32be(ifd1At)];
  const ifd1 = [...u16be(1), ...entry(0x0112, 3, 1, [...u16be(1), 0, 0]), ...u32be(ifd2At)];
  const ifd2 = [...u16be(1), ...entry(0x8825, 4, 1, u32be(gpsAt)), ...u32be(0)];
  const gpsIfd = [...u16be(1), ...entry(0x0001, 2, 2, [0x4e, 0, 0, 0]), ...u32be(0)];
  return Uint8Array.from([0x4d, 0x4d, ...u16be(42), ...u32be(ifd0At), ...ifd0, ...ifd1, ...ifd2, ...gpsIfd]);
}

test('UTF-16LE XMP GPS coordinates must be detected by checkAsset and removed by stripLocation', () => {
  const utf16Xmp = Buffer.from(`\uFEFF${xmpPacket(true)}`, 'utf16le');
  const photo = jpegWithRawSegments([
    segment(0xe1, [...Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), ...utf16Xmp]),
  ]);
  expect(hasLocation(photo)).toBe(true);
  expect(checkAsset('a/photo.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
  const cleaned = stripLocation(photo);
  expect(cleaned.changed).toBe(true);
  expect(Buffer.from(cleaned.bytes).includes(Buffer.from('GPSLatitude', 'utf16le'))).toBe(false);
});

test('Exif GPS directory referenced from TIFF IFD2 must be detected and stripped', () => {
  const photo = jpeg({ exif: exifWithGpsInIfd2() });
  expect(hasLocation(photo)).toBe(true);
  expect(checkAsset('a/photo.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
  const cleaned = stripLocation(photo);
  expect(cleaned.changed).toBe(true);
});

test('IPTC-in-XMP location fields (photoshop:City / Iptc4xmpCore:Location) must be detected and stripped', () => {
  const xmp = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" photoshop:City="Seattle" Iptc4xmpCore:Location="Home Office"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  const photo = jpeg({ xmp });
  expect(hasLocation(photo)).toBe(true);
  expect(checkAsset('a/photo.jpg', photo)).toEqual({ ok: false, code: 'image-has-location' });
});
