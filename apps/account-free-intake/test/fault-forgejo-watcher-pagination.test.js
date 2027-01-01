import { afterEach, expect, test } from 'bun:test';
import path from 'node:path';
import {
  CONFIG as LANE_A,
  jsonResponse,
  pullRequestPayload,
  repositoryPayload,
  userPayload,
} from '../../../packages/forgejo-intake/test/fixtures.js';
import { createGitFixture } from '../../../packages/forgejo-intake/test/git-fixture.js';
import { validateConfig } from '../src/config.js';
import { openIntakeService } from '../src/server.js';
import { configInput, createFixture } from './helpers.js';

const cleanup = [];
afterEach(async () => {
  for (const item of cleanup.splice(0).reverse()) await item();
});

test('Forgejo Lane A watcher discovers open pull requests beyond the first 50 oldest PRs', async () => {
  const intake = await createFixture();
  cleanup.push(() => intake.cleanup());
  const forge = await createGitFixture({
    baseText: '# Handbook\n\nHandover happens at 09:00 local time.\n',
    headText: '# Handbook\n\nHandover happens at 09:00 UTC.\n',
  });
  cleanup.push(() => forge.cleanup());
  await forge.bareGit(['update-ref', 'refs/pull/51/head', forge.headSha]);

  // 50 older open draft PRs followed by 1 valid ready-for-review PR (#51).
  const openPullRequests = [];
  for (let number = 1; number <= 50; number += 1) {
    openPullRequests.push(pullRequestPayload({
      number,
      draft: true,
      html_url: `https://forge.example:8443/owner/wiki/pulls/${number}`,
      base: { ...pullRequestPayload().base, sha: forge.baseSha },
      head: { ...pullRequestPayload().head, sha: String(number).padStart(40, '0') },
    }));
  }
  const pr51 = pullRequestPayload({
    number: 51,
    draft: false,
    html_url: 'https://forge.example:8443/owner/wiki/pulls/51',
    base: { ...pullRequestPayload().base, sha: forge.baseSha },
    head: { ...pullRequestPayload().head, sha: forge.headSha },
  });
  openPullRequests.push(pr51);

  const requestedListPages = [];
  const fetchMock = async (url) => {
    const parsed = new URL(url.toString());
    if (parsed.pathname === '/api/v1/version') {
      return jsonResponse({ version: '16.0.5' });
    }
    if (parsed.pathname === '/api/v1/repos/owner/wiki') {
      return jsonResponse(repositoryPayload());
    }
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls') {
      const page = Number(parsed.searchParams.get('page') ?? '1');
      const limit = Number(parsed.searchParams.get('limit') ?? '50');
      requestedListPages.push({ page, limit });
      const start = (page - 1) * limit;
      return jsonResponse(openPullRequests.slice(start, start + limit));
    }
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls/51') {
      return jsonResponse(pr51);
    }
    if (parsed.pathname.startsWith('/api/v1/users/')) {
      return jsonResponse(userPayload({ is_admin: false }));
    }
    throw new Error(`unexpected fetch: ${parsed.pathname}${parsed.search}`);
  };

  const config = validateConfig(configInput(intake.root, {
    listen: null,
    publicOrigin: null,
    allowedFormOrigins: [],
    forgejo: {
      enabled: true,
      apiBaseUrl: LANE_A.forgejo.apiBaseUrl,
      repository: { ...LANE_A.repository },
      cloneDir: path.join(intake.root, 'forge-clone'),
      pollIntervalMs: 60_000,
      tokenFile: null,
    },
  }));

  const service = await openIntakeService({
    config,
    queueIdFactory: () => '00000000-0000-4000-8000-000000000051',
    forgejo: {
      fetch: fetchMock,
      execute: forge.execute,
      getToken: () => 'watcher-secret',
      clock: () => new Date('2026-09-30T12:00:00Z'),
      log: () => {},
    },
  });
  cleanup.push(() => service.close());

  const outcome = await service.forgejo.pollOnce();
  expect(outcome.enqueued).toEqual([
    {
      pullRequestNumber: 51,
      headSha: forge.headSha,
      queueId: 'Q-00000000-0000-4000-8000-000000000051',
      replayed: false,
    },
  ]);
  expect(requestedListPages.length).toBeGreaterThan(1);
});

