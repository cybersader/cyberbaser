import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import jsQR from 'jsqr';

// Rasterize the actual SVG in a short-lived Node process and decode it
// independently of the QR encoder. Keeping sharp out of the Bun test process
// avoids Bun 1.3.11 N-API dlopen crashes when @number0/iroh is also loaded.
const PIXELS_PER_MODULE = 6;
const SHARP_MODULE = new URL('../node_modules/sharp/lib/index.js', import.meta.url).href;
const RASTER_SCRIPT = `
import sharp from ${JSON.stringify(SHARP_MODULE)};
const size = Number(process.argv[1]);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { data, info } = await sharp(Buffer.concat(chunks))
  .resize(size, size)
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true });
if (info.width !== size || info.height !== size || info.channels !== 4) {
  throw new Error(\`unexpected raster shape: \${JSON.stringify(info)}\`);
}
process.stdout.write(data);
`;

export async function decodeSvg(svg) {
  const modules = Number(svg.match(/viewBox="0 0 (\d+) \1"/u)[1]);
  const size = modules * PIXELS_PER_MODULE;
  const raster = spawnSync('node', ['--input-type=module', '-e', RASTER_SCRIPT, String(size)], {
    input: Buffer.from(svg),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (raster.error) throw raster.error;
  if (raster.status !== 0) throw new Error(`sharp rasterizer failed: ${raster.stderr?.toString()}`);
  const pixels = new Uint8ClampedArray(raster.stdout);
  expect(pixels.byteLength).toBe(size * size * 4);
  return jsQR(pixels, size, size, { inversionAttempts: 'dontInvert' })?.data ?? null;
}
