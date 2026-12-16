// Bundle the plugin into dist/ (main.js, manifest.json, styles.css). The Iroh
// WASM is embedded in main.js because Obsidian loads a single script.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dir, '..');
const wasm = await readFile(path.join(root, 'carrier/target/browser/carrier_bg.wasm')).catch(() => {
  throw new Error('Build the WASM first: bun run build:wasm');
});
await mkdir(path.join(root, 'build'), { recursive: true });
await writeFile(path.join(root, 'build/wasm-inline.js'), `export const WASM_BASE64 = ${JSON.stringify(wasm.toString('base64'))};\n`);
// The wasm-bindgen glue's unused fallback (`new URL('carrier_bg.wasm',
// import.meta.url)`) would make Bun inline this checkout's absolute file URL.
// The plugin always passes the WASM bytes, so give it a fixed neutral URL: the
// bundle then holds no local path and is identical from any directory.
const glue = path.join(root, 'carrier/target/browser/carrier.js');
const neutralGlueUrl = {
  name: 'neutral-glue-url',
  setup(build) {
    build.onLoad({ filter: /carrier[\\/]target[\\/]browser[\\/]carrier\.js$/ }, async (args) => {
      if (path.resolve(args.path) !== glue) return undefined;
      const source = await readFile(args.path, 'utf8');
      if (!source.includes('import.meta.url')) throw new Error('carrier.js no longer uses import.meta.url; recheck build.js');
      return { contents: source.replaceAll('import.meta.url', JSON.stringify('file:///carrier.js')), loader: 'js' };
    });
  },
};
const result = await Bun.build({ entrypoints: [path.join(root, 'src/main.js')], format: 'cjs', target: 'browser',
  external: ['obsidian'], minify: true, plugins: [neutralGlueUrl] });
if (!result.success) { for (const log of result.logs) console.error(log); process.exit(1); }
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });
const main = Buffer.from(await result.outputs[0].arrayBuffer());
const leaked = [root, encodeURI(root), os.homedir(), os.userInfo().username].filter((s) => s.length > 2)
  .find((s) => main.includes(s));
if (leaked !== undefined) throw new Error('main.js would embed a local path or username; refusing to write it');
await writeFile(path.join(dist, 'main.js'), main);
await copyFile(path.join(root, 'manifest.json'), path.join(dist, 'manifest.json'));
await copyFile(path.join(root, 'styles.css'), path.join(dist, 'styles.css'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
console.log(JSON.stringify({ wasmBytes: wasm.length, wasmSha256: sha(wasm), mainBytes: main.length, mainSha256: sha(main) }));
