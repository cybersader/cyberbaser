// Browser bundle and opt-in real Chromium test for SiteEditReviewModal:
// verifies genuine Event.isTrusted tap checks (scripted .click() is refused),
// three-step Approve -> Apply -> Publish, saved-not-published retry, and
// 360px mobile layout with zero horizontal overflow.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

async function buildModalBundle() {
  const entry = fileURLToPath(new URL('../src/site-edit-modal.js', import.meta.url));
  const tap = fileURLToPath(new URL('../src/core/tap.js', import.meta.url));
  const built = await Bun.build({
    target: 'browser',
    format: 'esm',
    entrypoints: [entry, tap],
    plugins: [{
      name: 'obsidian-shim',
      setup(build) {
        build.onResolve({ filter: /^obsidian$/u }, () => ({ path: 'obsidian', namespace: 'shim' }));
        build.onLoad({ filter: /.*/u, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: 'export class Modal { constructor(app) { this.app = app; this.modalEl = document.body; this.contentEl = document.querySelector("#modal"); } setTitle(t) { document.querySelector("#title").textContent = t; } }',
        }));
      },
    }],
  });
  if (!built.success) throw new Error(built.logs.join('\n'));
  return built;
}

test('SiteEditReviewModal bundles cleanly for browsers with zero Node dependencies', async () => {
  const built = await buildModalBundle();
  expect(built.outputs.length).toBeGreaterThanOrEqual(2);
});

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')(
  'Chromium drives SiteEditReviewModal with genuine clicks, refuses scripted click, handles saved-not-published retry, and fits 360px',
  async () => {
    const { chromium } = await import(fileURLToPath(new URL('../../../docs/node_modules/playwright/index.mjs', import.meta.url)));
    const built = await buildModalBundle();
    const css = readFileSync(fileURLToPath(new URL('../styles.css', import.meta.url)), 'utf8');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 360, height: 740 } });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      await page.route('**/*', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/') {
          return route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="cyberbaser-modal cyberbaser-site-edit-review"><h1 id="title"></h1><div id="modal"></div></body></html>`,
          });
        }
        const out = built.outputs.find((file) => file.path.endsWith(pathname));
        return out ? route.fulfill({ contentType: 'text/javascript', body: await out.text() }) : route.abort();
      });

      await page.goto('https://workspace.invalid/');
      await page.evaluate(async () => {
        const { SiteEditReviewModal } = await import('/site-edit-modal.js');
        const { createTapGate } = await import('/tap.js');
        const dom = HTMLElement.prototype;
        dom.addClass = function (...names) { this.classList.add(...names); };
        dom.createEl = function (tag, { text, cls, attr } = {}) {
          const el = document.createElement(tag);
          if (text) el.textContent = text;
          if (cls) el.className = cls;
          for (const [k, v] of Object.entries(attr ?? {})) el.setAttribute(k, v);
          this.append(el);
          return el;
        };
        dom.createDiv = function (opts) { return this.createEl('div', opts); };
        dom.createSpan = function (opts) { return this.createEl('span', opts); };
        dom.empty = function () { this.replaceChildren(); };
        dom.setText = function (text) { this.textContent = text; };

        const gate = createTapGate();
        let publishAttempts = 0;
        const owner = {
          async listInbox() { return ['Q-11111111-2222-4333-8444-555555555555']; },
          async inspect(queueId) {
            return {
              queueId, site: 'cyberchief', pagePath: '/some-post', publicAddress: 'https://cyberchief.example/some-post',
              repoPath: 'content/some-post.md', baseCommit: 'a'.repeat(40), scopedPrincipal: 'editor-1', authAttested: true,
              revokedAfterSubmission: false, status: 'waiting-for-owner',
              diff: { before: 'On Friday.', after: 'On Saturday.', changes: [{ before: 'Friday', after: 'Saturday' }] },
            };
          },
          async decide(review, action, tap) { gate.consume(tap); return { queueId: review.queueId, action, status: 'approved' }; },
          async apply(decision, tap) { gate.consume(tap); return { queueId: decision.queueId, commit: 'b'.repeat(40), status: 'awaiting-publish-approval' }; },
          async preparePublish(queueId) {
            return {
              queueId, commit: 'b'.repeat(40), target: { remote: 'https://forge.example/owner/cyberchief.git', branch: 'main' },
              changes: [{ path: 'content/some-post.md' }],
            };
          },
          async publish(_ticket, tap) {
            gate.consume(tap);
            publishAttempts += 1;
            return publishAttempts === 1 ? { ok: false, status: 'saved-not-published' } : { ok: true, status: 'published' };
          },
        };
        new SiteEditReviewModal({ app: {} }, owner).onOpen();
      });

      await page.getByRole('button', { name: 'Review', exact: true }).click();
      await page.getByText('https://cyberchief.example/some-post').waitFor();
      expect(await page.locator('del').textContent()).toBe('Friday');
      expect(await page.locator('ins').textContent()).toBe('Saturday');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Scripted click on Approve edit is refused by the production isRealTap gate.
      await page.getByRole('button', { name: 'Approve edit', exact: true }).evaluate((btn) => btn.click());
      await page.getByRole('status').waitFor();
      expect(await page.locator('#title').textContent()).toBe('Review public edit');

      // Genuine user taps step cleanly through Approve -> Apply -> saved-not-published -> Retry -> Published.
      await page.getByRole('button', { name: 'Approve edit', exact: true }).click();
      await page.getByRole('button', { name: 'Apply to local repository', exact: true }).click();
      await page.getByRole('button', { name: 'Publish to live site', exact: true }).click();
      await page.getByText(/Saved, public site not updated/).waitFor();
      await page.getByRole('button', { name: 'Retry deployment', exact: true }).click();
      await page.getByText('The updated page is live and verified.').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  20_000,
);
