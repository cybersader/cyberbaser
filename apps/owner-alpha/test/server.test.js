import { prepareProposal } from '@cyberbaser/proposal';
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateOwnerAlphaConfig } from '../src/config.js';
import { OwnerAlphaError } from '../src/errors.js';
import {
  createMemoryEditSessionStore,
  createOwnerAlphaHandler,
  createOwnerProposalReviewService,
  createReaderHandler,
  recoverOwnerAlphaJobs,
  runOwnerAlphaServer,
  createRecoveryGate,
  startOwnerAlphaServer,
  startReaderServer,
} from '../src/server.js';
import { expectRejected, expectRejectedToThrow } from './async-assert.js';

const execFileAsync = promisify(execFile);

const APP_ROOT = path.resolve(import.meta.dir, '..');
const EXAMPLE = path.join(APP_ROOT, 'owner-alpha.example.json');
const ORIGIN = 'http://127.0.0.1:4317';
const HOST = '127.0.0.1:4317';
const READER_ORIGIN = 'http://127.0.0.1:4318';
const READER_HOST = '127.0.0.1:4318';
const TOKENS = Object.freeze({
  process: 'a'.repeat(43),
  csrf: 'b'.repeat(43),
  bootstrap: 'c'.repeat(43),
  edit: 'd'.repeat(43),
});
const cleanup = [];

async function exampleConfig(change = null) {
  const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  change?.(raw);
  return validateOwnerAlphaConfig(raw);
}

function request(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`${ORIGIN}${pathname}`, {
    method,
    headers: { Host: HOST, ...headers },
    body,
  });
}

function readerRequest(pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`${READER_ORIGIN}${pathname}`, {
    method,
    headers: { Host: READER_HOST, ...headers },
    body,
  });
}

async function privateConfigFile(root, change = null) {
  const file = path.join(root, 'owner-alpha.local.json');
  const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
  change?.(raw);
  await writeFile(file, `${JSON.stringify(raw)}\n`, { mode: 0o600 });
  return file;
}

function tokenFactory(...values) {
  let index = 0;
  return () => values[index++];
}

function fixtureJob(jobId = 'job-1') {
  return {
    jobId,
    state: 'checking',
    revision: 2,
    createdAt: '2026-07-31T10:00:00.000Z',
    updatedAt: '2026-07-31T10:00:02.000Z',
    recovery: {
      classification: 'restart-safe',
      automatic: true,
      instruction: 'Discard incomplete check output and rerun deterministic checks.',
    },
    failure: null,
    privatePath: '/private/cyberbase/Notes/Page.md',
    secret: 'must-not-leak',
  };
}

const REVIEW_QUEUE_ID = 'Q-00000000-0000-4000-8000-000000000001';
const REVIEW_DIGEST = `sha-256=:${Buffer.alloc(32, 7).toString('base64')}:`;
const REVIEW_SUMMARY = Object.freeze({
  schemaVersion: 1,
  artifactType: 'cyberbaser-proposal-review-summary',
  queueId: REVIEW_QUEUE_ID,
  proposalId: 'server-review:test',
  proposalDigest: REVIEW_DIGEST,
  candidateDigest: REVIEW_DIGEST,
  reviewEvidenceDigest: REVIEW_DIGEST,
  source: {
    repository: 'https://github.com/cybersader/cyberbase.git',
    revision: 'a'.repeat(40),
    path: 'docs/example.md',
  },
  receivedAt: '2026-08-20T12:00:00Z',
  expiresAt: '2026-08-21T12:00:00Z',
  state: 'pending-review',
  lane: 'lane-b',
  tier: 'anonymous',
  route: 'full-review',
});
const REVIEW_EVIDENCE = Object.freeze({
  queueId: REVIEW_QUEUE_ID,
  proposal: prepareProposal(Buffer.from('IntroCorrect teh safely.\n'), {
    proposalId: REVIEW_SUMMARY.proposalId,
    source: REVIEW_SUMMARY.source,
    operation: { type: 'quote', selector: { quote: 'teh', prefix: 'Correct ', suffix: ' safely.' }, replacement: '</pre><script>the</script>' },
    submission: { submittedAt: '2026-08-20T12:00:00Z', rationale: 'Correct </pre><script>globalThis.pwned = true</script> safely.', evidence: ['https://example.invalid/evidence?x=1&y=2'], identityClaim: null },
  }),
  classification: {
    verifiedSubject: null,
    policyStatus: 'valid',
    policyDigest: REVIEW_DIGEST,
    classification: {
      tier: 'anonymous',
      route: 'full-review',
      reasons: ['anonymous-contributor'],
      checks: {},
    },
  },
  state: { state: 'pending-review' },
});
const REVIEW_ENTRY = Object.freeze({
  summary: REVIEW_SUMMARY,
  evidence: REVIEW_EVIDENCE,
  sourceVerification: {
    gitObjectId: 'b'.repeat(40),
  },
});
const DECISION_SUMMARY = Object.freeze({
  queueId: REVIEW_QUEUE_ID,
  action: 'approve',
  reason: 'The exact correction is appropriate.',
  decidedAt: '2026-08-20T12:00:01Z',
  reviewEvidenceDigest: REVIEW_DIGEST,
  proposalId: REVIEW_SUMMARY.proposalId,
  proposalDigest: REVIEW_SUMMARY.proposalDigest,
  candidateDigest: REVIEW_SUMMARY.candidateDigest,
  source: REVIEW_SUMMARY.source,
  receivedAt: REVIEW_SUMMARY.receivedAt,
  expiresAt: REVIEW_SUMMARY.expiresAt,
  lane: REVIEW_SUMMARY.lane,
  tier: REVIEW_SUMMARY.tier,
  route: REVIEW_SUMMARY.route,
});
const REVIEW_DECISION = Object.freeze({
  queueId: REVIEW_QUEUE_ID,
  action: 'approve',
  reason: DECISION_SUMMARY.reason,
  decidedAt: DECISION_SUMMARY.decidedAt,
  decisionAuthority: { type: 'owner-alpha-local', identity: 'cybersader' },
  authorityScope: 'decision-only',
  reviewEvidenceDigest: REVIEW_DIGEST,
  reviewEvidence: REVIEW_EVIDENCE,
});

function reviewServiceFixture({ decided = false, recordCalls = [] } = {}) {
  return Object.freeze({
    async list() {
      return {
        actionable: decided ? [] : [REVIEW_ENTRY],
        history: decided ? [{ decision: REVIEW_DECISION, summary: DECISION_SUMMARY, queueRetained: true }] : [],
        historyTruncated: false,
        nextCursor: null,
      };
    },
    async load() {
      return decided
        ? { entry: null, decision: REVIEW_DECISION }
        : { entry: REVIEW_ENTRY, decision: null };
    },
    async loadDecision() {
      return decided
        ? { decision: REVIEW_DECISION, summary: DECISION_SUMMARY, queueRetained: false }
        : null;
    },
    async record(intent) {
      recordCalls.push(intent);
      return {
        decision: REVIEW_DECISION,
        replayed: false,
        index: { decisions: [DECISION_SUMMARY] },
      };
    },
  });
}

async function handlerFixture({
  source = '---\ntitle: Exact & <source>\n---\n\nBody\n',
  saveEdit = async () => ({ jobId: 'job-1', state: 'accepted' }),
  lookupJob = async (jobId) => fixtureJob(jobId),
  siteRoot,
  publicRoot,
  config: configInput,
  proposalReview = null,
  reviewAppearance = null,
} = {}) {
  const config = configInput ?? await exampleConfig();
  const calls = [];
  const editSessions = createMemoryEditSessionStore({
    createToken: () => TOKENS.edit,
  });
  const fetch = createOwnerAlphaHandler({
    config,
    siteRoot,
    publicRoot,
    editSessions,
    createToken: tokenFactory(TOKENS.process, TOKENS.csrf, TOKENS.bootstrap),
    createJobId: () => 'job-accepted',
    createEditSession: async (input) => {
      calls.push(input);
      return { source: { text: source }, relativePath: input.renderer.relativePath, slug: input.renderer.slug };
    },
    saveEdit,
    lookupJob,
    proposalReview,
    reviewAppearance,
  });
  return { config, fetch, calls };
}

async function readerFixture({ siteRoot, config: configInput } = {}) {
  const config = configInput ?? await exampleConfig();
  return {
    config,
    fetch: createReaderHandler({ config, siteRoot, hasOwnerSession: () => true }),
  };
}

async function openEdit(fetch, query = 'relativePath=Notes%2FPage.md&slug=Notes%2Fpage') {
  const bootstrap = await fetch(request(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
  const cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0];
  const response = await fetch(request(`/owner/edit?${query}`, { headers: { Cookie: cookie } }));
  const body = await response.text();
  const csrf = body.match(/data-csrf="([^"]+)"/u)?.[1];
  const editSessionId = body.match(/data-edit-session-id="([^"]+)"/u)?.[1];
  return { bootstrap, response, body, cookie, csrf, editSessionId };
}

