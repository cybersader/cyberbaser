import { expect, test } from 'bun:test';
import { checkPublicFile } from '../src/publisher/public-deploy/leak-check.js';
import { exifTiff, GIF, jpeg } from '../../../packages/media-check/test/fixtures.js';

const policy = { publicBaseUrl: 'https://cyberchief.example/', ownerOrigins: ['http://100.70.1.2:4317'] };
const u16be = (v) => [v >>> 8, v & 255];
const segment = (marker, data) => [0xff, marker, ...u16be(data.length + 2), ...data];

test('public leak check must refuse JPEG Exif and COM metadata placed after the first scan (SOS)', () => {
  const base = jpeg();
  const eoiAt = base.length - 2; // ends with FF D9
  const exifSegment = segment(0xe1, [...Buffer.from('Exif\0\0', 'latin1'), ...exifTiff()]);
  const comSegment = segment(0xfe, [...Buffer.from('Owner Home Camera', 'latin1')]);
  const postSosExif = Buffer.from([...base.subarray(0, eoiAt), ...exifSegment, 0xff, 0xd9]);
  const postSosCom = Buffer.from([...base.subarray(0, eoiAt), ...comSegment, 0xff, 0xd9]);

  expect(() => checkPublicFile('img/progressive-exif.jpg', postSosExif, policy))
    .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
  expect(() => checkPublicFile('img/progressive-com.jpg', postSosCom, policy))
    .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
});

test('public leak check must refuse JPEG Extended XMP segments (http://ns.adobe.com/xmp/extension/)', () => {
  const base = jpeg();
  const extXmp = segment(0xe1, [
    ...Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1'),
    ...Buffer.from('0'.repeat(32), 'latin1'),
    0, 0, 0, 64, 0, 0, 0, 0,
    ...Buffer.from('exif:GPSLatitude="47,36.0N" dc:creator="Owner Name"', 'latin1'),
  ]);
  const withExtXmp = Buffer.from([base[0], base[1], ...extXmp, ...base.subarray(2)]);
  expect(() => checkPublicFile('img/ext-xmp.jpg', withExtXmp, policy))
    .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
});

test('public leak check must refuse GIF comment extensions carrying author or location text', () => {
  const commentText = Buffer.from('Author: Owner Name, Home Office', 'latin1');
  const commentExt = [0x21, 0xfe, commentText.length, ...commentText, 0x00];
  const gifWithComment = Buffer.from([...GIF.subarray(0, GIF.length - 1), ...commentExt, 0x3b]);
  expect(() => checkPublicFile('img/comment.gif', gifWithComment, policy))
    .toThrow(expect.objectContaining({ code: 'leak-file-metadata' }));
});
