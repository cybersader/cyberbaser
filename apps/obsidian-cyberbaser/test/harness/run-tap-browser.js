// Run with Bun. Real Chromium clicks against the shipped tap check, in the
// main window and in a second same-origin window (as Obsidian's Settings
// window and popouts are). Real clicks pass in both; scripted ones never do.
import { fileURLToPath } from 'node:url';
import { chromium } from '../../../../docs/node_modules/playwright/index.mjs';

const bundle = await Bun.build({ entrypoints: [fileURLToPath(new URL('../../src/core/tap.js', import.meta.url))], target: 'browser', format: 'esm' });
if (!bundle.success) throw new Error('tap fixture failed to bundle');
const script = await bundle.outputs[0].text();
const origin = 'https://tap-fixture.invalid';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', (route) => {
    switch (route.request().url()) {
      case `${origin}/`: return route.fulfill({ contentType: 'text/html', body: '<!doctype html><button id=main style="width:200px;height:60px">main</button><iframe id=other srcdoc="<button id=b style=\'width:200px;height:60px\'>other</button>"></iframe>' });
      case `${origin}/tap.js`: return route.fulfill({ contentType: 'text/javascript', body: script });
      default: return route.abort();
    }
  });
  await page.goto(origin);
  await page.waitForFunction(() => document.getElementById('other').contentDocument?.getElementById('b'));
  await page.evaluate(async () => {
    const { isRealTap } = await import('/tap.js');
    window.results = [];
    const other = document.getElementById('other').contentWindow;
    for (const button of [document.getElementById('main'), other.document.getElementById('b')]) {
      button.addEventListener('click', (event) => window.results.push([button.id, isRealTap(event)]));
    }
    // Scripted clicks from either window, and forged objects, must fail.
    document.getElementById('main').click();
    other.document.getElementById('b').dispatchEvent(new other.MouseEvent('click'));
    window.forged = [isRealTap({ isTrusted: true, type: 'click', button: 0 }),
      isRealTap(Object.defineProperty(Object.create(other.MouseEvent.prototype), 'isTrusted', { value: true }))];
  });
  await page.locator('#main').click();
  await page.frameLocator('#other').locator('#b').click();
  const { results, forged } = await page.evaluate(() => ({ results: window.results, forged: window.forged }));
  const expected = [['main', false], ['b', false], ['main', true], ['b', true]];
  if (JSON.stringify(results) !== JSON.stringify(expected) || forged.some(Boolean)) {
    throw new Error(`tap check mismatch: ${JSON.stringify({ results, forged })}`);
  }
  console.log('Real clicks pass in the main and a second window; scripted clicks and forged events fail');
} finally {
  await browser.close();
}