async function openReview(fetch, pathname = '/owner/review') {
  const bootstrap = await fetch(request(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
  const cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0];
  const response = await fetch(request(pathname, { headers: { Cookie: cookie } }));
  return { bootstrap, response, body: await response.text(), cookie };
}

async function saveRequest(fetch, open, overrides = {}, headers = {}) {
  return fetch(request('/api/edits', {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      Cookie: open.cookie,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      editSessionId: open.editSessionId,
      editedText: 'changed\n',
      csrf: open.csrf,
      ...overrides,
    }),
  }));
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe('owner-alpha loopback server boundary', () => {
  test('binds Bun only to the validated numeric loopback host and configured port', async () => {
    const config = await exampleConfig();
    let options;
    const server = { stop() {} };
    const result = startOwnerAlphaServer({
      config,
      fetch: () => new Response('ok'),
      serve(value) {
        options = value;
        return server;
      },
    });

    expect(result).toBe(server);
    expect(options.hostname).toBe('127.0.0.1');
    expect(options.port).toBe(4317);
    expect(typeof options.fetch).toBe('function');

    const readerResult = startReaderServer({
      config,
      fetch: () => new Response('ok'),
      serve(value) {
        options = value;
        return server;
      },
    });
    expect(readerResult).toBe(server);
    expect(options.hostname).toBe('127.0.0.1');
    expect(options.port).toBe(4318);
  });

  test('requires the exact Host header and does not accept aliases', async () => {
    const { fetch } = await handlerFixture();
    for (const host of ['localhost:4317', '127.0.0.1', '127.0.0.1:80', 'evil.invalid']) {
      const response = await fetch(new Request(`${ORIGIN}/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage`, {
        headers: { Host: host },
      }));
      expect(response.status).toBe(421);
      expect(await response.json()).toEqual({ error: { code: 'invalid-host' } });
    }
  });

  test('emits strict browser security headers and an HttpOnly Strict process cookie', async () => {
    const { fetch } = await handlerFixture();
    const opened = await openEdit(fetch);

    expect(opened.response.status).toBe(200);
    expect(opened.response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(opened.response.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(opened.response.headers.get('content-security-policy')).not.toContain("'unsafe-inline'");
    expect(opened.response.headers.get('x-frame-options')).toBe('DENY');
    expect(opened.bootstrap.status).toBe(303);
    expect(opened.bootstrap.headers.get('location')).toBe(`${READER_ORIGIN}/cyberbase/`);
    expect(opened.bootstrap.headers.get('set-cookie')).toBe(
      `owner_alpha_session=${TOKENS.process}; Path=/; HttpOnly; SameSite=Strict`,
    );
    expect(opened.response.headers.get('set-cookie')).toBeNull();
  });

  test('requires one process bootstrap before any owner route becomes readable', async () => {
    const { fetch } = await handlerFixture();
    const denied = await fetch(request('/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage'));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: { code: 'invalid-session' } });

    // The shared Edit control sends anyone not signed in back to visitor mode on the fixed reader origin.
    const visitor = await fetch(request('/owner/in-place?relativePath=Notes%2FPage.md&slug=Notes%2Fpage'));
    expect(visitor.status).toBe(303);
    expect(new URL(visitor.headers.get('location')).hash).toBe('#edit');
    expect(visitor.headers.get('set-cookie')).toBeNull();
    const traversal = await fetch(request('/owner/in-place?relativePath=a.md&slug=..%2Fevil'));
    expect(traversal.status).toBe(403);

    const invalid =await fetch(request(`/owner/bootstrap?token=${'z'.repeat(43)}`));
    expect(invalid.status).toBe(403);
    const opened = await openEdit(fetch);
    expect(opened.response.status).toBe(200);

    const replay = await fetch(request(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
    expect(replay.status).toBe(403);
    expect(await replay.json()).toEqual({ error: { code: 'invalid-bootstrap' } });
  });
});

describe('configured private-address server boundary', () => {
  const PRIVATE_HOST = '100.100.100.100';
  const PRIVATE_ORIGIN = `http://${PRIVATE_HOST}:4317`;

  async function privateFixture() {
    return handlerFixture({
      config: await exampleConfig((raw) => { raw.listen.host = PRIVATE_HOST; }),
    });
  }

  function privateRequest(pathname, { method = 'GET', headers = {}, body } = {}) {
    return new Request(`${PRIVATE_ORIGIN}${pathname}`, {
      method,
      headers: { Host: `${PRIVATE_HOST}:4317`, ...headers },
      body,
    });
  }

  test('passes the exact configured private host to both Bun servers', async () => {
    const config = await exampleConfig((raw) => { raw.listen.host = PRIVATE_HOST; });
    const seen = [];
    const server = { stop() {} };
    startOwnerAlphaServer({
      config,
      fetch: () => new Response('ok'),
      serve(options) {
        seen.push({ hostname: options.hostname, port: options.port });
        return server;
      },
    });
    startReaderServer({
      config,
      fetch: () => new Response('ok'),
      serve(options) {
        seen.push({ hostname: options.hostname, port: options.port });
        return server;
      },
    });
    expect(seen).toEqual([
      { hostname: PRIVATE_HOST, port: 4317 },
      { hostname: PRIVATE_HOST, port: 4318 },
    ]);
  });

  test('accepts only the configured private Host and rejects loopback aliases', async () => {
    const { fetch } = await privateFixture();
    const bootstrap = await fetch(privateRequest(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
    expect(bootstrap.status).toBe(303);
    expect(bootstrap.headers.get('location')).toBe(`http://${PRIVATE_HOST}:4318/cyberbase/`);

    for (const host of ['127.0.0.1:4317', 'localhost:4317', '100.100.100.101:4317', `${PRIVATE_HOST}:4318`]) {
      const response = await fetch(new Request(`http://${host}/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage`, {
        headers: { Host: host },
      }));
      expect(response.status).toBe(421);
    }
  });
});

describe('per-device owner sessions', () => {
  const DEVICE_TWO = Object.freeze({
    session: 'e'.repeat(43),
    csrf: 'f'.repeat(43),
    bootstrap: 'g'.repeat(43),
  });
  const DEVICE_THREE = Object.freeze({
    session: 'h'.repeat(43),
    csrf: 'i'.repeat(43),
    bootstrap: 'j'.repeat(43),
  });

  async function multiDeviceFixture() {
    const config = await exampleConfig();
    // The store loops until the token is unused, so multi-open tests need
    // distinct edit-session tokens.
    let editCount = 0;
    const editSessions = createMemoryEditSessionStore({
      createToken: () => `${TOKENS.edit.slice(0, 41)}${String(editCount++).padStart(2, '0')}`,
    });
    const fetch = createOwnerAlphaHandler({
      config,
      editSessions,
      createToken: tokenFactory(
        TOKENS.process, TOKENS.csrf, TOKENS.bootstrap,
        DEVICE_TWO.session, DEVICE_TWO.csrf, DEVICE_TWO.bootstrap,
        DEVICE_THREE.session, DEVICE_THREE.csrf, DEVICE_THREE.bootstrap,
      ),
      createJobId: () => 'job-accepted',
      createEditSession: async (input) => ({
        source: { text: '---\ntitle: T\n---\n\nBody\n' },
        relativePath: input.renderer.relativePath,
        slug: input.renderer.slug,
      }),
      saveEdit: async () => ({ jobId: 'job-accepted', state: 'accepted' }),
      lookupJob: async (jobId) => fixtureJob(jobId),
    });
    return { fetch };
  }

  test('each consumed bootstrap issues a distinct session cookie and CSRF token', async () => {
    const { fetch } = await multiDeviceFixture();
    const first = await openEdit(fetch);
    expect(first.cookie).toBe(`owner_alpha_session=${TOKENS.process}`);
    expect(first.csrf).toBe(TOKENS.csrf);

    const second = fetch.issueBootstrap();
    expect(second).toBe(DEVICE_TWO.bootstrap);
    const bootstrapped = await fetch(request(`/owner/bootstrap?token=${second}`));
    expect(bootstrapped.status).toBe(303);
    const secondCookie = bootstrapped.headers.get('set-cookie').split(';', 1)[0];
    expect(secondCookie).toBe(`owner_alpha_session=${DEVICE_TWO.session}`);

    const secondEdit = await fetch(request('/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage', {
      headers: { Cookie: secondCookie },
    }));
    expect(secondEdit.status).toBe(200);
    const secondCsrf = (await secondEdit.text()).match(/data-csrf="([^"]+)"/u)?.[1];
    expect(secondCsrf).toBe(DEVICE_TWO.csrf);

    const firstStillValid = await fetch(request('/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage', {
      headers: { Cookie: first.cookie },
    }));
    expect(firstStillValid.status).toBe(200);
  });

  test('rejects a Save that pairs one device cookie with another device CSRF token', async () => {
    const { fetch } = await multiDeviceFixture();
    const first = await openEdit(fetch);
    const bootstrapped = await fetch(request(`/owner/bootstrap?token=${fetch.issueBootstrap()}`));
    const secondCookie = bootstrapped.headers.get('set-cookie').split(';', 1)[0];

    const crossed = await fetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: secondCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        editSessionId: first.editSessionId,
        editedText: 'changed\n',
        csrf: first.csrf,
      }),
    }));
    expect(crossed.status).toBe(403);
    expect(await crossed.json()).toEqual({ error: { code: 'invalid-csrf' } });
  });

  test('re-arming replaces only the unused bootstrap link and never active sessions', async () => {
    const { fetch } = await multiDeviceFixture();
    const first = await openEdit(fetch);

    const armed = fetch.issueBootstrap();
    const rearmed = fetch.issueBootstrap();
    expect(rearmed).not.toBe(armed);

    const staleLink = await fetch(request(`/owner/bootstrap?token=${armed}`));
    expect(staleLink.status).toBe(403);

    const freshLink = await fetch(request(`/owner/bootstrap?token=${rearmed}`));
    expect(freshLink.status).toBe(303);

    const firstStillValid = await fetch(request('/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage', {
      headers: { Cookie: first.cookie },
    }));
    expect(firstStillValid.status).toBe(200);
  });
});

