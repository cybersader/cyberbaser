import { expect } from 'bun:test';
import jsQR from 'jsqr';
import sharp from 'sharp';

// Rasterize the actual SVG and decode it independently of the QR encoder.
const PIXELS_PER_MODULE = 6;

export async function decodeSvg(svg) {
  const modules = Number(svg.match(/viewBox="0 0 (\d+) \1"/u)[1]);
  const size = modules * PIXELS_PER_MODULE;
  const { data, info } = await sharp(Buffer.from(svg))
    .resize(size, size)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: size, height: size, channels: 4 });
  expect(data.byteLength).toBe(size * size * 4);
  return jsQR(new Uint8ClampedArray(data), size, size, { inversionAttempts: 'dontInvert' })?.data ?? null;
}
