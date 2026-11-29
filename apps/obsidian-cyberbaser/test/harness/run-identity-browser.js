// Run with Bun; uses the repository docs' Playwright/Chromium test tooling.
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';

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
  console.log(`Chromium WebCrypto: ${counts.ring} ring checks and ${counts.plugin} plugin wire checks passed`);
} finally {
  await browser.close();
}