describe('privileged proposal review routes', () => {
  async function enabledFixture(options = {}) {
    const config = await exampleConfig((raw) => {
      raw.proposalReview.enabled = true;
      raw.proposalReview.socketPath = '/run/user/1000/cyberbaser/review.sock';
    });
    return handlerFixture({ config, ...options });
  }

  test('keeps every review route unavailable while the exact feature branch is disabled', async () => {
    const { fetch } = await handlerFixture();
    const opened = await openEdit(fetch);
    for (const pathname of [
      '/owner/review',
      `/owner/review/${REVIEW_QUEUE_ID}`,
      `/owner/decisions/${REVIEW_QUEUE_ID}`,
      '/api/review',
    ]) {
      const response = await fetch(request(pathname, { headers: { Cookie: opened.cookie } }));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: 'proposal-review-disabled' } });
    }
  });

  test('renders a content-first inbox and escaped editorial detail under the owner CSP', async () => {
    const { fetch } = await enabledFixture({ proposalReview: reviewServiceFixture() });
    const opened = await openReview(fetch);
    expect(opened.response.status).toBe(200);
    expect(opened.body).toContain('<h1>Proposals</h1>');
    expect(opened.body).toContain('Needs review');
    expect(opened.body).toContain('Decided');
    expect(opened.body).toContain(`href="/owner/review/${REVIEW_QUEUE_ID}"`);
    expect(opened.body).toContain('class="proposal-row-title" title="Example">Example</strong>');
    expect(opened.body).toContain('class="proposal-row-count">1 change</span>');
    expect(opened.body).not.toContain('changed-proposed');
    expect(opened.body).not.toContain('<dt>Queue ID</dt>');
    expect(opened.body).not.toContain('<dt>Trust</dt>');
    expect(opened.response.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(opened.response.headers.get('content-security-policy')).not.toContain("'unsafe-inline'");

    const edit = await fetch(request('/owner/edit?relativePath=Notes%2FPage.md&slug=Notes%2Fpage', {
      headers: { Cookie: opened.cookie },
    }));
    expect(await edit.text()).toContain('<a href="/owner/review">Review proposals</a>');

    const detail = await fetch(request(`/owner/review/${REVIEW_QUEUE_ID}`, {
      headers: { Cookie: opened.cookie },
    }));
    const detailBody = await detail.text();
    expect(detail.status).toBe(200);
    expect(detailBody).toContain('The page can’t be shown here, so this is the exact change.');
    expect(detailBody).not.toContain('Compare full versions');
    expect(detailBody).toContain('<section class="rv-sheet" id="rv-sheet" aria-label="Cyberbaser, private to you">');
    expect(detailBody).toContain('Approve this proposal?');
    expect(detailBody).toContain('<details class="rv-details" id="publication-review-fallback">');
    expect(detailBody).toContain('<summary>Details</summary>');
    expect(detailBody).toContain('<section id="publication-review-details">');
    expect(detailBody).toContain('docs/example.md');
    expect(detailBody).toContain('id="decision-reason"');
    expect(detailBody).toContain('This records your decision. The page stays exactly as it is.');
    expect(detailBody).toContain('type="button" data-action="reject"');
    expect(detailBody).toContain('type="button" data-action="approve"');
    expect(detailBody).toContain('<dialog id="decision-dialog"');
    expect(detailBody).toContain('anonymous-contributor');
    expect(detailBody).toContain('&lt;/pre&gt;&lt;script&gt;the&lt;/script&gt;');
    expect(detailBody).toContain('Correct &lt;/pre&gt;&lt;script&gt;globalThis.pwned = true&lt;/script&gt; safely.');
    expect(detailBody).not.toContain('<script>globalThis.pwned');
    expect(detailBody).toContain('data-max-reason-bytes="4096"');
    expect(detailBody).toContain('<script src="/owner/assets/review.js" defer></script>');

    const asset = await fetch(request('/owner/assets/review.js', {
      headers: { Cookie: opened.cookie },
    }));
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    const assetBody = await asset.text();
    expect(assetBody).toContain('reviewEvidenceDigest');
    expect(assetBody).toContain('showModal');
    expect(assetBody).toContain("event.key === 'ArrowRight'");
    expect(assetBody).not.toContain('data-review-tab');
  });

  test('shows exact byte bounds without inventing quote context or a complete note', async () => {
    const offsetEntry = structuredClone(REVIEW_ENTRY);
    offsetEntry.evidence.proposal.operation.type = 'offset';
    offsetEntry.evidence.proposal.operation.selector = null;
    const service = {
      ...reviewServiceFixture(),
      async load() { return { entry: offsetEntry, decision: null }; },
    };
    const { fetch } = await enabledFixture({ proposalReview: service });
    const opened = await openReview(fetch, `/owner/review/${REVIEW_QUEUE_ID}`);
    expect(opened.response.status).toBe(200);
    expect(opened.body).toContain('Change 1: Bytes 13–16');
    expect(opened.body).toContain('<h4>Before</h4><pre>teh</pre>');
    expect(opened.body).toContain('The page can’t be shown here, so this is the exact change.');
    expect(opened.body).not.toContain('Compare full versions');
  });

  test('returns bounded review projections and rejects unknown or duplicate list queries', async () => {
    const { fetch } = await enabledFixture({ proposalReview: reviewServiceFixture() });
    const opened = await openReview(fetch);
    const api = await fetch(request('/api/review', { headers: { Cookie: opened.cookie } }));
    expect(api.status).toBe(200);
    const body = await api.json();
    expect(body.actionable).toEqual([{
      summary: REVIEW_SUMMARY,
      sourceVerification: REVIEW_ENTRY.sourceVerification,
    }]);
    expect(JSON.stringify(body)).not.toContain('globalThis.pwned');

    for (const pathname of ['/owner/review?state=expired', '/owner/review?cursor=a&cursor=b']) {
      const invalid = await fetch(request(pathname, { headers: { Cookie: opened.cookie } }));
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({ error: { code: 'invalid-review-query' } });
    }
  });

  function projectedEntry({ baseText, oldText, replacementText, start, type = 'quote' }) {
    const entry = structuredClone(REVIEW_ENTRY);
    const startByte = start ?? Buffer.byteLength(baseText.slice(0, baseText.indexOf(oldText)), 'utf8');
    const endByte = startByte + Buffer.byteLength(oldText, 'utf8');
    entry.evidence.proposal = prepareProposal(Buffer.from(baseText), {
      proposalId: entry.evidence.proposal.proposalId,
      source: entry.evidence.proposal.source,
      submission: entry.evidence.proposal.submission,
      operation: type === 'quote'
        ? { type, selector: { quote: oldText }, replacement: replacementText }
        : { type, start: startByte, end: endByte, replacement: replacementText },
    });
    const buffer = Buffer.from(baseText, 'utf8');
    const candidateText = Buffer.concat([buffer.subarray(0, startByte), Buffer.from(replacementText), buffer.subarray(endByte)]).toString('utf8');
    entry.document = { baseText, candidateText, reason: null };
    return entry;
  }

  async function renderMode(entry, mode) {
    const service = {
      ...reviewServiceFixture(),
      async load() { return { entry, decision: null }; },
    };
    const { fetch } = await enabledFixture({ proposalReview: service });
    const opened = await openReview(fetch, `/owner/review/${REVIEW_QUEUE_ID}?mode=${mode}`);
    expect(opened.response.status).toBe(200);
    return opened.body;
  }

  // The note itself is served on its own sandboxed route, not in the shell.
  async function renderFrame(entry) {
    const service = {
      ...reviewServiceFixture(),
      async load() { return { entry, decision: null }; },
    };
    const { fetch } = await enabledFixture({ proposalReview: service });
    const opened = await openReview(fetch);
    const framed = await fetch(request(`/owner/review/${REVIEW_QUEUE_ID}/page`, { headers: { Cookie: opened.cookie } }));
    expect(framed.status).toBe(200);
    return framed.text();
  }

  test('shows a changed passage exactly once even when the page holds invisible characters', async () => {
    const baseText = 'Intro\u200b text.\n\nMiddle para.\n\nTail changed.\n';
    const entry = projectedEntry({ baseText, oldText: 'changed', replacementText: 'edited' });
    const body = await renderMode(entry, 'changes');
    const document = await renderFrame(entry);
    expect(document.match(/Middle para\./gu)).toHaveLength(1);
    expect(document.match(/⟦U\+200B ZERO WIDTH SPACE⟧/gu)).toHaveLength(1);
    expect(document).toContain('<del>changed</del>');
    expect(document).toContain('<ins>edited</ins>');
    const comparison = body.split('<summary>Compare full versions</summary>')[1];
    expect(comparison.match(/Exact source · changed passage/gu)).toHaveLength(1);
    expect(comparison).toContain('<del class="doc-removed">changed</del>');
    expect(comparison).toContain('<ins class="doc-added">edited</ins>');
  });

  test('keeps a change appended at the end of the page visible in every mode', async () => {
    const baseText = '# T\n\nAlpha.\n';
    const entry = projectedEntry({
      baseText,
      oldText: '',
      replacementText: '\nAdded at the end.\n',
      start: Buffer.byteLength(baseText, 'utf8'),
      type: 'offset',
    });
    const changes = await renderMode(entry, 'changes');
    expect(changes).toContain('<ins class="doc-added">');
    expect(changes).toContain('Added at the end.');
    expect(changes.match(/Exact source · changed passage/gu)).toHaveLength(1);
    const current = await renderMode(entry, 'current');
    expect(current).toContain('insertion point');
    const proposed = await renderMode(entry, 'proposed');
    expect(proposed).toContain('Added at the end.');
  });

  test('shows the declared change for an empty pinned page', async () => {
    const entry = projectedEntry({ baseText: '', oldText: '', replacementText: 'Hello there.\n', start: 0, type: 'offset' });
    const changes = await renderMode(entry, 'changes');
    expect(changes).toContain('<ins class="doc-added">Hello there.');
    expect(changes).not.toContain('<div class="reading-body document-changes"></div>');
  });

  test('keeps the removed and added halves of one whole-line change in one passage', async () => {
    const baseText = 'Alpha.\n\nBeta.\n';
    const entry = projectedEntry({ baseText, oldText: 'Alpha.\n', replacementText: 'Gamma.\n' });
    const changes = await renderMode(entry, 'changes');
    expect(changes.match(/Exact source · changed passage/gu)).toHaveLength(1);
    expect(changes).toContain('<del class="doc-removed">Alpha.');
    expect(changes).toContain('<ins class="doc-added">Gamma.');
  });

  test('names the reading bound instead of a missing page when the text is withheld', async () => {
    const entry = structuredClone(REVIEW_ENTRY);
    const reason = 'the pinned page exceeds the 262144 byte reading bound, so only the declared change spans are shown';
    entry.document = { baseText: null, candidateText: null, reason };
    const body = await renderFrame(entry);
    expect(body).toContain(reason);
    expect(body).not.toContain('does not exist in the pinned base');
    expect(await renderMode(entry, 'changes')).toContain('The page can’t be shown here, so this is the exact change.');
  });

  test('keeps verified reading text out of list and detail JSON projections', async () => {
    const entry = {
      ...REVIEW_ENTRY,
      document: { baseText: 'private-base-sentinel', candidateText: 'private-candidate-sentinel', reason: null },
    };
    const service = {
      ...reviewServiceFixture(),
      async list() {
        return { actionable: [entry], history: [], historyTruncated: false, nextCursor: null };
      },
      async load() { return { entry, decision: null }; },
    };
    const { fetch } = await enabledFixture({ proposalReview: service });
    const opened = await openReview(fetch);
    for (const pathname of ['/api/review', `/api/review/${REVIEW_QUEUE_ID}`]) {
      const result = await fetch(request(pathname, { headers: { Cookie: opened.cookie } }));
      expect(result.status).toBe(200);
      const payload = await result.json();
      expect(JSON.stringify(payload)).not.toContain('private-base-sentinel');
      expect(JSON.stringify(payload)).not.toContain('private-candidate-sentinel');
      expect(payload.document).toBeUndefined();
    }
  });

  test('requires exact Origin, per-device CSRF, closed JSON, and server-side evidence reload for decisions', async () => {
    const calls = [];
    const { fetch } = await enabledFixture({
      proposalReview: reviewServiceFixture({ recordCalls: calls }),
    });
    const opened = await openReview(fetch, `/owner/review/${REVIEW_QUEUE_ID}`);
    const decisionPath = `/api/review/${REVIEW_QUEUE_ID}/decision`;
    const body = {
      queueId: REVIEW_QUEUE_ID,
      reviewEvidenceDigest: REVIEW_DIGEST,
      action: 'approve',
      reason: 'The exact correction is appropriate.',
      csrf: TOKENS.csrf,
    };

    const crossOrigin = await fetch(request(decisionPath, {
      method: 'POST',
      headers: { Origin: 'https://evil.invalid', Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    expect(crossOrigin.status).toBe(403);

    const badCsrf = await fetch(request(decisionPath, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, csrf: 'z'.repeat(43) }),
    }));
    expect(badCsrf.status).toBe(403);

    const unknown = await fetch(request(decisionPath, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, source: '/tmp/canonical.md' }),
    }));
    expect(unknown.status).toBe(400);

    // This fixture omits document text, so the page cannot be shown and approving needs acknowledgement.
    const unacknowledged = await fetch(request(decisionPath, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    expect(unacknowledged.status).toBe(409);
    expect(await unacknowledged.json()).toMatchObject({ error: { code: 'unseen-changes-not-acknowledged' } });

    const accepted = await fetch(request(decisionPath, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, acknowledgedInvisible: true }),
    }));
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({
      queueId: REVIEW_QUEUE_ID,
      action: 'approve',
      replayed: false,
      statusUrl: `/owner/decisions/${REVIEW_QUEUE_ID}`,
    });
    expect(calls).toEqual([{
      queueId: REVIEW_QUEUE_ID,
      reviewEvidenceDigest: REVIEW_DIGEST,
      action: 'approve',
      reason: 'The exact correction is appropriate.',
    }]);
  });

  test('maps decision contention and stale snapshot cursors to bounded retry responses', async () => {
    const config = await exampleConfig((raw) => {
      raw.proposalReview.enabled = true;
      raw.proposalReview.socketPath = '/run/user/1000/cyberbaser/review.sock';
    });
    const busyService = {
      ...reviewServiceFixture(),
      async list() { throw new OwnerAlphaError('review-ipc-invalid-cursor', 'stale'); },
      async record() { throw new OwnerAlphaError('lock-busy', 'busy'); },
    };
    const { fetch } = await handlerFixture({ config, proposalReview: busyService });
    const bootstrap = await fetch(request(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
    const cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0];

    const stale = await fetch(request('/owner/review?cursor=stale', { headers: { Cookie: cookie } }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: { code: 'review-ipc-invalid-cursor' } });

    const blocked = await fetch(request(`/api/review/${REVIEW_QUEUE_ID}/decision`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        queueId: REVIEW_QUEUE_ID,
        reviewEvidenceDigest: REVIEW_DIGEST,
        action: 'reject',
        reason: 'The proposal requires another review pass.',
        csrf: TOKENS.csrf,
      }),
    }));
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({ error: { code: 'lock-busy' } });
  });

  function applicationServiceFixture({ status, applyResult = null, applyError = null, applyCalls = [], listApplication = null }) {
    const base = reviewServiceFixture({ decided: true });
    return Object.freeze({
      ...base,
      async list() {
        const listed = await base.list();
        return { ...listed, history: listed.history.map((entry) => ({ ...entry, application: listApplication })) };
      },
      applicationAvailable: true,
      async applicationStatus(queueId) {
        return { queueId, attempts: [], latest: null, reason: null, details: {}, branchTip: null, input: null, ...status };
      },
      async apply(queueId) {
        applyCalls.push(queueId);
        if (applyError) throw applyError;
        return applyResult;
      },
    });
  }

  // A suggestion that arrived as a pull request on the owner's forge.
  function forgeEntry({ queueId, headSha, receivedAt }) {
    const summary = {
      ...REVIEW_SUMMARY,
      queueId,
      proposalId: `forgejo-pr:731:42:${headSha}`,
      source: { ...REVIEW_SUMMARY.source, repository: 'https://forge.home.arpa:8443/cybersader/cyberbase.git' },
      receivedAt,
      lane: 'lane-a',
      tier: 'trusted-human',
      route: 'auto-merge',
    };
    const evidence = {
      ...REVIEW_EVIDENCE,
      queueId,
      carrier: { schemaVersion: 1, artifactType: 'cyberbaser-proposal-queue-carrier', lane: 'lane-a', replayScope: REVIEW_DIGEST, metadata: { repositoryId: '731', pullRequestNumber: 42, headSha } },
      classification: {
        ...REVIEW_EVIDENCE.classification,
        verifiedSubject: { author: 'forgejo:https://forge.home.arpa:8443#user=123', authorType: 'human' },
        classification: { tier: 'trusted-human', route: 'auto-merge', reasons: ['trusted-typo-class'], checks: {} },
      },
    };
    return { summary, evidence, sourceVerification: { gitObjectId: 'b'.repeat(40) } };
  }

  test('a forge pull request reads as one suggestion: forge line on the row and header, earlier heads folded, and a close reminder once applied', async () => {
    const older = forgeEntry({ queueId: 'Q-00000000-0000-4000-8000-0000000000a1', headSha: 'a'.repeat(40), receivedAt: '2026-09-30T09:00:00Z' });
    const newer = forgeEntry({ queueId: 'Q-00000000-0000-4000-8000-0000000000a2', headSha: 'b'.repeat(40), receivedAt: '2026-09-30T10:00:00Z' });
    const decision = {
      ...REVIEW_DECISION,
      queueId: newer.summary.queueId,
      reviewEvidence: newer.evidence,
    };
    const decisionSummary = { ...DECISION_SUMMARY, queueId: newer.summary.queueId, proposalId: newer.summary.proposalId, source: newer.summary.source, lane: 'lane-a', tier: 'trusted-human', route: 'auto-merge' };
    const latest = { attempt: 1, appliedAt: '2026-09-30T11:00:00Z', jobId: 'OA-forge', jobState: 'pushing', failure: null, retryable: false };
    const service = Object.freeze({
      async list() {
        return { actionable: [older, newer, REVIEW_ENTRY], history: [], historyTruncated: false, nextCursor: null };
      },
      async load(queueId) {
        const entry = [older, newer, REVIEW_ENTRY].find((item) => item.summary.queueId === queueId);
        return { entry, decision: null };
      },
      async loadDecision(queueId) {
        return queueId === newer.summary.queueId ? { decision, summary: decisionSummary, queueRetained: true } : null;
      },
      async record() { throw new Error('not used'); },
      applicationAvailable: true,
      async applicationStatus() {
        return { queueId: newer.summary.queueId, state: 'applied', reason: null, details: {}, branchTip: null, input: null, attempts: [latest], latest };
      },
      async apply() { throw new Error('not used'); },
    });
    const { fetch } = await enabledFixture({ proposalReview: service });
    const opened = await openReview(fetch);
    expect(opened.body).toContain('<span class="section-count">2 waiting</span>');
    expect(opened.body).toContain('From pull request #42 on your forge');
    expect(opened.body).not.toContain('href="https://forge.home.arpa:8443/cybersader/cyberbase/pulls/42"');
    expect(opened.body).toContain(`<a class="proposal-row-link" href="/owner/review/${newer.summary.queueId}">`);
    expect(opened.body).not.toContain(`<a class="proposal-row-link" href="/owner/review/${older.summary.queueId}">`);
    expect(opened.body).toContain(`Earlier version of this request: <a href="/owner/review/${older.summary.queueId}">received`);

    const detail = await fetch(request(`/owner/review/${newer.summary.queueId}`, { headers: { Cookie: opened.cookie } }));
    const detailBody = await detail.text();
    expect(detail.status).toBe(200);
    expect(detailBody).toContain('pull request #42</a> on your forge by forge account #123');

    const receipt = await fetch(request(`/owner/decisions/${newer.summary.queueId}`, { headers: { Cookie: opened.cookie } }));
    const receiptBody = await receipt.text();
    expect(receipt.status).toBe(200);
    expect(receiptBody).toContain('<h1 id="application-heading">Applying</h1>');
    expect(receiptBody).toContain('Pull request #42</a> on your forge is still open. Close it there; this app never writes to your forge.');
  });

  test('the receipt offers the separate apply step only while the page is still exactly as reviewed', async () => {
    const eligible = await enabledFixture({ proposalReview: applicationServiceFixture({ status: { state: 'eligible' } }) });
    const opened = await openReview(eligible.fetch);
    const ready = await eligible.fetch(request(`/owner/decisions/${REVIEW_QUEUE_ID}`, { headers: { Cookie: opened.cookie } }));
    const readyBody = await ready.text();
    expect(ready.status).toBe(200);
    expect(readyBody).toContain('<h1 id="application-heading">Approved</h1>');
    expect(readyBody).toContain('The page has not changed. Applying is a separate step.');
    expect(readyBody).toContain('data-apply>Apply to page</button>');
    expect(readyBody).toContain('<script src="/owner/assets/apply.js" defer></script>');
    expect(readyBody).toContain(`data-queue-id="${REVIEW_QUEUE_ID}" data-csrf="${TOKENS.csrf}"`);
    expect(readyBody).toContain('This changes the page, commits and pushes it, and publishes it');
    const asset = await eligible.fetch(request('/owner/assets/apply.js', { headers: { Cookie: opened.cookie } }));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("/apply`");
    const api = await eligible.fetch(request(`/api/decisions/${REVIEW_QUEUE_ID}`, { headers: { Cookie: opened.cookie } }));
    expect((await api.json()).application).toMatchObject({ queueId: REVIEW_QUEUE_ID, state: 'eligible' });

    const stale = await enabledFixture({ proposalReview: applicationServiceFixture({ status: { state: 'stale', reason: 'source-changed' } }) });
    const staleOpened = await openReview(stale.fetch);
    const staleBody = await (await stale.fetch(request(`/owner/decisions/${REVIEW_QUEUE_ID}`, { headers: { Cookie: staleOpened.cookie } }))).text();
    expect(staleBody).toContain('Approved, but the page has moved on</h1>');
    expect(staleBody).toContain('The page changed after you reviewed this suggestion');
    expect(staleBody).not.toContain('data-apply');
    expect(staleBody).not.toContain('/owner/assets/apply.js');

    const blocked = await enabledFixture({ proposalReview: applicationServiceFixture({ status: { state: 'unapplicable', reason: 'frontmatter-change' } }) });
    const blockedOpened = await openReview(blocked.fetch);
    const blockedBody = await (await blocked.fetch(request(`/owner/decisions/${REVIEW_QUEUE_ID}`, { headers: { Cookie: blockedOpened.cookie } }))).text();
    expect(blockedBody).toContain('Approved, but it can’t be applied</h1>');
    expect(blockedBody).toContain('metadata block at the top of the page');
    expect(blockedBody).not.toContain('data-apply');

    const latest = { attempt: 1, appliedAt: '2026-09-27T09:00:00Z', jobId: 'OA-applied', jobState: 'pushing', failure: null, retryable: false };
    const applied = await enabledFixture({ proposalReview: applicationServiceFixture({ status: { state: 'applied', attempts: [latest], latest }, listApplication: { state: 'applied', jobId: 'OA-applied', jobState: 'pushing', appliedAt: '2026-09-27T09:00:00Z' } }) });
    const appliedOpened = await openReview(applied.fetch);
    expect(appliedOpened.body).toContain('decision-label decision-applied">Applied');
    expect(appliedOpened.body).not.toContain('decision-label decision-approve">Approved');
    const live = await enabledFixture({ proposalReview: applicationServiceFixture({ status: { state: 'applied', attempts: [latest], latest }, listApplication: { state: 'live', jobId: 'OA-applied', jobState: 'completed', appliedAt: '2026-09-27T09:00:00Z' } }) });
    const liveOpened = await openReview(live.fetch);
    expect(liveOpened.body).toContain('decision-label decision-live">Live');
    const liveApi = await live.fetch(request('/api/review', { headers: { Cookie: liveOpened.cookie } }));
    expect((await liveApi.json()).history[0].application).toMatchObject({ state: 'live', jobId: 'OA-applied' });
    const appliedBody = await (await applied.fetch(request(`/owner/decisions/${REVIEW_QUEUE_ID}`, { headers: { Cookie: appliedOpened.cookie } }))).text();
    expect(appliedBody).toContain('<h1 id="application-heading">Applying</h1>');
    expect(appliedBody).toContain('<strong>Pushing to your repository</strong>');
    expect(appliedBody).toContain('href="/owner/jobs/OA-applied">Follow it</a>');
    expect(appliedBody).toContain('Applied <time');
    expect(appliedBody).not.toContain('data-apply');
  });

  test('the apply route needs the session, the CSRF token, and an exact body, then hands the owner to the job', async () => {
    const applyCalls = [];
    const { fetch } = await enabledFixture({
      proposalReview: applicationServiceFixture({
        status: { state: 'eligible' },
        applyResult: { applied: true, status: { state: 'applied' }, event: { attempt: 1 }, job: { jobId: 'OA-started', state: 'accepted' } },
        applyCalls,
      }),
    });
    const opened = await openReview(fetch);
    const anonymous = await fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(anonymous.status).toBe(403);
    const badCsrf = await fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.process }),
    }));
    expect(badCsrf.status).toBe(403);
    const badBody = await fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf, action: 'apply' }),
    }));
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toEqual({ error: { code: 'invalid-apply-request' } });
    expect(applyCalls).toEqual([]);

    const started = await fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({
      queueId: REVIEW_QUEUE_ID,
      attempt: 1,
      jobId: 'OA-started',
      state: 'accepted',
      statusUrl: '/owner/jobs/OA-started',
      jsonUrl: '/api/jobs/OA-started',
    });
    expect(applyCalls).toEqual([REVIEW_QUEUE_ID]);
  });

  test('the apply route refuses without effect when the page moved, when already applied, or when applying is unavailable', async () => {
    const staleFixture = await enabledFixture({
      proposalReview: applicationServiceFixture({
        status: { state: 'eligible' },
        applyResult: { applied: false, status: { queueId: REVIEW_QUEUE_ID, state: 'stale', reason: 'source-changed', attempts: [] }, event: null, job: null },
      }),
    });
    const opened = await openReview(staleFixture.fetch);
    const stale = await staleFixture.fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(stale.status).toBe(422);
    expect(await stale.json()).toMatchObject({ error: { code: 'application-stale', reason: 'source-changed' }, statusUrl: `/owner/decisions/${REVIEW_QUEUE_ID}` });

    const appliedFixture = await enabledFixture({
      proposalReview: applicationServiceFixture({
        status: { state: 'applied' },
        applyResult: { applied: false, status: { queueId: REVIEW_QUEUE_ID, state: 'applied', reason: null, attempts: [] }, event: null, job: null },
      }),
    });
    const appliedOpened = await openReview(appliedFixture.fetch);
    const twice = await appliedFixture.fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: appliedOpened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(twice.status).toBe(409);
    expect(await twice.json()).toMatchObject({ error: { code: 'application-applied' } });

    const busyFixture = await enabledFixture({
      proposalReview: applicationServiceFixture({ status: { state: 'eligible' }, applyError: new OwnerAlphaError('lock-busy', 'busy') }),
    });
    const busyOpened = await openReview(busyFixture.fetch);
    const busy = await busyFixture.fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: busyOpened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: { code: 'lock-busy' } });

    const unavailable = await enabledFixture({ proposalReview: reviewServiceFixture({ decided: true }) });
    const unavailableOpened = await openReview(unavailable.fetch);
    const refused = await unavailable.fetch(request(`/api/review/${REVIEW_QUEUE_ID}/apply`, {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: unavailableOpened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queueId: REVIEW_QUEUE_ID, csrf: TOKENS.csrf }),
    }));
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: { code: 'application-unavailable' } });
  });

  test('redirects decided proposals to a content-first immutable receipt without queue retention', async () => {
    const { fetch } = await enabledFixture({
      proposalReview: reviewServiceFixture({ decided: true }),
    });
    const opened = await openReview(fetch);
    expect(opened.body).toContain('<h2 id="history-heading">Decided</h2>');
    expect(opened.body).toContain('decision-label decision-approve">Approved');
    expect(opened.body).not.toContain('The exact correction is appropriate.');

    const staleDetail = await fetch(request(`/owner/review/${REVIEW_QUEUE_ID}`, {
      headers: { Cookie: opened.cookie },
      redirect: 'manual',
    }));
    expect(staleDetail.status).toBe(303);
    expect(staleDetail.headers.get('location')).toBe(`/owner/decisions/${REVIEW_QUEUE_ID}`);

    const history = await fetch(request(`/owner/decisions/${REVIEW_QUEUE_ID}`, {
      headers: { Cookie: opened.cookie },
    }));
    const body = await history.text();
    expect(history.status).toBe(200);
    expect(body).toContain('<h1 id="application-heading">Approved</h1>');
    expect(body).toContain('The exact correction is appropriate.');
    expect(body).toContain('The page has not changed. Putting it on the page isn’t available in this setup.');
    expect(body).not.toContain('/owner/assets/apply.js');
    expect(body).toContain('<summary>Details</summary>');
    expect(body).toContain('No longer retained; exact reviewed evidence is embedded here.');
    expect(body).not.toContain('data-action="approve"');
    expect(body).not.toContain('data-action="reject"');
    expect(body).not.toContain('<dialog');
  });

  test('constructs a review service only for enabled config and binds recording to the configured owner', async () => {
    const disabled = await exampleConfig();
    expect(createOwnerProposalReviewService({ config: disabled })).toBeNull();

    const enabled = await exampleConfig((raw) => {
      raw.proposalReview.enabled = true;
      raw.proposalReview.socketPath = '/run/user/1000/cyberbaser/review.sock';
    });
    const recordCalls = [];
    let recoverCalls = 0;
    const service = createOwnerProposalReviewService({
      config: enabled,
      context: { storeRoot: '/private/store' },
      source: {
        async list() { return { entries: [], nextCursor: null }; },
        async load() { throw new Error('a recorded queue ID must not reload source'); },
      },
      recoverDecisions: async () => {
        recoverCalls += 1;
        return { decisions: [REVIEW_DECISION] };
      },
      recordDecision: async (input) => {
        recordCalls.push(input);
        return { decision: REVIEW_DECISION };
      },
    });
    expect((await service.load(REVIEW_QUEUE_ID)).decision).toBe(REVIEW_DECISION);
    expect((await service.load(REVIEW_QUEUE_ID)).decision).toBe(REVIEW_DECISION);
    expect(recoverCalls).toBe(1);
    await service.record({ queueId: REVIEW_QUEUE_ID });
    expect(recoverCalls).toBe(2);
    await service.load(REVIEW_QUEUE_ID);
    expect(recoverCalls).toBe(2);
    expect(recordCalls[0]).toMatchObject({
      context: { storeRoot: '/private/store' },
      ownerIdentity: 'cybersader',
      intent: { queueId: REVIEW_QUEUE_ID },
    });
  });
});

