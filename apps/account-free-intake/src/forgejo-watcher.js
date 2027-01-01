// The forge watcher: the intake service's second ear.
//
// The service already holds the proposal queue's only writer lock for the
// public form. This module lets the same process watch one Forgejo repository
// for open pull requests, read each one through the Lane A adapter with its
// own private clone, and enqueue the exact suggestion as a Lane A entry with
// the author's forge identity attached. It is read-only towards the forge:
// no comments, labels, merges, closes, or pushes. It writes only to its
// private clone (retained refs) and to the queue through the open writer.

import { execFile } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  createForgejoApi,
  createForgejoGitReader,
  createTokenFileReader,
  deriveForgejoPullRequestProposal,
  ForgejoIntakeError,
} from '@cyberbaser/forgejo-intake';
import { digestBytes, ProposalQueueError } from '@cyberbaser/proposal-queue';

const execFileAsync = promisify(execFile);
const RETAINED_REF_ROOT = 'refs/cyberbaser/lane-a/retained';
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_MAX_LIST_PAGES = 10;
const DEFAULT_MAX_REQUESTS_PER_POLL = 60;
const DEFAULT_MAX_POLL_DURATION_MS = 30_000;
const MAX_SWEEP_PAGES = 200;
const REQUESTS_PER_INGEST = 4;
const TRUNCATION_MESSAGES = Object.freeze({
  'page-limit': 'Poll stopped after reaching its page limit; the next poll will continue from the remaining open pull requests.',
  'request-limit': 'Poll stopped after reaching its request limit; the next poll will continue from the remaining open pull requests.',
  'time-limit': 'Poll stopped after reaching its time limit; the next poll will continue from the remaining open pull requests.',
});
const GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  LC_ALL: 'C',
  PATH: process.env.PATH ?? '/usr/bin:/bin',
});

export class ForgejoWatcherError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ForgejoWatcherError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = {}) {
  throw new ForgejoWatcherError(code, message, details);
}

/** The adapter's own config shape, derived from the service config. */
export function laneAConfig(forgejo) {
  return Object.freeze({
    schemaVersion: 1,
    forgejo: { apiBaseUrl: forgejo.apiBaseUrl },
    repository: {
      url: forgejo.repository.url,
      owner: forgejo.repository.owner,
      name: forgejo.repository.name,
      baseBranch: forgejo.repository.baseBranch,
    },
  });
}

/** The Lane A request digest: deterministic, so polling can never enqueue twice. */
export function laneARequestDigest({ repositoryId, pullRequestNumber, headSha }) {
  return digestBytes(Buffer.from(`lane-a\0${repositoryId}\0${pullRequestNumber}\0${headSha}`, 'utf8'));
}

function defaultExecute({ command, args, maxBytes }) {
  return execFileAsync(command, args, { encoding: 'buffer', maxBuffer: maxBytes, env: { ...GIT_ENV }, windowsHide: true })
    .then(({ stdout }) => ({ stdout, exitCode: 0 }))
    .catch((error) => {
      if (Number.isSafeInteger(error?.code)) return { stdout: error.stdout ?? Buffer.alloc(0), exitCode: error.code };
      throw error;
    });
}

/**
 * The watcher's private clone: created on first use, remote fixed to the
 * configured repository, automatic gc off so retained objects stay put.
 */
