import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const githubScript = await readFile(new URL('../public/github.js', import.meta.url), 'utf8');
const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createGithubBrowser(fetchImpl) {
  const timers = new Map();
  let timerId = 0;
  function node(tag = 'div') {
    const listeners = new Map();
    const self = {
      tag,
      attributes: {},
      dataset: {},
      children: [],
      textContent: '',
      disabled: false,
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) {
          if (child && typeof child === 'object') child.parent = this;
          this.children.push(child);
        }
      },
      replaceChildren(...children) {
        this.children = [];
        this.append(...children);
      },
      focus() {},
      addEventListener(type, handler) { listeners.set(type, handler); },
      dispatchEvent() {},
      fire(type, props = {}) {
        return listeners.get(type)?.({ target: this, currentTarget: this, preventDefault() {}, ...props });
      },
      *walk() {
        yield this;
        for (const child of this.children) {
          if (child && typeof child === 'object') yield* child.walk();
        }
      },
    };
    return self;
  }

  const forge = node('section');
  const panel = node('div');
  forge.dataset = { mode: 'owner', csrf: 'fixture-csrf', configured: 'owner/vault', provider: 'github-app' };
  forge.append(panel);
  const nodes = { forge, 'forge-panel': panel };

  const schedule = (kind) => (callback, delay) => {
    const id = ++timerId;
    timers.set(id, { kind, callback, delay });
    return id;
  };
  const context = vm.createContext({
    document: { getElementById: (id) => nodes[id] ?? null, createElement: node },
    CustomEvent,
    AbortSignal,
    Date: { now: () => 1_700_000_000_000, parse: Date.parse },
    setTimeout: schedule('timeout'),
    clearTimeout: (id) => timers.delete(id),
    setInterval: schedule('interval'),
    clearInterval: (id) => timers.delete(id),
    location: { assign() {}, reload() {} },
    fetch: fetchImpl,
  });

  vm.runInContext(githubScript, context);
  return { panel, timers };
}

const text = (n) => [n.textContent, ...n.children.map((c) => (typeof c === 'string' ? c : text(c)))].join('');
const findButton = (root, label) => [...root.walk()].find((n) => n.tag === 'button' && text(n) === label);

test('cancelling GitHub device sign-in while a status poll is in flight stops the stale poll from rescheduling or overwriting the screen', async () => {
  const inFlightPoll = deferred();
  let stateCalls = 0;

  const ui = createGithubBrowser(async (route) => {
    if (route === '/owner/github/check') {
      return Response.json({ ok: true, state: 'not-connected', app: { signIn: 'device' } });
    }
    if (route === '/owner/github/state') {
      stateCalls += 1;
      if (stateCalls === 1) return inFlightPoll.promise;
      return Response.json({ ok: true, state: 'not-connected', app: { signIn: 'device' } });
    }
    if (route === '/owner/github/start') {
      return Response.json({
        ok: true,
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        expiresAt: new Date(1_700_000_600_000).toISOString(),
      });
    }
    if (route === '/owner/github/cancel') {
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected route: ${route}`);
  });

  await settle();
  const connectBtn = findButton(ui.panel, 'Connect GitHub');
  expect(connectBtn).toBeDefined();

  await connectBtn.fire('click');
  await settle();
  expect(text(ui.panel)).toContain('ABCD-1234');

  // Fire the 2000ms status poll so /owner/github/state is in flight.
  const pollEntry = [...ui.timers.entries()].find(([, entry]) => entry.kind === 'timeout');
  expect(pollEntry).toBeDefined();
  ui.timers.delete(pollEntry[0]);
  const pollPromise = pollEntry[1].callback();

  // Owner clicks Cancel before the in-flight poll completes.
  const cancelBtn = findButton(ui.panel, 'Cancel');
  expect(cancelBtn).toBeDefined();
  await cancelBtn.fire('click');
  await settle();
  expect(text(ui.panel)).toContain('Connect GitHub');
  expect(ui.timers.size).toBe(0);

  // Stale in-flight poll now resolves with the pre-cancel state.
  inFlightPoll.resolve(Response.json({ ok: true, state: 'waiting-for-code' }));
  await pollPromise;
  await settle();

  // Cancelling must not leave a leaked poll timer running.
  expect(ui.timers.size).toBe(0);
});

test('a stale poll resolving with connected or failing after Cancel or after a newer sign-in cannot draw or reschedule', async () => {
  const firstPoll = deferred();
  const secondPoll = deferred();
  let startCount = 0;
  let stateCalls = 0;

  const ui = createGithubBrowser(async (route) => {
    if (route === '/owner/github/check') {
      return Response.json({ ok: true, state: 'not-connected', app: { signIn: 'device' } });
    }
    if (route === '/owner/github/start') {
      startCount += 1;
      return Response.json({
        ok: true,
        userCode: startCount === 1 ? 'OLD1-1111' : 'NEW2-2222',
        verificationUri: 'https://github.com/login/device',
        expiresAt: new Date(1_700_000_600_000).toISOString(),
      });
    }
    if (route === '/owner/github/state') {
      stateCalls += 1;
      if (stateCalls === 1) return firstPoll.promise;
      if (stateCalls === 2) return secondPoll.promise;
      return Response.json({ ok: true, state: 'waiting-for-code' });
    }
    if (route === '/owner/github/cancel') {
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected route: ${route}`);
  });

  await settle();
  await findButton(ui.panel, 'Connect GitHub').fire('click');
  await settle();
  expect(text(ui.panel)).toContain('OLD1-1111');

  // Trigger poll #1 from the first sign-in attempt.
  const poll1Entry = [...ui.timers.entries()].find(([, entry]) => entry.kind === 'timeout');
  ui.timers.delete(poll1Entry[0]);
  const poll1Promise = poll1Entry[1].callback();

  // Cancel and start a second sign-in before poll #1 settles.
  await findButton(ui.panel, 'Cancel').fire('click');
  await settle();
  await findButton(ui.panel, 'Connect GitHub').fire('click');
  await settle();
  expect(text(ui.panel)).toContain('NEW2-2222');

  // Stale poll #1 resolves with a connected state from the old attempt: must be ignored completely.
  firstPoll.resolve(Response.json({
    ok: true,
    state: 'connected',
    repository: 'owner/vault',
    renewsAutomatically: true,
    signInRenewBy: new Date(1_710_000_000_000).toISOString(),
  }));
  await poll1Promise;
  await settle();
  expect(text(ui.panel)).toContain('NEW2-2222');
  expect(text(ui.panel)).not.toContain('Publishing to owner/vault');

  // Trigger poll #2 from the second sign-in, then cancel and reject poll #2 with a network error.
  const poll2Entry = [...ui.timers.entries()].find(([, entry]) => entry.kind === 'timeout');
  ui.timers.delete(poll2Entry[0]);
  const poll2Promise = poll2Entry[1].callback();
  await findButton(ui.panel, 'Cancel').fire('click');
  await settle();
  expect(ui.timers.size).toBe(0);

  secondPoll.reject(new TypeError('network down'));
  await poll2Promise;
  await settle();
  expect(text(ui.panel)).toContain('Connect GitHub');
  expect(ui.timers.size).toBe(0);
});