describe('owner-alpha runtime startup', () => {
  test('builds before binding, then serves browse, edit, Save, and status through one runtime', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-runtime-'));
    cleanup.push(projectRoot);
    await execFileAsync('git', ['init', '-q', projectRoot]);
    await writeFile(path.join(projectRoot, '.gitignore'), '.workspace/\n');
    const events = [];
    let ownerFetch;
    let readerFetch;
    const configFile = await privateConfigFile(projectRoot);

    const started = await runOwnerAlphaServer({
      configFile,
      projectRoot,
      rebuildSite: async ({ config, projectRoot: receivedRoot }) => {
        events.push('rebuild');
        expect(config.listen.port).toBe(4317);
        expect(receivedRoot).toBe(projectRoot);
        const siteRoot = path.join(projectRoot, config.workspace.site);
        await mkdir(siteRoot, { recursive: true });
        await writeFile(path.join(siteRoot, 'index.html'), '<!doctype html><h1>Runtime Cyberbase</h1>');
      },
      loadPipeline: async ({ config, projectRoot: receivedRoot, context }) => {
        events.push('pipeline');
        expect(config.listen.port).toBe(4317);
        expect(receivedRoot).toBe(projectRoot);
        expect(context.storeRoot).toBe(path.join(projectRoot, '.workspace/owner-alpha/store'));
        return {
          saveEdit: async ({ jobId }) => ({ jobId, state: 'accepted' }),
          getJob: async (jobId) => fixtureJob(jobId),
        };
      },
      createHandler: (options) => createOwnerAlphaHandler({
        ...options,
        createToken: tokenFactory(TOKENS.process, TOKENS.csrf, TOKENS.bootstrap),
        createJobId: () => 'job-runtime',
        createEditSession: async () => ({ source: { text: '# Runtime source\n' } }),
      }),
      recoverDecisions: async (context) => {
        events.push('recover-decisions');
        expect(context.storeRoot).toBe(path.join(projectRoot, '.workspace/owner-alpha/store'));
        return { decisions: [], index: { decisions: [] } };
      },
      recoverJobs: async ({ context }) => {
        events.push('recover-jobs');
        expect(context.storeRoot).toBe(path.join(projectRoot, '.workspace/owner-alpha/store'));
        return [];
      },
      serve(options) {
        events.push(`serve-${options.port}`);
        expect(options.hostname).toBe('127.0.0.1');
        if (options.port === 4317) ownerFetch = options.fetch;
        else if (options.port === 4318) readerFetch = options.fetch;
        else throw new Error(`unexpected port ${options.port}`);
        return { stop() {}, url: new URL(`http://127.0.0.1:${options.port}`) };
      },
    });

    expect(started.ownerOrigin).toBe(ORIGIN);
    expect(started.readerOrigin).toBe(READER_ORIGIN);
    expect(started.bootstrapToken).toBe(TOKENS.bootstrap);
    expect(await started.recovery).toEqual([]);
    expect(events).toEqual([
      'rebuild',
      'pipeline',
      'serve-4317',
      'serve-4318',
      'recover-decisions',
      'recover-jobs',
    ]);

    for (const method of ['GET', 'HEAD']) {
      const absent = await readerFetch(readerRequest('/cyberbase/', { method }));
      expect(absent.status).toBe(403);
      const bad = await readerFetch(readerRequest('/cyberbase/', { method, headers: { Cookie: `owner_alpha_session=${'z'.repeat(43)}` } }));
      expect(bad.status).toBe(403);
      expect(await bad.text()).not.toContain('Runtime Cyberbase');
    }
    const opened = await openEdit(ownerFetch);
    const browsed = await readerFetch(readerRequest('/cyberbase/', { headers: { Cookie: opened.cookie } }));
    expect(browsed.status).toBe(200);
    expect(browsed.headers.get('cache-control')).toContain('no-store');
    expect(await browsed.text()).toContain('Runtime Cyberbase');

    expect(opened.response.status).toBe(200);
    expect(opened.body).toContain('# Runtime source');

    const saved = await saveRequest(ownerFetch, opened, { editedText: '# Updated runtime source\n' });
    expect(saved.status).toBe(202);
    expect(await saved.json()).toEqual({
      jobId: 'job-runtime',
      state: 'accepted',
      statusUrl: '/owner/jobs/job-runtime',
      jsonUrl: '/api/jobs/job-runtime',
    });

    const status = await ownerFetch(request('/api/jobs/job-runtime', {
      headers: { Cookie: opened.cookie },
    }));
    expect(status.status).toBe(200);
    expect((await status.json()).state).toBe('checking');
  });

  test('the recovery gate keeps synchronous entry points synchronous', async () => {
    const gate = createRecoveryGate();
    const start = gate.wrapSync(({ jobId }) => ({ accepted: { jobId } }));
    const save = gate.wrapAsync(async ({ jobId }) => ({ jobId }));
    expect(gate.recovering()).toBe('running');
    expect(() => start({ jobId: 'a' })).toThrow(expect.objectContaining({ code: 'recovery-in-progress' }));
    expect(await expectRejected(save({ jobId: 'a' }))).toHaveProperty('code', 'recovery-in-progress');
    gate.settle(true);
    expect(gate.recovering()).toBe(false);
    // Publication needs its durable acceptance handle back at once, not a promise.
    expect(start({ jobId: 'b' })).toEqual({ accepted: { jobId: 'b' } });
    expect(await save({ jobId: 'b' })).toEqual({ jobId: 'b' });
    const failed = createRecoveryGate();
    failed.settle(false);
    expect(failed.recovering()).toBe('failed');
    expect(() => failed.wrapSync(() => 1)()).toThrow(expect.objectContaining({ code: 'recovery-failed' }));
  });

  // The owner must be able to sign in right after a restart, even when an
  // earlier job is still being resumed (offline, a deployment check can retry
  // for 15 minutes). This replaces the old guarantee "no sign-in link until
  // recovery is done" with the invariant it stood for: no owner act runs beside
  // a recovering job. Reading and signing in are allowed; every owner POST and
  // every gated pipeline entry is refused with one plain message until
  // recovery settles, and stays refused if recovery fails.
  for (const outcome of ['settles', 'fails']) test(`signs in during recovery and refuses owner acts until recovery ${outcome}`, async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-recovering-'));
    cleanup.push(projectRoot);
    await execFileAsync('git', ['init', '-q', projectRoot]);
    await writeFile(path.join(projectRoot, '.gitignore'), '.workspace/\n');
    const configFile = await privateConfigFile(projectRoot);
    let finish;
    const recoveryGate = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    let ownerFetch;
    let gatedSave;
    const saves = [];
    const started = await runOwnerAlphaServer({
      configFile,
      projectRoot,
      rebuildSite: async ({ config }) => {
        const siteRoot = path.join(projectRoot, config.workspace.site);
        await mkdir(siteRoot, { recursive: true });
        await writeFile(path.join(siteRoot, 'index.html'), '<!doctype html><h1>Runtime Cyberbase</h1>');
      },
      loadPipeline: async () => ({
        saveEdit: async ({ jobId }) => { saves.push(jobId); return { jobId, state: 'accepted' }; },
        getJob: async (jobId) => fixtureJob(jobId),
        resumeJob: async ({ jobId }) => ({ jobId, state: 'completed' }),
      }),
      createHandler: (options) => {
        gatedSave = options.saveEdit;
        return createOwnerAlphaHandler({
          ...options,
          createToken: tokenFactory(TOKENS.process, TOKENS.csrf, TOKENS.bootstrap),
          createJobId: () => 'job-runtime',
          createEditSession: async () => ({ source: { text: '# Runtime source\n' } }),
        });
      },
      recoverDecisions: async () => ({ decisions: [], index: { decisions: [] } }),
      recoverJobs: async () => recoveryGate,
      serve(options) {
        if (options.port === 4317) ownerFetch = options.fetch;
        return { stop() {}, url: new URL(`http://127.0.0.1:${options.port}`) };
      },
    });

    // Recovery has not settled, yet the owner signs in and opens a page.
    const opened = await openEdit(ownerFetch);
    expect(opened.bootstrap.status).toBe(303);
    expect(opened.response.status).toBe(200);
    const refused = await saveRequest(ownerFetch, opened, { editedText: '# Updated\n' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: 'recovery-in-progress',
      message: 'Finishing an earlier publish. Try again in a moment.' } });
    // Paired devices and the signed socket reach the same pipeline entry.
    expect(await expectRejected(gatedSave({ jobId: 'job-device' }))).toHaveProperty('code', 'recovery-in-progress');
    expect(saves).toEqual([]);

    if (outcome === 'settles') {
      finish.resolve([{ jobId: 'job-earlier', state: 'completed' }]);
      expect(await started.recovery).toEqual([{ jobId: 'job-earlier', state: 'completed' }]);
      const saved = await saveRequest(ownerFetch, opened, { editedText: '# Updated\n' });
      expect(saved.status).toBe(202);
      expect(saves).toEqual(['job-runtime']);
    } else {
      finish.reject(new Error('resume failed'));
      await expectRejectedToThrow(started.recovery, 'resume failed');
      const stillRefused = await saveRequest(ownerFetch, opened, { editedText: '# Updated\n' });
      expect(stillRefused.status).toBe(503);
      expect((await stillRefused.json()).error.code).toBe('recovery-failed');
      expect(await expectRejected(gatedSave({ jobId: 'job-device' }))).toHaveProperty('code', 'recovery-failed');
      expect(saves).toEqual([]);
      const reading = await ownerFetch(request('/api/jobs/job-runtime', { headers: { Cookie: opened.cookie } }));
      expect(reading.status).toBe(200);
    }
  });

  test('starts the suggestion intake after the site build and stops it with the runtime', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-suggest-runtime-'));
    cleanup.push(projectRoot);
    await execFileAsync('git', ['init', '-q', projectRoot]);
    await writeFile(path.join(projectRoot, '.gitignore'), '.workspace/\n');
    const configFile = await privateConfigFile(projectRoot, (raw) => {
      raw.proposalReview.enabled = true;
      raw.proposalReview.socketPath = '/run/user/1000/cyberbaser/review.sock';
      raw.suggestions.form.enabled = true;
    });
    const events = [];
    let closed = 0;
    const runtime = await runOwnerAlphaServer({
      configFile,
      projectRoot,
      rebuildSite: async () => { events.push('rebuild'); },
      startSuggestions: async ({ config, projectRoot: receivedRoot }) => {
        events.push('suggestions');
        expect(config.suggestions.form.enabled).toBe(true);
        expect(receivedRoot).toBe(projectRoot);
        return {
          formOrigin: 'http://127.0.0.1:4319',
          forge: null,
          async close() { closed += 1; return 0; },
        };
      },
      loadPipeline: async () => {
        events.push('pipeline');
        return { saveEdit: async () => ({ jobId: 'job-runtime', state: 'accepted' }), getJob: async () => null };
      },
      createReviewClient: () => ({ list() {}, load() {} }),
      createReviewSource: () => ({ list() {}, load() {} }),
      createReviewService: () => reviewServiceFixture(),
      createHandler() {
        const handler = async () => new Response('owner');
        Object.defineProperties(handler, {
          bootstrapToken: { value: TOKENS.bootstrap },
          issueBootstrap: { value: () => TOKENS.bootstrap },
        });
        return handler;
      },
      createReader: () => async () => new Response('reader'),
      startServers: ({ ownerFetch }) => ({
        ownerOrigin: ORIGIN,
        readerOrigin: READER_ORIGIN,
        bootstrapToken: ownerFetch.bootstrapToken,
        issueBootstrap: ownerFetch.issueBootstrap,
        stop() { events.push('stop'); },
      }),
      recoverDecisions: async () => ({ decisions: [], index: { decisions: [] } }),
      recoverJobs: async () => [],
    });
    expect(events).toEqual(['rebuild', 'suggestions', 'pipeline']);
    expect(runtime.suggestions).toEqual({ formOrigin: 'http://127.0.0.1:4319', forge: null });
    expect(await runtime.stop(true)).toBe(0);
    expect(closed).toBe(1);
    expect(events.at(-1)).toBe('stop');

    // Off means nothing to start and nothing reported.
    const plainFile = await privateConfigFile(projectRoot);
    const plain = await runOwnerAlphaServer({
      configFile: plainFile,
      projectRoot,
      rebuildSite: async () => {},
      loadPipeline: async () => ({ saveEdit: async () => ({}), getJob: async () => null }),
      createHandler() {
        const handler = async () => new Response('owner');
        Object.defineProperties(handler, {
          bootstrapToken: { value: TOKENS.bootstrap },
          issueBootstrap: { value: () => TOKENS.bootstrap },
        });
        return handler;
      },
      createReader: () => async () => new Response('reader'),
      startServers: () => ({ ownerOrigin: ORIGIN, readerOrigin: READER_ORIGIN, stop() {} }),
      recoverDecisions: async () => ({ decisions: [], index: { decisions: [] } }),
      recoverJobs: async () => [],
    });
    expect(plain.suggestions).toBeNull();
    expect(await plain.stop(true)).toBeNull();
  });

  test('constructs the enabled review client, validation source, decision service, and handler without sharing intake authority', async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-review-runtime-'));
    cleanup.push(projectRoot);
    await execFileAsync('git', ['init', '-q', projectRoot]);
    await writeFile(path.join(projectRoot, '.gitignore'), '.workspace/\n');
    const socketPath = '/run/user/1000/cyberbaser/review.sock';
    const configFile = await privateConfigFile(projectRoot, (raw) => {
      raw.proposalReview.enabled = true;
      raw.proposalReview.socketPath = socketPath;
    });
    const client = { list() {}, load() {} };
    const source = { list() {}, load() {} };
    const service = reviewServiceFixture();
    const calls = [];

    const runtime = await runOwnerAlphaServer({
      configFile,
      projectRoot,
      rebuildSite: async () => {},
      loadPipeline: async () => ({
        saveEdit: async () => ({ jobId: 'job-runtime', state: 'accepted' }),
        getJob: async () => null,
      }),
      createReviewClient(options) {
        calls.push(['client', options]);
        return client;
      },
      createReviewSource(options) {
        calls.push(['source', options.client, options.config.proposalReview]);
        return source;
      },
      createReviewService(options) {
        calls.push(['service', options.context.storeRoot, options.source]);
        return service;
      },
      createHandler(options) {
        calls.push(['handler', options.proposalReview]);
        const handler = async () => new Response('owner');
        Object.defineProperties(handler, {
          bootstrapToken: { value: TOKENS.bootstrap },
          issueBootstrap: { value: () => TOKENS.bootstrap },
        });
        return handler;
      },
      createReader: () => async () => new Response('reader'),
      startServers: ({ ownerFetch }) => ({
        ownerOrigin: ORIGIN,
        readerOrigin: READER_ORIGIN,
        bootstrapToken: ownerFetch.bootstrapToken,
        issueBootstrap: ownerFetch.issueBootstrap,
        stop() {},
      }),
      recoverDecisions: async () => ({ decisions: [], index: { decisions: [] } }),
      recoverJobs: async () => [],
    });

    expect(await runtime.recovery).toEqual([]);
    expect(calls).toEqual([
      ['client', { socketPath, requestTimeoutMs: 5000 }],
      ['source', client, {
        enabled: true,
        socketPath,
        requestTimeoutMs: 5000,
        maxListEntries: 100,
      }],
      ['service', path.join(projectRoot, '.workspace/owner-alpha/store'), source],
      ['handler', service],
    ]);
  });
});