export async function prepareForgejoClone({ cloneDir, repositoryUrl, execute = defaultExecute }) {
  const run = async (args, { allowFailure = false } = {}) => {
    const result = await execute({ command: 'git', args: ['-C', cloneDir, ...args], maxBytes: 1024 * 1024 });
    if (result.exitCode !== 0 && !allowFailure) fail('clone-git-failed', `git ${args[0]} failed in the watcher clone`, { exitCode: result.exitCode });
    return Buffer.from(result.stdout ?? Buffer.alloc(0)).toString('utf8').trim();
  };
  let exists = false;
  try {
    const metadata = await lstat(cloneDir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail('clone-dir-invalid', 'forgejo.cloneDir must be a real directory');
    exists = true;
  } catch (error) {
    if (error instanceof ForgejoWatcherError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  if (!exists) await mkdir(cloneDir, { recursive: true, mode: 0o700 });
  const inside = await run(['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (inside !== 'true') {
    await run(['init', '-q', '--initial-branch=main']);
    await run(['remote', 'add', 'origin', repositoryUrl]);
    await run(['config', 'gc.auto', '0']);
    await run(['config', 'fetch.fsckObjects', 'true']);
  }
  const remote = await run(['remote', 'get-url', 'origin'], { allowFailure: true });
  if (remote !== repositoryUrl) fail('clone-remote-mismatch', 'the watcher clone remote does not name the configured repository', { remote });
  return cloneDir;
}

/**
 * Create the watcher. `queue` is the open proposal queue (the one writer).
 * `fetch`, `execute`, `getToken`, and `clock` default to the real ones; tests
 * inject fakes. Nothing starts until `start()`; `pollOnce()` drives one round.
 */
export function createForgejoWatcher({
  config,
  queue,
  fetch: fetchImpl = globalThis.fetch,
  execute = defaultExecute,
  getToken = null,
  clock = () => new Date(),
  now = () => performance.now(),
  log = () => {},
  pageSize = DEFAULT_LIST_LIMIT,
  maxListPages = DEFAULT_MAX_LIST_PAGES,
  maxRequestsPerPoll = DEFAULT_MAX_REQUESTS_PER_POLL,
  maxPollDurationMs = DEFAULT_MAX_POLL_DURATION_MS,
} = {}) {
  if (!config?.forgejo?.enabled) fail('watcher-disabled', 'the forge watcher requires an enabled forgejo config block');
  if (!queue || typeof queue.enqueue !== 'function' || !queue.review || typeof queue.review.list !== 'function') {
    fail('invalid-watcher-queue', 'the forge watcher requires the open proposal queue');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > DEFAULT_LIST_LIMIT) {
    fail('invalid-watcher-limit', 'pageSize must be an integer from 1 through 50');
  }
  if (!Number.isSafeInteger(maxListPages) || maxListPages < 1 || maxListPages > MAX_SWEEP_PAGES) {
    fail('invalid-watcher-limit', 'maxListPages must be a positive safe integer');
  }
  if (!Number.isSafeInteger(maxRequestsPerPoll) || maxRequestsPerPoll < REQUESTS_PER_INGEST + 2) {
    fail('invalid-watcher-limit', 'maxRequestsPerPoll must allow at least one list page and one pull request read');
  }
  if (!Number.isSafeInteger(maxPollDurationMs) || maxPollDurationMs < 1) {
    fail('invalid-watcher-limit', 'maxPollDurationMs must be a positive safe integer');
  }
  const { forgejo } = config;
  const adapterConfig = laneAConfig(forgejo);
  const tokenReader = getToken ?? (forgejo.tokenFile === null ? null : createTokenFileReader(forgejo.tokenFile));
  const api = createForgejoApi({ fetch: fetchImpl, getToken: tokenReader });
  const git = createForgejoGitReader({ checkout: forgejo.cloneDir, execute: execute === defaultExecute ? null : execute });
  const seen = new Set();
  const skipped = new Map();
  let clonePrepared = null;
  let seenLoaded = null;
  let polling = null;
  let timer = null;
  let nextPage = 1;
  let probeFreshNext = false;
  const stats = {
    polls: 0,
    enqueued: 0,
    replayed: 0,
    skipped: 0,
    failures: 0,
    truncatedPolls: 0,
    lastPollTruncated: false,
    lastNotice: null,
    nextPage: 1,
    lastPollAt: null,
    lastError: null,
  };

  const seenKey = (number, headSha) => `${number}:${headSha}`;

  async function loadSeen() {
    for (const state of ['pending-review', 'expired']) {
      const entries = await queue.review.list({ state });
      for (const entry of entries) {
        if (entry.carrier.lane !== 'lane-a') continue;
        seen.add(seenKey(entry.carrier.metadata.pullRequestNumber, entry.carrier.metadata.headSha));
      }
    }
  }

  // The clone is needed by recovery before the queue is open to callers; the
  // seen set needs the open queue. Prepare them separately.
  async function prepareClone() {
    clonePrepared ??= prepareForgejoClone({ cloneDir: forgejo.cloneDir, repositoryUrl: forgejo.repository.url, execute });
    return clonePrepared;
  }

  async function prepare() {
    await prepareClone();
    seenLoaded ??= loadSeen();
    return seenLoaded;
  }

  async function retainBase(baseSha) {
    // Objects fetched into the reader's temporary refs are unreachable once
    // those refs are removed; a retained ref keeps the base commit for recovery.
    const result = await execute({
      command: 'git',
      args: ['-C', forgejo.cloneDir, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', 'origin', `+${baseSha}:${RETAINED_REF_ROOT}/${baseSha}`],
      maxBytes: 1024 * 1024,
    });
    if (result.exitCode !== 0) fail('retain-base-failed', 'the watcher could not retain the base commit', { exitCode: result.exitCode });
  }

  async function ingest(listed, signal) {
    const key = seenKey(listed.number, listed.headSha);
    const snapshot = await api.readPullRequest({ config: adapterConfig, pullRequestNumber: listed.number, signal });
    const gitEvidence = await git.readPullRequest({
      config: adapterConfig,
      pullRequestNumber: listed.number,
      baseSha: snapshot.pullRequest.baseSha,
      headSha: snapshot.pullRequest.headSha,
    });
    const result = deriveForgejoPullRequestProposal({ config: adapterConfig, pullRequestNumber: listed.number, snapshot, gitEvidence });
    await retainBase(gitEvidence.baseSha);
    const metadata = { repositoryId: snapshot.repository.id, pullRequestNumber: listed.number, headSha: snapshot.pullRequest.headSha };
    const queued = await queue.enqueue({
      proposalText: result.proposalText,
      baseBytes: gitEvidence.baseBytes,
      policy: gitEvidence.policy,
      verifiedSubject: result.verifiedSubject,
      carrier: { lane: 'lane-a', metadata },
      idempotency: { scope: 'lane-a', key: null, requestDigest: laneARequestDigest(metadata) },
    });
    seen.add(key);
    if (queued.replayed) stats.replayed += 1;
    else stats.enqueued += 1;
    log({ event: 'lane-a-enqueued', pullRequestNumber: listed.number, headSha: listed.headSha, queueId: queued.receipt.queueId, replayed: queued.replayed });
    return queued;
  }

  async function pollOnce() {
    if (polling !== null) return polling;
    polling = (async () => {
      await prepare();
      stats.polls += 1;
      stats.lastPollAt = clock().toISOString();
      const outcome = { listed: 0, enqueued: [], skipped: [], failed: [] };
      const controller = new AbortController();
      const startedAt = now();
      const pollTimer = setTimeout(
        () => controller.abort(new DOMException('Forgejo watcher poll time limit reached', 'TimeoutError')),
        maxPollDurationMs,
      );
      if (typeof pollTimer.unref === 'function') pollTimer.unref();

      let requestsUsed = 0;
      let listPagesUsed = 0;
      let versionChecked = false;
      let truncatedReason = null;
      const visitedKeys = new Set();
      const isTimeUp = () => controller.signal.aborted || (now() - startedAt) >= maxPollDurationMs;

      async function fetchPage({ page, sort }) {
        if (isTimeUp()) {
          truncatedReason ??= 'time-limit';
          return null;
        }
        if (listPagesUsed >= maxListPages) {
          truncatedReason ??= 'page-limit';
          return null;
        }
        const cost = versionChecked ? 1 : 2;
        if (requestsUsed + cost > maxRequestsPerPoll) {
          truncatedReason ??= 'request-limit';
          return null;
        }
        try {
          const listing = await api.listOpenPullRequests({
            config: adapterConfig,
            signal: controller.signal,
            limit: pageSize,
            page,
            sort,
            skipVersionCheck: versionChecked,
          });
          requestsUsed += cost;
          listPagesUsed += 1;
          versionChecked = true;
          return listing;
        } catch (error) {
          if (isTimeUp() && error?.code === 'forgejo-intake-aborted') {
            truncatedReason ??= 'time-limit';
            return null;
          }
          stats.failures += 1;
          stats.lastError = error?.code ?? 'list-failed';
          log({ event: 'lane-a-list-failed', code: stats.lastError });
          return 'list-failed';
        }
      }

      async function processPage(pullRequests, { maxIngestRequests = Infinity } = {}) {
        let ingestRequestsUsed = 0;
        for (const listed of pullRequests) {
          const key = seenKey(listed.number, listed.headSha);
          if (visitedKeys.has(key)) continue;
          visitedKeys.add(key);
          outcome.listed += 1;
          if (!listed.open || listed.draft) continue;
          if (seen.has(key) || skipped.has(key)) continue;
          if (isTimeUp()) {
            truncatedReason ??= 'time-limit';
            return 'stopped';
          }
          if (requestsUsed + REQUESTS_PER_INGEST > maxRequestsPerPoll) {
            truncatedReason ??= 'request-limit';
            return 'stopped';
          }
          if (ingestRequestsUsed + REQUESTS_PER_INGEST > maxIngestRequests) {
            return 'slice-budget';
          }
          requestsUsed += REQUESTS_PER_INGEST;
          ingestRequestsUsed += REQUESTS_PER_INGEST;
          try {
            const queued = await ingest(listed, controller.signal);
            outcome.enqueued.push({ pullRequestNumber: listed.number, headSha: listed.headSha, queueId: queued.receipt.queueId, replayed: queued.replayed });
          } catch (error) {
            if (isTimeUp() && error?.code === 'forgejo-intake-aborted') {
              truncatedReason ??= 'time-limit';
              return 'stopped';
            }
            if (error instanceof ForgejoIntakeError) {
              // The adapter refused this head: it is not a version 1 suggestion.
              // Remember it so the forge is not asked again until the head changes.
              skipped.set(key, error.code);
              stats.skipped += 1;
              outcome.skipped.push({ pullRequestNumber: listed.number, headSha: listed.headSha, code: error.code });
              log({ event: 'lane-a-skipped', pullRequestNumber: listed.number, headSha: listed.headSha, code: error.code });
            } else {
              stats.failures += 1;
              stats.lastError = error?.code ?? error?.name ?? 'ingest-failed';
              outcome.failed.push({ pullRequestNumber: listed.number, headSha: listed.headSha, code: stats.lastError });
              log({ event: 'lane-a-ingest-failed', pullRequestNumber: listed.number, headSha: listed.headSha, code: stats.lastError });
              if (!(error instanceof ProposalQueueError) && !(error instanceof ForgejoWatcherError)) throw error;
            }
          }
        }
        return 'completed';
      }

      try {
        // When a previous poll had to stop partway through the oldest-first
        // sweep, check one page of the most recently updated pull requests so
        // hundreds of older pull requests cannot starve newer ones, while
        // reserving budget so the oldest-first sweep still moves forward.
        let listFailed = false;
        let skipOldestThisPoll = false;
        if (nextPage > 1) {
          const probeNow = maxListPages >= 2 || probeFreshNext;
          if (maxListPages === 1) probeFreshNext = !probeFreshNext;
          if (probeNow) {
            const fresh = await fetchPage({ page: 1, sort: 'recentupdate' });
            if (fresh === 'list-failed') {
              listFailed = true;
            } else if (fresh !== null) {
              const reservedForOldest = maxListPages >= 2 ? 1 + REQUESTS_PER_INGEST : 0;
              const availableForFresh = Math.max(0, maxRequestsPerPoll - requestsUsed - reservedForOldest);
              const freshBudget = maxListPages >= 2
                ? Math.min(availableForFresh, Math.max(REQUESTS_PER_INGEST, Math.floor(availableForFresh / 2)))
                : maxRequestsPerPoll - requestsUsed;
              await processPage(fresh.pullRequests, { maxIngestRequests: freshBudget });
              if (maxListPages === 1) {
                truncatedReason ??= 'page-limit';
                skipOldestThisPoll = true;
              }
            }
          }
        }

        while (!listFailed && !skipOldestThisPoll && truncatedReason === null) {
          const listing = await fetchPage({ page: nextPage, sort: 'oldest' });
          if (listing === 'list-failed' || listing === null) break;
          const step = await processPage(listing.pullRequests);
          if (step !== 'completed') break;
          if (!listing.truncated) {
            nextPage = 1;
            probeFreshNext = false;
            break;
          }
          if (nextPage >= MAX_SWEEP_PAGES) {
            nextPage = 1;
            truncatedReason ??= 'page-limit';
            break;
          }
          nextPage += 1;
        }
      } finally {
        clearTimeout(pollTimer);
      }

      stats.nextPage = nextPage;
      if (truncatedReason !== null) {
        const message = TRUNCATION_MESSAGES[truncatedReason];
        stats.truncatedPolls += 1;
        stats.lastPollTruncated = true;
        stats.lastNotice = message;
        outcome.truncated = true;
        outcome.truncatedReason = truncatedReason;
        outcome.message = message;
        log({ event: 'lane-a-poll-truncated', reason: truncatedReason, message, nextPage });
      } else {
        stats.lastPollTruncated = false;
        stats.lastNotice = null;
      }
      return Object.freeze(outcome);
    })();
    try {
      return await polling;
    } finally {
      polling = null;
    }
  }

  /**
   * Recovery evidence for one durable Lane A entry, from the clone's retained
   * objects only. Shape matches the queue's resolveEvidence contract.
   */
  async function resolveEvidence(entry) {
    if (entry.carrier.lane !== 'lane-a') fail('unsupported-queue-lane', 'the forge watcher resolves Lane A entries only');
    if (entry.proposal.source.repository !== forgejo.repository.url) {
      fail('repository-binding-mismatch', 'durable Lane A proposal names a repository this watcher does not follow');
    }
    await prepareClone();
    const retained = await git.readRetained({ revision: entry.proposal.source.revision, path: entry.proposal.source.path });
    return Object.freeze({ baseBytes: retained.baseBytes, policy: retained.policy });
  }

  function start() {
    if (timer !== null) return;
    timer = setInterval(() => { pollOnce().catch((error) => log({ event: 'lane-a-poll-crashed', code: error?.code ?? error?.name ?? 'unknown' })); }, forgejo.pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    pollOnce().catch((error) => log({ event: 'lane-a-poll-crashed', code: error?.code ?? error?.name ?? 'unknown' }));
  }

  function stop() {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }

  return Object.freeze({
    pollOnce,
    resolveEvidence,
    start,
    stop,
    prepare,
    state: () => Object.freeze({ ...stats, running: timer !== null, seen: seen.size, skipped: skipped.size }),
  });
}