test('bounded polls reach older, middle, and newer PRs under hundreds of PRs, enforce request limits, and report truncation plainly', async () => {
  const intake = await createFixture();
  cleanup.push(() => intake.cleanup());
  const forge = await createGitFixture({
    baseText: '# Handbook\n\nHandover happens at 09:00 local time.\n',
    headText: '# Handbook\n\nHandover happens at 09:00 UTC.\n',
  });
  cleanup.push(() => forge.cleanup());
  await forge.bareGit(['update-ref', 'refs/pull/51/head', forge.headSha]);

  const readyNumbers = new Set([2, 125, 250]);
  for (const number of readyNumbers) {
    await forge.bareGit(['update-ref', `refs/pull/${number}/head`, forge.headSha]);
  }
  const openPullRequests = [];
  for (let number = 1; number <= 250; number += 1) {
    openPullRequests.push(pullRequestPayload({
      number,
      draft: !readyNumbers.has(number),
      html_url: `https://forge.example:8443/owner/wiki/pulls/${number}`,
      base: { ...pullRequestPayload().base, sha: forge.baseSha },
      head: { ...pullRequestPayload().head, sha: readyNumbers.has(number) ? forge.headSha : String(number).padStart(40, '0') },
    }));
  }

  let requestsThisPoll = 0;
  const methods = [];
  const events = [];
  const fetchMock = async (url, options) => {
    requestsThisPoll += 1;
    methods.push(options?.method);
    const parsed = new URL(url.toString());
    if (parsed.pathname === '/api/v1/version') return jsonResponse({ version: '16.0.5' });
    if (parsed.pathname === '/api/v1/repos/owner/wiki') return jsonResponse(repositoryPayload());
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls') {
      const page = Number(parsed.searchParams.get('page') ?? '1');
      const limit = Number(parsed.searchParams.get('limit') ?? '50');
      const sort = parsed.searchParams.get('sort') ?? 'oldest';
      const ordered = sort === 'recentupdate' ? [...openPullRequests].reverse() : openPullRequests;
      const start = (page - 1) * limit;
      return jsonResponse(ordered.slice(start, start + limit));
    }
    const prMatch = /^\/api\/v1\/repos\/owner\/wiki\/pulls\/(\d+)$/u.exec(parsed.pathname);
    if (prMatch) {
      const found = openPullRequests.find((item) => item.number === Number(prMatch[1]));
      if (found) return jsonResponse(found);
    }
    if (parsed.pathname.startsWith('/api/v1/users/')) return jsonResponse(userPayload({ is_admin: false }));
    throw new Error(`unexpected fetch: ${parsed.pathname}${parsed.search}`);
  };

  let nextId = 1;
  const config = validateConfig(configInput(intake.root, {
    listen: null,
    publicOrigin: null,
    allowedFormOrigins: [],
    forgejo: {
      enabled: true,
      apiBaseUrl: LANE_A.forgejo.apiBaseUrl,
      repository: { ...LANE_A.repository },
      cloneDir: path.join(intake.root, 'forge-clone'),
      pollIntervalMs: 60_000,
      tokenFile: null,
    },
  }));

  const service = await openIntakeService({
    config,
    queueIdFactory: () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`,
    forgejo: {
      fetch: fetchMock,
      execute: forge.execute,
      getToken: () => 'watcher-secret',
      clock: () => new Date('2026-09-30T12:00:00Z'),
      log: (event) => events.push(event),
      maxListPages: 2,
      maxRequestsPerPoll: 18,
    },
  });
  cleanup.push(() => service.close());

  const seenNumbers = [];
  let sawTruncated = false;
  let reachedNewestByPoll = null;
  for (let poll = 1; poll <= 6; poll += 1) {
    requestsThisPoll = 0;
    const outcome = await service.forgejo.pollOnce();
    expect(requestsThisPoll).toBeLessThanOrEqual(18);
    for (const item of outcome.enqueued) seenNumbers.push(item.pullRequestNumber);
    if (seenNumbers.includes(250) && reachedNewestByPoll === null) reachedNewestByPoll = poll;
    if (poll === 1) {
      expect(outcome.truncated).toBe(true);
      expect(outcome.truncatedReason).toBe('page-limit');
      expect(outcome.message).toContain('Poll stopped');
      expect(service.forgejo.state().lastPollTruncated).toBe(true);
      expect(service.forgejo.state().lastNotice).toBe(outcome.message);
      sawTruncated = true;
    }
  }
  expect(sawTruncated).toBe(true);
  // Newest PR (#250) is reached on poll 2 via the recent-update probe, never starved behind 249 older PRs.
  expect(reachedNewestByPoll).toBeLessThanOrEqual(2);
  expect(seenNumbers.sort((a, b) => a - b)).toEqual([2, 125, 250]);
  expect(events.some((event) => event.event === 'lane-a-poll-truncated' && typeof event.message === 'string')).toBe(true);
  expect(methods.every((method) => method === 'GET')).toBe(true);
});

test('a pull request that shifts across page boundaries when an earlier PR closes is never skipped forever', async () => {
  const intake = await createFixture();
  cleanup.push(() => intake.cleanup());
  const forge = await createGitFixture({
    baseText: '# Handbook\n\nHandover happens at 09:00 local time.\n',
    headText: '# Handbook\n\nHandover happens at 09:00 UTC.\n',
  });
  cleanup.push(() => forge.cleanup());
  await forge.bareGit(['update-ref', 'refs/pull/51/head', forge.headSha]);

  const openPullRequests = [];
  for (let number = 1; number <= 150; number += 1) {
    const isTarget = number === 101;
    openPullRequests.push(pullRequestPayload({
      number,
      draft: !isTarget,
      html_url: `https://forge.example:8443/owner/wiki/pulls/${number}`,
      base: { ...pullRequestPayload().base, sha: forge.baseSha },
      head: { ...pullRequestPayload().head, sha: isTarget ? forge.headSha : String(number).padStart(40, '0') },
    }));
  }
  await forge.bareGit(['update-ref', 'refs/pull/101/head', forge.headSha]);

  let closedDuringPoll = false;
  const fetchMock = async (url) => {
    const parsed = new URL(url.toString());
    if (parsed.pathname === '/api/v1/version') return jsonResponse({ version: '16.0.5' });
    if (parsed.pathname === '/api/v1/repos/owner/wiki') return jsonResponse(repositoryPayload());
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls') {
      const page = Number(parsed.searchParams.get('page') ?? '1');
      const limit = Number(parsed.searchParams.get('limit') ?? '50');
      const start = (page - 1) * limit;
      const slice = openPullRequests.slice(start, start + limit);
      // Close PR #1 right after page 2 is returned, shifting PR #101 from page 3 to page 2.
      if (page === 2 && !closedDuringPoll) {
        closedDuringPoll = true;
        openPullRequests.shift();
      }
      return jsonResponse(slice);
    }
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls/101') {
      return jsonResponse(openPullRequests.find((item) => item.number === 101));
    }
    if (parsed.pathname.startsWith('/api/v1/users/')) return jsonResponse(userPayload({ is_admin: false }));
    throw new Error(`unexpected fetch: ${parsed.pathname}${parsed.search}`);
  };

  const config = validateConfig(configInput(intake.root, {
    listen: null,
    publicOrigin: null,
    allowedFormOrigins: [],
    forgejo: {
      enabled: true,
      apiBaseUrl: LANE_A.forgejo.apiBaseUrl,
      repository: { ...LANE_A.repository },
      cloneDir: path.join(intake.root, 'forge-clone'),
      pollIntervalMs: 60_000,
      tokenFile: null,
    },
  }));

  const service = await openIntakeService({
    config,
    queueIdFactory: () => '00000000-0000-4000-8000-000000000151',
    forgejo: {
      fetch: fetchMock,
      execute: forge.execute,
      getToken: () => 'watcher-secret',
      clock: () => new Date('2026-09-30T12:00:00Z'),
      log: () => {},
    },
  });
  cleanup.push(() => service.close());

  const first = await service.forgejo.pollOnce();
  expect(first.enqueued).toEqual([]);
  const second = await service.forgejo.pollOnce();
  expect(second.enqueued.map((item) => item.pullRequestNumber)).toEqual([101]);
});