describe('automatic startup recovery', () => {
  test('enumerates durable jobs and resumes only states marked automatic', async () => {
    const config = await exampleConfig();
    const resumed = [];
    const results = await recoverOwnerAlphaJobs({
      config,
      context: {},
      listJobs: async () => [
        { jobId: 'job-accepted', recovery: { automatic: true } },
        { jobId: 'job-completed', recovery: { automatic: false } },
        { jobId: 'job-live-retry', recovery: { automatic: true } },
      ],
      pipeline: {
        async resumeJob({ jobId }) {
          resumed.push(jobId);
          return { jobId, state: 'completed' };
        },
      },
    });

    expect(resumed).toEqual(['job-accepted', 'job-live-retry']);
    expect(results.map((result) => result.jobId)).toEqual(resumed);
  });

  test('fails closed when resumable durable jobs have no resume adapter', async () => {
    const config = await exampleConfig();
    try {
      await recoverOwnerAlphaJobs({
        config,
        context: {},
        listJobs: async () => [{ jobId: 'job-accepted', recovery: { automatic: true } }],
        pipeline: {},
      });
    } catch (error) {
      expect(error).toBeInstanceOf(OwnerAlphaError);
      expect(error.code).toBe('automatic-recovery-unavailable');
      return;
    }
    throw new Error('expected automatic recovery to fail closed');
  });
});

