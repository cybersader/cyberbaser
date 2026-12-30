import { afterEach, expect, test } from 'bun:test';
import { LedgerGithubError, createGithubApi } from '../src/index.js';

const cleanup = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

test('getBytes with redirect: follow must not send an outbound plaintext HTTP request before rejecting an unsafe redirect', async () => {
  let sinkHits = 0;
  const sinkServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      sinkHits += 1;
      return new Response('zip-bytes', { status: 200 });
    },
  });
  cleanup.push(() => sinkServer.stop(true));

  const apiServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${sinkServer.port}/capture.zip` },
      });
    },
  });
  cleanup.push(() => apiServer.stop(true));

  const client = createGithubApi({
    fetch: globalThis.fetch,
    token: 'test-token',
    apiBaseUrl: `http://127.0.0.1:${apiServer.port}`,
  });

  let caught = null;
  try {
    await client.getBytes('/repos/example/wiki/actions/artifacts/1/zip', { redirect: 'follow' });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(LedgerGithubError);
  expect(caught.code).toBe('unsafe-github-redirect');
  expect(sinkHits).toBe(0);
});

test('getBytes checks each redirect step, strips the token on storage hosts, and enforces the step limit', async () => {
  // Cross-host HTTPS artifact download succeeds without sending the token to the storage host,
  // and does not restore the token if the storage host redirects back to the API origin.
  const crossCalls = [];
  const crossClient = createGithubApi({
    fetch: async (url, options) => {
      crossCalls.push({ href: url.href, headers: options.headers, redirect: options.redirect });
      if (crossCalls.length === 1) {
        return new Response(null, { status: 302, headers: { location: 'https://storage.example.test/blob/1.zip' } });
      }
      if (crossCalls.length === 2) {
        return new Response(null, { status: 302, headers: { location: 'https://api.example.test/bounce.zip' } });
      }
      return new Response('archive-bytes', { status: 200 });
    },
    token: 'secret-gh-token',
    apiBaseUrl: 'https://api.example.test',
  });
  expect(await crossClient.getBytes('/repos/example/wiki/actions/artifacts/1/zip', { redirect: 'follow' }))
    .toEqual(Buffer.from('archive-bytes'));
  expect(crossCalls).toHaveLength(3);
  expect(crossCalls.every((call) => call.redirect === 'manual')).toBe(true);
  expect(crossCalls[0].headers.Authorization).toBe('Bearer secret-gh-token');
  expect(crossCalls[1].headers.Authorization).toBeUndefined();
  expect(crossCalls[2].headers.Authorization).toBeUndefined();

  // Redirect chain exceeding the small hop limit is rejected before sending an extra request.
  let loopCalls = 0;
  const loopClient = createGithubApi({
    fetch: async () => {
      loopCalls += 1;
      return new Response(null, { status: 302, headers: { location: `https://storage.example.test/hop/${loopCalls}` } });
    },
    token: 'secret-gh-token',
    apiBaseUrl: 'https://api.example.test',
  });
  let loopError = null;
  try {
    await loopClient.getBytes('/repos/example/wiki/actions/artifacts/1/zip', { redirect: 'follow' });
  } catch (error) {
    loopError = error;
  }
  expect(loopError).toBeInstanceOf(LedgerGithubError);
  expect(loopError.code).toBe('unsafe-github-redirect');
  expect(loopCalls).toBe(6);

  // Credentialed redirect URLs and missing Location headers are rejected before any follow-up request.
  for (const headers of [
    { location: 'https://user:pass@storage.example.test/blob.zip' },
    {},
  ]) {
    let calls = 0;
    const badClient = createGithubApi({
      fetch: async () => {
        calls += 1;
        return new Response(null, { status: 302, headers });
      },
      token: 'secret-gh-token',
      apiBaseUrl: 'https://api.example.test',
    });
    let err = null;
    try {
      await badClient.getBytes('/artifact', { redirect: 'follow' });
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(LedgerGithubError);
    expect(err.code).toBe('unsafe-github-redirect');
    expect(calls).toBe(1);
  }
});
