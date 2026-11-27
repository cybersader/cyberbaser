// Test-only connector and browser driver. The packaged browser worker has no
// test driver, arbitrary destinations, or ability to return cookies or URLs.
import { createInterface } from 'node:readline';
import { connectManagementSocket, runSetupConnector } from '../../apps/owner-alpha/src/setup-management.js';
import { bindBrowserLoops } from '../src/setup-browser.js';

if (import.meta.main) {
  const [action, directory, portText, fakePortText, decoyPortText] = process.argv.slice(2);
  if (action === 'hold') {
    const socket = await connectManagementSocket(directory, 'service');
    socket.destroy();
    process.stdout.write('cyberbaser-setup-v1\n');
    for await (const chunk of process.stdin) { if (chunk.length) process.exit(1); }
  } else if (action === 'service' || action === 'admin') {
    await runSetupConnector(directory, action);
  } else if (action === 'browser') {
    const port = Number(portText), fakePort = Number(fakePortText), decoy = Number(decoyPortText);
    const origin = `http://127.0.0.1:${port}`;
    const loops = await bindBrowserLoops({ directory, port, fixturePort: fakePort });
    process.env.PLAYWRIGHT_BROWSERS_PATH ??= `${process.env.HOME}/.cache/ms-playwright`;
    const { chromium } = await import('../../docs/node_modules/playwright/index.mjs');
    const browser = await chromium.launch({ chromiumSandbox: true, headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const steps = {
      async open(ticket) {
        const url = `${origin}/setup/start?token=${ticket}`;
        const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(6000) })
          .catch((error) => { throw Object.assign(new Error(), { name: `HeadFailed-${error.name}` }); });
        await page.goto(url).catch(() => { throw Object.assign(new Error(), { name: 'NavigateFailed' }); });
        return response.status === 200 && await page.getByRole('button', { name: 'Start setup' }).isVisible();
      },
      async start() {
        await page.getByRole('button', { name: 'Start setup' }).click();
        await page.waitForURL(`${origin}/setup`);
        return await page.locator('#setup').getAttribute('data-step');
      },
      async startUnavailable() {
        await page.getByRole('button', { name: 'Start setup' }).click();
        return await page.getByText('This setup link can’t be used', { exact: false }).first().waitFor({ state: 'visible', timeout: 2000 })
          .then(() => true, async () => !page.url().endsWith('/setup'));
      },
      async reload() {
        const response = await page.reload();
        return { status: response.status(), step: await page.locator('#setup').getAttribute('data-step', { timeout: 1000 }).catch(() => null) };
      },
      async cookies() {
        const entries = await context.cookies(origin);
        return { count: entries.length, httpOnly: entries.every((c) => c.httpOnly), noDecoy: !entries.some((c) => c.name === 'desktop_fixture') };
      },
      async cannotSeeDesktop() {
        return await context.request.get(`http://127.0.0.1:${decoy}/setup`, { timeout: 2000 }).then(() => false, () => true);
      },
      async setupStep([step, action, value]) {
        const next = await page.evaluate(async ([step, action, value]) => {
          const response = await fetch('/setup/step', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ step, action, value, csrf: document.querySelector('#setup').dataset.csrf }) });
          return (await response.json()).step;
        }, [step, action, value]);
        if (next) await page.reload();
        return next;
      },
      async github() {
        let stage = 'open-create';
        try {
          await page.goto(`${origin}/setup/github/create`);
          stage = 'create';
          await page.getByRole('button', { name: /^Create GitHub App/ }).click();
          stage = 'created-return';
          await page.waitForURL(`${origin}/setup`);
          await page.goto(`${origin}/setup/github/install`);
          stage = 'install';
          await page.getByRole('button', { name: 'Install', exact: true }).click();
          stage = 'authorize';
          await page.getByRole('button', { name: /^Authorize / }).click();
          stage = 'authorized-return';
          await page.waitForURL(`${origin}/setup`);
          stage = 'connected';
          return await page.getByText('Connected to GitHub', { exact: false }).first().waitFor({ state: 'visible' }).then(() => true);
        } catch (error) { throw Object.assign(new Error(), { name: `Github-${stage}-${error.name}` }); }
      },
    };
    const input = createInterface({ input: process.stdin });
    try {
      process.stdout.write('ready\n');
      for await (const line of input) {
        try {
          const { op, value } = JSON.parse(line);
          process.stdout.write(`${JSON.stringify({ value: await steps[op](value) })}\n`);
        } catch (error) {
          // Never return Playwright errors: they may include a navigation URL.
          const code = /\b(?:ERR_[A-Z_]+|ECONN[A-Z]+|EPIPE|ETIMEDOUT)\b/.exec(error.message)?.[0];
          process.stdout.write(`${JSON.stringify({ error: `${error.name}${code ? ` (${code})` : ''}` })}\n`);
        }
      }
    } finally { input.close(); await browser.close(); loops.close(); }
  }
}