describe('server-side edit sessions and one Save', () => {
  test('accepts only relativePath and slug, creates the source session server-side, and preserves textarea bytes', async () => {
    const source = '\n&<textarea>\n</textarea>\n';
    const { fetch, calls } = await handlerFixture({ source });
    const opened = await openEdit(fetch);

    expect(opened.response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].renderer).toEqual({ relativePath: 'Notes/Page.md', slug: 'Notes/page' });
    expect(opened.body).toContain(`<textarea id="edited-text" name="editedText" spellcheck="false" autocomplete="off">\n\n&amp;&lt;textarea>\n&lt;/textarea>\n</textarea>`);
    expect(opened.body.match(/<button\b/gu)).toHaveLength(2);
    expect(opened.body).toContain('id="save-button">Save</button>');
    expect(opened.body).not.toContain('Review proposals');
    expect(opened.body).not.toContain('Apply');
    expect(opened.body).not.toContain('Commit');
    expect(opened.body).not.toContain('Push');
    expect(opened.body).not.toContain('Deploy');
  });

  test('rejects aliases, duplicate parameters, and unknown edit query fields', async () => {
    const { fetch, calls } = await handlerFixture();
    const bootstrap = await fetch(request(`/owner/bootstrap?token=${TOKENS.bootstrap}`));
    const cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0];
    const queries = [
      'path=Notes%2FPage.md&slug=Notes%2Fpage',
      'relativePath=Notes%2FPage.md&relativePath=Other.md&slug=Notes%2Fpage',
      'relativePath=Notes%2FPage.md&slug=Notes%2Fpage&root=%2Ftmp',
    ];
    for (const query of queries) {
      const response = await fetch(request(`/owner/edit?${query}`, { headers: { Cookie: cookie } }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: 'invalid-edit-query' } });
    }
    expect(calls).toHaveLength(0);
  });

  test('rejects missing or cross-origin POSTs before calling the Save pipeline', async () => {
    let saves = 0;
    const { fetch } = await handlerFixture({ saveEdit: async () => { saves += 1; } });
    const opened = await openEdit(fetch);

    for (const origin of [null, 'http://localhost:4317', 'https://127.0.0.1:4317', 'https://evil.invalid']) {
      const headers = {
        Cookie: opened.cookie,
        'Content-Type': 'application/json',
      };
      if (origin !== null) headers.Origin = origin;
      const response = await fetch(request('/api/edits', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          editSessionId: opened.editSessionId,
          editedText: 'changed\n',
          csrf: opened.csrf,
        }),
      }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { code: 'invalid-origin' } });
    }
    expect(saves).toBe(0);
  });

  test('requires the process cookie and CSRF token, then sends only bound session and edited text to Save', async () => {
    const saves = [];
    const { fetch } = await handlerFixture({
      saveEdit: async (input) => {
        saves.push(input);
        return { jobId: 'job-accepted', state: 'accepted' };
      },
    });
    const opened = await openEdit(fetch);

    const noCookie = await fetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    }));
    expect(noCookie.status).toBe(403);

    const badCsrf = await saveRequest(fetch, opened, { csrf: 'd'.repeat(43) });
    expect(badCsrf.status).toBe(403);
    expect(saves).toHaveLength(0);

    const accepted = await saveRequest(fetch, opened, { editedText: 'exact edited text\n' });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({
      jobId: 'job-accepted',
      state: 'accepted',
      statusUrl: '/owner/jobs/job-accepted',
      jsonUrl: '/api/jobs/job-accepted',
    });
    expect(saves).toEqual([{
      jobId: 'job-accepted',
      session: {
        source: { text: '---\ntitle: Exact & <source>\n---\n\nBody\n' },
        relativePath: 'Notes/Page.md',
        slug: 'Notes/page',
      },
      editedText: 'exact edited text\n',
    }]);

    const replay = await saveRequest(fetch, opened);
    expect(replay.status).toBe(410);
    expect(saves).toHaveLength(1);
  });

  test('returns 202 only after Save reports exact durable acceptance', async () => {
    let accept;
    let settled = false;
    const acceptance = new Promise((resolve) => { accept = resolve; });
    const { fetch } = await handlerFixture({
      saveEdit: () => acceptance,
      lookupJob: async () => { throw new Error('Save acceptance must not be inferred by polling'); },
    });
    const opened = await openEdit(fetch);

    const pending = saveRequest(fetch, opened).then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    accept({ jobId: 'job-accepted', state: 'accepted' });
    const accepted = await pending;
    expect(accepted.status).toBe(202);
    expect((await accepted.json()).jobId).toBe('job-accepted');
  });

  test('returns a startup pipeline error instead of issuing a phantom job route', async () => {
    const { fetch } = await handlerFixture({
      saveEdit: async () => { throw new OwnerAlphaError('lock-busy', 'busy'); },
      lookupJob: async () => null,
    });
    const opened = await openEdit(fetch);

    const rejected = await saveRequest(fetch, opened);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ error: { code: 'lock-busy' } });
  });

  test('does not return an error while local durable acceptance is still pending', async () => {
    const config = await exampleConfig((raw) => { raw.limits.requestTimeoutMs = 50; });
    const { fetch } = await handlerFixture({
      config,
      saveEdit: async () => {
        await new Promise((resolve) => setTimeout(resolve, 75));
        return { jobId: 'job-accepted', state: 'accepted' };
      },
    });
    const opened = await openEdit(fetch);

    const accepted = await saveRequest(fetch, opened);
    expect(accepted.status).toBe(202);
    expect((await accepted.json()).state).toBe('accepted');
  });

  test('enforces JSON content type, a closed body shape, edited byte limits, and total body limits', async () => {
    const config = await exampleConfig((raw) => {
      raw.limits.maxReplacementBytes = 8;
      raw.limits.maxChangedBytes = 16;
      raw.limits.maxSourceBytes = 32;
      raw.limits.maxArtifactBytes = 512;
    });
    const { fetch } = await handlerFixture({ config });
    const opened = await openEdit(fetch);

    const wrongType = await fetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'text/plain' },
      body: '{}',
    }));
    expect(wrongType.status).toBe(415);

    const invalidUtf8 = await fetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: new Uint8Array([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
    }));
    expect(invalidUtf8.status).toBe(400);

    const unknown = await saveRequest(fetch, opened, { command: 'git push' });
    expect(unknown.status).toBe(400);

    const editedTooLarge = await saveRequest(fetch, opened, { editedText: 'x'.repeat(33) });
    expect(editedTooLarge.status).toBe(400);

    const bodyTooLarge = await fetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: opened.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ padding: 'x'.repeat(600) }),
    }));
    expect(bodyTooLarge.status).toBe(413);
  });

  test('expires short-lived edit sessions without invoking Save', async () => {
    let now = 100;
    let saves = 0;
    const config = await exampleConfig();
    const editSessions = createMemoryEditSessionStore({
      ttlMs: 10,
      now: () => now,
      createToken: () => TOKENS.edit,
    });
    const fetch = createOwnerAlphaHandler({
      config,
      editSessions,
      createToken: tokenFactory(TOKENS.process, TOKENS.csrf, TOKENS.bootstrap),
      createEditSession: async () => ({ source: { text: 'source\n' } }),
      saveEdit: async () => { saves += 1; },
      lookupJob: async () => null,
    });
    const opened = await openEdit(fetch);
    now = 111;

    const expired = await saveRequest(fetch, opened);
    expect(expired.status).toBe(410);
    expect(saves).toBe(0);
  });
});