test('a poll cut short by its time limit reports plainly and retries the remaining PRs on the next poll', async () => {
  const intake = await createFixture();
  cleanup.push(() => intake.cleanup());
  const forge = await createGitFixture({
    baseText: '# Handbook\n\nHandover happens at 09:00 local time.\n',
    headText: '# Handbook\n\nHandover happens at 09:00 UTC.\n',
  });
  cleanup.push(() => forge.cleanup());
  await forge.bareGit(['update-ref', 'refs/pull/51/head', forge.headSha]);

  const openPullRequests = [];
  for (let number = 1; number <= 51; number += 1) {
    const isTarget = number === 51;
    openPullRequests.push(pullRequestPayload({
      number,
      draft: !isTarget,
      html_url: `https://forge.example:8443/owner/wiki/pulls/${number}`,
      base: { ...pullRequestPayload().base, sha: forge.baseSha },
      head: { ...pullRequestPayload().head, sha: isTarget ? forge.headSha : String(number).padStart(40, '0') },
    }));
  }

  let fakeNow = 0;
  let listCalls = 0;
  const fetchMock = async (url) => {
    const parsed = new URL(url.toString());
    if (parsed.pathname === '/api/v1/version') return jsonResponse({ version: '16.0.5' });
    if (parsed.pathname === '/api/v1/repos/owner/wiki') return jsonResponse(repositoryPayload());
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls') {
      listCalls += 1;
      const page = Number(parsed.searchParams.get('page') ?? '1');
      const limit = Number(parsed.searchParams.get('limit') ?? '50');
      // Exhaust poll 1's time budget after returning page 1.
      if (listCalls === 1) fakeNow += 200;
      const start = (page - 1) * limit;
      return jsonResponse(openPullRequests.slice(start, start + limit));
    }
    if (parsed.pathname === '/api/v1/repos/owner/wiki/pulls/51') {
      return jsonResponse(openPullRequests[50]);
    }
    if (parsed.pathname.startsWith('/api/v1/users/')) return jsonResponse(userPayload({ is_admin: false }));
    throw new Error(`unexpected fetch: ${parsed.pathname}${parsed.search}`);
  };

  const config = validateConfig(configInput(intake.root, {
    listen: null,
    publicOrigin: null,
    allowedFormOrigins: [],
    forgejo: {
      enabled: true,
      apiBaseUrl: LANE_A.forgejo.apiBaseUrl,
      repository: { ...LANE_A.repository },
      cloneDir: path.join(intake.root, 'forge-clone'),
      pollIntervalMs: 60_000,
      tokenFile: null,
    },
  }));

  const service = await openIntakeService({
    config,
    queueIdFactory: () => '00000000-0000-4000-8000-000000000251',
    forgejo: {
      fetch: fetchMock,
      execute: forge.execute,
      getToken: () => 'watcher-secret',
      clock: () => new Date('2026-09-30T12:00:00Z'),
      now: () => fakeNow,
      maxPollDurationMs: 100,
      log: () => {},
    },
  });
  cleanup.push(() => service.close());

  const first = await service.forgejo.pollOnce();
  expect(first.truncated).toBe(true);
  expect(first.truncatedReason).toBe('time-limit');
  expect(first.message).toContain('time limit');
  expect(first.enqueued).toEqual([]);

  const second = await service.forgejo.pollOnce();
  expect(second.truncated).toBeUndefined();
  expect(second.enqueued.map((item) => item.pullRequestNumber)).toEqual([51]);
});