async function loadChromium() {
  const local = path.resolve(import.meta.dir, '../../../docs/node_modules/playwright/index.mjs');
  if (existsSync(local)) return (await import(pathToFileURL(local).href)).chromium;
  const commonGit = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const shared = path.resolve(commonGit, '../docs/node_modules/playwright/index.mjs');
  return (await import(pathToFileURL(shared).href)).chromium;
}

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== '1')(
  'in Chromium, cancelling during an in-flight /owner/github/state check stops polling and keeps Connect GitHub on screen',
  async () => {
    const chromium = await loadChromium();
    const holdPoll = deferred();
    let pollArrived;
    const pollStarted = new Promise((resolve) => { pollArrived = resolve; });
    let stateRequests = 0;

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/') {
          return new Response(`<!doctype html><html><body>
            <section id="forge" data-mode="owner" data-csrf="fixture-csrf" data-configured="owner/vault" data-provider="github-app">
              <div id="forge-panel"></div>
            </section>
            <script src="/github.js"></script>
          </body></html>`, { headers: { 'content-type': 'text/html' } });
        }
        if (pathname === '/github.js') {
          return new Response(githubScript, { headers: { 'content-type': 'text/javascript' } });
        }
        if (pathname === '/owner/github/check') {
          return Response.json({ ok: true, state: 'not-connected', app: { signIn: 'device' } });
        }
        if (pathname === '/owner/github/start') {
          return Response.json({
            ok: true,
            userCode: 'ABCD-1234',
            verificationUri: 'https://github.com/login/device',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          });
        }
        if (pathname === '/owner/github/state') {
          stateRequests += 1;
          if (stateRequests === 1) {
            pollArrived();
            return holdPoll.promise;
          }
          return Response.json({ ok: true, state: 'waiting-for-code' });
        }
        if (pathname === '/owner/github/cancel') {
          return Response.json({ ok: true });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/`);
      await page.getByRole('button', { name: 'Connect GitHub' }).click();
      await page.getByText('ABCD-1234').waitFor();
      await pollStarted;

      await page.getByRole('button', { name: 'Cancel' }).click();
      await page.getByRole('button', { name: 'Connect GitHub' }).waitFor();

      // Release the stale server reply after Cancel has already returned to Connect GitHub.
      holdPoll.resolve(Response.json({ ok: true, state: 'waiting-for-code' }));
      await page.waitForTimeout(2500);
      expect(stateRequests).toBe(1);
      expect(await page.getByRole('button', { name: 'Connect GitHub' }).isVisible()).toBe(true);
    } finally {
      await browser.close();
      server.stop(true);
    }
  },
  30_000,
);