describe('configured Quartz static site', () => {
  test('redirects the slashless site home for GET and HEAD', async () => {
    const { fetch } = await readerFixture();
    for (const method of ['GET', 'HEAD']) {
      const redirected = await fetch(readerRequest('/cyberbase', { method }));
      expect(redirected.status).toBe(308);
      expect(redirected.headers.get('location')).toBe('/cyberbase/');
      expect(redirected.headers.get('content-security-policy')).toContain("form-action http://127.0.0.1:4317");
      expect(await redirected.text()).toBe('');
    }
  });

  test('recovers one extra encoding layer on existing safe clean URLs and directories only', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-encoded-site-'));
    cleanup.push(siteRoot);
    const folder = '📁-03---Curations,-Stacks';
    await mkdir(path.join(siteRoot, folder));
    await writeFile(path.join(siteRoot, folder, 'index.html'), '<h1>Folder</h1>');
    await writeFile(path.join(siteRoot, folder, 'MFA-methods.html'), '<h1>MFA methods</h1>');
    const { fetch } = await readerFixture({ siteRoot });
    const canonical = `/cyberbase/${encodeURIComponent(folder)}/MFA-methods`;
    const doubledComma = canonical.replace('%2C', '%252C');
    for (const method of ['GET', 'HEAD']) {
      const redirected = await fetch(readerRequest(doubledComma, { method }));
      expect(redirected.status).toBe(308);
      expect(redirected.headers.get('location')).toBe(canonical);
      const resolved = await fetch(readerRequest(redirected.headers.get('location'), { method }));
      expect(resolved.status).toBe(200);
      expect(resolved.headers.get('location')).toBeNull();
    }
    const directory = `/cyberbase/${encodeURIComponent(folder)}/`;
    const redirectedDirectory = await fetch(readerRequest(directory.replace('%2C', '%252C')));
    expect(redirectedDirectory.status).toBe(308);
    expect(redirectedDirectory.headers.get('location')).toBe(directory);
    expect((await fetch(readerRequest(directory))).status).toBe(200);
    for (const original of [canonical, canonical.replace('%2C', ','), `/cyberbase/${folder}/MFA-methods`]) {
      expect((await fetch(readerRequest(original))).status).toBe(200);
    }
  });

  test('does not decode twice when the originally requested percent-bearing filename exists', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-percent-site-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'literal%2C.html'), '<h1>Literal percent</h1>');
    await writeFile(path.join(siteRoot, 'literal,.html'), '<h1>Comma</h1>');
    const { fetch } = await readerFixture({ siteRoot });
    const original = await fetch(readerRequest('/cyberbase/literal%252C'));
    expect(original.status).toBe(200);
    expect(await original.text()).toBe('<h1>Literal percent</h1>');
    expect(original.headers.get('location')).toBeNull();
  });

  test('rejects unsafe extra encodings and symlinks without redirecting or exposing outside bytes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-extra-encoding-'));
    cleanup.push(root);
    const siteRoot = path.join(root, 'site');
    await mkdir(siteRoot);
    await writeFile(path.join(root, 'secret.html'), 'outside-private');
    await symlink(path.join(root, 'secret.html'), path.join(siteRoot, 'linked,.html'));
    const { fetch } = await readerFixture({ siteRoot });
    for (const encoded of [
      '%252e%252e/secret.html', '%252E%252E/secret.html', '%252e%252e%252fsecret.html',
      '%252fsecret.html', '%255csecret.html', '%2500secret.html', '%250asecret.html',
      'linked%252C.html', '%25ZZ',
    ]) {
      const rejected = await fetch(readerRequest(`/cyberbase/${encoded}`));
      expect(rejected.status).toBe(404);
      expect(rejected.headers.get('location')).toBeNull();
      expect(await rejected.text()).not.toContain('outside-private');
    }
  });

  test('keeps missing and triple-encoded paths at 404 without repeated recovery', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-missing-encoding-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'exists,.html'), '<h1>Exists</h1>');
    const { fetch } = await readerFixture({ siteRoot });
    for (const encoded of ['missing%252C', 'exists%25252C']) {
      const missing = await fetch(readerRequest(`/cyberbase/${encoded}`));
      expect(missing.status).toBe(404);
      expect(missing.headers.get('location')).toBeNull();
    }
  });

  test('offers a safe HTML 404 with site-home navigation only to HTML clients', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-html-404-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'index.html'), '<h1>Home</h1>');
    const { fetch } = await readerFixture({ siteRoot });
    const home = await fetch(readerRequest('/cyberbase/'));
    for (const pathname of ['/cyberbase/missing%252C', '/not-a-reader-route']) {
      const missing = await fetch(readerRequest(pathname, { headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' } }));
      expect(missing.status).toBe(404);
      expect(missing.headers.get('content-type')).toBe('text/html; charset=utf-8');
      const html = await missing.text();
      expect(html).toContain('<h1>Page not found</h1>');
      expect(html).toContain('href="/cyberbase/"');
      expect(html).not.toContain(pathname);
      for (const header of ['content-security-policy', 'x-content-type-options', 'referrer-policy', 'cross-origin-resource-policy']) {
        expect(missing.headers.get(header)).toBe(home.headers.get(header));
      }
    }
    const head = await fetch(readerRequest('/cyberbase/missing', { method: 'HEAD', headers: { Accept: 'text/html' } }));
    expect(head.status).toBe(404);
    expect(head.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await head.text()).toBe('');
    for (const accept of ['', 'application/json', '*/*', 'text/html;q=0,application/json']) {
      const missing = await fetch(readerRequest('/cyberbase/missing', { headers: { Accept: accept } }));
      expect(missing.status).toBe(404);
      expect(missing.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(await missing.json()).toEqual({ error: { code: 'not-found' } });
    }
  });

  test('serves the configured cached site with clean URLs and HEAD support', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-site-'));
    cleanup.push(siteRoot);
    await mkdir(path.join(siteRoot, 'notes'), { recursive: true });
    await writeFile(path.join(siteRoot, 'index.html'), '<h1>Quartz home</h1>');
    await writeFile(path.join(siteRoot, 'notes', 'index.html'), '<h1>Notes</h1>');
    await writeFile(path.join(siteRoot, 'notes', 'page.html'), '<h1>Clean URL page</h1>');
    const { fetch } = await readerFixture({ siteRoot });

    const home = await fetch(readerRequest('/cyberbase/'));
    expect(home.status).toBe(200);
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await home.text()).toBe('<h1>Quartz home</h1>');

    const nested = await fetch(readerRequest('/cyberbase/notes/'));
    expect(await nested.text()).toBe('<h1>Notes</h1>');

    const cleanUrl = await fetch(readerRequest('/cyberbase/notes/page'));
    expect(cleanUrl.status).toBe(200);
    expect(cleanUrl.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await cleanUrl.text()).toBe('<h1>Clean URL page</h1>');

    const head = await fetch(readerRequest('/cyberbase/', { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength('<h1>Quartz home</h1>')));

    const privilegedRoute = await fetch(readerRequest('/owner/assets/editor.js'));
    expect(privilegedRoute.status).toBe(404);
  });

  test('lets reader pages talk to the suggestion intake only when the owner turned the form on', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-form-csp-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'index.html'), '<h1>Quartz home</h1>');
    const off = await readerFixture({ siteRoot });
    const offCsp = (await off.fetch(readerRequest('/cyberbase/'))).headers.get('content-security-policy');
    expect(offCsp).toContain("connect-src 'self';");
    expect(offCsp).not.toContain('4319');

    const raw = JSON.parse(await readFile(EXAMPLE, 'utf8'));
    raw.proposalReview.enabled = true;
    raw.proposalReview.socketPath = '/run/user/1000/cyberbaser/review.sock';
    raw.suggestions.form.enabled = true;
    const on = await readerFixture({ siteRoot, config: raw });
    const onCsp = (await on.fetch(readerRequest('/cyberbase/'))).headers.get('content-security-policy');
    expect(onCsp).toContain("connect-src 'self' http://127.0.0.1:4319;");
    expect(onCsp).toContain("form-action http://127.0.0.1:4317");
  });

  test('serves Quartz scripts only on the unprivileged reader origin', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-quartz-csp-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'index.html'), `<!doctype html><html><body>
<script src="./prescript.js" type="application/javascript" spa-preserve></script>
<script>const fetchData = fetch("./static/contentIndex.json").then(data => data.json())</script>
<script src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/copy-tex.min.js"></script>
<script src="./postscript.js" type="module"></script>
</body></html>`);
    const { fetch } = await readerFixture({ siteRoot });

    const response = await fetch(readerRequest('/cyberbase/'));
    const body = await response.text();
    const csp = response.headers.get('content-security-policy');
    expect(response.status).toBe(200);
    expect(body).toContain('<script src="./prescript.js"');
    expect(body).toContain('<script>const fetchData');
    expect(body).toContain('copy-tex.min.js');
    expect(body).toContain('<script src="./postscript.js"');
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net");
    expect(csp).toContain("form-action http://127.0.0.1:4317");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test('cannot reach owner APIs from the reader origin or without bootstrap state', async () => {
    const siteRoot = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-quartz-script-'));
    cleanup.push(siteRoot);
    await writeFile(path.join(siteRoot, 'index.html'), '<!doctype html><script>globalThis.readerControlled = true</script>');
    const { fetch: readerFetch } = await readerFixture({ siteRoot });
    const { fetch: ownerFetch } = await handlerFixture();

    const rendered = await readerFetch(readerRequest('/cyberbase/'));
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).toContain('readerControlled');
    const readerApi = await readerFetch(readerRequest('/api/edits', { method: 'POST', body: '{}' }));
    expect(readerApi.status).toBe(405);

    const ownerApi = await ownerFetch(request('/api/edits', {
      method: 'POST',
      headers: { Origin: READER_ORIGIN, 'Content-Type': 'application/json' },
      body: '{}',
    }));
    expect(ownerApi.status).toBe(403);
    expect(await ownerApi.json()).toEqual({ error: { code: 'invalid-session' } });
  });

  test('rejects traversal, encoded separators, symlink files, and symlink directories', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-static-'));
    const outside = await mkdtemp(path.join(os.tmpdir(), 'owner-alpha-outside-'));
    cleanup.push(root, outside);
    await writeFile(path.join(outside, 'secret.html'), 'private');
    await symlink(path.join(outside, 'secret.html'), path.join(root, 'linked.html'));
    await symlink(outside, path.join(root, 'linked-dir'));
    const { fetch } = await readerFixture({ siteRoot: root });

    for (const pathname of [
      '/cyberbase/%2Fetc%2Fpasswd',
      '/cyberbase/linked.html',
      '/cyberbase/linked-dir/secret.html',
    ]) {
      const response = await fetch(readerRequest(pathname));
      expect([400, 404]).toContain(response.status);
      expect(await response.text()).not.toContain('private');
    }
  });
});

