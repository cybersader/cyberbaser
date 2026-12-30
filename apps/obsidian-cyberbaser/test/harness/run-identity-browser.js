// Run with Bun; uses the repository docs' Playwright/Chromium test tooling.
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';
import { pinVector } from './pin-conformance.js';

const bundle = await Bun.build({
  entrypoints: [fileURLToPath(new URL('./identity-browser-entry.js', import.meta.url))], target: 'browser', format: 'esm',
});
if (!bundle.success) throw new Error('identity browser fixture failed to bundle');
const script = await bundle.outputs[0].text();
const origin = 'https://identity-fixture.invalid';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', (route) => {
    switch (route.request().url()) {
      case `${origin}/`: return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Owner identity fixture</title>' });
      case `${origin}/fixture.js`: return route.fulfill({ contentType: 'text/javascript', body: script });
      default: return route.abort();
    }
  });
  await page.goto(origin);
  const counts = await page.evaluate(async () => (await import('/fixture.js')).run());
  if (counts.vector !== await pinVector()) throw new Error('Bun and Chromium disagree on wrapped key or approval bytes');
  console.log(`Chromium WebCrypto: ${counts.ring} ring checks, ${counts.plugin} plugin wire checks, ${counts.pin} PIN unlock and ${counts.device} this-computer unlock checks passed`);
  console.log('IndexedDB round trip passed; wrapped key and approval bytes match Bun exactly');
} finally {
  await browser.close();
}