describe('job status routes', () => {
  test('a job started from an approved suggestion says so, links back to it, and reports its stage in plain words', async () => {
    const { fetch } = await handlerFixture({
      lookupJob: async (jobId) => ({
        ...fixtureJob(jobId),
        state: 'pushing',
        origin: { type: 'approved-proposal', queueId: REVIEW_QUEUE_ID, relativePath: 'docs/example.md', secret: 'must-not-leak' },
      }),
    });
    const opened = await openEdit(fetch);
    const api = await fetch(request('/api/jobs/OA-from-suggestion', { headers: { Cookie: opened.cookie } }));
    const body = await api.json();
    expect(body.origin).toEqual({ type: 'approved-proposal', queueId: REVIEW_QUEUE_ID, relativePath: 'docs/example.md' });
    expect(JSON.stringify(body)).not.toContain('must-not-leak');
    const page = await fetch(request('/owner/jobs/OA-from-suggestion', { headers: { Cookie: opened.cookie } }));
    const pageBody = await page.text();
    expect(page.status).toBe(200);
    expect(pageBody).toContain('<h1 id="save-heading">example</h1>');
    expect(pageBody).toContain('<strong id="job-stage">Saving</strong>');
    expect(pageBody).toContain('data-step="check" data-status="done"');
    expect(pageBody).toContain('data-step="save" data-status="current"');
    expect(pageBody).toContain('data-step="site" data-status="pending"');
    expect(pageBody).toContain(`href="/owner/decisions/${REVIEW_QUEUE_ID}">Back to the suggestion</a>`);
    expect(pageBody).not.toContain('must-not-leak');

    const stopped = await handlerFixture({
      lookupJob: async (jobId) => ({ ...fixtureJob(jobId), state: 'blocked-pre-apply', failure: { code: 'ofm-damage', retryable: false, secret: 'must-not-leak' } }),
    });
    const stoppedOpened = await openEdit(stopped.fetch);
    const stoppedBody = await (await stopped.fetch(request('/owner/jobs/OA-stopped', { headers: { Cookie: stoppedOpened.cookie } }))).text();
    expect(stoppedBody).toContain('<strong id="job-stage">The save did not finish. Open Details for what happened.</strong>');
    expect(stoppedBody).toContain('data-step="check" data-status="stopped"');
    expect(stoppedBody).toContain('Stopped (ofm-damage).');
    expect(stoppedBody).not.toContain('must-not-leak');
  });

  test('a finished job follows the site colour scheme, and only the owner’s own edit offers Edit again', async () => {
    for (const [origin, colorScheme, editAgain] of [
      [{ type: 'approved-proposal', queueId: REVIEW_QUEUE_ID, relativePath: 'docs/example.md' }, 'dark', false],
      [{ type: 'owner-edit', relativePath: 'docs/example.md' }, 'light', true],
    ]) {
      const { fetch } = await handlerFixture({ reviewAppearance: { siteTitle: 'Cyberbase', colorScheme },
        lookupJob: async (jobId) => ({ ...fixtureJob(jobId), state: 'completed', origin }) });
      const opened = await openEdit(fetch);
      const html = await (await fetch(request('/owner/jobs/OA-done', { headers: { Cookie: opened.cookie } }))).text();
      expect(html).toContain(`<body class="save-page owner-scheme-${colorScheme}">`);
      expect(html).toContain('>View page</a>');
      expect(html.includes('>Edit again</a>')).toBe(editAgain);
    }
  });

  test('reports an unchanged render as published without implying a text transition', async () => {
    const { fetch } = await handlerFixture({
      lookupJob: async (jobId) => ({ ...fixtureJob(jobId), state: 'completed', liveKind: 'no-visible-change' }),
    });
    const { cookie } = await openEdit(fetch);
    const api = await fetch(request('/api/jobs/OA-PROPERTIES', { headers: { Cookie: cookie } }));
    expect(await api.json()).toHaveProperty('liveCopy', 'Published, nothing visible changed');
    const page = await fetch(request('/owner/jobs/OA-PROPERTIES', { headers: { Cookie: cookie } }));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<strong id="job-stage">Published, nothing visible changed</strong>');
    expect(html).not.toContain('<strong id="job-stage">Saved</strong>');
  });

  test('returns a redacted job projection as JSON and a control-free status page', async () => {
    const { fetch } = await handlerFixture();
    const opened = await openEdit(fetch);
    const api = await fetch(request('/api/jobs/job-1', { headers: { Cookie: opened.cookie } }));
    expect(api.status).toBe(200);
    const body = await api.text();
    expect(body).not.toContain('/private/cyberbase');
    expect(body).not.toContain('must-not-leak');
    expect(JSON.parse(body)).toEqual({
      jobId: 'job-1',
      state: 'checking',
      revision: 2,
      createdAt: '2026-07-31T10:00:00.000Z',
      updatedAt: '2026-07-31T10:00:02.000Z',
      recovery: {
        classification: 'restart-safe',
        automatic: true,
        instruction: 'Discard incomplete check output and rerun deterministic checks.',
      },
      failure: null,
    });

    const page = await fetch(request('/owner/jobs/job-1', { headers: { Cookie: opened.cookie } }));
    const pageBody = await page.text();
    expect(page.status).toBe(200);
    expect(pageBody).toContain('<h1 id="save-heading">Your page</h1>');
    expect(pageBody).toContain('<strong id="job-stage">Checking</strong>');
    expect(pageBody).toContain('data-step="check" data-status="current"');
    expect(pageBody).toContain('data-step="save" data-status="pending"');
    expect(pageBody).toContain('<span id="job-state">checking</span>');
    expect(pageBody).toContain('Return to Cyberbase');
    expect(pageBody).not.toContain('Back to the suggestion');
    expect(pageBody).not.toContain('<button');
    expect(pageBody).not.toContain('/private/cyberbase');
    expect(pageBody).not.toContain('must-not-leak');
  });
});
